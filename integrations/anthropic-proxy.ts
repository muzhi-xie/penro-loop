import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { classifyNoticeKind, type NoticeKind } from '../src/context-map.ts';
import { formatLookupText } from '../src/lookup.ts';
import { resolvePreset, type Preset } from '../src/presets.ts';
import { PenroLoop, sessionDirectory, type HostOptions, type Replacement } from '../src/spi.ts';
import { parsePenroContextArgs } from '../src/tool.ts';
import {
  copyRequestHeaders,
  copyResponseHeaders,
  isPrefixMatch,
  joinUpstreamPath,
  readBody,
  readPersistedState,
  readRuntimeFile,
  sendJson,
  sha256,
  tokensEqual,
  upstreamFingerprint,
  writePersistedState,
  writeRuntimeFile,
  type RuntimeFile,
} from './anthropic-proxy-helpers.ts';
import { AnthropicSseTap, observeAnthropicJson, type ObservedResponse } from './anthropic-sse.ts';
import {
  deriveStreamKey,
  isMainPenroContinuation,
  isMainPenroRequest,
  projectAnthropicRequest,
  toPenroMessages,
  type AnthropicRequest,
  type AnthropicTranslation,
} from './anthropic-translate.ts';

export { readRuntimeFile, writeRuntimeFile, type RuntimeFile };

export interface AnthropicProxyOptions extends HostOptions {
  upstreamUrl?: string;
  port?: number;
  storageRoot?: string;
  workspace?: string;
  controlToken?: string;
  runtimeFile?: string;
  fetchImpl?: typeof fetch;
}

export interface ProxySessionStatus {
  sessionId: string;
  streamKey: string;
  frozen: boolean;
  preset: Preset;
  noticeKind: NoticeKind;
  committedMessages: number;
  status: ReturnType<PenroLoop['status']>;
}

export interface AnthropicProxyHandle {
  readonly server: Server;
  readonly token: string;
  readonly upstreamHash: string;
  start(): Promise<{ url: string; port: number; token: string }>;
  close(): Promise<void>;
  getSession(streamKey: string): PenroLoop | undefined;
}

interface ProxySession {
  sessionId: string;
  streamKey: string;
  directory: string;
  core: PenroLoop;
  frozen: boolean;
  preset?: Preset;
  noticeKind: NoticeKind;
  committedRecordIds: string[];
  lastUserHash?: string;
  receipts: Record<string, string>;
  editWatermark?: number;
  pendingTurnKey?: string;
  pendingRetryNotice?: string | null;
}

interface ToolCallMeta {
  streamKey: string;
  peerCount: number;
}

const LOOPBACK_HOST = '127.0.0.1';
const MAX_REQUEST_BYTES = 32 * 1024 * 1024;
const MAX_CONTROL_BYTES = 1024 * 1024;
const MAX_TRACKED_TOOL_CALLS = 4096;
const MAX_ACTIVE_SESSIONS = 64;

function prefixIds(translation: AnthropicTranslation): string[] {
  return translation.records.filter((r) => r.role !== 'hostNotice').map((r) => r.id);
}

function headerValue(headers: IncomingHttpHeaders, name: string): string | undefined {
  const raw = headers[name];
  if (typeof raw === 'string') return raw.trim() || undefined;
  if (Array.isArray(raw)) return raw[0]?.trim() || undefined;
  return undefined;
}

function isExcludedHostRequest(headers: IncomingHttpHeaders): boolean {
  const requestClass = headerValue(headers, 'x-claude-code-request-class')?.toLowerCase();
  if (requestClass && requestClass !== 'main') return true;
  if (headerValue(headers, 'x-claude-code-agent-id')) return true;
  if (headerValue(headers, 'x-claude-code-agent-type')) return true;
  return false;
}

function persistSession(session: ProxySession): void {
  writePersistedState(session.directory, {
    frozen: session.frozen,
    ...(session.preset ? { preset: session.preset } : {}),
    committedRecordIds: session.committedRecordIds,
    ...(session.lastUserHash ? { lastUserHash: session.lastUserHash } : {}),
    receipts: session.receipts,
    ...(session.editWatermark !== undefined ? { editWatermark: session.editWatermark } : {}),
  });
}

function finishResponse(res: ServerResponse, body?: Buffer): Promise<boolean> {
  return new Promise<boolean>((done) => {
    let settled = false;
    let errored = false;
    const settle = (ok: boolean) => {
      if (settled) return;
      settled = true;
      res.off('finish', onFinish);
      res.off('close', onClose);
      res.off('error', onError);
      done(ok);
    };
    const onError = () => {
      errored = true;
      settle(false);
    };
    const onFinish = () => settle(!errored && !res.destroyed && !res.socket?.destroyed);
    const onClose = () => settle(!errored && res.writableFinished && !res.destroyed && !res.socket?.destroyed);
    if (res.destroyed) {
      done(false);
      return;
    }
    res.once('error', onError);
    res.once('finish', onFinish);
    res.once('close', onClose);
    if (body !== undefined) res.end(body);
    else res.end();
  });
}

/**
 * Layer 1 local loopback HTTP proxy for the Anthropic Messages API (`/v1/messages` &
 * `/v1/messages/count_tokens`) with authenticated `/_penro/*` control endpoints.
 */
export function createAnthropicProxy(options: AnthropicProxyOptions = {}): AnthropicProxyHandle {
  const rawUpstream = options.upstreamUrl ?? process.env.PENRO_UPSTREAM_URL ?? 'https://api.anthropic.com';
  const { base: upstreamBase, hash: upstreamHash, basicAuth } = upstreamFingerprint(rawUpstream);
  const token = options.controlToken ?? randomBytes(24).toString('hex');
  const fetchImpl = options.fetchImpl ?? fetch;
  const storageBase = resolve(options.storageRoot ?? join(homedir(), '.penro-proxy'));
  const workspace = options.workspace ?? process.cwd();
  const requestedPort = options.port ?? 0;

  const sessions = new Map<string, ProxySession>();
  const toolCallMeta = new Map<string, ToolCallMeta>();
  const inflightCommits = new Set<Promise<void>>();
  let latestStreamKey: string | undefined;
  let boundPort: number | undefined;

  function trackCommit(promise: Promise<void>): Promise<void> {
    inflightCommits.add(promise);
    const cleanup = () => inflightCommits.delete(promise);
    void promise.then(cleanup, cleanup);
    return promise;
  }

  function touchSession(streamKey: string, session: ProxySession): ProxySession {
    sessions.delete(streamKey);
    sessions.set(streamKey, session);
    if (sessions.size > MAX_ACTIVE_SESSIONS) {
      const oldest = sessions.keys().next().value;
      if (oldest !== undefined && oldest !== streamKey) sessions.delete(oldest);
    }
    return session;
  }

  function recordToolCallMeta(callId: string, streamKey: string, peerCount: number): void {
    toolCallMeta.delete(callId);
    toolCallMeta.set(callId, { streamKey, peerCount });
    if (toolCallMeta.size > MAX_TRACKED_TOOL_CALLS) {
      const oldest = toolCallMeta.keys().next().value;
      if (oldest !== undefined) toolCallMeta.delete(oldest);
    }
  }

  function mergedReceipts(session?: ProxySession): Readonly<Record<string, string>> {
    if (!session) return {};
    return { ...session.core.receipts, ...session.receipts };
  }

  const sessionIdFor = (streamKey: string) =>
    `anthropic-${sha256(`${upstreamHash}\0${streamKey}`).toString('hex').slice(0, 16)}`;
  const sessionDirFor = (streamKey: string) => sessionDirectory(storageBase, sessionIdFor(streamKey), storageBase);

  function loadOrCreateSession(streamKey: string, createIfMissing: boolean): ProxySession | undefined {
    const existing = sessions.get(streamKey);
    if (existing) {
      return touchSession(streamKey, existing);
    }
    const directory = sessionDirFor(streamKey);
    const hasArchive = existsSync(join(directory, 'history.jsonl'));
    if (!createIfMissing && !hasArchive) return undefined;
    const persisted = readPersistedState(directory);
    const sessionId = sessionIdFor(streamKey);
    const preset = persisted.preset ?? options.preset;
    const core = new PenroLoop({
      ...options,
      ...(preset ? { preset } : {}),
      session: sessionId,
      directory,
      workspace,
    });
    const session: ProxySession = {
      sessionId,
      streamKey,
      directory,
      core,
      frozen: persisted.frozen,
      preset: persisted.preset,
      noticeKind: '',
      committedRecordIds: persisted.committedRecordIds,
      lastUserHash: persisted.lastUserHash,
      receipts: persisted.receipts,
      editWatermark: persisted.editWatermark,
    };
    return touchSession(streamKey, session);
  }

  function resolveControlSession(selector: Record<string, unknown>): {
    session?: ProxySession;
    explicitSelector: boolean;
  } {
    const hasCallId = Object.hasOwn(selector, 'callId') && selector.callId !== undefined;
    const hasStreamKey = Object.hasOwn(selector, 'streamKey') && selector.streamKey !== undefined;
    if (hasCallId) {
      if (typeof selector.callId !== 'string' || !selector.callId.length) return { explicitSelector: true };
      const mapped = toolCallMeta.get(selector.callId)?.streamKey;
      if (!mapped) return { explicitSelector: true };
      if (hasStreamKey && (typeof selector.streamKey !== 'string' || mapped !== selector.streamKey)) {
        return { explicitSelector: true };
      }
      return { session: loadOrCreateSession(mapped, false), explicitSelector: true };
    }
    if (hasStreamKey) {
      if (typeof selector.streamKey !== 'string' || !selector.streamKey.length) return { explicitSelector: true };
      return { session: loadOrCreateSession(selector.streamKey, false), explicitSelector: true };
    }
    return {
      session: latestStreamKey ? loadOrCreateSession(latestStreamKey, false) : undefined,
      explicitSelector: false,
    };
  }

  function sessionStatus(session: ProxySession): ProxySessionStatus {
    return {
      sessionId: session.sessionId,
      streamKey: session.streamKey,
      frozen: session.frozen,
      preset: session.core.preset,
      noticeKind: session.noticeKind,
      committedMessages: session.committedRecordIds.length,
      status: session.core.status(),
    };
  }

  async function handleControl(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const headerToken = typeof req.headers['x-penro-token'] === 'string' ? req.headers['x-penro-token'] : undefined;
    if (!tokensEqual(headerToken, token)) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }
    if (inflightCommits.size) {
      await Promise.allSettled([...inflightCommits]);
    }
    if (req.method === 'GET' && url.pathname === '/_penro/status') {
      const selector: Record<string, unknown> = {};
      if (url.searchParams.has('streamKey')) selector.streamKey = url.searchParams.get('streamKey');
      if (url.searchParams.has('callId')) selector.callId = url.searchParams.get('callId');
      const resolved = resolveControlSession(selector);
      if (resolved.explicitSelector && !resolved.session) {
        sendJson(res, 404, { error: 'No matching Penro session found for the supplied selector.' });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        upstreamHash,
        session: resolved.session ? sessionStatus(resolved.session) : null,
        sessions: [...sessions.values()].map(sessionStatus),
      });
      return;
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }
    let body: Record<string, unknown>;
    try {
      const raw = await readBody(req, MAX_CONTROL_BYTES);
      body = raw.length ? (JSON.parse(raw.toString('utf8')) as Record<string, unknown>) : {};
    } catch (error) {
      const status = (error as { statusCode?: number }).statusCode === 413 ? 413 : 400;
      sendJson(res, status, { error: (error as Error).message });
      return;
    }
    const selector: Record<string, unknown> = { ...body };
    for (const key of ['streamKey', 'callId'] as const) {
      if (!url.searchParams.has(key)) continue;
      const q = url.searchParams.get(key);
      if (Object.hasOwn(selector, key) && selector[key] !== undefined && selector[key] !== q) {
        sendJson(res, 404, { error: 'No matching Penro session found for the supplied selector.' });
        return;
      }
      selector[key] = q;
    }
    const { session } = resolveControlSession(selector);
    if (!session) {
      sendJson(res, 404, { error: 'No active Penro session found for this request.' });
      return;
    }
    if (url.pathname === '/_penro/freeze' || url.pathname === '/_penro/unfreeze') {
      session.frozen = url.pathname === '/_penro/freeze';
      if (session.frozen) {
        session.pendingTurnKey = undefined;
        session.pendingRetryNotice = undefined;
        session.noticeKind = '';
      }
      persistSession(session);
      sendJson(res, 200, { ok: true, session: sessionStatus(session) });
      return;
    }
    if (url.pathname === '/_penro/preset') {
      try {
        const nextPreset = resolvePreset(typeof body.preset === 'string' ? body.preset : '');
        session.core.setPreset(nextPreset);
        session.preset = nextPreset;
        session.pendingTurnKey = undefined;
        session.pendingRetryNotice = undefined;
        persistSession(session);
        sendJson(res, 200, { ok: true, session: sessionStatus(session) });
      } catch (error) {
        sendJson(res, 400, { error: (error as Error).message });
      }
      return;
    }
    if (url.pathname === '/_penro/find') {
      try {
        const parsed = parsePenroContextArgs({ action: 'find', queries: body.queries });
        if (parsed.action !== 'find') throw Error('Expected find queries');
        const matches = session.core.find(parsed.queries as string[]);
        const text = formatLookupText(undefined, matches);
        sendJson(res, 200, { ok: true, text, matches });
      } catch (error) {
        sendJson(res, 400, { error: (error as Error).message });
      }
      return;
    }
    if (url.pathname === '/_penro/replace') {
      if (session.frozen) {
        sendJson(res, 409, { error: 'Penro Loop is frozen for this session. Run unfreeze before replacing context.' });
        return;
      }
      try {
        const parsed = parsePenroContextArgs({ action: 'replace', changes: body.changes });
        if (parsed.action !== 'replace') throw Error('Expected replace changes');
        const callId = typeof selector.callId === 'string' && selector.callId ? selector.callId : undefined;
        if (callId) {
          const meta = toolCallMeta.get(callId);
          if (meta && meta.peerCount > 1) {
            sendJson(res, 400, {
              error:
                'Run replace alone: context unchanged. Wait for sibling tools in this turn to finish, then call penro_context replace by itself.',
            });
            return;
          }
          if (Object.hasOwn(session.receipts, callId)) {
            sendJson(res, 409, { error: 'Replacement for this callId has already been applied.' });
            return;
          }
        }
        const result = session.core.replace(parsed.changes as Replacement[]);
        if (callId) session.receipts[callId] = result.receipt;
        // Include the already-generated assistant turn at index committedRecordIds.length.
        session.editWatermark = session.committedRecordIds.length + 1;
        session.pendingTurnKey = undefined;
        session.pendingRetryNotice = undefined;
        session.noticeKind = '';
        persistSession(session);
        sendJson(res, 200, { ok: true, receipt: result.receipt, commit: result.commit });
      } catch (error) {
        sendJson(res, 400, { error: (error as Error).message });
      }
      return;
    }
    sendJson(res, 404, { error: 'Unknown control route' });
  }

  // @signpost anthropic-proxy-commit-boundary
  // Commit records and usage to PenroLoop strictly after upstream accepts and finishes a non-error
  // response, keeping archive files byte-for-byte untouched on HTTP errors or early SSE failures.
  function commitAcceptedTurn(
    streamKey: string,
    model: string | undefined,
    translation: AnthropicTranslation,
    observed: ObservedResponse,
  ): void {
    if (observed.errored || !observed.completed) return;
    const session = loadOrCreateSession(streamKey, true)!;
    const recordIds = prefixIds(translation);
    if (!isPrefixMatch(session.committedRecordIds, recordIds)) return;
    if (model) session.core.updateModel({ model, cost: options.cost, usableWindow: options.usableWindow });
    session.core.sync(translation.records);
    session.committedRecordIds = recordIds;
    if (translation.lastUserHash) session.lastUserHash = translation.lastUserHash;
    session.pendingTurnKey = undefined;
    session.pendingRetryNotice = undefined;
    if (observed.usage) session.core.recordUsage(observed.usage);
    const peerCount = observed.toolCalls.length;
    for (const call of observed.toolCalls) {
      recordToolCallMeta(call.id, streamKey, peerCount);
    }
    latestStreamKey = streamKey;
    persistSession(session);
  }

  async function handleProxy(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const method = req.method ?? 'GET';
    let rawBody: Buffer | undefined;
    if (method !== 'GET' && method !== 'HEAD') {
      try {
        rawBody = await readBody(req, MAX_REQUEST_BYTES);
      } catch (error) {
        sendJson(res, (error as { statusCode?: number }).statusCode === 413 ? 413 : 400, {
          error: (error as Error).message,
        });
        return;
      }
    }

    let outgoingBody: Buffer | undefined = rawBody;
    let modifiedBody = false;
    let pendingCommit: { streamKey: string; model?: string; translation: AnthropicTranslation } | undefined;

    if (
      method === 'POST' &&
      rawBody &&
      rawBody.length > 0 &&
      !isExcludedHostRequest(req.headers) &&
      (url.pathname === '/v1/messages' || url.pathname === '/v1/messages/count_tokens')
    ) {
      let parsed: AnthropicRequest | undefined;
      try {
        const json = JSON.parse(rawBody.toString('utf8')) as AnthropicRequest;
        if (json && typeof json === 'object') parsed = json;
      } catch {
        parsed = undefined;
      }
      if (parsed && isMainPenroContinuation(url.pathname, parsed)) {
        const claudeSessionId = headerValue(req.headers, 'x-claude-code-session-id');
        const streamKey = deriveStreamKey(parsed, claudeSessionId);
        const isMessages = url.pathname === '/v1/messages';
        // Never mutate live model/policy settings before the turn is verified continuous and accepted.
        const existing = loadOrCreateSession(streamKey, false);
        const activeMain = isMainPenroRequest(url.pathname, parsed) || existing !== undefined;
        if (activeMain) {
          const receipts = mergedReceipts(existing);
          const translation = toPenroMessages(parsed.messages, receipts);
          const recordIds = prefixIds(translation);
          const continuous = existing ? isPrefixMatch(existing.committedRecordIds, recordIds) : true;
          if (existing && continuous) {
            let transientNotice: string | undefined;
            if (isMessages && !existing.frozen) {
              const turnKey = `${recordIds.length}:${translation.lastUserHash ?? ''}`;
              if (existing.pendingTurnKey === turnKey) {
                transientNotice = existing.pendingRetryNotice ?? undefined;
              } else {
                const isNewTurn =
                  translation.hasNewUserTurn &&
                  Boolean(translation.lastUserHash) &&
                  translation.lastUserHash !== existing.lastUserHash;
                const generated = existing.core.buildTransientNotice(isNewTurn);
                existing.pendingTurnKey = turnKey;
                existing.pendingRetryNotice = generated ?? null;
                transientNotice = generated;
              }
            }
            const projected = projectAnthropicRequest(parsed, existing.core, {
              readOnly: true,
              frozen: existing.frozen,
              transientNotice,
              translation,
              receipts,
              editWatermark: existing.editWatermark,
            });
            if (projected.projected) {
              outgoingBody = Buffer.from(JSON.stringify(projected.body));
              modifiedBody = true;
              if (isMessages) {
                existing.noticeKind = transientNotice ? classifyNoticeKind(transientNotice) : '';
              }
            }
          }
          if (isMessages && continuous) {
            pendingCommit = { streamKey, model: parsed.model, translation };
          }
        }
      }
    }

    const abort = new AbortController();
    let clientClosed = false;
    let writeErrored = false;
    res.once('error', () => {
      writeErrored = true;
      clientClosed = true;
      abort.abort();
    });
    res.once('close', () => {
      if (!res.writableFinished) {
        clientClosed = true;
        abort.abort();
      }
    });

    const targetUrl = joinUpstreamPath(upstreamBase, url.pathname, url.search);
    let upstream: Response;
    try {
      upstream = await fetchImpl(targetUrl, {
        method,
        headers: copyRequestHeaders(req, modifiedBody, basicAuth),
        body: outgoingBody ? new Uint8Array(outgoingBody) : undefined,
        signal: abort.signal,
        redirect: 'manual',
      });
    } catch (error) {
      if (!res.headersSent) {
        sendJson(res, 502, { type: 'error', error: { type: 'proxy_error', message: (error as Error).message } });
      }
      return;
    }

    const contentType = upstream.headers.get('content-type')?.toLowerCase() ?? '';
    const isSse = upstream.status === 200 && contentType.includes('text/event-stream');
    if (isSse && upstream.body) {
      res.writeHead(upstream.status, copyResponseHeaders(upstream.headers, true));
      const tap = new AnthropicSseTap();
      const readable = Readable.fromWeb(upstream.body as unknown as WebReadableStream);
      try {
        for await (const chunk of readable) {
          if (clientClosed || writeErrored || res.destroyed || abort.signal.aborted) break;
          const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
          tap.push(buf);
          if (!res.write(buf) && !res.destroyed && !clientClosed && !writeErrored) {
            await new Promise<void>((done) => {
              const stop = () => {
                res.off('drain', stop);
                res.off('close', stop);
                res.off('error', stop);
                done();
              };
              res.once('drain', stop);
              res.once('close', stop);
              res.once('error', stop);
            });
          }
        }
      } catch {
        res.destroy();
        return;
      }
      if (clientClosed || writeErrored || res.destroyed || abort.signal.aborted) {
        if (!res.destroyed) res.destroy();
        return;
      }
      const observed = tap.finish();
      const delivered = await trackCommit(
        finishResponse(res).then((ok) => {
          if (ok && !clientClosed && !writeErrored && pendingCommit) {
            try {
              commitAcceptedTurn(pendingCommit.streamKey, pendingCommit.model, pendingCommit.translation, observed);
            } catch {
              // Local accounting failure must never corrupt an already-delivered upstream stream.
            }
          }
        }),
      );
      void delivered;
      return;
    }

    const responseBytes = Buffer.from(await upstream.arrayBuffer());
    const headers = copyResponseHeaders(upstream.headers, false);
    headers['content-length'] = String(responseBytes.length);
    res.writeHead(upstream.status, headers);
    await trackCommit(
      finishResponse(res, responseBytes).then((ok) => {
        if (
          ok &&
          !clientClosed &&
          !writeErrored &&
          upstream.status === 200 &&
          pendingCommit &&
          contentType.includes('application/json')
        ) {
          try {
            const observed = observeAnthropicJson(JSON.parse(responseBytes.toString('utf8')));
            commitAcceptedTurn(pendingCommit.streamKey, pendingCommit.model, pendingCommit.translation, observed);
          } catch {
            // Ignore malformed upstream JSON or local accounting failures after response delivery.
          }
        }
      }),
    );
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${LOOPBACK_HOST}:${boundPort ?? requestedPort}`);
    const isControl = url.pathname === '/_penro' || url.pathname.startsWith('/_penro/');
    const handler = isControl ? handleControl(req, res, url) : handleProxy(req, res, url);
    void handler.catch((error) => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: (error as Error).message });
      }
    });
  });

  return {
    server,
    token,
    upstreamHash,
    async start() {
      await new Promise<void>((resolveStart, rejectStart) => {
        server.once('error', rejectStart);
        server.listen(requestedPort, LOOPBACK_HOST, () => {
          server.off('error', rejectStart);
          resolveStart();
        });
      });
      const address = server.address();
      if (!address || typeof address === 'string') throw Error('Failed to bind loopback proxy port');
      boundPort = address.port;
      const url = `http://${LOOPBACK_HOST}:${boundPort}`;
      if (
        upstreamBase.protocol === 'http:' &&
        upstreamBase.hostname === LOOPBACK_HOST &&
        Number(upstreamBase.port || 80) === boundPort
      ) {
        await new Promise<void>((r) => server.close(() => r()));
        throw Error('The upstream URL cannot point to this proxy');
      }
      if (options.runtimeFile) {
        writeRuntimeFile(options.runtimeFile, { url, token, pid: process.pid, upstreamHash });
      }
      return { url, port: boundPort, token };
    },
    async close() {
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
    getSession(streamKey: string) {
      return sessions.get(streamKey)?.core;
    },
  };
}
