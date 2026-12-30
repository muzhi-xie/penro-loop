import { readFileSync } from 'node:fs';
import { replacementReceipt } from './prompts.ts';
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
import { ownedReceipts, readPoint, retainedState, type HistoryPoint } from './history.ts';
import { markOwnedNodes } from './measure.ts';

// Keep the public call-ID snapshot unchanged. The Pi adapter also knows the
// stable assistant message ID and can disambiguate repeated replacements.
const receiptOrigins = new WeakMap<Record<string, string>, Readonly<Record<string, string>>>();
export function receiptAt(receipts: Readonly<Record<string, string>>, messageId: string) {
  const origins = receiptOrigins.get(receipts);
  return origins && Object.hasOwn(origins, messageId) ? origins[messageId] : undefined;
}

// Internal read-only view for the policy engine. Avoids cloning the full history on every turn
// while keeping public Runtime.view() completely detached.
const policyReaders = new WeakMap<Runtime, () => readonly Node[]>();
export function borrowPolicyView(runtime: Runtime): readonly Node[] {
  return policyReaders.get(runtime)!();
}

// Fast sufficient check that two single-message groups serialize to identical JSON.
// Any nested object/array, different key order, or toJSON method falls back to JSON.stringify.
function equalFlatMessage(a: Message, b: Message): boolean {
  if ('toJSON' in a || 'toJSON' in b) return false;
  const keys = Object.keys(a) as (keyof Message)[];
  const other = Object.keys(b);
  if (keys.length !== other.length) return false;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (k !== other[i]) return false;
    const av = a[k];
    const bv = b[k];
    if (av !== bv) return false;
    if ((av !== null && typeof av === 'object') || typeof av === 'symbol' || typeof av === 'function' || typeof av === 'bigint') {
      return false;
    }
  }
  return true;
}

export interface Change {
  start_id: string;
  end_id: string;
  replacement_file?: string | null;
  replacement_markdown?: string;
}

export class Runtime {
  readonly storage: Storage;
  nextSummaryId(offset: number) {
    return `x${String(this.state.nextId + offset).padStart(6, '0')}`;
  }
  private state: State;
  private readonly workspace: string;

  constructor(session: string, directory: string, workspace: string) {
    this.storage = new Storage(directory);
    this.state = this.storage.load(session);
    // Resolve old call-keyed receipts before a retry can overwrite the key.
    if (this.state.receipts) this.state.receiptByMessage = ownedReceipts(this.state);
    this.workspace = workspace;
    policyReaders.set(this, () => markOwnedNodes(currentIds(this.state).map((id) => this.state.nodes[id])));
  }

  /** Host supplies its current messages, with stable message identities. */
  sync(messages: Message[]): Node[] {
    const { nextState, added } = this.reconcile(messages);
    // Persist journal changes before updating in-memory state so transient I/O errors stay recoverable.
    this.storage.append(nextState, added);
    this.state = nextState;
    return this.view();
  }

  /** Read-only projection of `messages` against the current active version, without writing state or consuming IDs. */
  preview(messages: Message[]): Node[] {
    return this.renderView(this.reconcile(messages).nextState);
  }

  private reconcile(messages: Message[]): { nextState: State; added: Node[] } {
    let slices = messages.flatMap(messageSlices);
    const excludedParts = this.state.origin?.excludedParts;
    if (excludedParts?.length) {
      const excluded = new Set(excludedParts);
      const pendingExcluded = new Set<string>();
      slices = slices.filter((message) => {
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
    }
    const hidden = new Set<string>();
    const hide = (id: string) => {
      for (const message of sourceMessages(this.state, id)) hidden.add(messageIdentity(message));
    };
    for (const id of currentIds(this.state)) {
      if (this.state.nodes[id]?.text !== undefined) hide(id);
    }
    for (const edit of this.state.edits) {
      if (edit.replacement === null) edit.sources.forEach(hide);
    }
    // Index existing message nodes by their first message identity so unchanged turns avoid
    // JSON.stringify over every historical payload in this.state.nodes.
    const known = new Map<string, Node>();
    const older = new Map<Node, Node>();
    const hiddenGroups = new Map<string, string>();
    for (const node of Object.values(this.state.nodes)) {
      if (!node.messages?.length) continue;
      const first = messageIdentity(node.messages[0]);
      const prior = known.get(first);
      if (prior) older.set(node, prior);
      known.set(first, node);
      if (hidden.size && node.messages.every((message) => hidden.has(messageIdentity(message)))) {
        hiddenGroups.set(JSON.stringify(node.messages.map(messageIdentity)), node.id);
      }
    }
    let nextId = this.state.nextId;
    // A tool ID can be reused. Only the original self-consuming message was deleted.
    const consumed = new Set(Object.keys(this.state.receiptByMessage ?? {}));
    // Only the live tail can grow in place. Historical predecessors are immutable.
    const tail = this.state.base.at(-1);
    const pending = tail && this.storage.canExtend(tail) ? this.state.nodes[tail] : undefined;
    const base: string[] = [];
    const added: Node[] = [];
    const covered = new Set<string>();
    for (const m of slices) {
      if (m.replacement) {
        for (const source of sourceMessages(this.state, m.replacement)) covered.add(messageIdentity(source));
      }
    }
    const filtered = covered.size
      ? slices.filter((m) => m.replacement || !covered.has(messageIdentity(m)))
      : slices;
    for (const group of groupMessages(filtered, consumed)) {
      if (group[0].replacement) {
        base.push(group[0].replacement);
        continue;
      }
      let id: string | undefined;
      let encoded: string | undefined;
      for (let row = known.get(messageIdentity(group[0])); row; row = older.get(row)) {
        const prior = row.messages!;
        if (group.length !== prior.length) continue;
        if (
          (group.length === 1 && equalFlatMessage(group[0], prior[0])) ||
          (encoded ??= JSON.stringify(group)) === JSON.stringify(prior)
        ) {
          id = row.id;
          break;
        }
      }
      id ??= hiddenGroups.size ? hiddenGroups.get(JSON.stringify(group.map(messageIdentity))) : undefined;
      if (!id) {
        if (
          pending?.messages &&
          !pending.complete &&
          pending.messages.length < group.length &&
          pending.messages.every((m, i) => messageIdentity(m) === messageIdentity(group[i]))
        ) {
          id = pending.id;
          added.push({
            id,
            messages: structuredClone(group),
            sources: [],
            complete: isComplete(group),
          });
        }
      }
      if (!id) {
        id = `r${String(nextId++).padStart(6, '0')}`;
        added.push({
          id,
          messages: structuredClone(group),
          sources: [],
          complete: isComplete(group),
        });
      }
      base.push(id);
    }
    const nextNodes = added.length ? { ...this.state.nodes } : this.state.nodes;
    for (const node of added) nextNodes[node.id] = node;
    const nextState: State = { ...this.state, nextId, base, nodes: nextNodes };
    return { nextState, added };
  }

  /** Anchor the correction at the current tail, leaving earlier summaries byte-for-byte intact. */
  appendCorrection(target: string, text: string, callId?: string, defer = false) {
    const tail = this.view().at(-1);
    if (!tail) throw Error('No correction anchor');
    const body = `Correction to ${target}: ${text}`;
    // A hosted correction consumes only its own pending call.
    if (callId) return this.replace([
      { start_id: tail.id, end_id: '@end', replacement_markdown: body },
    ], undefined, callId, '', false, undefined, defer);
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
    defer = false,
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
    if (defer) {
      // A durable candidate can outlive its DSH step. Reserve its IDs (including
      // immutable catalog filenames), but leave the active version untouched.
      const reserved = { ...this.state, nextId: this.state.nextId + changes.length };
      this.storage.publish(reserved);
      this.state = reserved;
      return candidate;
    }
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
    if (activeCall) {
      candidate.receipts = {
        ...candidate.receipts,
        [activeCall]:
          replacementReceipt(
            candidate.edits.slice(-changes.length),
            explicitPreparation === undefined ? undefined : changes.length - 1,
            explicitPreparation === true,
          ) + receiptSuffix,
      };
      const owner = candidate.nodes[tail!].messages![0].id;
      candidate.receiptByMessage = { ...candidate.receiptByMessage, [owner]: candidate.receipts[activeCall] };
    }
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
      try {
        this.storage.publish(this.state);
      } catch {}
      throw error;
    }
    this.state = saved;
    if (saved.receipts) saved.receiptByMessage = ownedReceipts(saved);
  }

  get receipts(): Readonly<Record<string, string>> {
    const snapshot = { ...this.state.receipts };
    if (this.state.receiptByMessage) receiptOrigins.set(snapshot, this.state.receiptByMessage);
    return snapshot;
  }

  get omittedCalls(): readonly string[] {
    return this.state.omittedCalls ?? [];
  }

  view(): Node[] {
    return this.renderView(this.state);
  }

  private renderView(state: State): Node[] {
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

  sources(id: string): Message[] {
    return structuredClone(sourceMessages(this.state, id));
  }

  replacementFor(hostKey: string): string | undefined {
    return Object.values(this.state.nodes).find((node) => node.hostKey === hostKey)?.id;
  }

  /** Adopt a persisted host native compaction, unwrapping any straddling Penro summary so kept messages stay visible. */
  adoptNativeCompaction(saved: { key: string; summary: string; prefixIds: string[] }): void {
    if (!saved.summary?.trim() || this.replacementFor(saved.key)) return;
    const selected = new Set<string>();
    for (const id of saved.prefixIds) {
      selected.add(messageIdentity({ id, role: 'user', content: '' }));
      const rep = this.replacementFor(id);
      if (rep) {
        for (const src of sourceMessages(this.state, rep)) selected.add(messageIdentity(src));
      }
    }
    const contains = (message: Message) => selected.has(messageIdentity(message));
    const candidate = structuredClone(this.state);

    // Unwrap any Penro summary whose sources straddle the host cut boundary so kept messages survive intact.
    for (;;) {
      const straddled = new Set<string>();
      for (const id of currentIds(candidate)) {
        const node = candidate.nodes[id];
        if (!node) continue;
        const sources = sourceMessages(candidate, id);
        if (node.messages && sources.some(contains) && !sources.every(contains)) {
          throw new Error(
            'Host compaction boundary cuts a contiguous tool block; retain the entire block or select all of it.',
          );
        }
        if (node.text !== undefined && sources.some(contains) && !sources.every(contains)) {
          straddled.add(id);
        }
      }
      if (!straddled.size) break;
      const beforeLen = candidate.edits.length;
      candidate.edits = candidate.edits.filter((edit) => {
        if (edit.replacement && straddled.has(edit.replacement)) return false;
        if (edit.insertAfter && straddled.has(edit.sources[0])) return false;
        return true;
      });
      if (candidate.edits.length === beforeLen) break;
    }

    const coveredIds: string[] = [];
    for (const id of currentIds(candidate)) {
      const node = candidate.nodes[id];
      if (!node) continue;
      const sources = sourceMessages(candidate, id);
      if (node.messages && sources.some(contains) && !sources.every(contains)) {
        throw new Error(
          'Host compaction boundary cuts a contiguous tool block; retain the entire block or select all of it.',
        );
      }
      if (sources.length > 0 && sources.every(contains)) coveredIds.push(id);
    }
    if (!coveredIds.length) return;

    const order = candidate.nextId++;
    const replacement = `x${String(order).padStart(6, '0')}`;
    const summaryNode: Node = {
      id: replacement,
      text: saved.summary,
      sources: coveredIds,
      complete: true,
      hostKey: saved.key,
    };
    candidate.nodes[replacement] = summaryNode;
    candidate.edits.push({ sources: coveredIds, replacement, order });
    const commit = this.storage.commit(candidate, [summaryNode]);
    this.adopt(commit);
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
      return sources.length > 0 && sources.every(contains);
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
    const selected = retainedState(readPoint(this.state, this.storage, options.point), this.storage);
    selected.nextId = Math.max(selected.nextId, this.state.nextId);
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
    storage.seed(child, this.storage);
  }
}
