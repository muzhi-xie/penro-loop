import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PenroLoop } from '../src/spi.ts';
import type { Host } from './omp-messages.ts';
import {
  applyOpenAIResponsesNotice, extractTailAnchor, sanitizeInstructionsNotice, type PendingInstructionsNotice,
} from './pi-openai-responses.ts';

const range = String.raw`(?:-\d+|L?\d+(?:(?:-|\.\.)(?:L?\d+)?|\+L?\d+)?)`;
// Only a comma list makes 20:40 a range rather than two separate suffixes.
const chunk = `(?:raw:)?(?:${range}|\\d+:\\d+)(?::raw)?`;
const selector = new RegExp(`:(?:raw|(?:raw:)?${range}(?::raw)?|${chunk}(?:,:?${chunk})+)$`, 'i');
const uri = /^[a-z][\w+.-]*:\/\//i;

function readPath(details?: Host): string | undefined {
  const source = details?.meta?.source;
  const path = details?.resolvedPath ?? (source?.type === 'path' && source.value);
  return typeof path === 'string' ? path : undefined;
}

function localPath(name: string) {
  if (/^file:\/\//i.test(name)) {
    try { return fileURLToPath(name); } catch { return name; }
  }
  return name.startsWith('~/') ? join(homedir(), name.slice(2)) : name;
}

export function ompOutputPath(event: Host, root?: string): string | undefined {
  const path = event.input?.path;
  if (event.toolName !== 'read') return path;
  const links = event.details?.displayReadTargetLinks;
  if (!Array.isArray(links)) return readPath(event.details) ??
    (typeof path === 'string' ? localPath(path.replace(selector, '')) : undefined);
  // A list is one indivisible result. Protect it if any successful part read our archive.
  if (!root) return links.find(link => typeof link === 'string');
  const prefix = resolve(root) + sep;
  let physical: string | undefined;
  for (const link of links) {
    if (typeof link !== 'string') continue;
    const local = localPath(link);
    if (uri.test(local)) continue;
    const target = resolve(event.details.cwd ?? '.', local);
    if (target.startsWith(prefix)) return target;
    if (!existsSync(target)) continue;
    physical ??= realpathSync(root) + sep;
    if (realpathSync(target).startsWith(physical)) return target;
  }
}

// Replay telemetry must resolve literal names from recorded results, not today's filesystem.
export function ompArguments<T extends object>(tool: string, args: T, details?: Host) {
  if ((tool !== 'read' && tool !== 'grep') || !args || typeof args !== 'object' || !('path' in args)) return args;
  const raw = args.path, grep = tool === 'grep';
  const withPath = (path: string) => path === raw ? args : { ...args, path };
  const links = !grep && details?.displayReadTargetLinks;
  if (Array.isArray(links)) return withPath(links.filter(link => typeof link === 'string').join(';'));
  // scopePath records surviving grep targets even when no file matched.
  const scope = grep && details?.scopePath;
  const resolved = grep ? details?.searchPath : readPath(details);
  if (typeof scope === 'string') {
    if (!scope.includes(', ') && typeof resolved === 'string') return withPath(resolved);
    return withPath(scope.split(', ').map(localPath).map(name =>
      details?.cwd && !uri.test(name) ? resolve(details.cwd, name) : name).join(';'));
  }
  if (typeof raw !== 'string') return args;
  if (!grep && resolved) {
    const bare = raw.replace(selector, '');
    if (!details?.suffixResolution && !/[/\\]/.test(bare)) {
      const file = resolved.replaceAll('\\', '/').split('/').at(-1);
      if (file === raw || file === bare) return withPath(file);
    }
    return withPath(resolved);
  }
  const files = grep && Array.isArray(details?.files) && (raw.includes(';') || raw.startsWith('!'))
    ? new Set(details.files) : undefined;
  const missing = grep && Array.isArray(details?.missingPaths) ? new Set(details.missingPaths) : undefined;
  const literal = (name: string) => files?.has(name) || name === resolved ||
    (typeof resolved === 'string' && resolved.replaceAll('\\', '/').endsWith('/' + name.replaceAll('\\', '/')));
  if (literal(raw)) return args;
  return withPath(raw.split(';').map(part => {
    const name = part.trim(), bare = name.replace(selector, '');
    if (missing?.has(name) || missing?.has(bare)) return '';
    if (literal(name)) return localPath(name);
    if (grep && name.startsWith('!') && !literal(bare)) return '';
    return uri.test(name) && !/^file:\/\//i.test(name) ? name : localPath(bare);
  }).filter(Boolean).join(';'));
}

// OMP 19.8.16 session-persistence.ts drops duplicate Responses signatures on disk, not in memory.
function persistedContent({ content, providerPayload: payload }: Host) {
  if (payload?.type !== 'openaiResponsesHistory' || !Array.isArray(payload.items) || !Array.isArray(content) ||
      !content.some(b => b.type === 'thinking' && b.thinkingSignature)) return content;
  const encrypted = new Set<string>(), ids = new Set<string>();
  for (const item of payload.items) {
    if (item?.type !== 'reasoning') continue;
    if (typeof item.encrypted_content === 'string' && item.encrypted_content) encrypted.add(item.encrypted_content);
    if (typeof item.id === 'string' && item.id) ids.add(item.id);
  }
  let persisted: Host[] | undefined;
  for (let i = 0; i < content.length; i++) {
    const block = content[i];
    if (block.type !== 'thinking' || typeof block.thinkingSignature !== 'string') continue;
    let item;
    try { item = JSON.parse(block.thinkingSignature); } catch { continue; }
    if (item?.type !== 'reasoning') continue;
    const covered = typeof item.encrypted_content === 'string' && item.encrypted_content
      ? encrypted.has(item.encrypted_content) : ids.has(item.id);
    if (covered) (persisted ??= content.slice())[i] = { ...block, thinkingSignature: undefined };
  }
  return persisted ?? content;
}

export function journalMessage(id: string, m: Host) {
  if (m.role === 'assistant') return JSON.stringify([id, m.role, persistedContent(m), m.excludeFromContext]);
  const details = m.details;
  if (m.role !== 'toolResult' || !details) return JSON.stringify([id, m]);
  const artifact = details.meta?.truncation?.artifactId;
  const spilled = typeof details.serverName === 'string' && typeof details.mcpToolName === 'string' &&
    typeof artifact === 'string' && artifact.length > 0;
  const jobs = m.toolName === 'wait' && Array.isArray(details.jobs) ? details.jobs : undefined;
  return JSON.stringify([id, m], function (key, value) {
    if (key === 'jsonlEvents' || key === 'structuredContent' && this === details && spilled) return undefined;
    if (this === jobs && value?.type === 'bash' && Object.hasOwn(value, 'widget')) return { ...value, widget: undefined };
    return value;
  });
}

export function replacesPrefix(payload?: Host): boolean {
  return payload?.type === 'openaiResponsesHistory' && !payload.dt;
}

function text(item: Host): string | undefined {
  if (typeof item.content === 'string') return item.content;
  if (Array.isArray(item.content)) return item.content.findLast((part: Host) => typeof part?.text === 'string')?.text;
}

export function sideReminder(boundary: Host) {
  return boundary.role === 'developer' ? text(boundary) : undefined;
}

function pauseText(item: Host): string | undefined {
  if (typeof item.content === 'string') return item.content.trim();
  if (!Array.isArray(item.content)) return;
  const parts: string[] = [];
  for (const part of item.content) {
    const value = typeof part?.text === 'string' && part.text.trim();
    if (value) parts.push(value);
  }
  return parts.join('\n');
}

type Instructions = PendingInstructionsNotice & { pause?: { text?: string; responseId?: string }; turn?: string };

function pinnedKey(sm: Host) {
  const header = sm.getHeader();
  return header?.providerPromptCacheKey ?? header?.taskPromptCacheKey;
}

export function pendingNotice(sdk: Host, ctx: Host, core: PenroLoop, messages: Host[], notice: string, requests: number) {
  const { provider = '', id, api } = ctx.model;
  const tail = messages.at(-1);
  if (!tail) return;
  const pause = tail.role === 'assistant' && tail.stopDetails?.type === 'pause_turn'
    ? { text: pauseText(tail), responseId: typeof tail.responseId === 'string' ? tail.responseId : undefined } : undefined;
  const converted = !pause && (tail.role === 'custom' || tail.steering || tail.richText || tail.role === 'fileMention')
    ? sdk.convertToLlm(sdk.wrapSteeringForModel([tail]), ctx.model) : messages;
  const anchor = pause ? undefined : extractTailAnchor(converted);
  if (!anchor && !pause?.text && !pause?.responseId?.trim()) return;
  const sm = ctx.sessionManager;
  return {
    core, provider, modelId: id, api, sessionId: pinnedKey(sm) ?? sm.getSessionId(),
    rawText: notice, instructionsText: sanitizeInstructionsNotice(notice), requestsAtCreate: requests,
    tailAnchor: anchor, pause, injected: false,
  } satisfies Instructions;
}

// OMP inserts these controls after context projection. Normalize only for comparison, never on the wire.
const reminder = /^<system-reminder>\nToday: \d{4}-\d\d-\d\d; current working directory: '[^\n]*'\. Do not repeat this information in your reply\.\n<\/system-reminder>(?:\n\n|$)/;
function comparisonInput(input: Host[], pending: Instructions) {
  let end = input.length;
  while (end && input[end - 1]?.type === 'configuration_update') end--;
  let last = input[end - 1];
  const control = last && sideReminder(last);
  if (control && last && (!Array.isArray(last.content) || last.content.length === 1) && control.replace(reminder, '') === '') {
    end--;
    last = input[end - 1];
    input = input.slice(0, end);
  } else if (pending.pause && end !== input.length) {
    return input.slice(0, end);
  }
  if (last?.role !== 'user') return input;
  const anchor = pending.tailAnchor;
  const media = anchor?.kind === 'user_image_only' || (anchor?.kind === 'user_text' && anchor.hasNonText);
  const normalize = (value: string, i: number) => {
    const part = i === 0 ? value.replace(reminder, '') : value;
    return media && part === '[image omitted: the active model does not support image input]' ? 'Image reading is disabled.' : part;
  };
  const content = last.content;
  if (typeof content === 'string') {
    const value = normalize(content, 0);
    return value === content ? input : [{ ...last, content: value }];
  }
  if (!Array.isArray(content) || (!media && !reminder.test(content[0]?.text))) return input;
  return [{ ...last, content: content.map((p, i) => typeof p?.text === 'string' ? { ...p, text: normalize(p.text, i) } : p) }];
}

export function applyNotice(payload: Host, ctx: Host, pending: Instructions, core: PenroLoop, side: Set<string>) {
  if (Array.isArray(payload) || !Array.isArray(payload?.input) || pending.injected || !ctx.model) return;
  if (side.size && payload.input.some((item: Host) => item?.role === 'developer' && side.has(text(item) ?? ''))) return;
  const { session_id: session, turn_id: id } = payload.client_metadata ?? {};
  if (typeof session === 'string' && session.includes(':side:')) return;
  const codex = pending.api === 'openai-codex-responses' && typeof session === 'string' && session && typeof id === 'string' && id;
  const turn = codex ? JSON.stringify([session, id]) : payload.instructions ?? '';
  if (pending.turn !== undefined && pending.turn !== turn) return;
  const sm = ctx.sessionManager;
  const pinned = pinnedKey(sm), key = pinned ?? sm.getSessionId();
  if (key !== pending.sessionId) return;
  if (typeof payload.instructions === 'string' && payload.instructions.includes(pending.instructionsText)) return;
  let input = comparisonInput(payload.input, pending);
  let tailAnchor = pending.tailAnchor;
  if (pending.pause) {
    const last = input.at(-1);
    if (payload.input.length && last?.role !== 'assistant') return;
    const expected = last ? pending.pause.text : pending.pause.responseId;
    const actual = last ? pauseText(last) : payload.previous_response_id;
    if (!expected || actual !== expected) return;
    // Project only the verified pause evidence into the shared text matcher, never onto the wire.
    tailAnchor = extractTailAnchor([{ role: 'user', content: expected }]);
    input = [{ role: 'user', content: last?.content ?? actual }];
  }
  // /clear rotates the transport session, not the journal UUID. Only Codex identifies it independently.
  const wire = !pinned && codex ? session : key;
  const candidate = wire === key && !pending.pause ? pending : { ...pending, sessionId: wire, tailAnchor };
  const result = applyOpenAIResponsesNotice(input === payload.input ? payload : { ...payload, input }, ctx, candidate, core, wire);
  if (!result.payload) return;
  // Until the reply, retries can rebuild the payload from scratch on either transport.
  pending.turn = turn;
  result.payload.input = payload.input;
  return result.payload;
}

function scoped(sdk: Host, ctx: Host): Host {
  // Concurrent agents can share a cwd but not their settings. Bind to the live session.
  if (sdk?.AgentRegistry) {
    const session = ctx.agent?.id && sdk.AgentRegistry.global?.()?.get?.(ctx.agent.id)?.session;
    if (ctx.sessionManager && session?.settings && session.sessionManager === ctx.sessionManager) return session.settings;
  } else if (ctx.cwd && typeof sdk?.findScopedSettings === 'function') {
    const settings = sdk.findScopedSettings(ctx.cwd);
    if (settings) return settings;
  }
  throw Error('Unsupported OMP version: cannot resolve the active settings scope.');
}

export async function agentDirectory(sdk: Host, ctx: Host): Promise<string> {
  const dir = scoped(sdk, ctx).getAgentDir?.();
  if (typeof dir !== 'string' || !dir) throw Error('Unsupported OMP version: missing scoped agent directory.');
  return dir;
}

const retained = {
  segments: ['compaction', 'v2RetainedMessageBudget'],
  definition: { id: 'compaction.v2RetainedMessageBudget', type: 'number' },
};
export function retainedBudget(sdk: Host, ctx: Host): number | undefined {
  const settings = scoped(sdk, ctx);
  if (typeof settings.rawValue === 'function') return settings.rawValue(retained);
  if (typeof settings.get === 'function') return settings.get(retained.definition.id);
  throw Error('Unsupported OMP version: missing scoped retained-message budget reader.');
}
