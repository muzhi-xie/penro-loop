import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { textBlocks } from '../src/content.ts';
import { formatHits } from '../src/lookup.ts';
import {
  PenroLoop, resolvePreset, sessionDirectory, type HostOptions, type Message,
  type Preset, type Replacement, type Usage,
} from '../src/spi.ts';
import { AnthropicSseTap, parseAnthropicJsonResponse } from './anthropic-sse.ts';
import {
  deriveStreamKey, isMainPenroRequest, PENRO_TOOL_RE, projectAnthropicRequest,
  toPenroMessages, type AnthropicRequest,
} from './anthropic-translate.ts';

const loopback = '127.0.0.1';
const maxBindings = 2048;

export interface AnthropicProxyOptions extends HostOptions {
  upstreamUrl?: string;
  host?: string;
  port?: number;
  storageDir?: string;
  workspace?: string;
  controlToken?: string;
  contextWindow?: number;
  reserveTokens?: number;
  fetchImpl?: typeof fetch;
  lookupImpl?: typeof lookup;
  onCore?: (sessionKey: string, core: PenroLoop) => void;
  onShutdown?: () => Promise<void> | void;
}

interface Selector {
  callId?: string;
  sessionId?: string;
  sessionKey?: string;
}
export interface ToolCallInput extends Selector {
  action: 'find' | 'replace';
  queries?: string[];
  changes?: Replacement[];
}
export type ToolCallResult =
  | { status: 'context_lookup'; text: string; self_id?: string }
  | { status: 'replaced'; text: string; commit: string };

type Address = { host: string; port: number; url: string };
export interface AnthropicProxyHandle {
  server: http.Server;
  controlToken: string;
  start(): Promise<Address>;
  stop(): Promise<void>;
  address(): Address | undefined;
  status(sessionKey?: string): Record<string, unknown>;
  handleToolCall(input: ToolCallInput): ToolCallResult;
}

interface SavedState {
  frozen: boolean;
  preset: Preset;
  recordIds?: string[];
  profile?: string;
  telemetry: { requests: number; lastUsage?: Usage; lastUserHash?: string };
}
interface Session extends Omit<SavedState, 'preset' | 'recordIds'> {
  core: PenroLoop;
  sessionKey: string;
  sessionId: string;
  streamKey: string;
  primary: boolean;
  conflicted: boolean;
  expectNativeCompaction: boolean;
  file: string;
  model?: string;
  records: Message[];
  lastRecordIds: string[];
}

function writePrivate(path: string, data: unknown) {
  const temp = path + '.' + randomBytes(12).toString('hex');
  try {
    writeFileSync(temp, JSON.stringify(data) + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

export interface RuntimeFile { url: string; token: string; pid: number }
export function writeRuntimeFile(path: string, data: RuntimeFile) {
  writePrivate(path, data);
}
export function readRuntimeFile(path: string): RuntimeFile {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function persist({ file, frozen, core, primary, telemetry, lastRecordIds, profile }: Session) {
  writePrivate(file, { frozen, preset: core.preset, primary, telemetry, recordIds: lastRecordIds, profile });
}

function loadState(file: string): SavedState | null | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    if (!saved || typeof saved !== 'object' || Array.isArray(saved) ||
        typeof saved.frozen !== 'boolean' || typeof saved.preset !== 'string' ||
        !Number.isSafeInteger(saved.telemetry?.requests) || saved.telemetry.requests < 0) return null;
    const { recordIds, profile } = saved;
    if (profile !== undefined && typeof profile !== 'string') return null;
    if (recordIds !== undefined && (!Array.isArray(recordIds) ||
        !recordIds.every((id) => typeof id === 'string'))) return null;
    const { requests, lastUsage, lastUserHash } = saved.telemetry;
    if (lastUserHash !== undefined && typeof lastUserHash !== 'string') return null;
    if (lastUsage !== undefined && (!Number.isSafeInteger(lastUsage?.input) ||
        !Number.isSafeInteger(lastUsage?.output))) return null;
    return { frozen: saved.frozen, preset: resolvePreset(saved.preset), recordIds, profile,
      telemetry: { requests, lastUsage, lastUserHash } };
  } catch {
    return null;
  }
}

function filterConsumedIds(ids: string[], receipts: Record<string, string>) {
  return ids.filter((id) => !id.startsWith('a:tu:') ||
    !id.slice(5).split(',').every((callId) => Object.hasOwn(receipts, callId)));
}

function canonicalRecordIds(
  records: Message[], receipts: Record<string, string>, translation?: ReturnType<typeof toPenroMessages>,
) {
  const ids = records.filter((m) => m.role !== 'hostNotice').map((m) => {
    if (!m.id.startsWith('u:tr:')) return m.id;
    // Hash the original result even when projection substitutes a receipt on retry.
    if (translation?.consumed.size && m.id.slice(5).split(',').some((id) => translation.consumed.has(id))) {
      m = toPenroMessages([translation.originals.get(m.id)!], {}).records[0];
    }
    const result = [m.content, m.isError ?? false, m.resultContents ?? null, m.resultErrors ?? null];
    return m.id + '#' + createHash('sha256').update(JSON.stringify(result)).digest('hex').slice(0, 12);
  });
  return filterConsumedIds(ids, receipts);
}

function continuesIds(prevIds: string[], nextIds: string[]) {
  return prevIds.every((id, index) => nextIds[index] === id);
}

function requireUnambiguous(state: Session) {
  if (state.conflicted) throw Error('Ambiguous stream identity: conflicting transcripts share this sessionKey.');
}

function normalize(id: string) {
  return /^[A-Za-z0-9_-]{1,128}$/.test(id) && !id.startsWith('h_')
    ? id : 'h_' + createHash('sha256').update(id).digest('hex');
}

function requestProfile(body: AnthropicRequest, explicitStream: boolean): string {
  const names = (body.tools ?? []).map((t) => t?.name).filter((n): n is string => typeof n === 'string');
  const system = body.system == null ? null : textBlocks(body.system);
  return createHash('sha256').update(JSON.stringify([explicitStream, [...new Set(names)].sort(), system])).digest('hex');
}

function effectivePort(url: URL): number {
  return url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80);
}

function authorize(header: string | undefined, expected: Buffer) {
  if (!header) return false;
  const value = Buffer.from(header);
  return value.length === expected.length && timingSafeEqual(value, expected);
}

function send(res: http.ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function readBody(req: http.IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function requestHeaders(req: http.IncomingMessage) {
  const omit = new Set([
    'host', 'content-length', 'connection', 'transfer-encoding', 'accept-encoding',
    'keep-alive', 'upgrade', 'te', 'trailer', 'proxy-authorization', 'proxy-connection', 'expect',
    ...(req.headers.connection ?? '').toLowerCase().split(',').map((v) => v.trim()),
  ]);
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (!omit.has(key) && value !== undefined)
      for (const entry of Array.isArray(value) ? value : [value]) headers.append(key, entry);
  }
  return headers;
}

function responseHeaders(headers: Headers, streaming: boolean) {
  const output: Record<string, string> = {};
  const omit = new Set(['transfer-encoding', 'content-length', 'content-encoding', 'connection',
    'keep-alive', 'upgrade', 'te', 'trailer', 'authorization', 'x-api-key', 'proxy-authorization']);
  for (const [key, value] of headers) {
    if (omit.has(key)) continue;
    if (!streaming || ['content-type', 'cache-control', 'x-request-id', 'request-id'].includes(key) ||
        key.startsWith('anthropic-')) output[key] = value;
  }
  return output;
}

function parseJson(bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    return undefined;
  }
}

function required(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw Error('Expected ' + name);
  return value;
}

export function createAnthropicProxy(options: AnthropicProxyOptions = {}): AnthropicProxyHandle {
  const {
    host = loopback, port = 0, storageDir = join(homedir(), '.penro-proxy'), workspace = process.cwd(),
    upstreamUrl = process.env.PENRO_UPSTREAM_URL || 'https://api.anthropic.com',
    controlToken = randomBytes(32).toString('hex'), fetchImpl = globalThis.fetch, lookupImpl = lookup,
    contextWindow = 200000, reserveTokens = 16000, onCore, onShutdown, ...settings
  } = options;
  if (host !== loopback) throw Error('Only the IPv4 loopback address may be used');
  required(controlToken, 'a nonempty control token');
  const expected = Buffer.from('Bearer ' + controlToken);
  const base = new URL(upstreamUrl);
  let upstreamBasicAuth: string | undefined;
  if (base.username || base.password) {
    const credentials = decodeURIComponent(base.username) + ':' + decodeURIComponent(base.password);
    upstreamBasicAuth = 'Basic ' + Buffer.from(credentials).toString('base64');
    base.username = base.password = '';
  }
  const usableWindow = settings.usableWindow ?? contextWindow - reserveTokens;
  const sessions = new Map<string, Session>();
  type PrimaryMarker = { primarySessionKey: string; pendingCompactionFrom?: string; pendingProfile?: string };
  const primaries = new Map<string, PrimaryMarker>();
  const primaryDir = join(storageDir, '.penro', '.primary');
  type Batch = { count: number };
  type Binding = { sessionKey: string; toolName: string; at: number; batch?: Batch };
  const toolUseIndex = new Map<string, Binding>();

  function bind(state: Session, callId: string, toolName: string, batch?: Batch) {
    toolUseIndex.delete(callId);
    toolUseIndex.set(callId, { sessionKey: state.sessionKey, toolName, at: Date.now(), batch });
    if (toolUseIndex.size > maxBindings) toolUseIndex.delete(toolUseIndex.keys().next().value!);
  }

  function setPrimary(sessionId: string, marker: PrimaryMarker) {
    primaries.set(sessionId, marker);
    try {
      mkdirSync(primaryDir, { recursive: true, mode: 0o700 });
      writePrivate(join(primaryDir, sessionId + '.json'), marker);
    } catch {
      // Keep the in-memory marker when storage is unavailable.
    }
  }

  function claimPrimary(sessionId: string, sessionKey: string): PrimaryMarker {
    const active = primaries.get(sessionId);
    if (active) return active;
    try {
      const saved = JSON.parse(readFileSync(join(primaryDir, sessionId + '.json'), 'utf8'));
      const key = saved?.primarySessionKey;
      if (typeof key === 'string' && key.startsWith(sessionId + '.') &&
          key.indexOf('.', sessionId.length + 1) === -1 && key.length > sessionId.length + 1 &&
          /^[A-Za-z0-9_-]{1,128}$/.test(key.slice(sessionId.length + 1))) {
        const marker = { primarySessionKey: key,
          pendingCompactionFrom: saved.pendingCompactionFrom === key ? key : undefined,
          pendingProfile: typeof saved.pendingProfile === 'string' ? saved.pendingProfile : undefined };
        primaries.set(sessionId, marker);
        return marker;
      }
    } catch {
      // A missing or corrupt marker can be rebuilt from the first active stream.
    }
    const marker = { primarySessionKey: sessionKey };
    setPrimary(sessionId, marker);
    return marker;
  }

  function promote(state: Session, pending = false) {
    const { sessionId, sessionKey } = state;
    const previousKey = primaries.get(sessionId)?.primarySessionKey;
    const old = previousKey && sessions.get(previousKey);
    if (old && old !== state) {
      old.primary = old.expectNativeCompaction = false;
      try {
        persist(old);
      } catch {
        // The primary marker takes precedence over the per-stream snapshot.
      }
    }
    state.primary = true;
    state.expectNativeCompaction = pending;
    setPrimary(sessionId, { primarySessionKey: sessionKey, pendingCompactionFrom: pending ? sessionKey : undefined,
      pendingProfile: pending ? state.profile : undefined });
  }

  function getSession(sessionId: string, streamKey: string, model: string | undefined, readOnly: boolean, profile: string) {
    const sessionKey = sessionId + '.' + streamKey;
    const active = sessions.get(sessionKey);
    if (active || readOnly) return { state: active, handoff: false };
    const directory = sessionDirectory(storageDir, sessionKey);
    const file = join(directory, 'proxy-state.json');
    const saved = loadState(file);
    const marker = claimPrimary(sessionId, sessionKey);
    const from = marker.pendingCompactionFrom;
    // Only a genuinely new stream can take over a rewritten opening.
    const handoff = !!from && from !== sessionKey && saved === undefined &&
      (!marker.pendingProfile || marker.pendingProfile === profile);
    const old = handoff ? sessions.get(from) : undefined;
    const inherited = handoff && !old
      ? loadState(join(sessionDirectory(storageDir, from), 'proxy-state.json')) : undefined;
    const core = new PenroLoop({
      ...settings, session: sessionKey, directory, workspace, usableWindow,
      model: model ?? settings.model, preset: saved?.preset ?? old?.core.preset ?? inherited?.preset ?? settings.preset,
    });
    const lastRecordIds = saved?.recordIds ?? canonicalRecordIds(
      core.view().flatMap((node) => node.messages ?? core.sources(node.id)), core.receipts);
    const state: Session = {
      sessionId, streamKey, sessionKey, core, model, file, records: [], lastRecordIds, profile: saved?.profile,
      primary: marker.primarySessionKey === sessionKey, conflicted: false, expectNativeCompaction: from === sessionKey,
      frozen: saved?.frozen ?? old?.frozen ?? inherited?.frozen ?? false, telemetry: saved?.telemetry ?? { requests: 0 },
    };
    // Publish a handoff candidate only after a successful sync.
    if (!handoff) sessions.set(sessionKey, state);
    onCore?.(sessionKey, core);
    return { state: saved === null ? undefined : state, handoff };
  }

  function select({ callId, sessionId, sessionKey }: Selector, opts?: { preferPrimary?: boolean }): Session {
    const key = (callId && toolUseIndex.get(callId)?.sessionKey) || sessionKey;
    if (key) {
      const state = sessions.get(key);
      if (state) return state;
      throw Error('Unknown sessionKey');
    }
    const id = sessionId === undefined ? undefined : normalize(required(sessionId, 'sessionId'));
    const matches = [...sessions.values()].filter((state) => id === undefined || state.sessionId === id);
    if (opts?.preferPrimary) {
      if (id !== undefined) {
        const primary = matches.find((s) => s.primary);
        if (primary) return primary;
        throw Error('Expected an active primary session for this sessionId. Supply an explicit sessionKey.');
      }
      if (matches.length === 1 && matches[0].primary) return matches[0];
    } else if (matches.length === 1) {
      return matches[0];
    }
    throw Error('Expected one active session. Supply a bound callId or an explicit sessionKey.');
  }

  function snapshot(state: Session) {
    const { sessionKey, sessionId, streamKey, frozen, core, telemetry } = state;
    return { sessionKey, sessionId, streamKey, primary: state.primary, conflicted: state.conflicted,
      usableWindow, frozen, preset: core.preset,
      telemetry: structuredClone(telemetry), requests: core.status().requests };
  }
  function status(sessionKey?: string) {
    if (sessionKey) return snapshot(select({ sessionKey }));
    return { sessions: [...sessions.values()].map(snapshot) };
  }

  function handleToolCall(input: ToolCallInput): ToolCallResult {
    if (!input || Object.keys(input).some((key) =>
      !['action', 'queries', 'changes', 'callId', 'sessionKey', 'sessionId'].includes(key)))
      throw Error('Invalid penro_context arguments');
    const { action, callId, queries, changes } = input;
    if (action === 'find' && changes !== undefined)
      throw Error('Invalid penro_context arguments: omit "changes" when action is "find" (pass only action and queries).');
    if (action === 'replace' && queries !== undefined)
      throw Error('Invalid penro_context arguments: omit "queries" when action is "replace" (pass only action and changes).');
    if (action !== 'find' && action !== 'replace')
      throw Error('Invalid penro_context action: expected "find" or "replace".');
    if (callId !== undefined) required(callId, 'callId');
    const state = select(input);
    requireUnambiguous(state);
    const { core } = state;
    const self = callId && core.view().find((node) => node.messages?.some((m) => m.calls?.includes(callId)));
    if (action === 'find') {
      const hits = formatHits(core.find(queries!)) || 'No matching current groups.';
      return { status: 'context_lookup', ...(self ? { self_id: self.id } : {}),
        text: 'self_id: ' + (self ? self.id : 'unavailable') + '\n' + hits };
    }
    if (state.frozen) throw Error('Penro Loop is frozen for this session. Run /penro unfreeze to resume.');
    if (callId && Object.hasOwn(core.receipts, callId)) throw Error('This call has already been consumed.');
    const binding = callId ? toolUseIndex.get(callId) : undefined;
    if (binding && (!PENRO_TOOL_RE.test(binding.toolName) || (binding.batch?.count ?? 0) > 1))
      throw Error('Run penro_context replace alone after sibling tools finish.');

    // The MCP call arrives before the client sends its next Messages transcript.
    // Keep the deleted pending tail distinct from any later assistant text for this call.
    const pending = callId !== undefined && !self;
    if (pending) {
      const toolName = binding?.toolName ?? 'penro_context';
      const inputArgs = { action, changes };
      const pendingRecord: Message = {
        id: 'a:pending:' + callId,
        role: 'assistant',
        calls: [callId],
        callContents: { [callId]: toolName + ' ' + JSON.stringify(inputArgs) },
        content: [{ type: 'tool_call', name: toolName, arguments: inputArgs }],
      };
      core.sync([...state.records, pendingRecord]);
    }
    try {
      const { commit, receipt } = core.replace(changes!, callId);
      return { status: 'replaced', commit, text: receipt };
    } catch (error) {
      if (pending) core.sync(state.records);
      throw error;
    }
  }

  async function control(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    const route = url.pathname;
    if (route === '/_penro/health' && req.method === 'GET') return send(res, 200, { ok: true });
    if (!authorize(req.headers.authorization, expected)) return send(res, 401, { error: 'Unauthorized' });
    if (route === '/_penro/status' && req.method === 'GET') {
      const id = url.searchParams.get('sessionId');
      const key = url.searchParams.get('sessionKey') ?? undefined;
      return send(res, 200, id && !key ? snapshot(select({ sessionId: id }, { preferPrimary: true })) : status(key));
    }
    if (req.method !== 'POST') return send(res, 404, { error: 'Unknown control route' });
    if (route === '/_penro/shutdown') {
      res.once('finish', () => {
        void Promise.resolve().then(onShutdown ?? stop).catch(() => stop());
      });
      return send(res, 200, { ok: true });
    }
    const payload = parseJson(await readBody(req));
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw Error('Expected JSON object');
    if (route === '/_penro/tool') return send(res, 200, handleToolCall(payload as ToolCallInput));
    const data = payload as Selector & Record<string, unknown>;
    if (route === '/_penro/bind-call') {
      const callId = required(data.callId, 'callId');
      const sessionId = normalize(required(data.sessionId, 'sessionId'));
      const prior = toolUseIndex.get(callId);
      const bound = prior && sessions.get(prior.sessionKey);
      const state = data.streamKey !== undefined
        ? select({ sessionKey: sessionId + '.' + normalize(required(data.streamKey, 'streamKey')) })
        : bound?.sessionId === sessionId ? bound : select({ sessionId: data.sessionId }, { preferPrimary: true });
      bind(state, callId, prior?.toolName ?? 'penro_context', prior?.batch);
      return send(res, 200, { ok: true, sessionKey: state.sessionKey });
    }
    switch (route) {
      case '/_penro/freeze':
      case '/_penro/unfreeze':
      case '/_penro/preset': {
        const state = select(data, { preferPrimary: true });
        if (route === '/_penro/preset') state.core.setPreset(resolvePreset(required(data.preset, 'preset')));
        else state.frozen = route === '/_penro/freeze';
        persist(state);
        return send(res, 200, snapshot(state));
      }
      case '/_penro/offload': {
        const state = select(data);
        requireUnambiguous(state);
        if (typeof data.text !== 'string') throw Error('Expected text');
        const toolName = required(data.toolName, 'toolName');
        const result = !state.frozen && state.core.maybeOffloadToolOutput({
          toolName: PENRO_TOOL_RE.test(toolName) ? 'penro_context' : toolName.toLowerCase(),
          text: data.text, command: typeof data.command === 'string' ? data.command : undefined,
          path: typeof data.path === 'string' ? data.path : undefined,
          isError: typeof data.isError === 'boolean' ? data.isError : undefined,
        });
        return send(res, 200, result
          ? { offloaded: true, preview: result.preview, file: result.file, savedTokens: result.savedTokens }
          : { offloaded: false });
      }
      case '/_penro/native-compact': {
        const state = select(data, { preferPrimary: true });
        requireUnambiguous(state);
        const { core } = state;
        if (data.key === undefined && data.summary === undefined && data.prefixIds === undefined) {
          core.nativeCompacted();
        } else {
          if (!Array.isArray(data.prefixIds) || !data.prefixIds.every((id) => typeof id === 'string'))
            throw Error('Expected prefixIds');
          core.nativeCompacted({ key: required(data.key, 'key'), summary: required(data.summary, 'summary'),
            prefixIds: data.prefixIds });
        }
        promote(state, true);
        return send(res, 200, { ok: true });
      }
      default:
        return send(res, 404, { error: 'Unknown control route' });
    }
  }

  async function forward(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    const abort = new AbortController();
    // IncomingMessage also closes normally when the full request has been read.
    req.on('close', () => { if (!req.complete && !res.writableFinished) abort.abort(); });
    res.on('close', () => { if (!res.writableFinished) abort.abort(); });
    const target = new URL(base);
    target.pathname = base.pathname.replace(/\/+$/, '') + url.pathname;
    if (!base.search) {
      target.search = url.search;
    } else if (url.search) {
      // Request values replace base defaults, including repeated parameters.
      for (const key of new Set(url.searchParams.keys())) target.searchParams.delete(key);
      for (const [key, value] of url.searchParams) target.searchParams.append(key, value);
    }
    const method = req.method ?? 'GET';
    const headers = requestHeaders(req);
    if (authorize(req.headers.authorization, expected)) headers.delete('authorization');
    if (upstreamBasicAuth && !headers.has('authorization')) headers.set('authorization', upstreamBasicAuth);
    let body: BodyInit | undefined;
    let tracked: Session | undefined;
    if (method !== 'GET' && method !== 'HEAD') {
      const bytes = await readBody(req);
      body = bytes;
      if (method === 'POST' && (url.pathname === '/v1/messages' || url.pathname === '/v1/messages/count_tokens')) {
        try {
          const parsed = parseJson(bytes) as AnthropicRequest;
          if (isMainPenroRequest(url.pathname, parsed)) {
            const readOnly = url.pathname.endsWith('/count_tokens');
            const id = normalize(headers.get('x-claude-code-session-id') ?? 'default');
            const explicit = headers.get('x-penro-stream-id') || headers.get('x-claude-code-agent-id');
            const profile = requestProfile(parsed, !!explicit);
            const { state, handoff } = getSession(id, explicit ? normalize(explicit) : deriveStreamKey(parsed),
              parsed.model, readOnly, profile);
            if (state && !state.conflicted) {
              const receipts = state.core.receipts;
              const translation = toPenroMessages(parsed.messages, receipts);
              const { lastUserHash, records } = translation;
              const prevIds = filterConsumedIds(state.lastRecordIds, receipts);
              const nextIds = canonicalRecordIds(records, receipts, translation);
              const continues = continuesIds(prevIds, nextIds);
              if (prevIds.length && (readOnly || !state.expectNativeCompaction) && !continues) {
                if (!readOnly) state.conflicted = true;
                throw Error('Divergent transcript');
              }
              if (!readOnly && parsed.model && parsed.model !== state.model) {
                state.core.updateModel({ model: parsed.model, usableWindow });
                state.model = parsed.model;
              }
              const newTurn = !!lastUserHash && lastUserHash !== state.telemetry.lastUserHash;
              const projection = projectAnthropicRequest(parsed, state.core, {
                readOnly, frozen: state.frozen, newTurn, translation, previous: state.records,
              });
              if (projection.projected) body = JSON.stringify(projection.body);
              if (!readOnly && projection.synced) {
                const unchangedRetry = prevIds.length > 0 && continues && nextIds.length === prevIds.length;
                tracked = state;
                state.records = records;
                state.lastRecordIds = nextIds;
                state.profile = profile;
                if (handoff) sessions.set(state.sessionKey, state);
                if (handoff || (state.expectNativeCompaction && !unchangedRetry)) promote(state);
                state.telemetry.lastUserHash = lastUserHash;
                persist(state);
              }
            }
          }
        } catch {
          body = bytes;
          tracked = undefined;
        }
      }
    }
    const upstream = await fetchImpl(target, { method, body, headers, signal: abort.signal, redirect: 'manual' });
    const streaming = upstream.headers.get('content-type')?.toLowerCase().includes('text/event-stream') ?? false;
    const outgoing = responseHeaders(upstream.headers, streaming);
    const state = upstream.status === 200 ? tracked : undefined;
    const batch: Batch = { count: 0 };
    function register(call: { id: string; name: string }) {
      batch.count++;
      if (state) bind(state, call.id, call.name, batch);
    }
    function record(usage?: Usage) {
      if (!state || !usage || abort.signal.aborted || res.destroyed) return;
      try {
        state.core.recordUsage(usage);
        state.telemetry.requests++;
        state.telemetry.lastUsage = usage;
        persist(state);
      } catch {
        // Local accounting cannot invalidate a completed upstream response.
      }
    }
    if (streaming) {
      res.writeHead(upstream.status, outgoing);
      res.flushHeaders();
      let tap = state ? new AnthropicSseTap(register) : undefined;
      if (upstream.body) {
        for await (const chunk of upstream.body) {
          if (abort.signal.aborted) return;
          try {
            tap?.push(chunk);
          } catch {
            tap = undefined;
          }
          if (!res.write(chunk)) await once(res, 'drain', { signal: abort.signal });
        }
      }
      try {
        record(tap?.finish().usage);
      } catch {
        // Relay EOF even when the last frame cannot be observed.
      }
      res.end();
    } else {
      const bytes = Buffer.from(await upstream.arrayBuffer());
      if (state && !abort.signal.aborted) {
        try {
          const observed = parseAnthropicJsonResponse(parseJson(bytes));
          observed.toolCalls.forEach(register);
          record(observed.usage);
        } catch {
          // Preserve the upstream status and body if local observation fails.
        }
      }
      res.writeHead(upstream.status, outgoing);
      res.end(bytes);
    }
  }

  const server = http.createServer(async (req, res) => {
    let local = false;
    try {
      const rawUrl = req.url ?? '/';
      const origin = 'http://' + loopback;
      if (!rawUrl.startsWith('/') || rawUrl.startsWith('//') || rawUrl.includes('\\')) {
        send(res, 400, { error: 'Invalid request path' });
        return;
      }
      const url = new URL(rawUrl, origin);
      if (url.origin !== origin) return send(res, 400, { error: 'Invalid request path' });
      local = url.pathname === '/_penro' || url.pathname.startsWith('/_penro/');
      if (local) await control(req, res, url);
      else await forward(req, res, url);
    } catch (error) {
      if (res.destroyed) return;
      if (res.headersSent) res.destroy();
      else if (local) send(res, 400, { error: error instanceof Error ? error.message : 'Invalid request' });
      else send(res, 502, { error: 'Upstream request failed' });
    }
  });
  function address() {
    const current = server.address();
    if (!current || typeof current === 'string') return;
    return { host, port: current.port, url: 'http://' + host + ':' + current.port };
  }
  async function stop() {
    if (!server.listening) return;
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
  return {
    server, controlToken, address, status, handleToolCall, stop,
    async start() {
      if (!server.listening) {
        server.listen(port, host);
        await once(server, 'listening');
      }
      const bound = address()!;
      if (base.protocol === 'http:' && effectivePort(base) === bound.port) {
        let pointsToSelf = base.hostname === loopback;
        if (!pointsToSelf) {
          const entries = await lookupImpl(base.hostname, { all: true }).catch(() => []);
          pointsToSelf = entries.some((e) => e.address === loopback || e.address === '::ffff:' + loopback);
        }
        if (pointsToSelf) {
          await stop();
          throw Error('The upstream URL cannot point to this proxy');
        }
      }
      return bound;
    },
  };
}
