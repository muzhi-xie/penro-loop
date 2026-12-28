import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { qualifyModelId } from '../src/policy-types.ts';
import type { Preset } from '../src/presets.ts';
import { PenroLoop, sessionDirectory, type Message } from '../src/spi.ts';
import { blocks, canonical, isPenroTool, projection, type Host, type MessageBatch } from './omp-messages.ts';
import { PiSession } from './pi-session.ts';
import type { PiOptions } from './pi.ts';

// Match OMP's reserve and ceiling when its native compaction threshold is disabled.
export function modelSettings(ctx: Host, options: PiOptions, threshold?: number) {
  const { id, provider, cost, contextWindow: window = 128000 } = ctx.model ?? {};
  const floor = Math.max(1, Math.floor(window * 0.15));
  const reserve = 16384 >= window - floor ? floor : Math.max(16384, floor);
  const usable = options.reserveTokens === undefined ? threshold ?? Math.min(690000, window - reserve)
    : window - Math.max(0, options.reserveTokens);
  return { model: qualifyModelId(provider, id) ?? options.model, cost: cost ?? options.cost,
    usableWindow: options.usableWindow ?? Math.max(1, usable) };
}

// A single checkpoint, not a branch index. Only the last uninterrupted prefix is resumable.
type Head = {
  run: string; owner: string; count: number; digest?: string; commit?: string;
  // A fresh map authorizes future calls, never a retry of a call that predates it.
  idsFrom: number | null; preset: Preset;
};
function checkpoint(home: string): Head | undefined {
  const file = join(home, 'current');
  if (!existsSync(file)) return;
  const value = JSON.parse(readFileSync(file, 'utf8'));
  if (typeof value?.run === 'string' && /^[a-f0-9-]{36}$/.test(value.run) && Number.isSafeInteger(value.count) && value.count >= 0 &&
      existsSync(join(home, value.run, 'history.jsonl'))) return value;
}
function writeHead(home: string, head: Head) {
  const tmp = join(home, randomUUID());
  writeFileSync(tmp, JSON.stringify(head), { flag: 'wx', mode: 0o600 });
  renameSync(tmp, join(home, 'current'));
}
function digest(records: Message[], count = records.length) {
  const hash = createHash('sha256');
  for (let i = 0; i < count; i++) hash.update(JSON.stringify(records[i]));
  return hash.digest('hex');
}
function batch(sdk: Host, ctx: Host, core: PenroLoop, callId?: string) {
  const data = canonical(sdk, ctx, core.receipts, callId);
  const saved = ctx.sessionManager.getModelBranchView().findLast((e: Host) => e.type === 'compaction' || e.type === 'reset_boundary');
  if (saved?.type === 'compaction') {
    const id = saved.id + ':0', replacement = core.replacementFor(id);
    if (replacement) data.records.unshift({ id, role: 'compactionSummary', content: saved.summary, replacement });
  }
  return data;
}

type Retry = { id: string; key: string; count: number; digest: string };
export type LinearSession = {
  session: string; file?: string; root: string; home: string; head: Head;
  core: PiSession; records: Message[]; render: (messages: Host[]) => Host[];
  length: number; tail?: Host; revision: number; model?: Host; openedAt: number;
  checkBudget: boolean; retry?: Retry;
};

export function saveSession(state: LinearSession, idsKnown = false) {
  const { head, core } = state;
  const idsFrom = idsKnown ? head.idsFrom ?? state.retry?.count ?? head.count : head.idsFrom;
  if (head.idsFrom === idsFrom && head.preset === core.preset) return;
  const next = { ...head, idsFrom, preset: core.preset };
  if (state.file) writeHead(state.home, next);
  state.head = next;
}

function seed(sdk: Host, ctx: Host, options: PiOptions, root: string, event: Host, previous: LinearSession | undefined,
  child: { session: string; directory: string; workspace: string }) {
  const header = ctx.sessionManager.getHeader(), parent = header?.parentSession;
  if (event.reason !== 'fork' && event.type !== 'session_branch' &&
      !(event.type === 'session_start' && header?.forkTrigger === 'fork')) return;
  let source: PenroLoop, head: Head | undefined;
  const live = previous && previous.root === root && previous.file && event.previousSessionFile === previous.file &&
    (parent === previous.session || parent === previous.file) ? previous : undefined;
  if (live) source = live.core;
  else {
    if (!parent || parent === child.session || /[\\/]/.test(parent) || header.forkTrigger !== 'fork') return;
    const home = sessionDirectory(root, 'omp-' + parent, options.storageRoot);
    head = checkpoint(home);
    if (!head) return;
    source = new PenroLoop({ session: parent, directory: join(home, head.run), workspace: ctx.cwd });
    if (head.commit !== source.history().at(-1)) return;
  }
  const { records } = batch(sdk, ctx, source), end = records.at(-1);
  if (!end || end.calls?.length || end.replacement) return;
  const count = live ? live.records.length : head!.count;
  if (records.length > count || (!live && records.length !== count)) return;
  if (digest(records) !== (live ? digest(live.records, records.length) : head!.digest)) return;
  // Pi's public fork handles a complete prefix. Never reconstruct a filtered or divergent child.
  if (records.length < count) {
    if (records.some(m => m.replacement)) return;
    source.fork({ ...child, point: { through: end.id } });
  } else source.fork({ ...child, point: {} });
}

export function stale(state: LinearSession, sm: Host) {
  return state.revision !== sm.bodyRevision || (state.length > 0 && sm.getModelBranchView()[state.length - 1] !== state.tail);
}

// OMP /retry strips the failed result and any trailing eval snapshots, not other deliveries.
function failedCall({ records, originals }: MessageBatch): Retry | undefined {
  let count = records.length - 1;
  while (count >= 0) {
    const tail = originals.get(records[count].id);
    if (tail?.role !== 'custom' || tail.customType !== 'eval-state-context' || tail.attribution === 'user') break;
    count--;
  }
  const failed = records[count], assistant = records[count - 1];
  if (!failed?.isError || !failed.resultFor || assistant?.calls?.length !== 1 ||
      assistant.calls[0] !== failed.resultFor) return;
  const message = originals.get(assistant.id);
  const call = message && blocks(message).find(b => b.type === 'toolCall' && isPenroTool(b.name));
  if (!call) return;
  // OMP shares mutable tool blocks with extensions. Fingerprint before any retry hooks run.
  return { id: call.id, key: failed.resultFor, count, digest: digest(records, count) };
}

function matchesRetry(state: LinearSession, sm: Host, data: MessageBatch) {
  const { retry } = state;
  return retry && state.revision === sm.bodyRevision && !Object.hasOwn(state.core.receipts, retry.key) &&
    data.callId === retry.key && data.records.length === retry.count && digest(data.records) === retry.digest;
}

function publish(state: Pick<LinearSession, 'core' | 'home' | 'file'>, ctx: Host, data: MessageBatch,
  { run, owner, idsFrom }: Pick<Head, 'run' | 'owner' | 'idsFrom'>, saved?: Head) {
  const { core, home } = state, { records, originals } = data;
  const branch = ctx.sessionManager.getModelBranchView();
  const nodes = core.sync(records);
  // Native summary payloads are replayed by OMP. Keep the linked node for archive recovery only.
  const render = projection(originals, nodes[0]?.hostKey ? nodes.slice(1) : nodes, id => core.sources(id));
  const preset = core.preset;
  const head = saved?.count === records.length && saved.idsFrom === idsFrom && saved.preset === preset ? saved :
    { run, owner, idsFrom, preset, count: records.length, digest: state.file && digest(records), commit: core.history().at(-1) };
  if (state.file && saved !== head) writeHead(home, head);
  return { head, retry: failedCall(data), render, records, length: branch.length, tail: branch.at(-1),
    revision: ctx.sessionManager.bodyRevision, model: ctx.model };
}

export function start(sdk: Host, ctx: Host, options: PiOptions, root: string, event: Host, previous?: LinearSession): LinearSession {
  const sm = ctx.sessionManager, session = sm.getSessionId(), file = sm.getSessionFile();
  const owner = createHash('sha256').update(JSON.stringify([file, sm.getHeader()?.timestamp])).digest('hex');
  let home = sessionDirectory(root, 'omp-' + session, options.storageRoot);
  let head = file ? checkpoint(home) : undefined;
  if (head && head.owner !== owner) {
    home += '-' + owner;
    head = checkpoint(home);
  }
  const reset = event.type === 'reset' || event.type === 'session_tree' || event.type === 'session_clear' || event.reason === 'new';
  const saved = reset ? undefined : head;
  const run = saved?.run ?? randomUUID();
  const target = { session, directory: join(home, run), workspace: ctx.cwd };
  if (file && !head && !reset) seed(sdk, ctx, options, root, event, previous, target);
  const core = new PiSession({ ...options, ...target, ...modelSettings(ctx, options),
    preset: reset && previous?.head.owner === owner && previous.session === session ? previous.core.preset
      : head?.preset ?? options.preset });
  const data = batch(sdk, ctx, core);
  if (saved && (saved.commit !== core.history().at(-1) || saved.count > data.records.length ||
      digest(data.records, saved.count) !== saved.digest)) return start(sdk, ctx, options, root, { type: 'reset' }, previous);
  const state = { root, session, file, home, core };
  const idsFrom = saved?.idsFrom ?? (data.records.length ? null : 0);
  const current = publish(state, ctx, data, { run, owner, idsFrom }, saved);
  options.onCore?.(core);
  return { ...state, ...current, openedAt: current.length, checkBudget: !!data.records.length && !data.matched };
}

export function sync(sdk: Host, ctx: Host, state: LinearSession, options: PiOptions, compact?: Host) {
  const sm = ctx.sessionManager;
  if (compact) {
    const kept = state.records.findIndex(m => m.id === compact.firstKeptEntryId + ':0');
    const prefixIds = kept > 0 ? state.records.slice(0, kept).map(m => m.id) : [];
    state.core.nativeCompacted(compact.id && compact.summary && prefixIds.length
      ? { key: compact.id + ':0', summary: compact.summary, prefixIds } : undefined);
    if (state.head.idsFrom !== null) state.head.idsFrom = 0;
  } else if (stale(state, sm)) {
    // agent_start can precede tool_call hooks. Only pending may consume the verified retry.
    if (state.retry && matchesRetry(state, sm, batch(sdk, ctx, state.core, state.retry.id))) return state;
    return start(sdk, ctx, options, state.root, { type: 'reset' }, state);
  } else if (state.length === sm.getModelBranchView().length && state.model === ctx.model) return state;
  const data = batch(sdk, ctx, state.core);
  if (!compact && (data.records.length < state.records.length || state.records.some((m, i) => m.id !== data.records[i].id) ||
      state.model !== ctx.model && digest(data.records, state.records.length) !== digest(state.records)))
    return start(sdk, ctx, options, state.root, { type: 'reset' }, state);
  return Object.assign(state, publish(state, ctx, data, state.head));
}

export function pending(sdk: Host, ctx: Host, state: LinearSession, id: string, name: 'penro_find' | 'penro_replace') {
  const branch: Host[] = ctx.sessionManager.getModelBranchView();
  const index = branch.findLastIndex(row => row.type === 'message' && row.message.role === 'assistant');
  const call = index >= 0 && blocks(branch[index].message).find(b => b.type === 'toolCall' && b.id === id);
  if (!call || !isPenroTool(call.name) || call.name === 'penro_context' || call.name !== name)
    throw Error(`Run ${name} as a recorded tool call.`);
  const data = batch(sdk, ctx, state.core, id);
  if (stale(state, ctx.sessionManager)) {
    if (!matchesRetry(state, ctx.sessionManager, data)) throw Error('Stale Penro call. Run penro_find again.');
    state.records.length = data.records.length - 1;
    state.length = index;
    state.tail = branch[index - 1];
    state.openedAt = index + 1;
    state.retry = undefined;
  } else if (index < state.openedAt) throw Error('Stale Penro call. Run penro_find again.');
  if (!data.callId) throw Error(`Run ${name} as a recorded tool call.`);
  state.core.sync(data.records);
  return { key: data.callId, wire: call.arguments, message: branch[index].message };
}
