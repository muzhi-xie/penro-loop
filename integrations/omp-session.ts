import { createHash, randomUUID, type Hash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { qualifyModelId } from '../src/policy-types.ts';
import type { Preset } from '../src/presets.ts';
import { sessionDirectory, type Message, type Node, type PenroLoop } from '../src/spi.ts';
import { journalMessage } from './omp-compat.ts';
import { approvalPath, blocks, canonical, isPenroTool, projection, type Host, type MessageBatch } from './omp-messages.ts';
import { PiSession } from './pi-session.ts';
import { publicMessage, type PiOptions } from './pi.ts';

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

type Journal = { length: number; digest: string; sources?: string; approvals?: string | null };
type Pruned = Map<string, Host>;
type Prefix = { count: number; digest: string; journal: Journal };
type Head = Prefix & {
  run: string; owner: string; commit?: string;
  edit?: Prefix & { earlier?: string };
  // A fresh map authorizes future calls, never a retry of a call that predates it.
  idsFrom: number | null; preset: Preset;
};
const archiveId = /^[a-f0-9-]{36}$/;
function checkpoint(home: string, id?: string): Head | undefined {
  const file = join(home, id ? id + '.json' : 'current');
  if (!existsSync(file)) return;
  let value;
  try { value = JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) {
    if (error instanceof SyntaxError) return;
    throw error;
  }
  if (typeof value?.run === 'string' && archiveId.test(value.run) && Number.isSafeInteger(value.count) && value.count >= 0 &&
      typeof value.digest === 'string' && existsSync(join(home, value.run, 'history.jsonl'))) return value;
}
function writeHead(home: string, head: Head, target: 'current' | 'earlier' = 'current') {
  const id = randomUUID(), file = join(home, id + '.json');
  writeFileSync(file, JSON.stringify(head), { flag: 'wx', mode: 0o600 });
  if (target === 'current') renameSync(file, join(home, 'current'));
  return id;
}
function earlier(home: string, head: Head) {
  const edit = head.edit;
  if (!edit?.journal || !edit.earlier || !archiveId.test(edit.earlier)) return;
  const prior = checkpoint(home, edit.earlier);
  if (prior?.owner === head.owner && prior.edit?.journal && prior.edit.journal.length < edit.journal.length) return prior;
}
function digest(records: Message[], count = records.length, before?: Pruned) {
  const hash = createHash('sha256');
  for (let i = 0; i < count; i++) {
    const record = records[i], original = before?.get(record.id);
    hash.update(JSON.stringify(original && record.role === 'toolResult'
      ? { ...record, content: publicMessage(original, record.id).content } : record));
  }
  return hash.digest('hex');
}

// Model context omits native-compacted sources. Bind the checkpoint to the journal before those cuts.
function journalStamp(sm: Host, prior?: Journal, length?: number, before?: Pruned): Journal | undefined {
  const branch: Host[] = sm.getModelBranchView();
  length ??= branch.length;
  if (length > branch.length || prior && (!Number.isSafeInteger(prior.length) || prior.length < 0 || prior.length > length)) return;
  const hash = createHash('sha256');
  let sources: Hash | undefined, approvals: Hash | undefined;
  const matches = (stamp: Journal) => !prior || stamp.digest === prior.digest &&
    (!prior.sources || stamp.sources === prior.sources) &&
    (prior.approvals === undefined || stamp.approvals === prior.approvals);
  for (let i = 0; i < length; i++) {
    if (i === prior?.length && !matches({ length: i, digest: hash.copy().digest('hex'),
      sources: sources?.copy().digest('hex'), approvals: approvals?.copy().digest('hex') ?? null })) return;
    const row = branch[i];
    if (row.type === 'message') {
      const m = before?.get(row.id + ':0') ?? row.message;
      hash.update(journalMessage(row.id, m));
      if (m.prunedAt !== undefined) {
        const raw = sm.getEntry?.(row.id);
        if (raw?.type === 'message') (sources ??= createHash('sha256')).update(journalMessage(row.id, raw.message));
      }
    } else if (row.type === 'compaction') {
      hash.update(JSON.stringify([row.id, row.type, row.summary, row.firstKeptEntryId, row.providerReplayThroughEntryId]));
    } else if (approvalPath(row)) {
      (approvals ??= createHash('sha256')).update(JSON.stringify([i, row.id, row.data.approvedPlanFilePath]));
    } else if (row.type === 'custom_message' || row.type === 'branch_summary' || row.type === 'reset_boundary') {
      hash.update(JSON.stringify(row));
    }
  }
  const stamp = { length, digest: hash.digest('hex'), sources: sources?.digest('hex'), approvals: approvals?.digest('hex') ?? null };
  if (length !== prior?.length || matches(stamp)) return stamp;
}

// OMP appends the delta, but replaces each earlier result in the model view. Undo only
// that exact projection for both old proofs; the archive and the wire use the new view.
function prunedResults(sm: Host, start: number) {
  const branch: Host[] = sm.getModelBranchView();
  if (!sm.getEntry || !Number.isSafeInteger(start) || start < 0 || start >= branch.length) return;
  let ops: Map<string, { at: number; call: string; notice: string }> | undefined;
  for (let i = start; i < branch.length; i++) {
    const row = branch[i];
    if (row.type !== 'custom' || row.customType !== 'shake-delta-v1:applied') continue;
    if (row.data !== undefined) return;
    const delta = sm.getEntry(row.id), data = delta?.data;
    if (delta?.type !== 'custom' || delta.customType !== 'shake-delta-v1' || delta.id !== row.id ||
        !Number.isSafeInteger(data?.at) || data.at < 0 || data.anchor || !Array.isArray(data.ops)) return;
    ops ??= new Map();
    for (const op of data.ops) {
      if (op?.kind !== 'prune' || typeof op.toolCallId !== 'string' || typeof op.notice !== 'string' ||
          typeof op.entryId !== 'string' || ops.has(op.entryId)) return;
      ops.set(op.entryId, { at: data.at, call: op.toolCallId, notice: op.notice });
    }
  }
  if (!ops?.size) return;
  const before: Pruned = new Map();
  for (let i = 0; i < start; i++) {
    const row = branch[i], op = ops.get(row.id);
    if (!op) continue;
    const raw = sm.getEntry(row.id), m = raw?.message;
    if (raw?.type !== 'message' || raw.id !== row.id || row.type !== 'message' ||
        m?.role !== 'toolResult' || m.toolCallId !== op.call || isPenroTool(m.toolName) ||
        m.collapsedAt || m.collapsedStub || m.prunedAt !== undefined ||
        !isDeepStrictEqual(row.message, { ...m, content: [{ type: 'text', text: op.notice }], prunedAt: op.at })) return;
    before.set(row.id + ':0', m);
  }
  if (before.size) return before;
}

function matchJournal(sm: Host, prior: Journal, length?: number) {
  const before = prunedResults(sm, prior.length);
  if (before && !journalStamp(sm, prior, prior.length, before)) return;
  const journal = journalStamp(sm, before ? undefined : prior, length);
  return journal && { journal, before };
}

function editPrefix(head: Head, sm: Host) {
  const { edit } = head;
  if (!head.commit || !head.journal || !edit?.journal || !Number.isSafeInteger(edit.count) ||
      edit.count <= 0 || edit.count > head.count || edit.journal.length > head.journal.length) return;
  const branch: Host[] = sm.getModelBranchView();
  if (!Number.isSafeInteger(edit.journal.length) || edit.journal.length <= 0 || edit.journal.length > branch.length) return;
  for (let i = edit.journal.length; i < branch.length; i++)
    if (branch[i].type === 'compaction' || branch[i].type === 'reset_boundary') return;
  const match = matchJournal(sm, edit.journal, edit.journal.length);
  return match && { edit, before: match.before };
}

function verified(core: PenroLoop, head: Head, records: Message[], prefix: Prefix = head, before?: Pruned,
  version: 'active' | 'sealed' = 'active') {
  if (prefix.count > records.length) return false;
  const history = core.history();
  if (version === 'active' ? head.commit !== history.at(-1) : !head.commit || !history.includes(head.commit)) return false;
  return prefix.digest === digest(records, prefix.count, before);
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

// Checkpoints and native cuts use the full sequence, even across a change of approved plan.
function editable({ records, originals }: MessageBatch) {
  const plans = originals.plans;
  return plans ? records.filter(m => !plans.has(m.id)) : records;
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
  if (!head.journal || !journalStamp(sm, head.journal, head.journal.length)) return;
  const { records } = batch(sdk, ctx, core);
  if (records.length !== head.count || !verified(core, head, records)) return;
  // A message-arrival boundary would roll back later native compaction even on an exact fork.
  core.fork({ ...child, point: {} });
  return true;
}

export function stale(state: OmpSession, sm: Host) {
  const branch = sm.getModelBranchView(), pending = state.unpublished, tail = branch[state.length - 1];
  const projected = branch.length > state.length && tail?.message?.prunedAt !== undefined &&
    sm.getEntry?.(tail.id) === state.tail;
  return state.revision !== sm.bodyRevision || (state.length > 0 && tail !== state.tail && !projected) ||
    !!pending && branch[pending.index] !== pending.row;
}

// OMP /retry strips the failed result and any trailing eval snapshots, not other deliveries.
function failedCall({ records, originals }: MessageBatch, sm: Host): Retry | undefined {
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
  const branch: Host[] = sm.getModelBranchView();
  const index = branch.findLastIndex(row => row.id + ':0' === assistant.id);
  if (!call || index < 0) return;
  // OMP shares mutable tool blocks with extensions. Fingerprint before any retry hooks run.
  return { id: call.id, key: failed.resultFor, count, digest: digest(records, count),
    journal: journalStamp(sm, undefined, index + 1)! };
}

function matchesRetry(state: OmpSession, sm: Host, data: MessageBatch) {
  const { retry } = state;
  return retry && state.revision === sm.bodyRevision && !Object.hasOwn(state.core.receipts, retry.key) &&
    data.callId === retry.key && data.records.length === retry.count && digest(data.records) === retry.digest &&
    !!journalStamp(sm, retry.journal, retry.journal.length);
}

function renderer(core: PenroLoop, data: MessageBatch, nodes: Node[], raw?: Message[]) {
  // OMP replays native summaries with their provider payloads.
  return projection(data.originals, nodes[0]?.hostKey ? nodes.slice(1) : nodes, id => core.sources(id), raw);
}

export function preview(sdk: Host, ctx: Host, state: OmpSession, request: Host[]) {
  const { core, head } = state;
  const sm = ctx.sessionManager;
  const match = !stale(state, sm) && matchJournal(sm, head.journal, head.journal.length);
  const prefix = match ? { edit: head, before: match.before } : editPrefix(head, sm);
  if (prefix) {
    const data = batch(sdk, ctx, core);
    if (verified(core, head, data.records, prefix.edit, prefix.before))
      return { messages: renderer(core, data, core.preview(editable(data)))(request), verified: prefix.edit === head && !prefix.before };
  }
  const raw = canonical(sdk, ctx, {});
  return { messages: renderer(core, raw, [], raw.records)(request), verified: false };
}

type Publication = { count: number; length: number; previous: Head };

function publish(state: Pick<OmpSession, 'core' | 'home' | 'file'>, ctx: Host, data: MessageBatch,
  prior: Pick<Head, 'run' | 'owner' | 'idsFrom' | 'commit' | 'edit'>, journal: Journal, publication?: Publication) {
  const { run, owner, idsFrom } = prior;
  const { core, home } = state, { records } = data;
  const branch = ctx.sessionManager.getModelBranchView();
  const nodes = core.sync(editable(data));
  const render = renderer(core, data, nodes);
  const preset = core.preset, commit = core.history().at(-1);
  const head: Head = { run, owner, idsFrom, preset, count: records.length, digest: digest(records), commit, journal };
  if (commit && data.matched) {
    if (publication) {
      const { count, length, previous } = publication;
      // Both hashes bind the scoped call and its result, not a later prompt already queued by OMP.
      head.edit = { count, digest: count === head.count ? head.digest : digest(records, count),
        journal: length === journal.length ? journal : journalStamp(ctx.sessionManager, undefined, length)!,
        earlier: previous.edit && writeHead(home, previous, 'earlier') };
    } else head.edit = prior.commit === commit ? prior.edit : { count: head.count, digest: head.digest, journal };
  }
  if (state.file) writeHead(home, head);
  return { head, retry: failedCall(data, ctx.sessionManager), render, records, length: branch.length, tail: branch.at(-1),
    revision: ctx.sessionManager.bodyRevision, model: ctx.model, unpublished: undefined };
}

export function start(sdk: Host, ctx: Host, options: PiOptions, root: string, event: Host, previous?: OmpSession): OmpSession {
  const sm = ctx.sessionManager, session = sm.getSessionId(), file = sm.getSessionFile();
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
  const match = prior?.journal && matchJournal(sm, prior.journal);
  let saved = !reset && match ? prior : undefined;
  const moved = event.type === 'session_tree' && event.oldLeafId !== event.newLeafId;
  const recover = !match || moved || event.type === 'reset';
  const source = saved ?? (recover && prior?.edit ? prior : undefined);
  let run = source?.run ?? randomUUID();
  const inherited = file && !head && !reset &&
    seed(sdk, ctx, root, event, previous, { session, directory: join(home, run), workspace: ctx.cwd });
  const preset = head?.preset ?? (inherited || sameSession ? previous?.core.preset : undefined) ?? options.preset;
  const open = (id: string) => new PiSession({ ...options, session, directory: join(home, id), workspace: ctx.cwd,
    ...modelSettings(ctx, options), preset });
  let core = !saved && sameSession && previous.home === home && previous.head.run === run ? previous.core : open(run);
  let data = batch(sdk, ctx, core), edit = saved?.edit, commit = saved?.commit;
  if (source && (!saved || !verified(core, saved, data.records, saved, match?.before))) {
    saved = undefined;
    edit = commit = undefined;
    let archive = run;
    run = randomUUID();
    // Only sealed versions can exclude the abandoned suffix. A fork can refer back to an older run.
    for (let point: Head | undefined = source; point; point = earlier(home, point)) {
      const proof = editPrefix(point, sm);
      if (!proof || !point.commit) continue;
      if (archive !== point.run) {
        archive = point.run;
        core = open(archive);
        data = batch(sdk, ctx, core);
      }
      if (!verified(core, point, data.records, proof.edit, proof.before, 'sealed')) continue;
      const child = core.fork({ session, directory: join(home, run), workspace: ctx.cwd, point: { commit: point.commit } });
      edit = proof.edit;
      commit = child.history().at(-1);
      break;
    }
    core = open(run);
    data = batch(sdk, ctx, core);
  }
  const state = { root, session, file, home, core };
  const idsFrom = saved && !match?.before ? saved.idsFrom ?? null : data.records.length ? null : 0;
  const current = publish(state, ctx, data, { run, owner, idsFrom, commit, edit }, match?.journal ?? journalStamp(sm)!);
  options.onCore?.(core);
  return { ...state, ...current, openedAt: current.length, checkBudget: current.length > 0 };
}

export function sync(sdk: Host, ctx: Host, state: OmpSession, options: PiOptions, compact?: Host) {
  const sm = ctx.sessionManager, branch: Host[] = sm.getModelBranchView(), pending = state.unpublished;
  if (!compact && stale(state, sm)) {
    // agent_start can precede tool_call hooks. Only pending may consume the verified retry.
    if (!pending && state.retry && matchesRetry(state, sm, batch(sdk, ctx, state.core, state.retry.id))) return state;
    return start(sdk, ctx, options, state.root, { type: 'reset' }, state);
  }
  let receipt: number | undefined;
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
    if (pending.name === 'penro_replace') {
      const commit = state.core.history().at(-1);
      if (commit && commit !== state.head.commit) {
        if (result.isError || result.details?.commit !== commit || result.details.status !== 'replaced')
          return start(sdk, ctx, options, state.root, { type: 'reset' }, state);
        receipt = i;
      }
    }
  }
  if (!compact && state.length === branch.length && state.model === ctx.model) return state;
  const match = matchJournal(sm, pending?.journal ?? state.head.journal);
  if (!match) return start(sdk, ctx, options, state.root, { type: 'reset' }, state);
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
      digest(data.records, count, match.before) !== (pending?.digest ?? state.head.digest)))
    return start(sdk, ctx, options, state.root, { type: 'reset' }, state);
  const prior = match.before ? { ...state.head, idsFrom: null } : state.head;
  let publication: Publication | undefined;
  if (receipt !== undefined && !compact) {
    const id = branch[receipt].id + ':0';
    const count = data.records.findLastIndex(r => r.id === id && r.role === 'user') + 1;
    if (!count) return start(sdk, ctx, options, state.root, { type: 'reset' }, state);
    publication = { count, length: receipt + 1, previous: state.head };
  }
  return Object.assign(state, publish(state, ctx, data, prior, match.journal, publication));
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
      digest(data.records, state.head.count) !== state.head.digest || !journalStamp(ctx.sessionManager, journal, journal.length))
    throw Error('Stale Penro call. Run penro_find again.');
  if (!data.callId) throw Error(`Run ${name} as a recorded tool call.`);
  state.unpublished = { index, row: branch[index], id, name, journal, digest: prefixDigest };
  state.core.sync(editable(data));
  return { key: data.callId, wire: call.arguments, message: branch[index].message };
}
