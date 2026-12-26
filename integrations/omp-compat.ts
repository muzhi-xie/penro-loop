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

type Instructions = PendingInstructionsNotice & { paused?: string; responseId?: string; turn?: string };

function pinnedKey(sm: Host) {
  const header = sm.getHeader();
  return header?.providerPromptCacheKey ?? header?.taskPromptCacheKey;
}

export function pendingNotice(sdk: Host, ctx: Host, core: PenroLoop, messages: Host[], notice: string, requests: number) {
  const { provider = '', id, api } = ctx.model;
  const tail = messages.at(-1);
  if (!tail) return;
  const paused = tail.role === 'assistant' && tail.stopDetails?.type === 'pause_turn';
  const converted = tail.role === 'custom' || tail.steering || tail.richText || tail.role === 'fileMention'
    ? sdk.convertToLlm(sdk.wrapSteeringForModel([tail]), ctx.model) : messages;
  const anchor = paused ? undefined : extractTailAnchor(converted);
  const progress = paused ? text(tail) : undefined;
  if (!anchor && !progress) return;
  const sm = ctx.sessionManager;
  return {
    core, provider, modelId: id, api, sessionId: pinnedKey(sm) ?? sm.getSessionId(),
    rawText: notice, instructionsText: sanitizeInstructionsNotice(notice), requestsAtCreate: requests,
    tailAnchor: anchor, paused: progress, responseId: tail.responseId, injected: false,
  } satisfies Instructions;
}

// OMP inserts these controls after context projection. Normalize only for comparison, never on the wire.
const reminder = /^<system-reminder>\nToday: \d{4}-\d\d-\d\d; current working directory: '[^\n]*'\. Do not repeat this information in your reply\.\n<\/system-reminder>(?:\n\n|$)/;
function comparisonInput(input: Host[], pending: Instructions) {
  let last = input.at(-1);
  const control = last && sideReminder(last);
  if (control && last && (!Array.isArray(last.content) || last.content.length === 1) && control.replace(reminder, '') === '') {
    input = input.slice(0, -1);
    last = input.at(-1);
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
  const input = comparisonInput(payload.input, pending);
  if (pending.paused) {
    const last = input.at(-1);
    if (last ? last.role !== 'assistant' || text(last) !== pending.paused
      : !pending.responseId || pending.responseId !== payload.previous_response_id) return;
  }
  // /clear rotates the transport session, not the journal UUID. Only Codex identifies it independently.
  const wire = !pinned && codex ? session : key;
  const candidate = wire === key ? pending : { ...pending, sessionId: wire };
  const result = applyOpenAIResponsesNotice(input === payload.input ? payload : { ...payload, input }, ctx, candidate, core, wire);
  if (!result.payload) return;
  // Until the reply, retries can rebuild the payload from scratch on either transport.
  pending.turn = turn;
  result.payload.input = payload.input;
  return result.payload;
}

let settingsModule: Host | undefined;
function scoped(sdk: Host, ctx: Host) {
  const api = sdk.findScopedSettings ? sdk : settingsModule?.Settings === sdk.Settings ? settingsModule : undefined;
  return api?.findScopedSettings?.(ctx.cwd);
}

export async function agentDirectory(sdk: Host, ctx: Host): Promise<string> {
  if (process.versions.bun && !sdk.findScopedSettings && !settingsModule) {
    // @ts-expect-error OMP supplies this literal builtin through its bundled loader.
    settingsModule = await import('@oh-my-pi/pi-coding-agent/config/settings');
  }
  const settings = scoped(sdk, ctx);
  if (sdk.Settings && !settings) throw Error('Cannot resolve the active OMP settings scope.');
  return settings?.getAgentDir?.() ?? sdk.getAgentDir();
}

const retained = {
  segments: ['compaction', 'v2RetainedMessageBudget'],
  definition: { id: 'compaction.v2RetainedMessageBudget', type: 'number' },
};
export function retainedBudget(sdk: Host, ctx: Host): number | undefined {
  const settings = scoped(sdk, ctx);
  return settings?.rawValue ? settings.rawValue(retained) : settings?.get?.(retained.definition.id);
}
