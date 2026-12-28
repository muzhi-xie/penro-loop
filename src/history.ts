import { currentIds, replayEdits, type State } from './messages.ts';
import type { Storage } from './storage.ts';

export interface HistoryPoint {
  commit?: string;
  through?: string;
}

/** Read a saved version, or the moment a message first entered the conversation. */
export function readPoint(current: State, storage: Storage, point: HistoryPoint, onBoundary?: (sequence: number) => void): State {
  let state = point.commit ? storage.readVersion(point.commit) : structuredClone(current);
  if (point.commit) {
    const seq = storage.sequenceOfVersion(point.commit);
    if (seq !== undefined) onBoundary?.(seq);
  }
  if (!point.through) return state;
  let id = point.through;
  if (!state.nodes[id]) {
    const matches = Object.values(state.nodes).filter((node) =>
      node.messages?.some((message) => message.id === id),
    );
    const boundaries = matches.filter((node) =>
      node.messages?.some((message) => message.id === id && !message.calls?.length),
    );
    const visible = point.commit ? new Set(currentIds(state)) : undefined;
    const node = boundaries.find((n) => n.complete && visible?.has(n.id)) ??
      boundaries.find((n) => n.complete) ?? boundaries[0];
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
    const nodeNum = Number(id.slice(1));
    const versions = storage.versions();
    const priorIdx = versions.findLastIndex((commit) => storage.versionMeta(commit)!.nextId <= nodeNum);
    const prior = priorIdx >= 0 ? storage.readVersion(versions[priorIdx]) : undefined;
    const nextCommit = versions[priorIdx + 1];
    const nextMeta = nextCommit ? storage.versionMeta(nextCommit) : undefined;
    const { base, sequence } = storage.baseThroughWithSequence(id);
    onBoundary?.(sequence);
    const originals = storage.originalsAt(sequence);
    // A tool group can first enter the live list before its last result arrives.
    if (!originals[id]?.complete) {
      const complete = storage.firstCompleteOriginal(id);
      if (!complete) throw new Error('Select a completed message or complete tool group.');
      originals[id] = complete;
    }
    state.nodes = { ...prior?.nodes, ...originals };
    // An explicit summary can be newer than the raw boundary in a fork's
    // seed list. Follow only its sources, never importing the later revision.
    const unwind = (source: string): string[] => {
      if (!source.startsWith('x') || Number(source.slice(1)) <= nodeNum) return [source];
      const summary = current.nodes[source] ?? (nextCommit && storage.versionNodes(nextCommit, [source])[source]);
      if (!summary) throw Error('Missing historical summary: ' + source);
      return summary.sources.flatMap(unwind);
    };
    state.base = base.flatMap(unwind);
    const missing = state.base.filter((source) => !state.nodes[source] && source.startsWith('x'));
    if (missing.length && nextCommit) Object.assign(state.nodes, storage.versionNodes(nextCommit, missing));
    // A fork can omit an ancestor with unrelated facts. Recover only the older
    // edits and their pinned revisions from the first version carrying them.
    const inherited = nextMeta?.edits.filter((edit) => edit.order < nodeNum);
    if (nextMeta && inherited && inherited.length > (prior?.edits.length ?? 0)) {
      const ids = inherited.flatMap((edit) => edit.replacement ? [...edit.sources, edit.replacement] : edit.sources);
      Object.assign(state.nodes, storage.versionNodes(nextCommit, ids));
      state.edits = inherited;
      state.omittedCalls = nextMeta.omittedCalls;
      state.receipts = nextMeta.receipts;
    } else {
      // Edits own their hidden source revisions even if the host later pruned them.
      if (prior) for (const edit of prior.edits) {
        if (edit.insertAfter) continue;
        for (const source of edit.sources) state.nodes[source] = prior.nodes[source];
      }
      state.edits = prior?.edits ?? [];
      state.omittedCalls = prior?.omittedCalls;
      state.receipts = prior?.receipts;
    }
    state.commit = prior?.commit;
  } else if (!point.commit) {
    const commit = storage.versionAtNode(id, true);
    if (!commit) throw new Error(`No version contains summary: ${id}`);
    state = storage.readVersion(commit);
    const seq = storage.sequenceOfVersion(commit);
    if (seq !== undefined) onBoundary?.(seq);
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
  if (!point.commit && state.nodes[id].messages) {
    const nodeNum = Number(id.slice(1));
    // A raw node allocated after this boundary belongs to a later semantic edit.
    if (selected.base.some((source) => source.startsWith('r') && Number(source.slice(1)) > nodeNum))
      throw Error('Cannot isolate the selected historical prefix.');
  }
  const replay = currentIds(selected);
  if (replay.length !== prefix.length || replay.some((node, i) => node !== prefix[i]))
    throw Error('Cannot isolate the selected historical prefix.');
  return selected;
}

/** Copy only the selected past and its sources; the parent's future stays there. */
export function retainedState(state: State): State {
  const { applied: edits } = replayEdits(state.base, state.edits);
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
  const calls = new Set(
    Object.values(nodes).flatMap((node) => node.messages?.flatMap((message) => message.calls ?? []) ?? []),
  );
  const receipts = Object.fromEntries(
    Object.entries(state.receipts ?? {}).filter(([call]) => calls.has(call)),
  );
  const omittedCalls = state.omittedCalls?.filter((call) => calls.has(call));
  return { ...state, nodes, edits, receipts, omittedCalls };
}
