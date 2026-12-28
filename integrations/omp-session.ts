import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { qualifyModelId } from '../src/policy-types.ts';
import { PenroLoop, sessionDirectory, type Message } from '../src/spi.ts';
import { blocks, canonical, isPenroTool, projection, type Host } from './omp-messages.ts';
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
type Head = { run: string; owner: string; count: number; digest: string; commit?: string };
function checkpoint(home: string): Head | undefined {
  const file = join(home, 'current');
  if (!existsSync(file)) return;
  const value = JSON.parse(readFileSync(file, 'utf8'));
  if (typeof value?.run === 'string' && /^[a-f0-9-]{36}$/.test(value.run) && Number.isSafeInteger(value.count) && value.count >= 0 &&
      existsSync(join(home, value.run, 'history.jsonl'))) return value;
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

export type LinearSession = {
  session: string; file?: string; root: string; home: string; owner: string; run: string;
  core: PiSession; records: Message[]; render: (messages: Host[]) => Host[];
  length: number; tail?: Host; revision: number; model?: Host; openedAt: number;
  checkBudget: boolean; needFind: boolean;
};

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

// OMP /retry removes a failed result and re-executes its assistant without a new model turn.
function aligned(sdk: Host, ctx: Host, state: LinearSession) {
  const sm = ctx.sessionManager;
  if (!stale(state, sm)) return true;
  const failed = state.records.at(-1);
  if (state.revision !== sm.bodyRevision || !failed?.isError || !failed.resultFor ||
      state.records.at(-2)?.calls?.length !== 1 || Object.hasOwn(state.core.receipts, failed.resultFor)) return false;
  const branch: Host[] = sm.getModelBranchView();
  const index = branch.findLastIndex(row => row.type === 'message');
  const message = branch[index]?.message;
  if (message?.role !== 'assistant') return false;
  const call = blocks(message).find(b => b.type === 'toolCall' && isPenroTool(b.name));
  if (!call) return false;
  const { records, callId } = batch(sdk, ctx, state.core, call.id);
  if (callId !== failed.resultFor || records.length !== state.records.length - 1 ||
      digest(records) !== digest(state.records, records.length)) return false;
  // The entire prefix, including the recorded call, matched. Reopen only that last exchange.
  state.records.length -= 2;
  state.length = state.openedAt = index;
  state.tail = branch[index - 1];
  return true;
}

function publish(state: Pick<LinearSession, 'core' | 'home' | 'run' | 'owner' | 'file'>,
  ctx: Host, data: ReturnType<typeof batch>, saved?: Head) {
  const { core, home, run, owner } = state, { records, originals } = data;
  const branch = ctx.sessionManager.getModelBranchView();
  const nodes = core.sync(records);
  // Native summary payloads are replayed by OMP. Keep the linked node for archive recovery only.
  const render = projection(originals, nodes[0]?.hostKey ? nodes.slice(1) : nodes, id => core.sources(id));
  if (state.file && (!saved || saved.count !== records.length)) {
    const head: Head = { run, owner, count: records.length, digest: digest(records), commit: core.history().at(-1) };
    const tmp = join(home, randomUUID());
    writeFileSync(tmp, JSON.stringify(head), { flag: 'wx', mode: 0o600 });
    renameSync(tmp, join(home, 'current'));
  }
  return { render, records, length: branch.length, tail: branch.at(-1), revision: ctx.sessionManager.bodyRevision, model: ctx.model };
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
    preset: reset && previous && previous.session === session ? previous.core.preset : options.preset });
  const data = batch(sdk, ctx, core);
  if (saved && (saved.commit !== core.history().at(-1) || saved.count > data.records.length ||
      digest(data.records, saved.count) !== saved.digest)) return start(sdk, ctx, options, root, { type: 'reset' }, previous);
  const state = { root, session, file, home, owner, run, core };
  const current = publish(state, ctx, data, saved);
  options.onCore?.(core);
  return { ...state, ...current, openedAt: current.length, checkBudget: !!data.records.length && !data.matched,
    needFind: !!data.records.length && !saved };
}

export function sync(sdk: Host, ctx: Host, state: LinearSession, options: PiOptions, compact?: Host) {
  const sm = ctx.sessionManager;
  if (compact) {
    const kept = state.records.findIndex(m => m.id === compact.firstKeptEntryId + ':0');
    const prefixIds = kept > 0 ? state.records.slice(0, kept).map(m => m.id) : [];
    state.core.nativeCompacted(compact.id && compact.summary && prefixIds.length
      ? { key: compact.id + ':0', summary: compact.summary, prefixIds } : undefined);
  } else if (!aligned(sdk, ctx, state)) return start(sdk, ctx, options, state.root, { type: 'reset' }, state);
  else if (state.length === sm.getModelBranchView().length && state.model === ctx.model) return state;
  const data = batch(sdk, ctx, state.core);
  if (!compact && (data.records.length < state.records.length || state.records.some((m, i) => m.id !== data.records[i].id) ||
      state.model !== ctx.model && digest(data.records, state.records.length) !== digest(state.records)))
    return start(sdk, ctx, options, state.root, { type: 'reset' }, state);
  return Object.assign(state, publish(state, ctx, data));
}

export function pending(sdk: Host, ctx: Host, state: LinearSession, id: string, name: 'penro_find' | 'penro_replace') {
  const branch: Host[] = ctx.sessionManager.getModelBranchView();
  const index = branch.findLastIndex(row => row.type === 'message' && row.message.role === 'assistant');
  const call = index >= 0 && blocks(branch[index].message).find(b => b.type === 'toolCall' && b.id === id);
  if (!call || !isPenroTool(call.name) || call.name === 'penro_context' || call.name !== name)
    throw Error(`Run ${name} as a recorded tool call.`);
  if (!aligned(sdk, ctx, state) || index < state.openedAt) throw Error('Stale Penro call. Run penro_find again.');
  const data = batch(sdk, ctx, state.core, id);
  if (!data.callId) throw Error(`Run ${name} as a recorded tool call.`);
  state.core.sync(data.records);
  return { key: data.callId, wire: call.arguments, message: branch[index].message };
}
