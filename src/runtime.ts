import { readFileSync } from 'node:fs';
import { replacementReceipt } from './prompts.ts';
import { resolve } from 'node:path';
import {
  currentIds,
  groupMessages,
  messageIdentity,
  isComplete,
  selectRange,
  sourceMessages,
  type Edit,
  type Message,
  type Node,
  type State,
} from './messages.ts';
import { CommittedProjectionError, Storage } from './storage.ts';
import { readPoint, retainedState, type HistoryPoint } from './history.ts';

export interface Change {
  start_id: string;
  end_id: string;
  replacement_file?: string | null;
  replacement_markdown?: string;
  evidence?: Node['evidence'];
}

// Separate the internal borrowing capability from the public Runtime object.
// Public clients can mutate their view without mutating persistent state.
const readers = new WeakMap<Runtime, () => Node[]>();
export const borrowPolicyView = (runtime: Runtime) => readers.get(runtime)!();
function equalFlatMessage(a: Message, b: Message): boolean {
  if ('toJSON' in a || 'toJSON' in b) return false;
  const keys = Object.keys(a) as (keyof Message)[], other = Object.keys(b);
  return keys.length === other.length && keys.every((k,i) =>
    k === other[i] && (a[k] === null || typeof a[k] !== 'object') && a[k] === b[k]);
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
    this.workspace = workspace;
    readers.set(this, () => currentIds(this.state).map(id => this.state.nodes[id]));
  }

  get isFork() { return this.state.origin !== undefined; }

  /** Host supplies its current messages, with stable message identities. */
  sync(messages: Message[]): Node[] {
    const excluded = this.state.origin?.excludedParts;
    if (excluded?.length) {
      const ignored = new Set(excluded), pending = new Set<string>();
      messages = messages.filter(message => {
        const call = message.calls?.[0];
        if (call) {
          if (ignored.has(messageIdentity(message))) { pending.add(call); return false; }
          pending.delete(call);
        }
        return !(message.resultFor && pending.delete(message.resultFor));
      });
    }
    const known = new Map<string, Node>(), older = new Map<Node, Node>(), hiddenGroups = new Map<string, string>();
    const hidden = new Set<string>();
    const hide = (id: string) => { for (const m of sourceMessages(this.state, id)) hidden.add(m.id); };
    for (const id of currentIds(this.state)) if (this.state.nodes[id]?.text !== undefined) hide(id);
    for (const edit of this.state.edits) if (edit.replacement === null) edit.sources.forEach(hide);
    for (const node of Object.values(this.state.nodes)) {
      if (!node.messages?.length) continue;
      // Index identities, never duplicate whole historical payloads as resident strings.
      const first = node.messages[0].id, prior = known.get(first);
      if (prior) older.set(node, prior);
      known.set(first, node);
      if (hidden.size && node.messages.every(m => hidden.has(m.id)))
        hiddenGroups.set(JSON.stringify(node.messages.map(m => m.id)), node.id);
    }
    const incomplete = this.state.base.map(id => this.state.nodes[id]).filter(n => !n.complete && n.messages);
    const base: string[] = [];
    const added: Node[] = [];
    let nextId = this.state.nextId;
    const covered = new Set(
      messages
        .filter((m) => m.replacement)
        .flatMap((m) => sourceMessages(this.state, m.replacement!).map(source => source.id)),
    );
    for (const group of groupMessages(
      covered.size ? messages.filter((m) => m.replacement || !covered.has(m.id)) : messages,
      new Set(Object.keys(this.state.receipts ?? {})),
    )) {
      if (group[0].replacement) {
        base.push(group[0].replacement);
        continue;
      }
      let id: string | undefined, encoded: string | undefined;
      for (let row = known.get(group[0].id); row; row = older.get(row)) {
        const prior = row.messages!;
        if (group.length !== prior.length) continue;
        // Equal enumerable primitive values in the same order imply equal durable JSON.
        // On any uncertainty (including key order or nested values) use the original test.
        if ((group.length === 1 && equalFlatMessage(group[0], prior[0])) ||
            (encoded ??= JSON.stringify(group)) === JSON.stringify(prior)) { id = row.id; break; }
      }
      id ??= hiddenGroups.size ? hiddenGroups.get(JSON.stringify(group.map(m => m.id))) : undefined;
      if (!id) {
        const prefix = incomplete.find(n => n.messages!.length < group.length &&
          n.messages!.every((m, i) => m.id === group[i].id));
        id = prefix?.id ?? `r${String(nextId++).padStart(6, '0')}`;
        added.push({ id, messages: structuredClone(group), sources: [], complete: isComplete(group) });
      }
      base.push(id);
    }
    // Stage the projection; a rejected or stale write must not alter the visible view.
    const nodes = added.length ? { ...this.state.nodes } : this.state.nodes;
    for (const node of added) nodes[node.id] = node;
    const candidate = { ...this.state, base, nodes, nextId };
    try { this.storage.append(candidate, added); }
    catch (error) {
      if (error instanceof CommittedProjectionError) this.state = candidate;
      throw error;
    }
    this.state = candidate;
    return this.view();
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
        return { sources, text, evidence: change.evidence };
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
    for (const { sources, text, evidence } of prepared) {
      const order = candidate.nextId++;
      let replacement: string | null = null;
      if (text !== null) {
        replacement = `x${String(order).padStart(6, '0')}`;
        candidate.nodes[replacement] = { id: replacement, text, sources, complete: true, hostKey, ...(evidence && { evidence }) };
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
    // Publish the head and its base together; never overwrite durable state on a cache failure.
    try { this.storage.activate(commit, saved); }
    catch (error) {
      if (error instanceof CommittedProjectionError) this.state = saved;
      throw error;
    }
    this.state = saved;
  }

  get receipts(): Readonly<Record<string, string>> {
    return this.state.receipts ?? {};
  }

  /** Reconcile an already accepted immutable host tool-call ID after losing its response. */
  completedHostCall(callId: string, prior?: string) {
    if (!Object.hasOwn(this.state.receipts ?? {}, callId)) return undefined;
    const versions = this.history();
    const start = prior === undefined ? 0 : versions.indexOf(prior) + 1;
    if (prior !== undefined && start === 0) throw Error('Host edit parent is not in the adopted history.');
    for (let i = start; i < versions.length; i++) {
      if (!this.storage.hasReceiptAt(versions[i], callId) ||
          (i && this.storage.hasReceiptAt(versions[i-1], callId))) continue;
      const saved = this.storage.readVersion(versions[i]);
      const changes = saved.edits.slice(i ? this.storage.editCountAt(versions[i-1]) : 0);
      const ids = new Set(changes.flatMap(e => [...e.sources, ...(e.replacement ? [e.replacement] : [])]));
      return { commit: versions[i], changes, receipt: saved.receipts![callId],
        sourceNodes: [...ids].map(id => saved.nodes[id]),
        messages: currentIds(saved).map(id => ({...saved.nodes[id], commit: versions[i]})) };
    }
    throw Error('Receipt present without an adopted host edit; no action replayed.');
  }

  get omittedCalls(): readonly string[] {
    return this.state.omittedCalls ?? [];
  }

  view(): Node[] {
    return structuredClone(borrowPolicyView(this).map(n => n.text === undefined ? n : { ...n, commit: this.state.commit }));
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

  /** Map a host-selected region onto whole nodes in the effective list. */
  project(messages: Message[]): Node[] {
    const selected = new Set(messages.map(m => m.id));
    messages
      .filter((m) => m.replacement)
      .forEach((m) => {
        sourceMessages(this.state, m.replacement!).forEach((source) => selected.add(source.id));
      });
    return this.view().filter((node) => {
      const sources = sourceMessages(this.state, node.id);
      const contains = (message: Message) => selected.has(message.id);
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
    return this.storage.versionAtNode(id, true);
  }

  at(point: HistoryPoint): Node[] {
    const state = readPoint(this.state, this.storage, point);
    return structuredClone(currentIds(state).map((id) => ({ ...state.nodes[id], commit: state.commit })));
  }

  fork(options: { session: string; directory: string; point: HistoryPoint }): void {
    const selected = retainedState(readPoint(this.state, this.storage, options.point));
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
