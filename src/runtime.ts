import { readFileSync } from 'node:fs';
import { replacementReceipt } from './prompts.ts';
import { resolve } from 'node:path';
import {
  canonicalJson,
  currentIds,
  groupMessages,
  messageIdentity,
  messageSlices,
  normalizeMessageForKey,
  isComplete,
  selectRange,
  sourceMessages,
  type Edit,
  type Message,
  type Node,
  type State,
} from './messages.ts';
import { Storage } from './storage.ts';
import { readPoint, retainedState, type HistoryPoint } from './history.ts';
import { runtimeInternals } from './host-internals.ts';

export interface Change {
  start_id: string;
  end_id: string;
  replacement_file?: string | null;
  replacement_markdown?: string;
}

export { canonicalJson, messageSemanticFingerprint } from './messages.ts';

function groupIdentity(messages: Message[]): string {
  return canonicalJson(messages.map(normalizeMessageForKey).map((m) => [
    messageIdentity(m), m.role, m.calls, m.resultFor, m.isError, m.part, m.replacement,
    m.callContents, m.bodyContent, m.resultErrors,
    m.resultContents && Object.keys(m.resultContents).sort(),
  ]));
}

function contentKey(messages: Message[]): string {
  return canonicalJson(messages.map(normalizeMessageForKey));
}

function stripThinkingKey(messages: Message[]): string {
  return contentKey(messages.map((message) => Array.isArray(message.content)
    ? { ...message, content: message.content.filter((block) => block.type !== 'thinking') }
    : message));
}

export function stripThinkingKeyWithoutId(message: Message): string {
  return stripThinkingKey([{ ...message, id: '' }]);
}

function isRepresentationDowngradeOf(
  previous: Message[],
  next: Message[],
  downgradeIds?: ReadonlySet<string>,
): boolean {
  return previous.length === next.length && groupIdentity(previous) === groupIdentity(next) &&
    previous.every((message, i) => Boolean(downgradeIds?.has(next[i].id)) ||
      stripThinkingKey([message]) === stripThinkingKey([next[i]]));
}

export class Runtime {
  readonly storage: Storage;
  nextSummaryId(offset: number) {
    return `x${String(this.state.nextId + offset).padStart(6, '0')}`;
  }
  private state: State;
  private hostKeys = new Map<string, string>();
  private activeReplacements = new Set<string>();
  private readonly workspace: string;

  constructor(session: string, directory: string, workspace: string) {
    this.storage = new Storage(directory);
    this.state = this.storage.load(session);
    this.rebuildIndices();
    this.workspace = workspace;
    runtimeInternals.set(this, {
      sync: (messages, downgradeIds) => this.syncMessages(messages, downgradeIds),
    });
  }

  private rebuildIndices(): void {
    this.hostKeys.clear();
    this.activeReplacements.clear();
    for (const node of Object.values(this.state.nodes)) {
      if (node.hostKey !== undefined) this.hostKeys.set(node.hostKey, node.id);
    }
    for (const edit of this.state.edits) {
      if (edit.replacement) this.activeReplacements.add(edit.replacement);
    }
  }

  /** Host supplies its current messages, with stable message identities. */
  sync(messages: Message[]): Node[] {
    return this.syncMessages(messages);
  }

  private syncMessages(messages: Message[], downgradeIds?: ReadonlySet<string>): Node[] {
    const excluded = new Set(this.state.origin?.excludedParts ?? []);
    const pendingExcluded = new Set<string>();
    messages = messages.flatMap(messageSlices).filter((message) => {
      const call = message.calls?.[0];
      if (call) {
        if (excluded.has(messageIdentity(message))) {
          pendingExcluded.add(call);
          return false;
        }
        pendingExcluded.delete(call);
      }
      return !(message.resultFor && pendingExcluded.delete(message.resultFor));
    });
    const known = new Map<string, string>();
    const visitedHidden = new Set<string>();
    const markHidden = (id: string) => {
      const stack = [id];
      while (stack.length) {
        const cur = stack.pop()!;
        if (visitedHidden.has(cur)) continue;
        visitedHidden.add(cur);
        const node = this.state.nodes[cur];
        if (!node) continue;
        if (!node.messages && node.sources) {
          for (const sourceId of node.sources) stack.push(sourceId);
        }
      }
    };
    // Only suppress a duplicated source of an explicit host summary after
    // matching its raw revision. An edited message may share the same host ID.
    const coveredSources = new Set<string>();
    for (const { replacement } of messages) {
      if (!replacement) continue;
      if (!this.state.nodes[replacement]) throw new Error(`Unknown message node: ${replacement}`);
      markHidden(replacement);
      for (const sourceId of this.state.nodes[replacement].sources) {
        const stack = [sourceId];
        while (stack.length) {
          const cur = stack.pop()!;
          if (coveredSources.has(cur)) continue;
          coveredSources.add(cur);
          const node = this.state.nodes[cur];
          if (node && !node.messages) {
            for (const nested of node.sources) stack.push(nested);
          }
        }
      }
    }
    const covered = new Set(visitedHidden);
    const coveredOriginals = new Map<string, Message[]>();
    for (const id of covered) {
      for (const original of this.state.nodes[id].messages ?? []) {
        const identity = messageIdentity(original);
        const matches = coveredOriginals.get(identity) ?? [];
        matches.push(original);
        coveredOriginals.set(identity, matches);
      }
    }
    for (const id of currentIds(this.state)) {
      if (this.state.nodes[id].text !== undefined) markHidden(id);
    }
    for (const edit of this.state.edits) {
      if (!edit.insertAfter) {
        for (const id of edit.sources) markHidden(id);
      }
    }
    const previousBase = new Set(this.state.base);
    const receipts = this.state.receipts ?? {};
    const withoutThinking = new Map<string, string>();
    const incomplete = new Map<string, Node>();
    const hasDowngrades = Boolean(downgradeIds?.size && messages.some((message) => downgradeIds.has(message.id)));
    const revisions = new Map<string, Node[]>();
    for (const node of Object.values(this.state.nodes)) {
      if (!node.messages) continue;
      const content = contentKey(node.messages);
      if (!known.has(content) || previousBase.has(node.id)) known.set(content, node.id);
      const stripped = stripThinkingKey(node.messages);
      const existing = withoutThinking.get(stripped);
      if (!existing || previousBase.has(node.id) || (visitedHidden.has(node.id) && !previousBase.has(existing)))
        withoutThinking.set(stripped, node.id);
      if (!node.complete && !visitedHidden.has(node.id)) {
        if (previousBase.has(node.id)) incomplete.set(node.messages[0].id, node);
        continue;
      }
      if (!hasDowngrades) continue;
      const key = groupIdentity(node.messages);
      const candidates = revisions.get(key) ?? [];
      candidates.push(node);
      revisions.set(key, candidates);
    }
    const base: string[] = [];
    const added: Node[] = [];
    for (const group of groupMessages(messages, new Set(Object.keys(receipts)))) {
      if (group[0].replacement) {
        if (!coveredSources.has(group[0].replacement)) base.push(group[0].replacement);
        continue;
      }
      if (coveredOriginals.size && !isComplete(group) && group.every((m) =>
        coveredOriginals.get(messageIdentity(m))?.some((original) =>
          stripThinkingKey([m]) === stripThinkingKey([original]) ||
          (Boolean(downgradeIds?.has(m.id)) && isRepresentationDowngradeOf([original], [m], downgradeIds))))) continue;
      const key = contentKey(group);
      let id = known.get(key);
      let rewrite = false;
      if (downgradeIds?.size && group.some((m) => downgradeIds.has(m.id))) {
        const candidates = (revisions.get(groupIdentity(group)) ?? [])
          .filter((node) => isRepresentationDowngradeOf(node.messages!, group, downgradeIds));
        const live = candidates.filter((node) => previousBase.has(node.id));
        const exact = live.find((node) => contentKey(node.messages!) === key);
        if (exact) id = exact.id;
        else if (live.length === 1) {
          id = live[0].id;
          rewrite = true;
        } else if (!id && candidates.length === 1) {
          id = candidates[0].id;
          rewrite = true;
        }
      }
      if (!id && withoutThinking.size) {
        id = withoutThinking.get(stripThinkingKey(group));
        if (id && !visitedHidden.has(id)) rewrite = true;
      }
      if (!id) {
        const prefix = incomplete.get(group[0].id);
        if (prefix?.messages && prefix.messages.length < group.length &&
            isRepresentationDowngradeOf(prefix.messages, group.slice(0, prefix.messages.length), downgradeIds)) id = prefix.id;
        id ??= `r${String(this.state.nextId++).padStart(6, '0')}`;
        rewrite = true;
      }
      // Hidden revisions retain the snapshot's evidence even on a marked downgrade.
      if (rewrite && !visitedHidden.has(id)) {
        this.state.nodes[id] = {
          id,
          messages: structuredClone(group),
          sources: [],
          complete: isComplete(group),
        };
        added.push(this.state.nodes[id]);
      }
      if (!covered.has(id)) base.push(id);
    }
    this.state.base = base;
    this.storage.append(this.state, added);
    return this.view();
  }

  /** Anchor the correction at the current tail, leaving earlier summaries byte-for-byte intact. */
  appendCorrection(target: string, text: string, callId?: string, adopt = true) {
    const tail = this.view().at(-1);
    if (!tail) throw Error('No correction anchor');
    const body = `Correction to ${target}: ${text}`;
    // A hosted correction consumes only its own pending call.
    if (callId) {
      const edits = [{ start_id: tail.id, end_id: '@end', replacement_markdown: body }];
      return adopt ? this.replace(edits, undefined, callId) : this.prepare(edits, undefined, undefined, callId);
    }
    if (!tail.complete) throw Error('Finish pending tools before correcting a summary');
    const candidate = structuredClone(this.state);
    const id = this.nextSummaryId(0);
    const node: Node = { id, text: body, complete: true, sources: [] };
    candidate.nodes[id] = node;
    const edit = { sources: [tail.id], replacement: id, order: candidate.nextId++, insertAfter: true };
    candidate.edits.push(edit);
    const commit = this.storage.commit(candidate, [node]);
    if (adopt) this.adopt(commit);
    const messages = adopt ? this.view() : currentIds(candidate).map((key) => ({ ...candidate.nodes[key], commit }));
    return { messages, commit, changes: [edit] };
  }

  replace(
    changes: Change[],
    omittedCall?: string,
    activeCall?: string,
    receiptSuffix = '',
    rejectIdenticalSummary = false,
    explicitPreparation?: boolean,
  ): { messages: Node[]; commit: string; changes: Edit[] } {
    const candidate = this.prepare(
      changes,
      undefined,
      omittedCall,
      activeCall,
      receiptSuffix,
      rejectIdenticalSummary,
      explicitPreparation,
    );
    this.adopt(candidate.commit);
    return { messages: this.view(), commit: candidate.commit, changes: candidate.changes };
  }

  prepare(
    changes: Change[],
    hostKey?: string,
    omittedCall?: string,
    activeCall?: string,
    receiptSuffix = '',
    rejectIdenticalSummary = false,
    explicitPreparation?: boolean,
  ): { messages: Node[]; commit: string; changes: Edit[] } {
    if (!changes.length)
      throw new Error(
        'Replacement not applied: changes is empty. Provide at least one change. Current context unchanged.',
      );
    const current = currentIds(this.state);
    // The executing replacement is the sole permitted incomplete endpoint. No sibling
    // business call may be swallowed to make a tool block appear complete.
    const tail = current.at(-1);
    if (activeCall) {
      if (!changes.some((change) => change.end_id === '@end')) {
        throw new Error(
          'Replacement not applied: include a range ending at @end, including this replacement call. Current context unchanged.',
        );
      }
      const messages = tail ? this.state.nodes[tail].messages : undefined;
      if (
        !messages ||
        messages.length !== 1 ||
        messages[0].calls?.length !== 1 ||
        messages[0].calls[0] !== activeCall ||
        this.state.nodes[tail!].complete
      ) {
        throw new Error(
          'Replacement not applied: execute penro_context alone after other tools finish; its current call must be the last message. Current context unchanged.',
        );
      }
    }
    const indexById = new Map(current.map((id, i) => [id, i]));
    const used = new Set<string>();
    const prepared = changes.map((change, index) => {
      try {
        const end =
          change.end_id === '@end'
            ? activeCall
              ? tail
              : current.findLast((id) => this.state.nodes[id].complete)
            : change.end_id;
        if (end === undefined)
          throw new Error(
            'end_id="@end" has no completed node to select. Only completed nodes in the current index can be replaced.',
          );
        const sources = selectRange(current, change.start_id, end, indexById);
        for (const id of sources) {
          if (used.has(id))
            throw new Error(
              `Selected node ${JSON.stringify(id)} also belongs to an earlier change. Choose non-overlapping ranges.`,
            );
          if (!this.state.nodes[id].complete && !(activeCall && id === tail && change.end_id === '@end'))
            throw new Error(
              `Selected node ${JSON.stringify(id)} is not a complete tool-call/result group. Use find to select complete groups.`,
            );
          used.add(id);
        }
        const hasFile = change.replacement_file !== undefined;
        // Some tool clients emit an empty unused string alongside the chosen file.
        const hasText =
          change.replacement_markdown !== undefined &&
          !(hasFile && change.replacement_markdown.trim() === '');
        if (hasFile === hasText) {
          throw new Error(
            hasFile
              ? 'Both replacement_file and replacement_markdown were supplied. Supply only one.'
              : 'No replacement input was supplied. Provide replacement_file, replacement_markdown, or replacement_file=null for deletion.',
          );
        }
        let text: string | null;
        if (hasText) {
          text = change.replacement_markdown!;
        } else if (change.replacement_file === null) {
          text = null;
        } else {
          text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
            readFileSync(resolve(this.workspace, change.replacement_file!)),
          );
        }
        if (text !== null && !text.trim()) {
          const input = hasText
            ? 'replacement_markdown'
            : `replacement_file=${JSON.stringify(change.replacement_file)}`;
          throw new Error(
            `${input} is empty. Write a nonempty summary, or use replacement_file=null to delete.`,
          );
        }
        return { sources, text };
      } catch (error) {
        // Only preparation failures are known to leave the active context unchanged.
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(
          `Replacement not applied (changes[${index}]): ${reason}\nCurrent context unchanged. Current representation: ${resolve(this.storage.directory, 'active.json')}`,
          { cause: error },
        );
      }
    });
    if (rejectIdenticalSummary) {
      const ordinary = prepared.filter((_p, i) => changes[i].end_id !== '@end');
      const changesContent = ordinary.some(
        (p) => p.text === null || p.sources.length !== 1 || this.state.nodes[p.sources[0]].text !== p.text,
      );
      if (!changesContent)
        throw new Error(
          'Replacement not applied: each ordinary change resubmits exactly the same body for a single current summary. No retained content would change; only preparation would be removed. Current context is unchanged. Continue the user task; do not cosmetically rewrite the summary just to bypass this check.',
        );
    }
    const candidate = structuredClone(this.state);
    if (omittedCall) candidate.omittedCalls = [...(candidate.omittedCalls ?? []), omittedCall];
    const summaries: Node[] = [];
    for (const { sources, text } of prepared) {
      for (const id of sources) {
        const original = this.storage.firstCompleteOriginal(id);
        if (original) candidate.nodes[id] = original;
      }
      const order = candidate.nextId++;
      let replacement: string | null = null;
      if (text !== null) {
        replacement = `x${String(order).padStart(6, '0')}`;
        candidate.nodes[replacement] = { id: replacement, text, sources, complete: true, hostKey };
        summaries.push(candidate.nodes[replacement]);
      }
      candidate.edits.push({ sources, replacement, order });
    }
    if (activeCall)
      candidate.receipts = {
        ...candidate.receipts,
        [activeCall]:
          replacementReceipt(
            candidate.edits.slice(-changes.length),
            explicitPreparation === undefined ? undefined : changes.length - 1,
            explicitPreparation === true,
          ) + receiptSuffix,
      };
    const commit = this.storage.commit(candidate, summaries);
    const saved = this.storage.readVersion(commit);
    return {
      messages: currentIds(saved).map((id) => ({ ...saved.nodes[id], commit })),
      commit,
      changes: saved.edits.slice(-changes.length),
    };
  }

  adopt(commit: string): void {
    this.publishCandidate(this.storage.readVersion(commit), commit);
  }

  private publishCandidate(saved: State, commit: string): void {
    // Do not expose a successful edit/receipt if publishing its projection fails.
    // The commit object already exists; activate it only after publication succeeds.
    try {
      this.storage.publish(saved);
      this.storage.activate(commit);
    } catch (error) {
      this.storage.publish(this.state);
      throw error;
    }
    this.state = saved;
    this.rebuildIndices();
  }

  isActiveReplacement(id: string): boolean {
    return this.activeReplacements.has(id);
  }

  knownFallbackMessages(): { entries: { id: string; strippedKey: string }[] } {
    const entries: { id: string; strippedKey: string }[] = [];
    const rawNodes = Object.values(this.state.nodes)
      .filter((node) => node.messages && /^r\d+$/.test(node.id))
      .sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
    const seenFallback = new Set<string>();
    for (const node of rawNodes) {
      for (const message of node.messages!) {
        if (/^[0-9a-f]{64}:\d+$/.test(message.id) && !seenFallback.has(message.id)) {
          seenFallback.add(message.id);
          entries.push({ id: message.id, strippedKey: stripThinkingKeyWithoutId(message) });
        }
      }
    }
    return { entries };
  }

  /** Remove an unapplied hosted transaction while retaining its archived facts and allocated IDs. */
  discardPending(callId: string, commit?: string): void {
    this.alignPublished(callId, commit, new Set());
  }

  pendingEditSources(callId: string, commit?: string) {
    return this.storage.versionEditSources(commit, callId);
  }

  /** @internal Preserve only verified summaries if a host published part of a batch. */
  alignPublished(callId: string, commit: string | undefined, published: ReadonlySet<string>): void {
    if (!this.state.receipts?.[callId]) return;
    const target = commit ?? this.storage.findVersionWithReceipt(callId);
    const versions = this.storage.versions();
    const position = target ? versions.indexOf(target) : -1;
    if (position < 0) return;
    const saved = this.storage.versionMeta(versions[position])!;
    const previous = position > 0 ? this.storage.versionMeta(versions[position - 1]) : undefined;
    const priorOrders = new Set(previous?.edits.map((edit) => edit.order));
    const discarded = new Set(saved.edits.filter((edit) => !priorOrders.has(edit.order) &&
      !(edit.replacement && published.has(edit.replacement))).map((edit) => edit.order));
    const receipts = { ...this.state.receipts };
    delete receipts[callId];
    const edits = this.state.edits.filter((edit) => !discarded.has(edit.order));
    const nodes = { ...this.state.nodes };
    const visibleAfter = currentIds({ ...this.state, edits, nodes });
    for (const id of visibleAfter) {
      const latest = this.storage.latestOriginal(id);
      if (latest) nodes[id] = latest;
    }
    const candidate = {
      ...this.state,
      nodes,
      edits,
      receipts,
    };
    candidate.commit = this.storage.commit(candidate, [], 'Reconcile unapplied host edit');
    this.publishCandidate(candidate, candidate.commit);
  }

  get receipts(): Readonly<Record<string, string>> {
    return this.state.receipts ?? {};
  }

  get omittedCalls(): readonly string[] {
    return this.state.omittedCalls ?? [];
  }

  view(): Node[] {
    return structuredClone(
      currentIds(this.state).map((id) => {
        const node = this.state.nodes[id];
        return node.text === undefined ? node : { ...node, commit: this.state.commit };
      }),
    );
  }

  historicalNode(id: string): Node | undefined {
    const node = this.state.nodes[id];
    return node ? structuredClone(node) : undefined;
  }

  summaryIndex(): { id: string; file: string; sources: string[] }[] {
    return Object.values(this.state.nodes)
      .filter((n) => n.text !== undefined)
      .map((n) => ({ id: n.id, file: `representations/${n.id}.md`, sources: [...n.sources] }));
  }

  sources(id: string): Message[] {
    return structuredClone(sourceMessages(this.state, id, (source) => this.storage.firstCompleteOriginal(source)));
  }

  replacementFor(hostKey: string): string | undefined {
    return this.hostKeys.get(hostKey);
  }

  /** Map a host-selected region onto whole nodes in the effective list. */
  project(messages: Message[]): Node[] {
    const rawSelected = new Set<string>();
    const replSelected = new Set<string>();
    for (const message of messages.flatMap(messageSlices)) {
      if (message.replacement) replSelected.add(message.replacement);
      else rawSelected.add(messageIdentity(message));
    }
    const view = this.view();
    const selectedRawIds = new Set<string>();
    const claimedRawIdentities = new Set<string>();
    for (const node of view) {
      if (!node.messages) continue;
      const contains = (message: Message) => rawSelected.has(messageIdentity(message));
      if (node.messages.some(contains)) {
        if (!node.messages.every(contains)) {
          throw new Error(
            'Host compaction boundary cuts a contiguous tool block; retain the entire block or select all of it.',
          );
        }
        selectedRawIds.add(node.id);
        for (const message of node.messages) claimedRawIdentities.add(messageIdentity(message));
      }
    }
    const liveBase = new Set(this.state.base);
    type SummaryCoverage = {
      matched: boolean;
      allSelected: boolean;
      hasLiveLeaf: boolean;
      allLiveSelected: boolean;
    };
    const summaryMemo = new Map<string, SummaryCoverage>();
    const coverage = (id: string): SummaryCoverage => {
      const cached = summaryMemo.get(id);
      if (cached !== undefined) return cached;
      if (replSelected.has(id)) {
        const result: SummaryCoverage = { matched: true, allSelected: true, hasLiveLeaf: false, allLiveSelected: true };
        summaryMemo.set(id, result);
        return result;
      }
      const node = this.state.nodes[id];
      if (!node) throw new Error(`Unknown message node: ${id}`);
      let result: SummaryCoverage;
      if (node.messages) {
        const inLive = liveBase.has(id);
        let count = 0;
        for (const message of node.messages) {
          const identity = messageIdentity(message);
          if (rawSelected.has(identity) && !claimedRawIdentities.has(identity)) count++;
        }
        const matched = count > 0;
        const full = node.messages.length > 0 && count === node.messages.length;
        result = { matched, allSelected: full, hasLiveLeaf: inLive, allLiveSelected: !inLive || full };
      } else if (!node.sources.length) {
        result = { matched: false, allSelected: true, hasLiveLeaf: false, allLiveSelected: true };
      } else {
        let matched = false;
        let allSelected = true;
        let hasLiveLeaf = false;
        let allLiveSelected = true;
        for (const sourceId of node.sources) {
          const child = coverage(sourceId);
          if (child.matched) matched = true;
          if (!child.allSelected) allSelected = false;
          if (child.hasLiveLeaf) hasLiveLeaf = true;
          if (!child.allLiveSelected) allLiveSelected = false;
        }
        result = { matched, allSelected, hasLiveLeaf, allLiveSelected };
      }
      summaryMemo.set(id, result);
      return result;
    };
    return view.filter((node) => {
      if (node.messages) return selectedRawIds.has(node.id);
      const cov = coverage(node.id);
      return cov.matched && (cov.hasLiveLeaf ? cov.allLiveSelected : cov.allSelected);
    });
  }

  history(): string[] {
    return this.storage.versions();
  }

  versionOf(id: string): string | undefined {
    return this.storage.versionAtNode(id, true);
  }

  at(point: HistoryPoint): Node[] {
    const state = readPoint(this.state, this.storage, point);
    return structuredClone(currentIds(state).map((id) => ({ ...state.nodes[id], commit: state.commit })));
  }

  fork(options: { session: string; directory: string; point: HistoryPoint }): void {
    let boundary: number | undefined;
    const selected = retainedState(readPoint(this.state, this.storage, options.point, (sequence) => {
      boundary = sequence;
    }));
    const retained = Object.values(selected.nodes).flatMap((node) => node.messages ?? []);
    const sharedEnvelopes = new Set(retained.map((message) => message.id));
    const retainedParts = new Set(retained.map(messageIdentity));
    const excludedParts = new Set(this.state.origin?.excludedParts ?? []);
    for (const node of Object.values(this.state.nodes))
      for (const message of node.messages ?? []) {
        if (
          sharedEnvelopes.has(message.id) &&
          message.calls?.length &&
          !retainedParts.has(messageIdentity(message))
        ) {
          excludedParts.add(messageIdentity(message));
        }
      }
    const child: State = {
      ...selected,
      session: options.session,
      origin: {
        directory: this.storage.directory,
        session: this.state.session,
        commit: selected.commit,
        through: options.point.through,
        excludedParts: [...excludedParts],
      },
    };
    const storage = new Storage(options.directory);
    storage.seed(child, this.storage, boundary);
  }
}
