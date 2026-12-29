import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { qualifyModelId } from '../src/policy-types.ts';
import type { Preset } from '../src/presets.ts';
import { PenroLoop, sessionDirectory, type Message, type Node } from '../src/spi.ts';
import { blocks, canonical, isPenroTool, projection, type Host, type MessageBatch } from './omp-messages.ts';
import { PiSession } from './pi-session.ts';
import type { PiOptions } from './pi.ts';

// OMP 19.8.16 packages/agent/src/compaction/compaction.ts: resolveBudgetReserveTokens and DEFAULT_THRESHOLD_CEILING_TOKENS.
export function modelSettings(ctx: Host, options: PiOptions, threshold?: number) {
  const { id, provider, cost, contextWindow: window = 128000 } = ctx.model ?? {};
  const floor = Math.max(1, Math.floor(window * 0.15));
  const reserve = 16384 >= window - floor ? floor : Math.max(16384, floor);
  const usable = options.reserveTokens === undefined ? threshold ?? Math.min(690000, window - reserve)
    : window - Math.max(0, options.reserveTokens);
  return { model: qualifyModelId(provider, id) ?? options.model, cost: cost ?? options.cost,
    usableWindow: options.usableWindow ?? Math.max(1, usable) };
}

type Head = {
  run: string; owner: string; count: number; digest?: string; commit?: string;
  anchor?: { id: string; count: number; digest: string };
  // A fresh map authorizes future calls, never a retry of a call that predates it.
  idsFrom: number | null; preset: Preset;
};
function checkpoint(home: string, name = 'current'): Head | undefined {
  const file = join(home, name);
  if (!existsSync(file)) return;
  const value = JSON.parse(readFileSync(file, 'utf8'));
  if (typeof value?.run === 'string' && /^[a-f0-9-]{36}$/.test(value.run) && Number.isSafeInteger(value.count) && value.count >= 0 &&
      existsSync(join(home, value.run, 'history.jsonl'))) return value;
}
function writeHead(home: string, head: Head, name = 'current') {
  const tmp = join(home, randomUUID());
  writeFileSync(tmp, JSON.stringify(head), { flag: 'wx', mode: 0o600 });
  renameSync(tmp, join(home, name));
}
function digest(records: Message[], count = records.length) {
  const hash = createHash('sha256');
  for (let i = 0; i < count; i++) hash.update(JSON.stringify(records[i]));
  return hash.digest('hex');
}

// OMP entry IDs select a candidate, not authority. Verify its canonical prefix including the owning call and receipt.
const branchFile = (id: string) => 'branch-' + createHash('sha256').update(id).digest('hex');
function branchAnchor(sm: Host, from = 0) {
  const branch = sm.getModelBranchView();
  for (let i = branch.length - 1; i >= from; i--) {
    const row = branch[i], m = row.message;
    if (row.type === 'reset_boundary') break;
    if (row.type !== 'compaction' && !(m?.role === 'toolResult' && !m.isError &&
        (m.toolName === 'penro_replace' || m.toolName === 'penro_context' && m.details?.status === 'replaced'))) continue;
    return row.id + ':0';
  }
}
function selected(home: string, current: Head, sm: Host, from = 0) {
  const id = branchAnchor(sm, from);
  if (!id || current.anchor?.id === id) return current;
  const other = checkpoint(home, branchFile(id));
  return other?.owner === current.owner && other.anchor?.id === id ? other : current;
}

function verified(core: PenroLoop, head: Head, records: Message[]) {
  const history = core.history();
  if (head.commit === history.at(-1) && head.count <= records.length && digest(records, head.count) === head.digest)
    return 'resume';
  const a = head.anchor;
  if (a && head.commit && history.includes(head.commit) && records[a.count - 1]?.id === a.id &&
      !records[a.count - 1].replacement && digest(records, a.count) === a.digest) return 'prefix';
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
export type OmpSession = {
  session: string; file?: string; root: string; home: string; head: Head;
  core: PiSession; records: Message[]; render: (messages: Host[]) => Host[];
  length: number; tail?: Host; revision: number; model?: Host; openedAt: number;
  checkBudget: boolean; retry?: Retry;
};

export function saveSession(state: OmpSession, idsKnown = false) {
  const { head, core } = state;
  const idsFrom = idsKnown ? head.idsFrom ?? state.retry?.count ?? head.count : head.idsFrom;
  if (head.idsFrom === idsFrom && head.preset === core.preset) return;
  const next = { ...head, idsFrom, preset: core.preset };
  if (state.file) writeHead(state.home, next);
  state.head = next;
}

function seed(sdk: Host, ctx: Host, options: PiOptions, root: string, event: Host, previous: OmpSession | undefined,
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
    const parentHead = checkpoint(home);
    if (!parentHead) return;
    head = selected(home, parentHead, ctx.sessionManager);
    source = new PenroLoop({ session: parent, directory: join(home, head.run), workspace: ctx.cwd });
    if (head.commit !== source.history().at(-1)) return;
  }
  const { records } = batch(sdk, ctx, source), end = records.at(-1);
  if (!end || end.calls?.length || end.replacement) return;
  const count = live ? live.records.length : head!.count;
  if (records.length > count || (!live && records.length !== count)) return;
  if (digest(records) !== (live ? digest(live.records, records.length) : head!.digest)) return;
  if (records.length < count && records.some(m => m.replacement)) return;
  // pending() can already have persisted a newer tail even when both checkpoint counts match.
  source.fork({ ...child, point: { through: end.id } });
}

export function stale(state: OmpSession, sm: Host) {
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

function matchesRetry(state: OmpSession, sm: Host, data: MessageBatch) {
  const { retry } = state;
  return retry && state.revision === sm.bodyRevision && !Object.hasOwn(state.core.receipts, retry.key) &&
    data.callId === retry.key && data.records.length === retry.count && digest(data.records) === retry.digest;
}

function renderer(core: PenroLoop, data: MessageBatch, nodes: Node[], raw?: Message[]) {
  // OMP replays native summaries with their provider payloads.
  return projection(data.originals, nodes[0]?.hostKey ? nodes.slice(1) : nodes, id => core.sources(id), raw);
}

export function preview(sdk: Host, ctx: Host, state: OmpSession, request: Host[]) {
  const sm = ctx.sessionManager;
  const same = !stale(state, sm) && state.model === ctx.model;
  const head = state.file && (!same || state.length !== sm.getModelBranchView().length)
    ? selected(state.home, state.head, sm) : state.head;
  const core = head.run === state.head.run ? state.core :
    new PenroLoop({ session: state.session, directory: join(state.home, head.run), workspace: ctx.cwd });
  const data = batch(sdk, ctx, core);
  const match = !state.file && same && head.commit === core.history().at(-1) ? 'resume' : verified(core, head, data.records);
  if (match === 'resume') return renderer(core, data, core.preview(data.records))(request);
  if (match === 'prefix') {
    // preview() only knows the active edit version. Never apply later edits to an earlier branch.
    const anchor = head.anchor!;
    return renderer(core, data, core.at({ through: anchor.id }), data.records.slice(anchor.count))(request);
  }
  const raw = canonical(sdk, ctx, {});
  return renderer(core, raw, [], raw.records)(request);
}

function publish(state: Pick<OmpSession, 'core' | 'home' | 'file'>, ctx: Host, data: MessageBatch,
  { run, owner, idsFrom }: Pick<Head, 'run' | 'owner' | 'idsFrom'>, previous?: Head) {
  const { core, home } = state, { records, originals } = data;
  const branch = ctx.sessionManager.getModelBranchView();
  const nodes = core.sync(records);
  const render = renderer(core, data, nodes);
  const preset = core.preset, commit = core.history().at(-1);
  const head: Head = { run, owner, idsFrom, preset, count: records.length, digest: state.file && digest(records), commit };
  if (state.file) {
    if (commit && previous?.run === run && previous.commit === commit && previous.anchor) {
      head.anchor = previous.anchor;
    } else if (commit) {
      const id = branchAnchor(ctx.sessionManager);
      const i = records.findLastIndex(m => m.id === id && (m.replacement || m.role === 'user' && originals.get(m.id)?.role === 'toolResult'));
      if (i >= 0) head.anchor = { id: records[i].id, count: i + 1,
        digest: i + 1 === records.length ? head.digest! : digest(records, i + 1) };
    }
    if (previous?.anchor && previous.anchor.id !== head.anchor?.id)
      writeHead(home, previous, branchFile(previous.anchor.id));
    writeHead(home, head);
  }
  return { head, retry: failedCall(data), render, records, length: branch.length, tail: branch.at(-1),
    revision: ctx.sessionManager.bodyRevision, model: ctx.model };
}

export function start(sdk: Host, ctx: Host, options: PiOptions, root: string, event: Host, previous?: OmpSession): OmpSession {
  const sm = ctx.sessionManager, session = sm.getSessionId(), file = sm.getSessionFile();
  const owner = createHash('sha256').update(JSON.stringify([file, sm.getHeader()?.timestamp])).digest('hex');
  let home = sessionDirectory(root, 'omp-' + session, options.storageRoot);
  let head = file ? checkpoint(home) : undefined;
  if (head && head.owner !== owner) {
    home += '-' + owner;
    head = checkpoint(home);
  }
  const reset = event.type === 'session_clear' || event.reason === 'new';
  const saved = !reset && head ? selected(home, head, sm) : undefined;
  const open = (run: string) => new PiSession({ ...options, session, directory: join(home, run), workspace: ctx.cwd,
    ...modelSettings(ctx, options), preset: head?.preset ?? options.preset });
  let run = saved?.run ?? randomUUID();
  if (file && !head && !reset)
    seed(sdk, ctx, options, root, event, previous, { session, directory: join(home, run), workspace: ctx.cwd });
  let core = open(run), data = batch(sdk, ctx, core);
  const match = saved && verified(core, saved, data.records);
  if (saved && match !== 'resume') {
    run = randomUUID();
    if (match === 'prefix') core.fork({ session, directory: join(home, run), workspace: ctx.cwd,
      point: { through: saved.anchor!.id } });
    core = open(run);
    data = batch(sdk, ctx, core);
  }
  const state = { root, session, file, home, core };
  const continuing = saved && match === 'resume' && saved.run === head?.run && event.type !== 'session_tree';
  const idsFrom = continuing ? saved.idsFrom ?? null : data.records.length ? null : 0;
  const current = publish(state, ctx, data, { run, owner, idsFrom }, head);
  options.onCore?.(core);
  return { ...state, ...current, openedAt: current.length, checkBudget: !!data.records.length && !data.matched };
}

export function sync(sdk: Host, ctx: Host, state: OmpSession, options: PiOptions, compact?: Host) {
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
    return start(sdk, ctx, options, state.root, { type: 'session_tree' }, state);
  } else if (state.length === sm.getModelBranchView().length && state.model === ctx.model) return state;
  if (!compact && state.file && selected(state.home, state.head, sm, state.length) !== state.head)
    return start(sdk, ctx, options, state.root, { type: 'session_tree' }, state);
  const data = batch(sdk, ctx, state.core);
  if (!compact && (data.records.length < state.records.length || state.records.some((m, i) => m.id !== data.records[i].id) ||
      state.model !== ctx.model && digest(data.records, state.records.length) !== digest(state.records)))
    return start(sdk, ctx, options, state.root, { type: 'session_tree' }, state);
  return Object.assign(state, publish(state, ctx, data, state.head, state.head));
}

export function pending(sdk: Host, ctx: Host, state: OmpSession, id: string, name: 'penro_find' | 'penro_replace') {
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
  } else if (index < state.openedAt || state.head.digest && (data.records.length < state.head.count ||
      digest(data.records, state.head.count) !== state.head.digest)) throw Error('Stale Penro call. Run penro_find again.');
  if (!data.callId) throw Error(`Run ${name} as a recorded tool call.`);
  state.core.sync(data.records);
  return { key: data.callId, wire: call.arguments, message: branch[index].message };
}
