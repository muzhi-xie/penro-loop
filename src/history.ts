import { applyEdit, currentIds, type Edit, type Message, type Node, type State } from './messages.ts';
import { receiptMessage } from './prompts.ts';
import type { Storage } from './storage.ts';

export interface HistoryPoint {
  commit?: string;
  through?: string;
}

type Meta = Omit<State, 'nodes' | 'commit'>;

export interface HistoryIndex {
  applied: Map<string, { commit: string; call: string; sources: string[] }>;
  transfers: Map<string, string[]>;
  adopt(commit: string, meta: Meta, lookup: (id: string) => Node, parent?: Meta): void;
}

/** Only adopted changes can own a hosted call or transfer deleted evidence. */
export function historyIndex(): HistoryIndex {
  const applied: HistoryIndex['applied'] = new Map();
  const transfers = new Map<string, string[]>();
  function adopt(commit: string, meta: Meta, lookup: (id: string) => Node, parent?: Meta) {
    const previous = parent?.edits.at(-1)?.order;
    const start = previous ? meta.edits.findLastIndex((edit) => edit.order <= previous) + 1 : 0;
    const batch = meta.edits.slice(start);
    // In a multi-range fold the first summary also indexes the deleted ranges.
    const primary = batch.find((edit) => edit.replacement)?.replacement;
    const summary = primary && lookup(primary);
    if (primary && summary && !summary.evidence) {
      const deleted = batch.flatMap((edit) =>
        edit.replacement ? [] : edit.sources.filter((id) => lookup(id).complete),
      );
      if (deleted.length) transfers.set(primary, deleted);
    }
    const id = meta.base.at(-1);
    if (!id) return;
    const tail = lookup(id);
    if (tail.complete || tail.messages?.length !== 1) return;
    const [message] = tail.messages;
    if (message.calls?.length !== 1 || !Object.hasOwn(meta.receipts ?? {}, message.calls[0])) return;
    if (!batch.some((edit) => !edit.insertAfter && edit.sources.includes(id))) return;
    const sources = batch.flatMap((edit) => edit.sources).filter((source) => source !== id);
    applied.set(message.id, { commit, call: message.calls[0], sources });
  }
  return { applied, transfers, adopt };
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
    state = storage.loadThrough(current.session, id);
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
  const selected = retainedState(state, (id) => state.nodes[id]);
  const replay = currentIds(selected);
  if (replay.length !== prefix.length || replay.some((node, i) => node !== prefix[i]))
    throw Error('Cannot isolate the selected historical prefix.');
  return selected;
}

export function forkState(
  current: State,
  storage: Storage,
  index: HistoryIndex,
  { session, point, messages }: { session: string; point: HistoryPoint; messages?: readonly Message[] },
  hostGroups: (state: State, messages: readonly Message[]) => { groups: Message[][]; known: Map<string, string> },
): State {
  // A host can explicitly select the unedited branch and share originals newer than its edit head.
  let state = current;
  if (point.through || (!messages && point.commit)) state = readPoint(current, storage, point);
  else if (messages && Object.hasOwn(point, 'commit') && point.commit !== current.commit)
    state = storage.load(current.session, { commit: point.commit });
  if (messages) {
    const { groups, known } = hostGroups(state, messages);
    const ids: string[] = [];
    for (const group of groups) {
      const { replacement } = group[0];
      if (replacement && !state.nodes[replacement].text) continue;
      const id = replacement ?? known.get(JSON.stringify(group));
      if (id) ids.push(id);
    }
    state = projectedState(state, ids, !!point.through, index);
  }
  return {
    ...state,
    session,
    origin: {
      directory: storage.directory,
      session: current.session,
      commit: state.commit,
      through: point.through,
      excludedParts: current.origin?.excludedParts,
    },
  };
}

/** Keep only edits whose entire source graph is authorized by the child. */
function projectedState(state: State, groups: string[], through: boolean, index: HistoryIndex): State {
  const allowed = new Set<string>();
  function allow(id: string) {
    if (allowed.has(id)) return;
    allowed.add(id);
    state.nodes[id].sources.forEach(allow);
  }
  groups.forEach(allow);
  const dependencies = new Map<string, string[]>();
  const receipts = new Map<string, string>();
  // Hosted arguments can contain the whole correction; the receipt belongs to the same call.
  for (const node of Object.values(state.nodes)) {
    const message = node.messages?.[0];
    if (message && !node.complete) {
      const call = message.calls?.[0];
      if (call && Object.hasOwn(state.receipts ?? {}, call)) {
        const applied = index.applied.get(message.id);
        if (applied && !dependencies.has(node.id)) dependencies.set(node.id, applied.sources);
        receipts.set(receiptMessage(state.receipts![call]), node.id);
      }
    }
    if (!node.text) continue;
    const [source] = node.sources;
    const hosted = node.sources.length === 1 && !state.nodes[source].complete;
    // Old journals only named the target in the generated correction header.
    const target = node.correctionTarget ??
      ((!source || hosted) && /^Correction to ([rx]\d+): /.exec(node.text)?.[1]);
    if (target) {
      dependencies.set(node.id, [target]);
      if (hosted) dependencies.set(source, [target]);
    }
  }
  for (const id of groups) {
    const content = state.nodes[id].messages?.[0].content;
    const invocation = typeof content === 'string' && receipts.get(content);
    if (invocation) dependencies.set(id, [invocation]);
  }
  for (const edit of state.edits) {
    if (edit.insertAfter && edit.replacement) dependencies.get(edit.replacement)?.push(...edit.sources);
  }
  const valid = new Map<string, boolean>();
  function matches(id: string): boolean {
    if (valid.has(id)) return valid.get(id)!;
    valid.set(id, false);
    const node = state.nodes[id];
    const keep = !!node && (node.messages ? allowed.has(id) : node.sources.every(matches)) &&
      ((node.evidence ?? index.transfers.get(id))?.every(matches) ?? true) &&
      (dependencies.get(id)?.every(matches) ?? true);
    valid.set(id, keep);
    return keep;
  }
  const base = (through ? state.base : groups).filter(matches);
  const edits = state.edits.filter((edit) =>
    edit.sources.every(matches) && (!edit.replacement || matches(edit.replacement)),
  );
  return { ...state, base, edits };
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
