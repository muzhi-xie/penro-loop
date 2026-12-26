import { applyEdit, currentIds, type Edit, type State } from './messages.ts';
import type { Storage } from './storage.ts';

export interface HistoryPoint {
  commit?: string;
  through?: string;
}

/** Read a saved version, or the moment a message first entered the conversation. */
export function readPoint(current: State, storage: Storage, point: HistoryPoint): State {
  let state = point.commit ? storage.readVersion(point.commit) : structuredClone(current);
  if (!point.through) return state;
  let id = point.through;
  if (!state.nodes[id]) {
    const matches = Object.values(state.nodes).filter((node) =>
      node.messages?.some((message) => message.id === id),
    );
    const node = matches.find((node) =>
      node.messages?.some((message) => message.id === id && !message.calls?.length &&
        !(Array.isArray(message.content) && message.content.some(block => block.type === 'tool_call'))),
    );
    if (!node && matches.length)
      throw new Error(
        'This assistant message starts tool calls. Choose a completed tool-result message or its current pair ID as the history boundary.',
      );
    if (!node) throw new Error(`Unknown historical message: ${id}`);
    if (node.messages!.at(-1)!.id !== id)
      throw new Error(
        'History boundary is inside a contiguous tool block; choose its last result or complete block ID.',
      );
    id = node.id;
  }
  // Older projections could omit unmatched call IDs while retaining the tool
  // blocks. Never use such a partial revision as a completed fork boundary.
  if (!state.nodes[id].complete || state.nodes[id].messages?.some(m =>
    Array.isArray(m.content) && m.content.filter(b => b.type === 'tool_call').length > (m.calls?.length ?? 0)))
    throw new Error('Select a completed message or complete tool group.');

  if (!point.commit && state.nodes[id].messages) {
    const commit = storage.versionAtNode(id, false);
    const prior = commit ? storage.readVersion(commit) : undefined;
    if (prior) Object.assign(state.nodes, prior.nodes);
    state.base = storage.baseThrough(id);
    state.edits = prior?.edits ?? [];
    state.omittedCalls = prior?.omittedCalls;
    state.receipts = prior?.receipts;
    state.receiptByMessage = prior?.receiptByMessage;
    state.commit = prior?.commit;
  } else if (!point.commit) {
    const commit = storage.versionAtNode(id, true);
    if (!commit) throw new Error(`No version contains summary: ${id}`);
    state = storage.readVersion(commit);
  }

  const visible = currentIds(state);
  const end = visible.indexOf(id);
  if (end < 0) throw new Error('The selected message is not visible at this version.');
  const prefix = visible.slice(0, end + 1);
  // Trace the prefix back through edits. Appended corrections have no raw
  // position of their own and must follow their anchor only when selected.
  const needed = new Set(prefix);
  for (const edit of state.edits.toReversed()) {
    if (edit.replacement && needed.has(edit.replacement))
      for (const source of edit.sources) needed.add(source);
  }
  const last = state.base.findLastIndex((source) => needed.has(source));
  state.base = state.base.slice(0, last + 1);
  state.edits = state.edits.filter((edit) => !edit.insertAfter || (edit.replacement && needed.has(edit.replacement)));
  const selected = retainedState(state);
  const replay = currentIds(selected);
  if (replay.length !== prefix.length || replay.some((node, i) => node !== prefix[i]))
    throw Error('Cannot isolate the selected historical prefix.');
  return selected;
}

/** Copy only the selected past and its sources; the parent's future stays there. */
export function retainedState(state: State): State {
  let flow = [...state.base];
  const edits: Edit[] = [];
  for (const edit of state.edits) {
    const next = applyEdit(flow, edit);
    if (next === flow) continue;
    // A branch may contain only part of an earlier deletion. Never copy the
    // missing sources into its archive just because the edit still applies.
    const present = new Set(flow);
    const sources = edit.sources.filter(id => present.has(id));
    if (sources.length !== edit.sources.length && edit.replacement)
      throw new Error('Cannot isolate a replacement spanning the historical boundary.');
    edits.push({ ...edit, sources });
    flow = next;
  }
  const keep = new Set<string>();
  function include(id: string): void {
    if (keep.has(id)) return;
    keep.add(id);
    state.nodes[id].sources.forEach(include);
  }
  state.base.forEach(include);
  edits.forEach((edit) => {
    edit.sources.forEach(include);
    if (edit.replacement) include(edit.replacement);
  });
  const nodes = Object.fromEntries([...keep].map((id) => [id, state.nodes[id]]));
  const calls = new Set<string>();
  const deleted = new Set(edits.flatMap(edit => edit.replacement ? [] : edit.sources));
  const receiptByMessage: Record<string, string> = Object.create(null);
  const receipts: Record<string, string> = Object.create(null);
  for (const node of Object.values(nodes)) {
    for (const message of node.messages ?? []) {
      for (const call of message.calls ?? []) {
        calls.add(call);
        if (Object.hasOwn(state.receiptByMessage ?? {}, message.id)) {
          receiptByMessage[message.id] = receipts[call] = state.receiptByMessage![message.id];
        } else if (deleted.has(node.id) && !node.complete && Object.hasOwn(state.receipts ?? {}, call)) {
          receipts[call] = state.receipts![call];
        }
      }
    }
  }
  const omittedCalls = state.omittedCalls?.filter((call) => calls.has(call));
  return { ...state, nodes, edits, receipts, receiptByMessage, omittedCalls };
}
