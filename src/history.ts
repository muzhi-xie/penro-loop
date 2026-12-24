import { applyEdit, currentIds, type Edit, type Node, type State } from './messages.ts';
import type { Storage } from './storage.ts';

export interface HistoryPoint {
  commit?: string;
  through?: string;
}

/** Read a saved version, or the moment a message first entered the conversation. */
export function readPoint(current: State, storage: Storage, point: HistoryPoint): State {
  let state = point.commit ? storage.readVersion(point.commit) : current;
  if (!point.through) return point.commit ? state : structuredClone(state);
  let id = point.through;
  if (!state.nodes[id]) {
    const matches = Object.values(state.nodes).filter((node) =>
      node.messages?.some((message) => message.id === id),
    );
    const node = matches.find((node) =>
      node.messages?.some((message) => message.id === id && !message.calls?.length),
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
  if (!state.nodes[id].complete) throw new Error('Select a completed message or complete tool group.');

  if (!point.commit && state.nodes[id].messages) {
    state = storage.load(current.session, storage.baseThrough(id));
  } else if (!point.commit) {
    const commit = storage.versionAtNode(id);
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
  const selected = retainedState(state, (id) => state.nodes[id]);
  const replay = currentIds(selected);
  if (replay.length !== prefix.length || replay.some((node, i) => node !== prefix[i]))
    throw Error('Cannot isolate the selected historical prefix.');
  return selected;
}

/** Keep only edits whose entire source graph is authorized by the child. */
export function projectedState(
  state: State, groups: string[], through: boolean, dependencies: Map<string, string[]>,
): State {
  const allowed = new Set(groups);
  const valid = new Map<string, boolean>();
  function matches(id: string): boolean {
    if (valid.has(id)) return valid.get(id)!;
    const node = state.nodes[id];
    const keep = !!node && (node.messages ? allowed.has(id) : node.sources.every(matches)) &&
      ((node.evidence ?? dependencies.get(id))?.every(matches) ?? true);
    valid.set(id, keep);
    return keep;
  }
  const base = (through ? state.base : groups).filter(matches);
  const edits = state.edits.filter((edit) =>
    edit.sources.every(matches) && (!edit.replacement || matches(edit.replacement)),
  );
  return retainedState({ ...state, base, edits }, (id) => state.nodes[id]);
}

/** Copy only the selected past and its sources; the parent's future stays there. */
export function retainedState(state: Omit<State, 'nodes'>, lookup: (id: string) => Node): State {
  let flow = [...state.base];
  const edits: Edit[] = [];
  for (const edit of state.edits) {
    const next = applyEdit(flow, edit);
    if (next === flow) continue;
    flow = next;
    edits.push(edit);
  }
  const nodes: State['nodes'] = {};
  function include(id: string): void {
    if (Object.hasOwn(nodes, id)) return;
    nodes[id] = lookup(id);
    nodes[id].sources.forEach(include);
  }
  state.base.forEach(include);
  edits.forEach((edit) => {
    edit.sources.forEach(include);
    if (edit.replacement) include(edit.replacement);
  });
  const calls = new Set(
    Object.values(nodes).flatMap((node) => node.messages?.flatMap((message) => message.calls ?? []) ?? []),
  );
  const receipts = Object.fromEntries(
    Object.entries(state.receipts ?? {}).filter(([call]) => calls.has(call)),
  );
  const omittedCalls = state.omittedCalls?.filter((call) => calls.has(call));
  return { ...state, nodes, edits, receipts, omittedCalls };
}
