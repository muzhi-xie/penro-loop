import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { qualifyModelId } from '../src/policy-types.ts';
import type { Preset } from '../src/presets.ts';
import { sessionDirectory, type Message, type Node, type PenroLoop } from '../src/spi.ts';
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

type Journal = { length: number; digest: string };
type Prefix = { count: number; digest: string; journal: Journal };
type Head = Prefix & {
  run: string; owner: string; commit?: string;
  edit?: Prefix;
  // A fresh map authorizes future calls, never a retry of a call that predates it.
  idsFrom: number | null; preset: Preset;
};
function checkpoint(home: string): Head | undefined {
  const file = join(home, 'current');
  if (!existsSync(file)) return;
  const value = JSON.parse(readFileSync(file, 'utf8'));
  if (typeof value?.run === 'string' && /^[a-f0-9-]{36}$/.test(value.run) && Number.isSafeInteger(value.count) && value.count >= 0 &&
      typeof value.digest === 'string' && existsSync(join(home, value.run, 'history.jsonl'))) return value;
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

// Model context omits native-compacted sources. Bind the checkpoint to the journal before those cuts.
function journalStamp(branch: Host[], prior?: Journal, length = branch.length): Journal | undefined {
  if (length > branch.length || prior && (!Number.isSafeInteger(prior.length) || prior.length < 0 || prior.length > length)) return;
  const hash = createHash('sha256');
  for (let i = 0; i < length; i++) {
    if (i === prior?.length && hash.copy().digest('hex') !== prior.digest) return;
    const row = branch[i], m = row.message;
    if (row.type === 'message') {
      hash.update(JSON.stringify(m.role === 'assistant'
        ? [row.id, m.role, m.content, m.excludeFromContext]
        : [row.id, m]));
    } else if (row.type === 'compaction') {
      hash.update(JSON.stringify([row.id, row.type, row.summary, row.firstKeptEntryId, row.providerReplayThroughEntryId]));
    } else if (row.type === 'custom_message' || row.type === 'branch_summary' || row.type === 'reset_boundary') {
      hash.update(JSON.stringify(row));
    }
  }
  const digest = hash.digest('hex');
  if (!prior || length !== prior.length || digest === prior.digest) return { length, digest };
}

function editPrefix(head: Head, branch: Host[]) {
  const { edit } = head;
  if (!head.commit || !head.journal || !edit?.journal || !Number.isSafeInteger(edit.count) ||
      edit.count <= 0 || edit.count > head.count || edit.journal.length > head.journal.length) return;
  return journalStamp(branch, edit.journal, edit.journal.length) && edit;
}

function verified(core: PenroLoop, head: Head, records: Message[], prefix: Prefix = head) {
  return prefix.count <= records.length && head.commit === core.history().at(-1) &&
    prefix.digest === digest(records, prefix.count);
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

type Retry = { id: string; key: string; count: number; digest: string; journal: Journal };
export type OmpSession = {
  session: string; file?: string; root: string; home: string; head: Head;
  core: PiSession; records: Message[]; render: (messages: Host[]) => Host[];
  length: number; tail?: Host; revision: number; model?: Host; openedAt: number;
  checkBudget: boolean; retry?: Retry;
  unpublished?: { index: number; row: Host; id: string; name: string; journal: Journal; digest: string };
};

export function saveSession(state: OmpSession, idsKnown = false) {
  const { head, core } = state;
  const idsFrom = idsKnown ? head.idsFrom ?? state.retry?.count ?? head.count : head.idsFrom;
  if (head.idsFrom === idsFrom && head.preset === core.preset) return;
  const next = { ...head, idsFrom, preset: core.preset };
  if (state.file) writeHead(state.home, next);
  state.head = next;
}

function seed(sdk: Host, ctx: Host, root: string, event: Host, previous: OmpSession | undefined,
  child: { session: string; directory: string; workspace: string }) {
  if (event.type !== 'session_switch' || event.reason !== 'fork' || !ctx.isIdle() ||
      !previous?.file || previous.file !== event.previousSessionFile || previous.root !== root ||
      previous.session === child.session || previous.unpublished || !previous.head.commit) return;
  const sm = ctx.sessionManager, header = sm.getHeader();
  if (header?.parentSession !== previous.session || header.forkTrigger !== 'fork') return;
  const { core, head } = previous;
  if (!head.journal || !journalStamp(sm.getModelBranchView(), head.journal, head.journal.length)) return;
  const { records } = batch(sdk, ctx, core);
  if (records.length !== head.count || !verified(core, head, records)) return;
  // A message-arrival boundary would roll back later native compaction even on an exact fork.
  core.fork({ ...child, point: {} });
  return true;
}

export function stale(state: OmpSession, sm: Host) {
  const branch = sm.getModelBranchView(), pending = state.unpublished;
  return state.revision !== sm.bodyRevision || (state.length > 0 && branch[state.length - 1] !== state.tail) ||
    !!pending && branch[pending.index] !== pending.row;
}

// OMP /retry strips the failed result and any trailing eval snapshots, not other deliveries.
function failedCall({ records, originals }: MessageBatch, branch: Host[]): Retry | undefined {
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
  const index = branch.findLastIndex(row => row.id + ':0' === assistant.id);
  if (!call || index < 0) return;
  // OMP shares mutable tool blocks with extensions. Fingerprint before any retry hooks run.
  return { id: call.id, key: failed.resultFor, count, digest: digest(records, count),
    journal: journalStamp(branch, undefined, index + 1)! };
}

function matchesRetry(state: OmpSession, sm: Host, data: MessageBatch) {
  const { retry } = state;
  return retry && state.revision === sm.bodyRevision && !Object.hasOwn(state.core.receipts, retry.key) &&
    data.callId === retry.key && data.records.length === retry.count && digest(data.records) === retry.digest &&
    !!journalStamp(sm.getModelBranchView(), retry.journal, retry.journal.length);
}

function renderer(core: PenroLoop, data: MessageBatch, nodes: Node[], raw?: Message[]) {
  // OMP replays native summaries with their provider payloads.
  return projection(data.originals, nodes[0]?.hostKey ? nodes.slice(1) : nodes, id => core.sources(id), raw);
}

export function preview(sdk: Host, ctx: Host, state: OmpSession, request: Host[]) {
  const { core, head } = state;
  const sm = ctx.sessionManager, branch = sm.getModelBranchView();
  const prefix = !stale(state, sm) && journalStamp(branch, head.journal, head.journal.length)
    ? head : editPrefix(head, branch);
  if (prefix) {
    const data = batch(sdk, ctx, core);
    if (verified(core, head, data.records, prefix))
      return { messages: renderer(core, data, core.preview(data.records))(request), verified: prefix === head };
  }
  const raw = canonical(sdk, ctx, {});
  return { messages: renderer(core, raw, [], raw.records)(request), verified: false };
}

function publish(state: Pick<OmpSession, 'core' | 'home' | 'file'>, ctx: Host, data: MessageBatch,
  prior: Pick<Head, 'run' | 'owner' | 'idsFrom' | 'commit' | 'edit'>, journal: Journal) {
  const { run, owner, idsFrom } = prior;
  const { core, home } = state, { records } = data;
  const branch = ctx.sessionManager.getModelBranchView();
  const nodes = core.sync(records);
  const render = renderer(core, data, nodes);
  const preset = core.preset, commit = core.history().at(-1);
  const head: Head = { run, owner, idsFrom, preset, count: records.length, digest: digest(records), commit, journal };
  // Freeze both proofs when the receipt is published, not when a later prompt arrives.
  if (commit && data.matched)
    head.edit = prior.commit === commit && prior.edit ? prior.edit : { count: head.count, digest: head.digest, journal };
  if (state.file) writeHead(home, head);
  return { head, retry: failedCall(data, branch), render, records, length: branch.length, tail: branch.at(-1),
    revision: ctx.sessionManager.bodyRevision, model: ctx.model, unpublished: undefined };
}

export function start(sdk: Host, ctx: Host, options: PiOptions, root: string, event: Host, previous?: OmpSession): OmpSession {
  const sm = ctx.sessionManager, session = sm.getSessionId(), file = sm.getSessionFile();
  const branch: Host[] = sm.getModelBranchView();
  const header = sm.getHeader();
  const owner = createHash('sha256').update(JSON.stringify([file, header?.timestamp])).digest('hex');
  let home = sessionDirectory(root, 'omp-' + session, options.storageRoot);
  let head = file ? checkpoint(home) : undefined;
  if (head && head.owner !== owner) {
    home += '-' + owner;
    head = checkpoint(home);
  }
  const sameSession = previous?.head.owner === owner && previous.session === session;
  const clear = event.type === 'session_clear' || event.reason === 'new';
  const reset = clear || event.type === 'reset' || event.type === 'session_tree';
  const prior = clear ? undefined : head ?? (!file && sameSession && reset ? previous.head : undefined);
  const journal = prior?.journal && journalStamp(branch, prior.journal);
  let saved = !reset && journal ? prior : undefined;
  const moved = event.type === 'session_tree' && event.oldLeafId !== event.newLeafId;
  const prefix = prior && (!journal || moved || event.type === 'reset') ? editPrefix(prior, branch) : undefined;
  const source = saved ?? (prefix ? prior : undefined);
  let run = source?.run ?? randomUUID();
  const inherited = file && !head && !reset &&
    seed(sdk, ctx, root, event, previous, { session, directory: join(home, run), workspace: ctx.cwd });
  const preset = head?.preset ?? (inherited || sameSession ? previous?.core.preset : undefined) ?? options.preset;
  const open = () => new PiSession({ ...options, session, directory: join(home, run), workspace: ctx.cwd,
    ...modelSettings(ctx, options), preset });
  let core = prefix && sameSession && previous.home === home && previous.head.run === run ? previous.core : open();
  let data = batch(sdk, ctx, core), edit = saved?.edit, commit = saved?.commit;
  if (source && (!saved || !verified(core, saved, data.records))) {
    saved = undefined;
    run = randomUUID();
    // The live archive includes the abandoned suffix. Only the sealed version predates it.
    edit = prefix ?? editPrefix(source, branch);
    if (edit && verified(core, source, data.records, edit)) {
      const child = core.fork({ session, directory: join(home, run), workspace: ctx.cwd, point: { commit: source.commit } });
      commit = child.history().at(-1);
    } else edit = undefined;
    core = open();
    data = batch(sdk, ctx, core);
  }
  const state = { root, session, file, home, core };
  const idsFrom = saved ? saved.idsFrom ?? null : data.records.length ? null : 0;
  const current = publish(state, ctx, data, { run, owner, idsFrom, commit, edit }, journal ?? journalStamp(branch)!);
  options.onCore?.(core);
  const checkBudget = !!data.records.length && (!data.matched || !saved && !inherited);
  return { ...state, ...current, openedAt: current.length, checkBudget };
}

export function sync(sdk: Host, ctx: Host, state: OmpSession, options: PiOptions, compact?: Host) {
  const sm = ctx.sessionManager, branch: Host[] = sm.getModelBranchView(), pending = state.unpublished;
  if (!compact && stale(state, sm)) {
    // agent_start can precede tool_call hooks. Only pending may consume the verified retry.
    if (!pending && state.retry && matchesRetry(state, sm, batch(sdk, ctx, state.core, state.retry.id))) return state;
    return start(sdk, ctx, options, state.root, { type: 'reset' }, state);
  }
  if (pending) {
    // A tool can write to core before its outcome enters the journal.
    let i = pending.index + 1;
    for (; i < branch.length; i++) {
      const m = branch[i].message;
      if (m?.role === 'assistant' || branch[i].type === 'reset_boundary') break;
      if (m?.role === 'toolResult' && m.toolCallId === pending.id && m.toolName === pending.name) break;
    }
    const result = branch[i]?.message;
    if (branch[pending.index] !== pending.row || result?.role !== 'toolResult') {
      if (compact || i < branch.length || ctx.isIdle())
        return start(sdk, ctx, options, state.root, { type: 'reset' }, state);
      return state;
    }
  }
  if (!compact && state.length === branch.length && state.model === ctx.model) return state;
  const journal = journalStamp(branch, pending?.journal ?? state.head.journal);
  if (!journal) return start(sdk, ctx, options, state.root, { type: 'reset' }, state);
  if (compact) {
    const kept = state.records.findIndex(m => m.id === compact.firstKeptEntryId + ':0');
    const prefixIds = kept > 0 ? state.records.slice(0, kept).map(m => m.id) : [];
    state.core.nativeCompacted(compact.id && compact.summary && prefixIds.length
      ? { key: compact.id + ':0', summary: compact.summary, prefixIds } : undefined);
    if (state.head.idsFrom !== null) state.head.idsFrom = 0;
  }
  const data = batch(sdk, ctx, state.core);
  const count = state.records.length;
  if (!compact && (count > data.records.length ||
      digest(data.records, count) !== (pending?.digest ?? state.head.digest)))
    return start(sdk, ctx, options, state.root, { type: 'reset' }, state);
  return Object.assign(state, publish(state, ctx, data, state.head, journal));
}

export function pending(sdk: Host, ctx: Host, state: OmpSession, id: string, name: 'penro_find' | 'penro_replace') {
  const branch: Host[] = ctx.sessionManager.getModelBranchView();
  const index = branch.findLastIndex(row => row.type === 'message' && row.message.role === 'assistant');
  const call = index >= 0 && blocks(branch[index].message).find(b => b.type === 'toolCall' && b.id === id);
  if (!call || !isPenroTool(call.name) || call.name === 'penro_context' || call.name !== name)
    throw Error(`Run ${name} as a recorded tool call.`);
  const data = batch(sdk, ctx, state.core, id);
  let journal = state.head.journal!, prefixDigest = state.head.digest;
  if (stale(state, ctx.sessionManager)) {
    const retry = state.retry;
    if (!retry || !matchesRetry(state, ctx.sessionManager, data)) throw Error('Stale Penro call. Run penro_find again.');
    state.records.length = data.records.length - 1;
    state.length = index;
    state.tail = branch[index - 1];
    state.openedAt = index + 1;
    journal = retry.journal;
    prefixDigest = digest(data.records, state.records.length);
    state.retry = undefined;
  } else if (index < state.openedAt || data.records.length < state.head.count ||
      digest(data.records, state.head.count) !== state.head.digest || !journalStamp(branch, journal, journal.length))
    throw Error('Stale Penro call. Run penro_find again.');
  if (!data.callId) throw Error(`Run ${name} as a recorded tool call.`);
  state.unpublished = { index, row: branch[index], id, name, journal, digest: prefixDigest };
  state.core.sync(data.records);
  return { key: data.callId, wire: call.arguments, message: branch[index].message };
}
