import { currentIds, sourceMessages, type State } from '../src/messages.ts';
import type { Message, Node, PenroLoop } from '../src/spi.ts';
import { Storage } from '../src/storage.ts';
import { blocks, canonical, render, type Host } from './omp-messages.ts';
import { relocate } from './omp-offload.ts';

export function detached(messages: Host[]) {
  // OMP preserves this marker on context clones, including keyed /aside and /btw histories.
  return messages.some(m => Object.getOwnPropertySymbols(m).some(key =>
    key.description === 'agent.message.sideRequestStart' && Reflect.get(m, key) === true)) ||
    messages.every(m => m.role === 'custom' || m.role === 'system' || (m.role === 'user' && m.steering));
}

export const callKey = (id: string, wire: string) => `${id}:${wire}`;

// An assistant can have several result children after a retry. Only the successful path owns an edit.
function* completed(branch: Host[]) {
  let result: Host | undefined;
  for (let i = branch.length - 1; i >= 0; i--) {
    const row = branch[i];
    if (row.type === 'reset_boundary') break;
    if (row.type !== 'message' || row.message.role === 'custom') continue;
    const m = row.message;
    if (result && m.role === 'assistant') {
      const call = blocks(m).find(b => b.type === 'toolCall' && b.name === 'penro_context' &&
        b.arguments?.action === 'replace' && b.id === result?.toolCallId);
      if (call) yield { key: callKey(row.id + ':0', call.id), commit: result.details?.commit };
    }
    result = m.role === 'toolResult' && !m.isError ? m : undefined;
  }
}

const lastCall = (receipts?: Record<string, string>) => Object.keys(receipts ?? {}).at(-1);

// Only navigation and fork need saved versions. Never trust a commit number by itself:
// a child's versions can have different numbers from those in the copied transcript.
export function selectedVersion(storage: Storage, branch: Host[], known = new Map<string, string>()) {
  const candidates = completed(branch);
  const head = candidates.next().value;
  if (!head) return;
  const version = known.get(head.key) ?? head.commit;
  if (typeof version === 'string' && /^v\d+$/.test(version)) {
    try {
      const saved = storage.readVersion(version);
      if (lastCall(saved.receipts) === head.key) return saved;
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith('Unknown saved version:')) throw error;
    }
  }
  // A filtered fork may renumber versions. Resolve these by the hosted call identity.
  const keys = new Set([head.key, ...Array.from(candidates, c => c.key)]);
  for (const commit of storage.versions().reverse()) {
    const saved = storage.readVersion(commit);
    const key = lastCall(saved.receipts);
    if (key) known.set(key, commit);
    if (key && keys.has(key)) return saved;
  }
}

interface Projection {
  branch: Host[];
  length: number;
  revision: number;
  model: Host;
  head?: string;
  originals: Map<string, Host>;
  nodes: Node[];
}
const synced = new WeakMap<PenroLoop, Projection>();

export function sync(sdk: Host, ctx: Host, core: PenroLoop, callId?: string) {
  const sm = ctx.sessionManager;
  const branch = sm.getModelBranchView();
  const data = canonical(sdk, ctx, callKey, core.receipts, callId, branch);
  relocate(data.records, core);
  const nodes = core.sync(data.records);
  synced.set(core, {
    branch, length: branch.length, revision: sm.bodyRevision, model: ctx.model,
    head: completed(branch).next().value?.key, originals: data.originals, nodes,
  });
  return data.callId;
}

export function remember(core: PenroLoop, key: string, commit: string, known: Map<string, string>) {
  known.set(key, commit);
  synced.delete(core);
}

// A branch change transfers ownership to a new session instance. Activate only standard versions;
// the unedited branch needs a normal empty checkpoint because the SPI has no 'unadopt' operation.
export function selectBranch(ctx: Host, core: PenroLoop, known: Map<string, string>) {
  const branch = ctx.sessionManager.getModelBranchView();
  const current = lastCall(core.receipts);
  const head = completed(branch).next().value;
  if (head?.key === current || head?.key === synced.get(core)?.head && synced.has(core)) return false;
  if (!current && !known.size && !core.history().length) return false;
  const storage = new Storage(core.archive);
  const selected = selectedVersion(storage, branch, known);
  if (lastCall(selected?.receipts) === current) return false;
  let commit = selected?.commit ?? known.get('');
  const session = ctx.sessionManager.getSessionId();
  const { nextId } = storage.load(session);
  const empty = { session, base: [], edits: [], nodes: {}, nextId };
  if (!commit) {
    commit = storage.commit(empty, []);
    known.set('', commit);
  }
  // A pending call on one path must not be completed in-place by a sibling's failed retry.
  storage.publish(empty);
  storage.activate(commit);
  return true;
}

function preview(records: Message[], saved: State | undefined) {
  const hidden = new Set<string>();
  const nodes: Node[] = [];
  if (saved) {
    for (const edit of saved.edits) {
      for (const id of edit.sources) {
        for (const m of saved.nodes[id].messages ?? []) hidden.add(m.id);
      }
    }
    for (const id of currentIds(saved)) {
      const node = saved.nodes[id];
      if (node.text !== undefined) nodes.push(node);
    }
  }
  nodes.push({ id: '', messages: records.filter(m => !hidden.has(m.id)), complete: true, sources: [] });
  return nodes;
}

// OMP also calls context for export, compaction prefixes and before a queued turn_end has drained.
export function project(sdk: Host, ctx: Host, core: PenroLoop, request: Host[], known: Map<string, string>) {
  const sm = ctx.sessionManager, branch = sm.getModelBranchView();
  const last = synced.get(core);
  if (last && last.branch === branch && last.length === branch.length && last.model === ctx.model &&
      last.revision !== undefined && last.revision === sm.bodyRevision)
    return render(request, last.originals, last.nodes, id => core.sources(id));
  const head = completed(branch).next().value;
  if (last && last.branch === branch && last.length <= branch.length && last.model === ctx.model &&
      last.revision === sm.bodyRevision && head?.key === last.head)
    return render(request, last.originals, last.nodes, id => core.sources(id));
  const saved = head ? selectedVersion(new Storage(core.archive), branch, known) : undefined;
  const { records, originals } = canonical(sdk, ctx, callKey, saved?.receipts ?? {}, undefined, branch);
  relocate(records, core);
  return render(request, originals, preview(records, saved), id => sourceMessages(saved!, id));
}
