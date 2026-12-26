import { readFileSync } from 'node:fs';
import { replacementReceipt } from './prompts.ts';
import { resolve } from 'node:path';
import {
  currentIds,
  groupMessages,
  isComplete,
  editAllowed,
  messageIdentity,
  messageSlices,
  replayEdits,
  selectRange,
  sourceMessages,
  type Edit,
  type HostReplay,
  type Message,
  type Node,
  type State,
} from './messages.ts';
import { Storage } from './storage.ts';
import { readPoint, retainedState, type HistoryPoint } from './history.ts';

export interface Change {
  start_id: string;
  end_id: string;
  replacement_file?: string | null;
  replacement_markdown?: string;
}

const hostIdentity = (id: string) => JSON.stringify([id, '']);

export class Runtime {
  readonly storage: Storage;
  nextSummaryId(offset: number) {
    return `x${String(Math.max(this.state.nextId, this.storage.minNextId()) + offset).padStart(6, '0')}`;
  }
  private state: State;
  private readonly workspace: string;
  private host?: HostReplay;
  private warnings = new Map<string, string>();
  private warned = new Set<string>();

  constructor(session: string, directory: string, workspace: string) {
    this.storage = new Storage(directory);
    this.workspace = workspace;
    this.state = this.storage.load(session);
    const issue = this.storage.cacheIssue();
    if (issue) this.reportDegraded('active.json', issue);
  }

  setHostContext(host?: HostReplay): void {
    this.host = host
      ? { strict: host.strict, scope: host.scope ? { branch: [...host.scope.branch], boundary: host.scope.boundary } : undefined }
      : undefined;
  }

  private context(): HostReplay | undefined {
    return this.host ?? (this.state.strict ? { strict: true, scope: this.state.scope } : undefined);
  }

  isPoisoned(): boolean {
    return this.storage.isPoisoned();
  }

  reportDegraded(key: string, message: string): void {
    const cleaned = message.replace(/\.\.(?=\s|$)/g, '.');
    const marker = `${key}\u0000${cleaned}`;
    if (this.warned.has(marker)) return;
    this.warned.add(marker);
    this.warnings.set(key, cleaned);
  }

  drainWarnings(): string[] {
    const out = [...this.warnings.values()];
    this.warnings.clear();
    this.warned.clear();
    return out;
  }

  private collectStorageIssue(): void {
    const issue = this.storage.cacheIssue();
    if (issue) this.reportDegraded('active.json', issue);
  }

  private viewOf(state: State, replay?: HostReplay): Node[] {
    return structuredClone(
      currentIds(state, replay).map((id) => {
        const node = state.nodes[id];
        if (!node) throw Error(`Unknown message node: ${id}`);
        return node.text === undefined ? node : { ...node, commit: state.commit };
      }),
    );
  }

  /** Host supplies its current messages, with stable message identities. */
  sync(messages: Message[], consumedCalls: ReadonlySet<string> = new Set()): Node[] {
    const replay = this.context();
    const strict = Boolean(replay?.strict);
    const state = this.state;
    const candidateNodes = { ...state.nodes };
    const excluded = new Set(state.origin?.excludedParts ?? []);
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
    const replayResult = replayEdits(state, replay);
    const visibleIds = replayResult.ids;
    const canonicalKey = (group: Message[]) =>
      JSON.stringify(
        group.map((message) => {
          const clean: Record<string, unknown> = {};
          for (const key of Object.keys(message).sort()) {
            const value = (message as unknown as Record<string, unknown>)[key];
            if (value === undefined) continue;
            if (key === 'calls' && Array.isArray(value) && value.length === 0) continue;
            clean[key] = value;
          }
          return clean;
        }),
      );
    const known = new Map<string, string>();
    const canonicalKnown = new Map<string, string>();
    const preference: string[] = [];
    const pushPreference = (id: string) => {
      if (!preference.includes(id)) preference.push(id);
    };
    for (const id of visibleIds) pushPreference(id);
    for (const edit of replayResult.edits) {
      for (const source of edit.sources) pushPreference(source);
      if (edit.replacement) pushPreference(edit.replacement);
    }
    for (const id of state.base) pushPreference(id);
    for (const id of preference) {
      const node = state.nodes[id];
      if (node?.messages) {
        const key = JSON.stringify(node.messages);
        if (!known.has(key)) known.set(key, id);
      }
    }
    for (const node of Object.values(state.nodes)) {
      if (!node.messages) continue;
      const key = JSON.stringify(node.messages);
      if (!known.has(key)) known.set(key, node.id);
    }
    for (const id of preference) {
      const node = state.nodes[id];
      if (!node?.messages) continue;
      const key = canonicalKey(node.messages);
      if (!canonicalKnown.has(key)) canonicalKnown.set(key, id);
    }
    for (const node of Object.values(state.nodes)) {
      if (!node.messages) continue;
      const key = canonicalKey(node.messages);
      if (!canonicalKnown.has(key)) canonicalKnown.set(key, node.id);
    }
    const covered = new Set<string>();
    for (const message of messages) {
      if (!message.replacement) continue;
      for (const source of sourceMessages(state, message.replacement)) covered.add(messageIdentity(source));
    }
    const base: string[] = [];
    const added: Node[] = [];
    let nextId = Math.max(state.nextId, this.storage.minNextId());
    const filtered = messages.flatMap(messageSlices).filter((m) => m.replacement || !covered.has(messageIdentity(m)));
    for (const group of groupMessages(filtered, consumedCalls)) {
      if (group[0].replacement) {
        base.push(group[0].replacement);
        continue;
      }
      const key = JSON.stringify(group);
      let id = known.get(key) ?? canonicalKnown.get(canonicalKey(group));
      if (!id) {
        const prefix = visibleIds
          .map((nodeId) => state.nodes[nodeId])
          .find(
            (node) =>
              node?.messages &&
              node.complete === false &&
              node.messages.length < group.length &&
              node.messages.every((message, index) => JSON.stringify(message) === JSON.stringify(group[index])),
          );
        if (prefix) {
          id = prefix.id;
          const upgraded: Node = {
            id,
            messages: structuredClone(group),
            sources: [],
            complete: isComplete(group),
          };
          candidateNodes[id] = upgraded;
          added.push(upgraded);
        }
      }
      if (!id) {
        id = `r${String(nextId++).padStart(6, '0')}`;
        const node: Node = {
          id,
          messages: structuredClone(group),
          sources: [],
          complete: isComplete(group),
        };
        if (candidateNodes[id]) throw Error(`Message id collision: ${id}`);
        candidateNodes[id] = node;
        added.push(node);
      }
      base.push(id);
    }
    const baseChanged = base.length !== state.base.length || base.some((id, index) => id !== state.base[index]);
    const changed = added.length > 0 || baseChanged || nextId !== state.nextId;
    const scope = replay?.scope ? { branch: [...replay.scope.branch], boundary: replay.scope.boundary } : undefined;
    const nativeKeys = this.storage.allNativeKeys();
    if (!changed) {
      const metaChanged =
        (strict && !state.strict) ||
        JSON.stringify(scope ?? null) !== JSON.stringify(state.scope ?? null);
      const nextState: State = metaChanged
        ? { ...state, strict: strict || state.strict, scope }
        : state;
      if (nextState.nativeKeys?.length) nextState.nativeKeys = [...new Set([...nextState.nativeKeys, ...nativeKeys])];
      else if (nativeKeys.length) nextState.nativeKeys = nativeKeys;
      this.state = nextState;
      this.storage.publish(nextState);
      this.collectStorageIssue();
      return this.viewOf(this.state, replay);
    }
    const candidate: State = {
      ...state,
      nodes: candidateNodes,
      base,
      nextId,
      strict: strict || state.strict,
      scope,
      ...(nativeKeys.length || state.nativeKeys?.length
        ? { nativeKeys: [...new Set([...(state.nativeKeys ?? []), ...nativeKeys])] }
        : {}),
    };
    this.storage.append(candidate, added);
    this.state = candidate;
    this.collectStorageIssue();
    return this.viewOf(candidate, replay);
  }

  /** Anchor the correction at the current tail, leaving earlier summaries byte-for-byte intact. */
  appendCorrection(target: string, text: string, callId?: string) {
    const tail = this.view().at(-1);
    if (!tail) throw Error('No correction anchor');
    const body = `Correction to ${target}: ${text}`;
    // A hosted correction consumes only its own pending call.
    if (callId) return this.replace(
      [{ start_id: tail.id, end_id: '@end', replacement_markdown: body }],
      undefined,
      callId,
      '',
      false,
      undefined,
      target,
    );
    if (!tail.complete) throw Error('Finish pending tools before correcting a summary');
    const candidate = structuredClone(this.state);
    candidate.nextId = Math.max(candidate.nextId, this.storage.minNextId());
    const order = candidate.nextId++;
    const id = `x${String(order).padStart(6, '0')}`;
    const node: Node = { id, text: body, complete: true, sources: [] };
    candidate.nodes[id] = node;
    const replay = this.context();
    const boundary = replay?.scope?.boundary ?? replay?.scope?.branch.at(-1);
    const edit: Edit = {
      sources: [tail.id],
      replacement: id,
      order,
      insertAfter: true,
      ...(replay?.strict && boundary ? { branch: boundary } : {}),
      ...(replay?.strict ? { target } : {}),
    };
    candidate.edits.push(edit);
    if (replay?.strict) {
      candidate.strict = true;
      candidate.scope = replay.scope ? { branch: [...replay.scope.branch], boundary: replay.scope.boundary } : undefined;
    }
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
    correctionTarget?: string,
  ): { messages: Node[]; commit: string; changes: Edit[] } {
    const candidate = this.prepare(
      changes,
      undefined,
      omittedCall,
      activeCall,
      receiptSuffix,
      rejectIdenticalSummary,
      explicitPreparation,
      correctionTarget,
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
    correctionTarget?: string,
  ): { messages: Node[]; commit: string; changes: Edit[] } {
    if (!changes.length)
      throw new Error(
        'Replacement not applied: changes is empty. Provide at least one change. Current context unchanged.',
      );
    const replay = this.context();
    const strict = Boolean(replay?.strict);
    const current = currentIds(this.state, replay);
    // The executing replacement is the sole permitted incomplete endpoint. No sibling
    // business call may be swallowed to make a tool block appear complete.
    const tail = current.at(-1);
    if (activeCall) {
      if (!changes.some((change) => change.end_id === '@end')) {
        throw new Error(
          'Replacement not applied: include a range ending at @end, including this replacement call. Current context unchanged.',
        );
      }
      const messages = tail ? this.state.nodes[tail]?.messages : undefined;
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
        return {
          sources,
          text,
          selfConsume: Boolean(
            activeCall && change.end_id === '@end' && tail && sources.includes(tail),
          ),
        };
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
    candidate.nextId = Math.max(candidate.nextId, this.storage.minNextId());
    if (omittedCall) candidate.omittedCalls = [...(candidate.omittedCalls ?? []), omittedCall];
    const boundary = replay?.scope?.boundary ?? replay?.scope?.branch.at(-1);
    const batchId = 'b' + String(candidate.nextId);
    const summaries: Node[] = [];
    const businessOrders: number[] = [];
    for (const { sources, text, selfConsume } of prepared) {
      const order = candidate.nextId++;
      if (!selfConsume) businessOrders.push(order);
      let replacement: string | null = null;
      if (text !== null) {
        replacement = `x${String(order).padStart(6, '0')}`;
        candidate.nodes[replacement] = { id: replacement, text, sources, complete: true, hostKey };
        summaries.push(candidate.nodes[replacement]);
      }
      const edit: Edit = { sources, replacement, order, batch: batchId };
      if (strict) {
        if (boundary) edit.branch = boundary;
        if (correctionTarget) edit.target = correctionTarget;
      }
      candidate.edits.push(edit);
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
    if (strict) {
      candidate.strict = true;
      candidate.scope = replay?.scope
        ? { branch: [...replay.scope.branch], boundary: replay.scope.boundary }
        : undefined;
    }
    if (activeCall)
      candidate.receiptMeta = {
        ...(candidate.receiptMeta ?? {}),
        [activeCall]: {
          ...(strict && boundary ? { branch: boundary } : {}),
          ...(correctionTarget ? { target: correctionTarget } : {}),
        },
      };
    if (candidate.receiptMeta && activeCall)
      candidate.receiptMeta[activeCall] = {
        ...candidate.receiptMeta[activeCall],
        batch: batchId,
        ...(businessOrders.length ? { orders: businessOrders } : {}),
      };
    candidate.nativeKeys = this.storage.allNativeKeys();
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
    this.storage.activate(commit);
    this.state = saved;
    if (!this.state.nativeKeys?.length) delete this.state.nativeKeys;
    this.collectStorageIssue();
  }

  get receipts(): Readonly<Record<string, string>> {
    return this.state.receipts ?? {};
  }

  get receiptMeta(): Readonly<Record<string, { branch?: string; target?: string; batch?: string; orders?: number[] }>> {
    return this.state.receiptMeta ?? {};
  }

  hasNativeKey(key: string): boolean {
    return this.storage.hasNativeKey(key) || Boolean(this.state.nativeKeys?.includes(key));
  }

  recordNativeKey(key: string): void {
    if (this.hasNativeKey(key)) return;
    const keys = [...new Set([...(this.state.nativeKeys ?? []), ...this.storage.allNativeKeys(), key])];
    this.state = { ...this.state, nativeKeys: keys };
    this.storage.publish(this.state);
    this.collectStorageIssue();
  }

  isStrictHost(): boolean {
    return Boolean(this.context()?.strict);
  }

  receiptCommit(callId: string): string | undefined {
    return this.storage.receiptCommit(callId);
  }

  receiptActive(callId: string): boolean {
    const replay = this.context();
    const meta = this.state.receiptMeta?.[callId];
    if (replay?.strict) {
      const branch = meta?.branch;
      if (branch && !replay.scope?.branch.includes(branch)) return false;
    }
    if (!meta?.orders?.length) return true;
    const targetOrders = new Set(meta.orders);
    const targets = this.state.edits
      .filter((e) => targetOrders.has(e.order))
      .map(({ batch: _batch, ...rest }) => rest);
    if (targets.length !== meta.orders.length) return false;
    const replayed = replayEdits({ ...this.state, edits: targets }, replay);
    const appliedOrders = new Set(replayed.edits.map((e) => e.order));
    const visibleIds = new Set(replayed.ids);
    return targets.every(
      (e) => appliedOrders.has(e.order) && (e.replacement == null || visibleIds.has(e.replacement)),
    );
  }

  get omittedCalls(): readonly string[] {
    return this.state.omittedCalls ?? [];
  }

  view(): Node[] {
    return this.viewOf(this.state, this.context());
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
    const candidates = Object.values(this.state.nodes).filter((node) => node.hostKey === hostKey);
    const replay = this.context();
    if (!replay?.strict) return candidates[0]?.id;
    const visible = new Set(currentIds(this.state, replay));
    for (const node of candidates) {
      if (visible.has(node.id)) return node.id;
      const edit = this.state.edits.find((candidate) => candidate.replacement === node.id);
      if (edit && editAllowed(edit, replay)) return node.id;
    }
    return undefined;
  }

  resolveHostReplacement(
    hostKey: string,
    options?: { summary?: string; retainedIds?: ReadonlySet<string> },
  ): string | undefined {
    const replay = this.context();
    if (!replay?.strict) return this.replacementFor(hostKey);
    const state = this.state;
    const stripDir = (text: string) =>
      text.replace(/\n?<penro_directory>\n[\s\S]*?\n<\/penro_directory>$/, '');
    const retained = new Set([...(options?.retainedIds ?? [])].map(hostIdentity));
    const valid = (node: Node): boolean => {
      if (node.text === undefined) return false;
      if (options?.summary !== undefined && stripDir(node.text) !== stripDir(options.summary)) return false;
      const edit = state.edits.find((candidate) => candidate.replacement === node.id);
      if (edit?.branch && !replay.scope?.branch.includes(edit.branch) && !state.base.includes(node.id))
        return false;
      const srcs = sourceMessages(state, node.id);
      if (!srcs.length) return false;
      for (const source of srcs) if (retained.has(messageIdentity(source))) return false;
      return true;
    };
    const exact = Object.values(state.nodes).filter((node) => node.hostKey === hostKey && valid(node));
    if (exact.length) return exact[0].id;
    const match = /^(.*):(\d+)$/.exec(hostKey);
    if (match && match[2] !== '0') {
      const legacyKey = match[1] + ':0';
      const legacy = Object.values(state.nodes).filter((node) => {
        if (node.hostKey !== legacyKey || !valid(node)) return false;
        for (const source of sourceMessages(state, node.id)) {
          const m = /^(.*):(\d+)$/.exec(source.id);
          if (!m || !replay.scope?.branch.includes(m[1])) return false;
        }
        return true;
      });
      if (legacy.length) return legacy[0].id;
    }
    return undefined;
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

  /** Strict Pi native checkpoint binding against original pre-compaction base slots. */
  adoptNative(saved: {
    key: string;
    summary: string;
    prefixIds: string[];
    retainedIds?: string[];
    branch?: string;
    checkpointId?: string;
  }): boolean {
    const replay = this.context();
    const strict = Boolean(replay?.strict);
    const state = this.state;
    if (!saved.prefixIds.length || new Set(saved.prefixIds).size !== saved.prefixIds.length)
      return false;
    const prefixSet = new Set(saved.prefixIds);
    const retained = new Set((saved.retainedIds ?? []).map(hostIdentity));
    const slotOptions = (baseId: string): string[][] | undefined => {
      const node = state.nodes[baseId];
      if (!node) return undefined;
      if (node.text === undefined)
        return [node.messages!.filter((m) => m.role !== 'system').map((m) => m.id)];
      const options: string[][] = [];
      if (node.hostKey) options.push([node.hostKey]);
      const expanded = sourceMessages(state, baseId)
        .filter((m) => m.role !== 'system')
        .map((m) => m.id);
      if (expanded.length) options.push(expanded);
      return options.length ? options : [[]];
    };
    const total = saved.prefixIds.length;
    const baseIds = state.base;
    const memo = new Map<string, string[] | null>();
    const matchFrom = (index: number, p: number): string[] | null => {
      if (p === total) {
        for (let j = index; j < baseIds.length; j++) {
          const options = slotOptions(baseIds[j]);
          if (!options) return null;
          if (options.some((tokens) => tokens.some((token) => prefixSet.has(token)))) return null;
        }
        return [];
      }
      if (index >= baseIds.length) return null;
      const memoKey = `${index}:${p}`;
      if (memo.has(memoKey)) return memo.get(memoKey)!;
      const options = slotOptions(baseIds[index]);
      if (!options) {
        memo.set(memoKey, null);
        return null;
      }
      for (const tokens of options) {
        if (!tokens.length) {
          const rest = matchFrom(index + 1, p);
          if (rest) {
            const out = [baseIds[index], ...rest];
            memo.set(memoKey, out);
            return out;
          }
          continue;
        }
        if (tokens.length > total - p) continue;
        let exact = true;
        for (let j = 0; j < tokens.length; j++) {
          if (tokens[j] !== saved.prefixIds[p + j]) {
            exact = false;
            break;
          }
        }
        if (!exact) continue;
        const rest = matchFrom(index + 1, p + tokens.length);
        if (rest) {
          const out = [baseIds[index], ...rest];
          memo.set(memoKey, out);
          return out;
        }
      }
      memo.set(memoKey, null);
      return null;
    };
    const matchedBaseIds = matchFrom(0, 0);
    if (!matchedBaseIds || !matchedBaseIds.length) return false;
    const basePrefixIds = matchedBaseIds;
    const basePrefixSet = new Set(basePrefixIds);
    for (const id of basePrefixIds) {
      for (const source of sourceMessages(state, id))
        if (retained.has(messageIdentity(source))) return false;
    }
    const boundary = strict
      ? (saved.branch ?? replay?.scope?.boundary ?? replay?.scope?.branch.at(-1))
      : undefined;
    if (
      strict &&
      replay?.scope &&
      boundary &&
      !replay.scope.branch.includes(boundary) &&
      boundary !== saved.branch
    )
      return false;
    const candidate = structuredClone(state);
    candidate.nextId = Math.max(candidate.nextId, this.storage.minNextId());
    const order = candidate.nextId++;
    const id = `x${String(order).padStart(6, '0')}`;
    candidate.nodes[id] = {
      id,
      text: saved.summary,
      sources: [...basePrefixIds],
      complete: true,
      hostKey: saved.key,
    };
    candidate.edits = state.edits.filter(
      (edit) => !edit.sources.some((source) => basePrefixSet.has(source)),
    );
    const edit: Edit = { sources: [...basePrefixIds], replacement: id, order };
    if (boundary) edit.branch = boundary;
    candidate.edits.push(edit);
    const dedupeKey = saved.checkpointId ?? saved.key;
    candidate.nativeKeys = [...new Set([...(candidate.nativeKeys ?? []), ...this.storage.allNativeKeys(), dedupeKey])];
    if (strict) {
      candidate.strict = true;
      if (replay?.scope)
        candidate.scope = {
          branch:
            saved.branch && !replay.scope.branch.includes(saved.branch)
              ? [...replay.scope.branch, saved.branch]
              : [...replay.scope.branch],
          boundary: saved.branch ?? replay.scope.boundary,
        };
    }
    const commit = this.storage.commit(candidate, [candidate.nodes[id]]);
    this.adopt(commit);
    return true;
  }

  history(): string[] {
    return this.storage.versions();
  }

  versionOf(id: string): string | undefined {
    return this.storage.versionAtNode(id, true);
  }

  at(point: HistoryPoint): Node[] {
    if (point.commit && !this.storage.versions().includes(point.commit))
      throw new Error(`Unknown saved version: ${point.commit}`);
    const state = readPoint(this.state, this.storage, point, this.context());
    return structuredClone(
      currentIds(state).map((id) => ({ ...state.nodes[id], commit: state.commit })),
    );
  }

  fork(options: { session: string; directory: string; point: HistoryPoint }): void {
    if (options.point.commit && !this.storage.versions().includes(options.point.commit))
      throw new Error(`Cannot fork unadopted version: ${options.point.commit}`);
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

  /** Build a branch-restricted child state from the current host projection. */
  forkProjection(options: {
    session: string;
    messages: Message[];
    host: HostReplay;
    consumed?: ReadonlySet<string>;
  }): State {
    const state = this.state;
    const replay = options.host;
    const scope = replay.scope ? { branch: [...replay.scope.branch], boundary: replay.scope.boundary } : undefined;
    const candidateNodes: Record<string, Node> = {};
    const kept = new Set<string>();
    const addNode = (id: string): void => {
      if (kept.has(id)) return;
      const node = state.nodes[id] ?? candidateNodes[id];
      if (!node) return;
      kept.add(id);
      candidateNodes[id] = node;
      for (const source of node.sources) addNode(source);
    };
    const known = new Map<string, string>();
    const preference = [
      ...currentIds(state, { strict: true, scope }),
      ...state.base,
      ...Object.keys(state.nodes),
    ];
    for (const id of preference) {
      const node = state.nodes[id];
      if (!node?.messages) continue;
      const key = JSON.stringify(node.messages);
      if (!known.has(key)) known.set(key, id);
    }
    let nextId = Math.max(state.nextId, this.storage.minNextId());
    const base: string[] = [];
    for (const group of groupMessages(options.messages, options.consumed ?? new Set())) {
      if (group[0].replacement) {
        const existing = state.nodes[group[0].replacement];
        if (existing) {
          base.push(existing.id);
          addNode(existing.id);
        }
        continue;
      }
      const key = JSON.stringify(group);
      let id = known.get(key);
      if (!id) {
        id = `r${String(nextId++).padStart(6, '0')}`;
        candidateNodes[id] = {
          id,
          messages: structuredClone(group),
          sources: [],
          complete: isComplete(group),
        };
        kept.add(id);
      } else addNode(id);
      base.push(id);
    }
    let flow = [...base];
    const edits: Edit[] = [];
    for (const edit of state.edits) {
      if (!editAllowed(edit, replay)) continue;
      const next = currentIds({ ...state, nodes: {}, base: flow, edits: [edit] }, replay);
      if (next.length === flow.length && next.every((id, i) => id === flow[i])) continue;
      flow = next;
      edits.push(edit);
      for (const source of edit.sources) addNode(source);
      if (edit.replacement) addNode(edit.replacement);
    }
    const finalNodes: Record<string, Node> = {};
    for (const id of Object.keys(state.nodes)) if (kept.has(id)) finalNodes[id] = state.nodes[id];
    for (const [id, node] of Object.entries(candidateNodes)) if (!finalNodes[id]) finalNodes[id] = node;
    const calls = new Set<string>();
    for (const node of Object.values(finalNodes))
      for (const message of node.messages ?? []) for (const call of message.calls ?? []) calls.add(call);
    const receipts = Object.fromEntries(
      Object.entries(state.receipts ?? {}).filter(([call]) => calls.has(call)),
    );
    const receiptMeta = Object.fromEntries(
      Object.entries(state.receiptMeta ?? {}).filter(([call]) => calls.has(call)),
    );
    const omittedCalls = state.omittedCalls?.filter((call) => calls.has(call));
    const { origin: _origin, ...rest } = state;
    return {
      ...rest,
      session: options.session,
      base,
      edits,
      nodes: finalNodes,
      nextId,
      strict: true,
      scope,
      receipts,
      receiptMeta,
      omittedCalls,
    };
  }
}
