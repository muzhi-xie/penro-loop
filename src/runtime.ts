import { readFileSync } from 'node:fs';
import { receiptMessage, replacementReceipt } from './prompts.ts';
import { resolve } from 'node:path';
import {
  currentIds,
  groupMessages,
  messageIdentity,
  messageSlices,
  isComplete,
  selectRange,
  sourceMessages,
  type Edit,
  type Message,
  type Node,
  type State,
} from './messages.ts';
import { Storage } from './storage.ts';
import { projectedState, readPoint, retainedState, type HistoryPoint } from './history.ts';
import { movedPreview, rehomeArchive } from './fork-archive.ts';

export interface Change {
  start_id: string;
  end_id: string;
  replacement_file?: string | null;
  replacement_markdown?: string;
}

function resultText({ role, content }: Message): string | undefined {
  if (role !== 'toolResult') return;
  if (typeof content === 'string') return content;
  const first = content[0];
  if (first?.type === 'text' && typeof first.text === 'string') return first.text;
}

function matchHost(state: State, input: readonly Message[], directory: string) {
  const known = new Map<string, string>();
  const previews = state.origin ? new Map<string, string>() : undefined;
  for (const node of Object.values(state.nodes)) {
    if (!node.messages) continue;
    known.set(JSON.stringify(node.messages), node.id);
    // Hosts replay the original paths even after a fork has copied the evidence.
    if (!previews) continue;
    for (const message of node.messages) {
      const text = resultText(message);
      if (text) previews.set(message.id, text);
    }
  }
  const records = !previews?.size ? input : input.map((message) => {
    const retained = previews.get(message.id);
    if (!retained) return message;
    const text = resultText(message);
    if (!text || !movedPreview(text, retained, directory)) return message;
    const { content } = message;
    return { ...message, content: typeof content === 'string' ? retained
      : content.with(0, { ...content[0], text: retained }) };
  });
  return { known, records };
}

export class Runtime {
  readonly storage: Storage;
  nextSummaryId(offset: number) {
    return `x${String(this.state.nextId + offset).padStart(6, '0')}`;
  }
  private state: State;
  private alternate?: { saved: State; live?: State };
  private readonly applied = new Map<string, { commit: string; call: string; sources: string[] }>();
  private readonly transfers = new Map<string, string[]>();
  private readonly workspace: string;

  constructor(session: string, directory: string, workspace: string) {
    this.storage = new Storage(directory, (commit, meta, lookup, parent) => {
      const previous = parent?.edits.at(-1)?.order;
      const start = previous ? meta.edits.findLastIndex((edit) => edit.order <= previous) + 1 : 0;
      const batch = meta.edits.slice(start);
      // In a multi-range fold the first summary also indexes the deleted ranges.
      const primary = batch.find((edit) => edit.replacement)?.replacement;
      const summary = primary && lookup(primary);
      if (primary && summary && !summary.evidence && summary.text?.endsWith('</penro_directory>')) {
        const deleted = batch.flatMap((edit) =>
          edit.replacement ? [] : edit.sources.filter((id) => lookup(id).complete),
        );
        if (deleted.length) this.transfers.set(primary, deleted);
      }
      const id = meta.base.at(-1);
      if (!id) return;
      const tail = lookup(id);
      if (tail.complete || tail.messages?.length !== 1) return;
      const [message] = tail.messages;
      if (message.calls?.length !== 1 || !Object.hasOwn(meta.receipts ?? {}, message.calls[0])) return;
      if (!batch.some((edit) => !edit.insertAfter && edit.sources.includes(id))) return;
      const sources = batch.flatMap((edit) => edit.sources).filter((source) => source !== id);
      this.applied.set(message.id, { commit, call: message.calls[0], sources });
    });
    this.state = this.storage.load(session);
    this.workspace = workspace;
  }

  appliedEdit(messageId: string): { commit: string; call: string } | undefined {
    const edit = this.applied.get(messageId);
    return edit && { commit: edit.commit, call: edit.call };
  }

  private head(commit: string | undefined, exact = false): State {
    if (commit === this.state.commit) return this.state;
    if (!this.alternate || this.alternate.saved.commit !== commit) {
      const saved = commit ? this.storage.readVersion(commit) : this.storage.load(this.state.session, { commit });
      this.alternate = { saved };
    }
    const { saved } = this.alternate;
    if (exact || !commit) return saved;
    return this.alternate.live ??= this.storage.withOriginals({ ...saved, nodes: { ...saved.nodes } });
  }

  receiptsAt(commit: string | undefined): Readonly<Record<string, string>> {
    return commit ? { ...this.head(commit, true).receipts } : {};
  }

  /** Move the edit head without rewinding the session's originals or ID allocator. */
  checkout(commit: string | undefined): boolean {
    if (this.state.commit === commit) return false;
    this.storage.activate(commit);
    this.state = this.storage.load(this.state.session);
    this.alternate = undefined;
    return true;
  }

  /** Simulate checkout and sync without publishing a head, originals, or ID allocations. */
  preview(messages: Message[], commit: string | undefined): Node[] {
    const state = this.head(commit);
    return this.synchronize({ ...state, nodes: { ...state.nodes } }, messages);
  }

  /** Host supplies its current messages, with stable message identities. */
  sync(messages: Message[]): Node[] {
    this.alternate = undefined;
    return this.synchronize(this.state, messages);
  }

  private hostGroups(state: State, input: readonly Message[]) {
    const { known, records } = matchHost(state, input, this.storage.directory);
    const excluded = new Set(state.origin?.excludedParts ?? []);
    const pendingExcluded = new Set<string>();
    const messages = records.flatMap(messageSlices).filter((message) => {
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
    const covered = new Set(
      messages
        .filter((m) => m.replacement)
        .flatMap((m) => sourceMessages(state, m.replacement!).map(messageIdentity)),
    );
    const groups = groupMessages(
      messages.filter((m) => m.replacement || !covered.has(messageIdentity(m))),
      new Set(Object.keys(state.receipts ?? {})),
    );
    return { groups, known };
  }

  private synchronize(state: State, input: Message[]): Node[] {
    const { groups, known } = this.hostGroups(state, input);
    // Only the selected edits identify hidden revisions; another branch may have the same host IDs.
    const hidden = new Map<string, string>();
    for (const edit of state.edits) {
      if (edit.insertAfter) continue;
      for (const id of edit.sources) {
        const group = state.nodes[id].messages;
        if (group) hidden.set(JSON.stringify(group.map(messageIdentity)), id);
      }
    }
    const base: string[] = [];
    const added: Node[] = [];
    for (const group of groups) {
      if (group[0].replacement) {
        base.push(group[0].replacement);
        continue;
      }
      let id = hidden.size ? hidden.get(JSON.stringify(group.map(messageIdentity))) : undefined;
      id ??= known.get(JSON.stringify(group));
      if (!id) {
        const prefix = state.base
          .map((key) => state.nodes[key])
          .find(
            (node) =>
              node.messages &&
              !node.complete &&
              node.messages.length < group.length &&
              node.messages.every((m, i) => messageIdentity(m) === messageIdentity(group[i])),
          );
        if (prefix) {
          id = prefix.id;
          state.nodes[id] = {
            id,
            messages: structuredClone(group),
            sources: [],
            complete: isComplete(group),
          };
          added.push(state.nodes[id]);
        }
      }
      if (!id) {
        id = `r${String(state.nextId++).padStart(6, '0')}`;
        state.nodes[id] = {
          id,
          messages: structuredClone(group),
          sources: [],
          complete: isComplete(group),
        };
        added.push(state.nodes[id]);
      }
      base.push(id);
    }
    state.base = base;
    if (state === this.state) this.storage.append(state, added);
    return this.visible(state);
  }

  /** Anchor the correction at the current tail, leaving earlier summaries byte-for-byte intact. */
  appendCorrection(target: string, text: string, callId?: string) {
    const tail = this.view().at(-1);
    if (!tail) throw Error('No correction anchor');
    const body = `Correction to ${target}: ${text}`;
    // A hosted correction consumes only its own pending call.
    if (callId) return this.replace([
      { start_id: tail.id, end_id: '@end', replacement_markdown: body },
    ], undefined, callId);
    if (!tail.complete) throw Error('Finish pending tools before correcting a summary');
    const candidate = structuredClone(this.state);
    const id = this.nextSummaryId(0);
    const node: Node = { id, text: body, complete: true, sources: [] };
    candidate.nodes[id] = node;
    const edit = { sources: [tail.id], replacement: id, order: candidate.nextId++, insertAfter: true };
    candidate.edits.push(edit);
    const commit = this.storage.commit(candidate, [node]);
    this.adopt(commit);
    return { messages: this.view(), commit, changes: [edit] };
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
        const sources = selectRange(current, change.start_id, end);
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
    const saved = this.storage.readVersion(commit);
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
    this.alternate = undefined;
  }

  get receipts(): Readonly<Record<string, string>> {
    return this.state.receipts ?? {};
  }

  get omittedCalls(): readonly string[] {
    return this.state.omittedCalls ?? [];
  }

  view(): Node[] {
    return this.visible(this.state);
  }

  private visible(state: State): Node[] {
    return structuredClone(
      currentIds(state).map((id) => {
        const node = state.nodes[id];
        return node.text === undefined ? node : { ...node, commit: state.commit };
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

  sources(id: string, commit?: string): Message[] {
    return structuredClone(sourceMessages(commit ? this.head(commit, true) : this.state, id));
  }

  replacementFor(hostKey: string): string | undefined {
    return Object.values(this.state.nodes).find((node) => node.hostKey === hostKey)?.id;
  }

  /** Map a host-selected region onto whole nodes in the effective list. */
  project(messages: Message[]): Node[] {
    const selected = new Set(messages.flatMap(messageSlices).map(messageIdentity));
    messages
      .filter((m) => m.replacement)
      .forEach((m) => {
        sourceMessages(this.state, m.replacement!).forEach((source) => selected.add(messageIdentity(source)));
      });
    return this.view().filter((node) => {
      const sources = sourceMessages(this.state, node.id);
      const contains = (message: Message) => selected.has(messageIdentity(message));
      if (node.messages && sources.some(contains) && !sources.every(contains)) {
        throw new Error(
          'Host compaction boundary cuts a contiguous tool block; retain the entire block or select all of it.',
        );
      }
      return node.messages ? sources.every(contains) : sources.some(contains);
    });
  }

  history(): string[] {
    return this.storage.versions();
  }

  versionOf(id: string): string | undefined {
    return this.storage.versionAtNode(id);
  }

  at(point: HistoryPoint): Node[] {
    const state = readPoint(this.state, this.storage, point);
    return structuredClone(currentIds(state).map((id) => ({ ...state.nodes[id], commit: state.commit })));
  }

  fork(options: { session: string; directory: string; point: HistoryPoint; messages?: readonly Message[] }): void {
    const through = !!options.point.through;
    const point = options.messages && !through
      ? this.head(options.point.commit)
      : readPoint(this.state, this.storage, options.point);
    let selected: State;
    if (options.messages) {
      // Later originals may be shared, but neither new rows nor stale revisions cross the fork.
      const { groups, known } = this.hostGroups(point, options.messages);
      const ids: string[] = [];
      // The original call can contain the summary verbatim. Its receipt follows the same selection.
      const dependencies = new Map(this.transfers), receipts = new Map<string, string>();
      for (const group of groups) {
        const id = known.get(JSON.stringify(group));
        if (!id) continue;
        ids.push(id);
        const message = group[0];
        const applied = this.applied.get(message.id);
        if (applied && !point.nodes[id].complete && Object.hasOwn(point.receipts ?? {}, applied.call)) {
          dependencies.set(id, applied.sources);
          receipts.set(receiptMessage(point.receipts![applied.call]), id);
        } else if (typeof message.content === 'string') {
          const invocation = receipts.get(message.content);
          if (invocation) dependencies.set(id, [invocation]);
        }
      }
      selected = projectedState(point, ids, through, dependencies);
    } else selected = through ? point : retainedState(point, (id) => point.nodes[id]);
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
      // Rehome sources and transferred evidence before their dependent summaries.
      nodes: Object.fromEntries(Object.entries(selected.nodes).sort(
        ([a], [b]) => Number(a.slice(1)) - Number(b.slice(1)),
      )),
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
    const rehome = rehomeArchive(child, this.storage.directory, storage.directory, this.transfers);
    if (options.messages && point.commit && !through) {
      // A filtered snapshot may lose its original ancestor. Preserve the adopted tail
      // in the seed version, and publish later shared originals as live rows.
      const tail = child.base.findLastIndex((id) => {
        const node = child.nodes[id];
        const call = node.messages?.[0].calls?.[0];
        return !node.complete && call && Object.hasOwn(child.receipts ?? {}, call);
      });
      if (tail >= 0 && tail + 1 < child.base.length) {
        storage.seed({ ...child, base: child.base.slice(0, tail + 1) }, this.storage, rehome);
        storage.publish(child);
        return;
      }
    }
    storage.seed(child, this.storage, rehome);
  }
}
