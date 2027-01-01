import { createHash, randomUUID, type Hash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { groupMessages } from '../src/messages.ts';
import { qualifyModelId } from '../src/policy-types.ts';
import type { Preset } from '../src/presets.ts';
import { sessionDirectory, type Message, type Node, type PenroLoop } from '../src/spi.ts';
import { journalMessage } from './omp-compat.ts';
import { approvalPath, blocks, canonical, isPenroTool, projection, type Host, type MessageBatch } from './omp-messages.ts';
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

const journalVersion = 1;
type Journal = { version: typeof journalVersion; length: number; digest: string; approvals: string | null };
type Prefix = { count: number; digest: string; journal: Journal; native?: string | null };
type Head = Prefix & {
  run: string; owner: string; commit?: string;
  edit?: Prefix & { earlier?: string; commit?: string };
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
function digest(records: Message[], count = records.length) {
  const hash = createHash('sha256');
  for (let i = 0; i < count; i++) hash.update(JSON.stringify(records[i]));
  return hash.digest('hex');
}

// OMP may evict pre-compaction bodies. Only warm appends can reuse their proof;
// reopening, seeding and changing branches must read the actual source again.
type ColdPrefix = { length: number; tail: Host; revision: number; hash: Hash; approvals?: Hash };
const coldPrefixes = new WeakMap<Host, ColdPrefix>();

function journalStamp(sm: Host, prior?: Journal, length?: number, warm = false): Journal | undefined {
  const branch: Host[] = sm.getBranchView?.() ?? sm.getModelBranchView();
  if (prior?.version !== undefined && prior.version !== journalVersion) return;
  if (prior && sm.getBranchView && branch.length !== sm.getModelBranchView().length) return;
  length ??= branch.length;
  if (length > branch.length || prior && (!Number.isSafeInteger(prior.length) || prior.length < 0 || prior.length > length)) return;
  const cached = warm && prior && coldPrefixes.get(sm);
  const prefix = cached && cached.revision === sm.bodyRevision && cached.length <= prior!.length &&
    branch[cached.length - 1] === cached.tail ? cached : undefined;
  const hash = prefix?.hash.copy() ?? createHash('sha256');
  let approvals = prefix?.approvals?.copy();
  const matches = () => !prior || hash.copy().digest('hex') === prior.digest &&
    (approvals?.copy().digest('hex') ?? null) === prior.approvals;
  for (let i = prefix?.length ?? 0; i < length; i++) {
    if (i === prior?.length && !matches()) return;
    const row = branch[i];
    if (row.type === 'message') {
      hash.update(journalMessage(row.id, row.message));
    } else if (row.type === 'compaction') {
      hash.update(JSON.stringify([row.id, row.type, row.summary, row.firstKeptEntryId, row.providerReplayThroughEntryId]));
      if (row.preserveData?.openaiRemoteCompaction) hash.update(JSON.stringify(row.preserveData.openaiRemoteCompaction));
      coldPrefixes.set(sm, { length: i + 1, tail: branch[i], revision: sm.bodyRevision,
        hash: hash.copy(), approvals: approvals?.copy() });
    } else if (row.type === 'custom' && row.customType === 'shake-delta-v1') {
      hash.update(JSON.stringify(row));
    } else if (approvalPath(row)) {
      (approvals ??= createHash('sha256')).update(JSON.stringify([i, row.id, row.data.approvedPlanFilePath]));
    } else if (row.type === 'custom_message' || row.type === 'branch_summary' || row.type === 'reset_boundary') {
      hash.update(JSON.stringify(row));
    }
  }
  if (length === prior?.length && !matches()) return;
  return { version: journalVersion, length, digest: hash.digest('hex'), approvals: approvals?.digest('hex') ?? null };
}

// The raw prefix authenticates the originals, including previous deltas. OMP owns
// the actual projection; only an applied delta addressing that prefix can revise it.
function revisedPrefix(sm: Host, start: number) {
  const branch: Host[] = sm.getModelBranchView();
  const originals: Host[] | undefined = sm.getBranchView?.();
  if (!originals) return false;
  let targets: Map<string, { op: Host; at: number }> | undefined;
  for (let i = start; i < branch.length; i++) {
    const row = branch[i];
    if (row.type !== 'custom' || row.customType !== 'shake-delta-v1:applied') continue;
    const delta = originals[i], data = delta?.data;
    if (row.data !== undefined || delta?.type !== 'custom' || delta.customType !== 'shake-delta-v1' ||
        delta.id !== row.id || !Number.isSafeInteger(data?.at) || data.at < 0 || !Array.isArray(data.ops)) return;
    targets ??= new Map();
    for (const op of data.ops) if (typeof op?.entryId === 'string') targets.set(op.entryId, { op, at: data.at });
  }
  if (!targets?.size) return false;
  let revised = false;
  for (let i = 0; i < start; i++) {
    const row = branch[i], change = targets.get(row.id);
    if (!change) continue;
    const raw = originals[i];
    if (raw.id !== row.id || raw.type !== row.type) return;
    if (raw === row) continue;
    const { op, at } = change;
    // Prune replaces content, not metadata inherited from earlier edits on this path.
    if (op.kind === 'prune') {
      const before = raw.message, after = row.message;
      if (before?.role !== 'toolResult' || before.toolCallId !== op.toolCallId || isPenroTool(before.toolName) ||
          after?.role !== before.role || after.toolCallId !== before.toolCallId || after.toolName !== before.toolName ||
          after.timestamp !== before.timestamp || after.isError !== before.isError || after.prunedAt !== at ||
          typeof op.notice !== 'string' || !isDeepStrictEqual(after.content, [{ type: 'text', text: op.notice }])) return;
    }
    revised = true;
  }
  return revised;
}

function matchJournal(sm: Host, prior: Journal, length?: number, warm = false) {
  const journal = journalStamp(sm, prior, length, warm);
  if (!journal) return;
  const revised = revisedPrefix(sm, prior.length);
  if (revised !== undefined) return { journal, revised };
}

function editPrefix(head: Head, sm: Host) {
  const { edit } = head;
  if (!head.commit || !head.journal || !edit?.journal || !Number.isSafeInteger(edit.count) ||
      edit.count <= 0 || edit.journal.length > head.journal.length) return;
  const branch: Host[] = sm.getModelBranchView();
  if (!Number.isSafeInteger(edit.journal.length) || edit.journal.length <= 0 || edit.journal.length > branch.length) return;
  for (let i = edit.journal.length; i < branch.length; i++)
    if (branch[i].type === 'compaction' || branch[i].type === 'reset_boundary') return;
  const match = matchJournal(sm, edit.journal, edit.journal.length);
  return match && { edit, revised: match.revised };
}

function changedView(prefix: Prefix, data: Batch) {
  return prefix.native !== undefined && prefix.native !== data.viewKey;
}

function verified(core: PenroLoop, head: Head, data: Batch, prefix: Prefix = head, revised = false,
  sealed?: string) {
  const history = core.history();
  if (sealed ? !history.includes(sealed) : head.commit !== history.at(-1)) return false;
  return revised || changedView(prefix, data) ||
    prefix.count <= data.records.length && prefix.digest === digest(data.records, prefix.count);
}

type Batch = MessageBatch & { viewKey: string | null };

function nativeCut(branch: Host[], previous: Message[], data: MessageBatch, receipts: Record<string, string>) {
  const saved = data.native!;
  const eligible = new Set<string>();
  for (const row of branch) {
    if (row.id === saved.id) {
      if (saved.firstKeptEntryId || saved.providerReplayThroughEntryId) return;
      break;
    }
    if (row.id === saved.firstKeptEntryId) break;
    const id = row.id + ':0';
    if (!data.originals.has(id)) eligible.add(id);
    if (row.id === saved.providerReplayThroughEntryId && !saved.firstKeptEntryId) break;
  }
  const consumed = new Set<string>();
  for (const m of previous) if (m.calls?.some(call => Object.hasOwn(receipts, call))) consumed.add(m.id);
  const prefixIds: string[] = [];
  for (const group of groupMessages(previous, consumed))
    if (group.every(m => eligible.has(m.id))) for (const m of group) prefixIds.push(m.id);
  if (prefixIds.length) return { key: saved.id + ':0', summary: saved.summary, prefixIds };
}

function batch(sdk: Host, ctx: Host, core: PenroLoop, callId?: string, cut?: { entry: Host; previous: Message[] }): Batch {
  const receipts = core.receipts;
  const data = canonical(sdk, ctx, receipts, callId);
  const saved = data.native;
  const rollover = saved?.details?.kind === 'experimental-context-rollover';
  const reversible = rollover || saved?.preserveData?.openaiRemoteCompaction;
  const branch: Host[] = ctx.sessionManager.getModelBranchView();
  // Remote replay depends on the reader; rollover may re-emit earlier requests
  // under another prompt budget. Neither is a permanent Penro replacement.
  if (cut) core.nativeCompacted(saved?.id === cut.entry.id && saved?.summary && !reversible
    ? nativeCut(branch, cut.previous, data, receipts) : undefined);
  let viewKey = saved?.id ?? null;
  if (saved) {
    if (rollover) {
      const prompts: string[] = [];
      for (const row of branch) {
        if (row.id === saved.id || row.id === saved.firstKeptEntryId) break;
        if (data.originals.has(row.id + ':0')) prompts.push(row.id);
      }
      viewKey = JSON.stringify([saved.id, prompts]);
    }
    const id = saved.id + ':0', replacement = !reversible && core.replacementFor(id);
    if (replacement) data.records.unshift({ id, role: 'compactionSummary', content: saved.summary, replacement });
    else if (Object.keys(receipts).length) {
      // Core edits match any surviving source. A view-only cut must instead
      // leave the visible part of a straddling fold intact until the rest returns.
      for (const node of core.preview(editable(data))) {
        if (node.text === undefined) continue;
        const sources = core.sources(node.id);
        if (!node.hostKey && sources.every(m => data.originals.has(m.id))) continue;
        for (const m of sources) if (data.originals.has(m.id)) (data.originals.protected ??= new Set()).add(m.id);
      }
    }
  }
  return Object.assign(data, { viewKey });
}

// Checkpoints and native cuts use the full sequence, even across a change of approved plan.
function editable({ records, originals }: MessageBatch) {
  const protectedIds = originals.protected;
  return protectedIds ? records.filter(m => !protectedIds.has(m.id)) : records;
}

type Retry = { id: string; key: string; count: number; digest: string; journal: Journal };
export type OmpSession = {
  session: string; file?: string; root: string; home: string; head: Head;
  core: PiSession; records: Message[]; render: (messages: Host[]) => Host[];
  length: number; tail?: Host; revision: number; model?: Host; openedAt: number;
  budget?: 'pending' | 'checked'; deferred?: { input: Message[]; originals: MessageBatch['originals'] }; retry?: Retry;
  unpublished?: { index: number; row: Host; id: string; name: string; journal: Journal; digest: string };
};

export function saveSession(state: OmpSession, idsKnown = false) {
  const { head, core } = state;
  const idsFrom = idsKnown ? head.idsFrom ?? state.retry?.count ?? head.count : head.idsFrom;
  if (head.idsFrom === idsFrom && head.preset === core.preset) return;
  const next = { ...head, idsFrom, preset: core.preset };
  if (state.file && !state.deferred) writeHead(state.home, next);
  else if (state.file && head.preset !== core.preset) {
    const saved = checkpoint(state.home);
    if (saved?.run === head.run) writeHead(state.home, { ...saved, preset: core.preset });
  }
  state.head = next;
}

function seed(sdk: Host, ctx: Host, root: string, event: Host, previous: OmpSession | undefined,
  child: { session: string; directory: string; workspace: string }, home: string, run: string, owner: string) {
  if (event.type !== 'session_switch' || event.reason !== 'fork' || !ctx.isIdle() ||
      !previous?.file || previous.file !== event.previousSessionFile || previous.root !== root ||
      previous.session === child.session || previous.unpublished || previous.deferred) return;
  const sm = ctx.sessionManager, header = sm.getHeader();
  if (header?.parentSession !== previous.session || header.forkTrigger !== 'fork') return;
  const { core, head } = previous;
  if (!head.commit || !head.journal || !journalStamp(sm, head.journal, head.journal.length)) return;
  const data = batch(sdk, ctx, core);
  if (data.records.length !== head.count || changedView(head, data) || !verified(core, head, data)) return;
  // A revised read can evict the receipt's ancestor. A native cut, in contrast,
  // must inherit only the live slice, never the older commit's excluded prefix.
  const revised = head.edit?.journal && !changedView(head.edit, data) && revisedPrefix(sm, head.edit.journal.length);
  const fork = core.fork({ ...child, point: revised ? { commit: head.commit } : {} });
  const history = fork.history(), commits = new Set(history);
  // A seed may contain a later tail than its last receipt. Only copied ancestor
  // commits can serve as that receipt's rewind point in the child's archive.
  const points: Head[] = [];
  for (let point: Head | undefined = head; point?.edit; point = earlier(previous.home, point)) {
    const commit = point.edit.commit ?? point.commit;
    if (commit && commits.has(commit)) points.push({ ...point, run, owner, commit, idsFrom: null });
  }
  let prior: Head | undefined;
  for (const point of points.reverse()) {
    point.edit = { ...point.edit!, commit: point.commit, earlier: prior && writeHead(home, prior, 'earlier') };
    prior = point;
  }
  return { edit: prior?.edit, commit: history.at(-1) };
}

export function stale(state: OmpSession, sm: Host) {
  const branch = sm.getModelBranchView(), pending = state.unpublished;
  const tail = (sm.getBranchView?.() ?? branch)[state.length - 1];
  return state.revision !== sm.bodyRevision || (state.length > 0 && tail !== state.tail) ||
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
  const match = !stale(state, sm) && matchJournal(sm, head.journal, head.journal.length, true);
  const prefix = match ? { edit: head, revised: match.revised } : editPrefix(head, sm);
  if (prefix) {
    const data = batch(sdk, ctx, core);
    if (verified(core, head, data, prefix.edit, prefix.revised))
      return { messages: renderer(core, data, core.preview(editable(data)))(request),
        verified: prefix.edit === head && !prefix.revised && !changedView(head, data) };
  }
  const raw = canonical(sdk, ctx, {});
  return { messages: renderer(core, raw, [], raw.records)(request), verified: false };
}

type Publication = { count: number; length: number; previous: Head };

function project(state: Pick<OmpSession, 'core' | 'home' | 'file'>, ctx: Host, data: Batch,
  prior: Pick<Head, 'run' | 'owner' | 'idsFrom' | 'commit' | 'edit'>, journal: Journal, defer: boolean,
  publication?: Publication) {
  const { run, owner, idsFrom } = prior;
  const { core, home } = state, { records } = data;
  const branch = ctx.sessionManager.getModelBranchView();
  const input = editable(data);
  const nodes = defer ? core.preview(input) : core.sync(input);
  const render = renderer(core, data, nodes);
  const preset = core.preset, commit = core.history().at(-1);
  const native = data.viewKey;
  const head: Head = { run, owner, idsFrom, preset, count: records.length, digest: digest(records), commit, journal, native };
  if (commit && (data.matched || prior.commit === commit && prior.edit)) {
    if (publication) {
      const { count, length, previous } = publication;
      // Both hashes bind the scoped call and its result, not a later prompt already queued by OMP.
      head.edit = { count, commit, native, digest: count === head.count ? head.digest : digest(records, count),
        journal: length === journal.length ? journal : journalStamp(ctx.sessionManager, undefined, length)!,
        earlier: previous.edit && writeHead(home, previous, 'earlier') };
    } else head.edit = prior.commit === commit ? prior.edit : { count: head.count, digest: head.digest, journal, native, commit };
  }
  if (!defer && state.file) writeHead(home, head);
  const tail = (ctx.sessionManager.getBranchView?.() ?? branch).at(-1);
  return { head, deferred: defer ? { input, originals: data.originals } : undefined,
    retry: failedCall(data, ctx.sessionManager), render, records,
    length: branch.length, tail,
    revision: ctx.sessionManager.bodyRevision, model: ctx.model, unpublished: undefined };
}

// sync also changes the archive's live base. Neither it nor current may advance on a rejected restore.
export function publishRestore(state: OmpSession) {
  if (!state.deferred) return;
  state.core.sync(state.deferred.input);
  writeHead(state.home, state.head);
  state.deferred = undefined;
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
  const sameLeaf = event.oldLeafId && event.oldLeafId === event.newLeafId && sm.getModelBranchView().at(-1)?.id === event.newLeafId;
  const reset = clear || event.type === 'reset' || event.type === 'session_tree' && !sameLeaf;
  const prior = clear ? undefined : head ?? (!file && sameSession && reset ? previous.head : undefined);
  const match = prior?.journal && matchJournal(sm, prior.journal);
  let saved = !reset && match ? prior : undefined;
  const moved = event.type === 'session_tree' && event.oldLeafId !== event.newLeafId;
  const recover = !match || moved || event.type === 'reset';
  const source = saved ?? (recover && prior?.edit ? prior : undefined);
  let run = source?.run ?? randomUUID();
  const inherited = file && !head && !reset
    ? seed(sdk, ctx, root, event, previous, { session, directory: join(home, run), workspace: ctx.cwd }, home, run, owner)
    : undefined;
  const preset = head?.preset ?? (inherited || sameSession ? previous?.core.preset : undefined) ?? options.preset;
  const open = (id: string) => new PiSession({ ...options, session, directory: join(home, id), workspace: ctx.cwd,
    ...modelSettings(ctx, options), preset });
  let core = !saved && sameSession && previous.home === home && previous.head.run === run ? previous.core : open(run);
  let data = batch(sdk, ctx, core), edit = saved?.edit ?? inherited?.edit, commit = saved?.commit ?? inherited?.commit;
  if (source && (!saved || !verified(core, saved, data, saved, match?.revised))) {
    saved = undefined;
    edit = commit = undefined;
    let archive = run;
    run = randomUUID();
    // Only sealed versions can exclude the abandoned suffix. A fork can refer back to an older run.
    for (let point: Head | undefined = source; point; point = earlier(home, point)) {
      const proof = editPrefix(point, sm);
      const sealed = proof?.edit.commit ?? point.commit;
      if (!proof || !sealed) continue;
      if (archive !== point.run) {
        archive = point.run;
        core = open(archive);
        data = batch(sdk, ctx, core);
      }
      if (!verified(core, point, data, proof.edit, proof.revised, sealed)) continue;
      const child = core.fork({ session, directory: join(home, run), workspace: ctx.cwd, point: { commit: sealed } });
      commit = child.history().at(-1);
      edit = { ...proof.edit, commit };
      break;
    }
    core = open(run);
    data = batch(sdk, ctx, core);
  }
  const state = { root, session, file, home, core };
  const idsFrom = saved && !match?.revised && !changedView(saved, data) ? saved.idsFrom ?? null : data.records.length ? null : 0;
  const defer = !!file && !clear && (head !== undefined || existsSync(join(home, 'current')));
  const current = project(state, ctx, data, { run, owner, idsFrom, commit, edit }, match?.journal ?? journalStamp(sm)!, defer);
  options.onCore?.(core);
  return { ...state, ...current, openedAt: current.length, budget: defer || current.length > 0 ? 'pending' : undefined };
}

export function sync(sdk: Host, ctx: Host, state: OmpSession, options: PiOptions, compact?: Host) {
  const sm = ctx.sessionManager, branch: Host[] = sm.getModelBranchView(), pending = state.unpublished;
  if (!compact && stale(state, sm)) {
    // agent_start can precede tool_call hooks. Only pending may consume the verified retry.
    if (!pending && state.retry && matchesRetry(state, sm, batch(sdk, ctx, state.core, state.retry.id))) return state;
    return start(sdk, ctx, options, state.root, { type: 'reset' }, state);
  }
  let receipt: number | undefined, found = false;
  if (pending) {
    // A tool can write to core before its outcome enters the journal.
    let i = pending.index + 1;
    for (; i < branch.length; i++) {
      const m = branch[i].message;
      if (m?.role === 'assistant' || branch[i].type === 'reset_boundary') break;
      if (m?.role === 'toolResult' && m.toolCallId === pending.id && m.toolName === pending.name) break;
    }
    const result = branch[i]?.message;
    if (branch[pending.index] !== pending.row || result?.role !== 'toolResult' || state.deferred && !result.isError) {
      if (compact || i < branch.length || ctx.isIdle())
        return start(sdk, ctx, options, state.root, { type: 'reset' }, state);
      return state;
    }
    if (pending.name === 'penro_find') found = !result.isError && result.details?.status === 'context_lookup';
    else if (pending.name === 'penro_replace') {
      const commit = state.core.history().at(-1);
      if (commit && commit !== state.head.commit) {
        if (result.isError || result.details?.commit !== commit || result.details.status !== 'replaced')
          return start(sdk, ctx, options, state.root, { type: 'reset' }, state);
        receipt = i;
      }
    }
  }
  if (!compact && state.length === branch.length && state.model === ctx.model) return state;
  const match = matchJournal(sm, pending?.journal ?? state.head.journal, undefined, true);
  if (!match) return start(sdk, ctx, options, state.root, { type: 'reset' }, state);
  const data = batch(sdk, ctx, state.core, undefined, compact ? { entry: compact, previous: state.records } : undefined);
  const count = state.records.length, changed = changedView(state.head, data);
  if (!compact && !match.revised && !changed && (count > data.records.length ||
      digest(data.records, count) !== (pending?.digest ?? state.head.digest)))
    return start(sdk, ctx, options, state.root, { type: 'reset' }, state);
  if (state.model !== ctx.model || changed && !compact) state.budget = 'pending';
  let idsFrom = state.head.idsFrom;
  if (found) idsFrom ??= data.records.length;
  else if (compact && idsFrom !== null) idsFrom = 0;
  else if (changed || match.revised) idsFrom = null;
  const prior = idsFrom === state.head.idsFrom ? state.head : { ...state.head, idsFrom };
  let publication: Publication | undefined;
  if (receipt !== undefined && !compact) {
    const id = branch[receipt].id + ':0';
    const count = data.records.findLastIndex(r => r.id === id && r.role === 'user') + 1;
    if (!count) return start(sdk, ctx, options, state.root, { type: 'reset' }, state);
    publication = { count, length: receipt + 1, previous: state.head };
  }
  const defer = !!state.deferred || !!state.file && !compact && !pending && state.budget === 'pending';
  return Object.assign(state, project(state, ctx, data, prior, match.journal, defer, publication));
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
  } else {
    const changed = changedView(state.head, data);
    if (index < state.openedAt || !journalStamp(ctx.sessionManager, journal, journal.length, true) ||
        !changed && (data.records.length < state.head.count || digest(data.records, state.head.count) !== state.head.digest))
      throw Error('Stale Penro call. Run penro_find again.');
    if (changed && name === 'penro_replace') throw Error('History changed. Run penro_find again.');
  }
  if (!data.callId) throw Error(`Run ${name} as a recorded tool call.`);
  state.unpublished = { index, row: branch[index], id, name, journal, digest: prefixDigest };
  // F5 already removed the old result. Track the replacement error, but never execute against a preview.
  if (state.deferred) throw Error(`Penro restore is awaiting the input budget check. Make a fresh ${name} call after it passes.`);
  state.core.sync(editable(data));
  return { key: data.callId, wire: call.arguments, message: branch[index].message };
}
