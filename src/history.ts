import { hasArchiveEntries } from './archive.ts';
import { applyEdit, currentIds, type Edit, type Node, type State } from './messages.ts';
import type { Storage } from './storage.ts';

export interface HistoryPoint {
  commit?: string;
  through?: string;
}

function completedGroup(node: Node): boolean {
  // Older projections could omit unmatched call IDs while retaining the tool blocks.
  return node.complete && !node.messages?.some(m =>
    Array.isArray(m.content) && m.content.filter(b => b.type === 'tool_call').length > (m.calls?.length ?? 0));
}

/** Read a saved version, or the moment a message first entered the conversation. */
export function readPoint(current: State, storage: Storage, point: HistoryPoint): State {
  let state = point.commit ? storage.readVersion(point.commit) : current;
  if (!point.through) return point.commit ? state : structuredClone(current);
  let id = point.through;
  let seed: State | undefined;
  let rawBase: string[] | undefined;
  if (!state.nodes[id]) {
    const matches = Object.values(state.nodes).filter((node) =>
      node.messages?.some((message) => message.id === id),
    );
    const eligible = matches.filter((node) =>
      node.messages?.some((message) => message.id === id && !message.calls?.length &&
        !(Array.isArray(message.content) && message.content.some(block => block.type === 'tool_call'))),
    );
    // A retry may first have been part of an open batch. Once a later
    // assistant starts, the same entry becomes a standalone completed group.
    const base = new Set(state.base);
    const endpoints = eligible.filter(n => completedGroup(n) && n.messages!.at(-1)!.id === id);
    let node = endpoints.find(n => base.has(n.id));
    if (!point.commit && endpoints.length > 1) {
      // A deleted checkpoint may still be in the raw base. Prefer the
      // visible revision, but require an actual position for its source.
      const located = (key: string) => (rawBase = storage.baseThrough(key)) !== undefined;
      const fromSources = (roots: Set<string>) => {
        for (const key of roots) for (const source of state.nodes[key].sources) roots.add(source);
        return endpoints.find(n => roots.has(n.id) && located(n.id));
      };
      const visibleOrder = currentIds(state);
      const visibleSet = new Set(visibleOrder);
      const current = new Set(visibleOrder);
      for (const key of current) for (const source of state.nodes[key].sources) current.add(source);
      const represented = endpoints.filter(n => current.has(n.id));
      let direct = false;
      node = undefined;
      if (state.edits.length) {
        node = endpoints.find(n => visibleSet.has(n.id)) ?? fromSources(visibleSet);
        if (node) direct = true;
      }
      node ??= endpoints.find(n => base.has(n.id)) ?? fromSources(base);
      if (!node) {
        node = endpoints.find(n => (seed = storage.forkSeedThrough(n.id)) !== undefined);
      }
      node ??= endpoints.findLast(n => located(n.id));
      if (node && !seed) seed = storage.forkSeedThrough(node.id);
      if (!direct && node && represented.length && !represented.some(r => r.id === node!.id)) {
        const candidateBases = seed ? currentIds(seed) : (rawBase ??= storage.baseThrough(node.id));
        if (candidateBases) {
          const repIds = new Set(represented.map(r => r.id));
          let repEnd = -1;
          for (let i = visibleOrder.length - 1; i >= 0; i--) {
            const subtree = new Set([visibleOrder[i]]);
            for (const key of subtree) for (const source of state.nodes[key].sources) subtree.add(source);
            if ([...repIds].some(rid => subtree.has(rid))) {
              repEnd = i;
              break;
            }
          }
          const expectedMsgs: NonNullable<Node['messages']>[number][] = [];
          const priorNodeIds = new Set<string>();
          let foundRep = false;
          const collectExpected = (key: string) => {
            if (foundRep) return;
            priorNodeIds.add(key);
            const item = state.nodes[key];
            if (item.messages) {
              expectedMsgs.push(...item.messages);
              if (repIds.has(key)) foundRep = true;
              return;
            }
            for (const src of item.sources) {
              collectExpected(src);
              if (foundRep) return;
            }
          };
          for (let i = 0; i <= repEnd && !foundRep; i++) collectExpected(visibleOrder[i]);

          const allKnownMsgIds = new Set<string>();
          for (const key of current) for (const m of state.nodes[key].messages ?? []) allKnownMsgIds.add(m.id);
          const sig = (m: NonNullable<Node['messages']>[number]) =>
            m.calls?.length
              ? `c:${m.calls.join('\0')}`
              : m.resultContents
                ? `r:${Object.keys(m.resultContents).sort().join('\0')}`
                : m.resultFor
                  ? `r:${m.resultFor}`
                  : undefined;
          let cursor = 0;
          const matchSequence = (msgs: readonly NonNullable<Node['messages']>[number][], allowToolSig: boolean) => {
            for (const cm of msgs) {
              const cmSig = allowToolSig && !allKnownMsgIds.has(cm.id) ? sig(cm) : undefined;
              let matched = false;
              while (cursor < expectedMsgs.length) {
                const em = expectedMsgs[cursor++];
                if (cm.id === em.id || (cmSig !== undefined && cmSig === sig(em))) {
                  matched = true;
                  break;
                }
              }
              if (!matched) return false;
            }
            return true;
          };
          const nodeMap = seed ? seed.nodes : state.nodes;
          const checkNode = (key: string, allowToolSig: boolean): boolean => {
            const item = nodeMap[key];
            if (!item) return false;
            if (item.messages) return matchSequence(item.messages, allowToolSig);
            if (!seed && !priorNodeIds.has(key)) return false;
            return item.sources.every(src => checkNode(src, false));
          };
          const valid = candidateBases.every((pid, idx) =>
            checkNode(pid, pid === node!.id || (!seed && idx === candidateBases.length - 1)),
          );
          if (!valid) throw Error('Ambiguous tool history. Choose an explicit group.');
        }
      }
    }
    node ??= endpoints.at(-1) ?? eligible[0];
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
  if (!completedGroup(state.nodes[id]))
    throw new Error('Select a completed message or complete tool group.');

  if (!point.commit && state.nodes[id].messages) {
    // The seed already isolated this exact prefix, including any fold spanning the raw boundary.
    seed ??= storage.forkSeedThrough(id);
    if (seed) {
      seed.nextId = Math.max(seed.nextId, current.nextId);
      return seed;
    }
    rawBase ??= storage.baseThrough(id);
    if (!rawBase) throw new Error(`No historical message position: ${id}`);
    state = structuredClone(current);
    const commit = storage.versionAtNode(id, false);
    const prior = commit ? storage.readVersion(commit) : undefined;
    const seedAfter = storage.skippedVersionAfter(commit, id);
    // Prior edits belong to the snapshot (plus any pre-boundary edits carried
    // across skipped ancestors by a fork seed), without rewinding completed tails.
    if (seedAfter) for (const [key, node] of Object.entries(seedAfter.nodes)) state.nodes[key] ??= node;
    if (prior) for (const [key, node] of Object.entries(prior.nodes)) state.nodes[key] ??= node;
    state.base = rawBase;
    const nodeOrder = Number(id.slice(1));
    const seedRecipients = seedAfter ? storage.directoryRecipients(seedAfter.commit) : undefined;
    const seedEdits = seedAfter
      ? seedAfter.edits
          .filter((edit) => edit.order >= (prior?.nextId ?? 0) && edit.order < nodeOrder)
          .map((edit): ForkEdit => {
            if (edit.replacement || (edit as ForkEdit).directoryRecipient !== undefined || !seedRecipients) return edit;
            const ids = seedRecipients.get(edit.order);
            return ids && ids.length <= 1 ? { directoryRecipient: ids[0] ?? null, ...edit } : edit;
          })
      : [];
    state.edits = [...(prior?.edits ?? []), ...seedEdits];
    const omitted = [...new Set([...(seedAfter?.omittedCalls ?? []), ...(prior?.omittedCalls ?? [])])];
    state.omittedCalls = omitted.length ? omitted : undefined;
    state.receipts = prior?.receipts || seedAfter?.receipts
      ? { ...seedAfter?.receipts, ...prior?.receipts }
      : undefined;
    state.receiptByMessage = prior?.receiptByMessage || seedAfter?.receiptByMessage
      ? { ...seedAfter?.receiptByMessage, ...prior?.receiptByMessage }
      : undefined;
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
  const selected = retainedState(state, storage);
  const replay = currentIds(selected);
  if (replay.length !== prefix.length || replay.some((node, i) => node !== prefix[i]))
    throw Error('Cannot isolate the selected historical prefix.');
  return selected;
}

/** Only a directly edited pending call can own a legacy receipt. A hosted
 * correction replaces that call with text instead of deleting it. */
export function ownedReceipts(state: State): Record<string, string> {
  const receipts = Object.assign(Object.create(null), state.receiptByMessage);
  // A legacy call-keyed entry belongs to the last hosted edit for that ID.
  // Resolve against the full history, never just the subset kept by a fork.
  const last = new Map<string, string>();
  for (const edit of state.edits) {
    if (edit.insertAfter || (edit.replacement && state.nodes[edit.replacement].hostKey)) continue;
    for (const id of edit.sources) {
      const node = state.nodes[id];
      const first = node.messages?.[0];
      if (!node.complete && node.messages?.length === 1 && first?.calls?.length === 1)
        last.set(first.calls[0], first.id);
    }
  }
  for (const [call, id] of last) {
    if (Object.hasOwn(state.receipts ?? {}, call)) receipts[id] ??= state.receipts![call];
  }
  return receipts;
}

const directorySuffix = /\n<penro_directory>\n[\s\S]*\n<\/penro_directory>$/;

// A thin fork can coalesce several transactions into one seed. Keep the
// recipient on retained deletions so a descendant need not guess it again.
type ForkEdit = Edit & { directoryRecipient?: string | null };

function directoryRecipients(state: State, storage?: Storage) {
  const known = storage?.directoryRecipients(state.commit);
  let possible: string[] | undefined;
  return (edit: ForkEdit) => {
    if (edit.directoryRecipient !== undefined) return edit.directoryRecipient ? [edit.directoryRecipient] : [];
    return known?.get(edit.order) ?? (possible ??= state.edits.flatMap(e =>
      e.replacement && !e.insertAfter ? [e.replacement] : []));
  };
}

/** Copy only the selected past and its sources; the parent's future stays there. */
export function retainedState(state: State, storage?: Storage): State {
  const keep = new Set<string>();
  function include(id: string): void {
    if (keep.has(id)) return;
    keep.add(id);
    state.nodes[id].sources.forEach(include);
  }
  state.base.forEach(include);
  let flow = [...state.base];
  const edits: ForkEdit[] = [];
  const clipped = new Set<number>();
  const isolationError = 'Cannot isolate a replacement spanning the historical boundary.';
  // Replay partial folds by their original IDs, but pass only their retained
  // inputs to the later deletion. The fold itself cannot enter the archive.
  let partial: Map<string, string[]> | undefined;
  let prunedNodeSources: Map<string, string[]> | undefined;
  const deletionInputs = new Set<string>();
  // A checkpoint can retain raw inputs absent from the host list. Track
  // folds that would run again if the host replayed those inputs.
  let latent: Set<string> | undefined;
  for (const edit of state.edits) {
    const next = applyEdit(flow, edit);
    if (next === flow) {
      if (edit.sources.some(id => keep.has(id) || latent?.has(id))) {
        if (!edit.replacement) throw Error(isolationError);
        if (!keep.has(edit.replacement)) (latent ??= new Set()).add(edit.replacement);
      }
      // A host may later replay the raw sources of a materialized summary.
      // Keep its creation edit even if clipping has stripped its directory.
      if (edit.replacement && !edit.insertAfter && keep.has(edit.replacement)) {
        const node = state.nodes[edit.replacement];
        if (node.hostKey === undefined && edit.sources.every(id => keep.has(id)))
          edits.push(edit);
      }
      if (!edit.replacement && edit.sources.some(id => hasArchiveEntries(state.nodes[id]))) clipped.add(edit.order);
      continue;
    }
    // A branch may contain only part of an earlier deletion. Never copy the
    // missing sources into its archive just because the edit still applies.
    const present = new Set(flow);
    let sources = edit.sources.filter(id => present.has(id));
    flow = next;
    // Legacy Pi 1.10+ archives could include empty standalone role==="system" delta nodes
    // inside an edit's sources; pruning those dead nodes on upgrade is not a branch split,
    // and stripping them from the retained summary ensures excluded nodes never enter child archives.
    const isEmptySystemNode = (id: string) => {
      const msgs = state.nodes[id]?.messages;
      return msgs?.length === 1 && msgs[0].role === 'system' && msgs[0].content === '';
    };
    const missingNonSystem = edit.sources.filter(id => !present.has(id) && !isEmptySystemNode(id));
    const prunedSystem = edit.sources.length !== sources.length && !missingNonSystem.length;
    const inherited = partial && sources.some(id => partial?.has(id));
    if (missingNonSystem.length || inherited) {
      if (missingNonSystem.some(id => hasArchiveEntries(state.nodes[id]))) clipped.add(edit.order);
      if (missingNonSystem.some(id => keep.has(id) || latent?.has(id)))
        throw Error(isolationError);
      if (edit.replacement) {
        if (edit.insertAfter || state.nodes[edit.replacement].hostKey !== undefined)
          throw Error(isolationError);
        (partial ??= new Map()).set(edit.replacement, sources);
        continue;
      }
      if (inherited) {
        const stack = sources.reverse();
        sources = [];
        while (stack.length) {
          const id = stack.pop()!;
          // Every sibling in the rewritten deletion must also replay from raw inputs.
          deletionInputs.add(id);
          const inputs = partial?.get(id);
          if (!inputs) sources.push(id);
          else for (let i = inputs.length - 1; i >= 0; i--) stack.push(inputs[i]);
        }
      }
    }
    edits.push({ ...edit, sources });
    if (edit.replacement) {
      if (prunedSystem) {
        (prunedNodeSources ??= new Map()).set(edit.replacement, sources);
        keep.add(edit.replacement);
        sources.forEach(include);
      } else {
        include(edit.replacement);
      }
    }
  }
  const affected = new Set<string>();
  if (partial || clipped.size || edits.some(edit => !edit.replacement)) {
    const recipients = directoryRecipients(state, storage);
    if (partial) {
      const created = new Set<string>();
      for (const id of flow) if (partial.has(id)) throw Error(isolationError);
      for (const id of partial.keys()) if (keep.has(id)) throw Error(isolationError);
      for (const { replacement, insertAfter } of state.edits)
        if (replacement && !insertAfter) created.add(replacement);
      for (const id of deletionInputs) {
        const node = state.nodes[id];
        if (!completedGroup(node) || node.hostKey !== undefined || (!node.messages && !created.has(id)))
          throw Error(isolationError);
        if (!partial.has(id)) for (const source of node.sources) deletionInputs.add(source);
      }

      // Native unwrapping can drop a directory's creation edit. Only follow
      // directories that can reach the fork, including via mixed deletions.
      const indexed = new Set(keep);
      for (let i = state.edits.length - 1; i >= 0; i--) {
        const edit = state.edits[i];
        if (edit.replacement) {
          if (edit.insertAfter || !indexed.has(edit.replacement) || !hasArchiveEntries(state.nodes[edit.replacement])) continue;
        } else if (!recipients(edit).some(id => indexed.has(id))) continue;
        for (const id of edit.sources) if (hasArchiveEntries(state.nodes[id])) indexed.add(id);
      }
      for (const id of indexed) {
        const node = state.nodes[id];
        if (node.hostKey === undefined && !created.has(id) && directorySuffix.test(node.text ?? ''))
          throw Error(isolationError);
      }
    }
    for (const edit of edits) {
      if (edit.replacement) continue;
      const ids = recipients(edit);
      if (ids.length <= 1) edit.directoryRecipient = keep.has(ids[0]) ? ids[0] : null;
    }
    // A later fold inherits its own sources' directories. Deleting a folded
    // summary instead transfers those entries to the deletion's recipient.
    const visited = new Set<string[]>();
    for (const edit of state.edits) {
      if (!clipped.has(edit.order) && !edit.sources.some(id => affected.has(id) && hasArchiveEntries(state.nodes[id])))
        continue;
      if (edit.replacement) {
        if (!edit.insertAfter) affected.add(edit.replacement);
      } else {
        const ids = recipients(edit);
        if (visited.has(ids)) continue;
        visited.add(ids);
        for (const id of ids) affected.add(id);
      }
    }
  }
  const nodes = Object.fromEntries([...keep].map((id) => {
    let node = state.nodes[id];
    const pruned = prunedNodeSources?.get(id);
    if (pruned) node = { ...node, sources: pruned };
    // A mixed edit can transfer deleted spans to another summary's index,
    // including through later folds. Its directory is not part of the summary
    // body and cannot safely be copied when its source range was truncated.
    if (affected.has(id) && node.text && !node.hostKey) {
      const text = node.text.replace(directorySuffix, '');
      return [id, { ...node, text }];
    }
    return [id, node];
  }));
  const calls = new Set<string>();
  const owned = ownedReceipts(state);
  const receiptByMessage: Record<string, string> = Object.create(null);
  const receipts: Record<string, string> = Object.create(null);
  for (const node of Object.values(nodes)) {
    for (const message of node.messages ?? []) {
      for (const call of message.calls ?? []) {
        calls.add(call);
        if (Object.hasOwn(owned, message.id)) receiptByMessage[message.id] = receipts[call] = owned[message.id];
      }
    }
  }
  const omittedCalls = state.omittedCalls?.filter((call) => calls.has(call));
  return { ...state, nodes, edits, receipts, receiptByMessage, omittedCalls };
}
