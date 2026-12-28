import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { currentIds, messageIdentity, messageSemanticFingerprint, sourceMessages, type Edit, type Node, type State } from './messages.ts';

type Meta = Omit<State, 'nodes' | 'commit'>;
type Version = { id: string; parent?: string; meta: Meta; refs: Record<string, string> };
type Live = { session: string; nextId: number; base: string[] };
type Event =
  | { kind: 'fact'; key: string; node: Node }
  | { kind: 'original'; id: string; key: string }
  | { kind: 'live'; value: Live }
  | { kind: 'version'; value: Version }
  | { kind: 'adopt'; version: string };

export class Storage {
  readonly directory: string;
  private facts = new Map<string, Node>();
  private originals = new Map<string, string>();
  private originalHistory: { sequence: number; id: string; key: string }[] = [];
  private firstCompleteOriginals = new Map<string, { key: string; sequence: number }>();
  private versionSequence = new Map<string, number>();
  private saved = new Map<string, Version>();
  private live: Live | undefined;
  private liveHistory: { sequence: number; value: Live }[] = [];
  private active: string | undefined;
  private sequence = 0;
  private lastVersion = 0;

  constructor(directory: string) {
    this.directory = resolve(directory);
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const file = join(this.directory, 'history.jsonl');
    if (existsSync(file) || !readdirSync(this.directory).length) chmodSync(this.directory, 0o700);
    if (existsSync(file)) {
      chmodSync(file, 0o600);
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (line) this.accept(JSON.parse(line));
      }
    }
    if (this.live && !existsSync(join(this.directory, 'active.json'))) {
      const { session, nextId, base } = this.live;
      const meta = this.active ? this.rawVersionMeta(this.active) : undefined;
      this.publishCache(session, Math.max(nextId, meta?.nextId ?? 0), base, meta?.edits ?? []);
    }
  }

  private accept(event: Event): void {
    this.sequence++;
    if (event.kind === 'fact') this.facts.set(event.key, event.node);
    else if (event.kind === 'original') {
      const { id, key } = event;
      this.originals.set(id, key);
      this.originalHistory.push({ sequence: this.sequence, id, key });
      if (!this.firstCompleteOriginals.has(id) && this.facts.get(key)?.complete === true)
        this.firstCompleteOriginals.set(id, { key, sequence: this.sequence });
    } else if (event.kind === 'version') {
      this.saved.set(event.value.id, event.value);
      this.versionSequence.set(event.value.id, this.sequence);
      this.lastVersion = Math.max(this.lastVersion, Number(event.value.id.slice(1)));
    } else if (event.kind === 'adopt') this.active = event.version;
    else {
      this.live = event.value;
      this.liveHistory.push({ sequence: this.sequence, value: event.value });
    }
  }

  private appendEvent(event: Event): void {
    appendFileSync(join(this.directory, 'history.jsonl'), JSON.stringify(event) + '\n', { mode: 0o600 });
    this.accept(structuredClone(event));
  }

  private encodeFact(node: Node): { encoded: string; key: string } {
    const { commit, ...withoutCommit } = node;
    const encoded = JSON.stringify(withoutCommit);
    return { encoded, key: createHash('sha256').update(encoded).digest('hex') };
  }

  private remember(node: Node): string {
    const { encoded, key } = this.encodeFact(node);
    if (!this.facts.has(key)) this.appendEvent({ kind: 'fact', key, node: JSON.parse(encoded) });
    return key;
  }

  sequenceOfVersion(commit: string): number | undefined {
    return this.versionSequence.get(commit);
  }

  firstCompleteOriginal(id: string): Node | undefined {
    return this.firstCompleteOriginalAt(id);
  }

  firstCompleteOriginalAt(id: string, maxSequence?: number): Node | undefined {
    const entry = this.firstCompleteOriginals.get(id);
    if (!entry || (maxSequence !== undefined && entry.sequence > maxSequence)) return undefined;
    return structuredClone(this.facts.get(entry.key));
  }

  latestOriginal(id: string): Node | undefined {
    const key = this.originals.get(id);
    return key === undefined ? undefined : structuredClone(this.facts.get(key));
  }

  originalsAt(sequence: number): Record<string, Node> {
    const keys = new Map<string, string>();
    for (const entry of this.originalHistory) {
      if (entry.sequence > sequence) break;
      keys.set(entry.id, entry.key);
    }
    return this.originalNodes(keys);
  }

  private originalNodes(keys = this.originals): Record<string, Node> {
    return Object.fromEntries(
      [...keys].map(([id, key]) => [id, structuredClone(this.facts.get(key)!)]),
    );
  }

  load(session: string): State {
    if (this.live && this.live.session !== session)
      throw new Error('Use a separate Penro Loop directory for each conversation.');
    const state: State = this.active
      ? this.readVersion(this.active)
      : { session, nextId: 1, base: [], edits: [], nodes: {} };
    if (this.live) {
      state.base = [...this.live.base];
      state.nextId = Math.max(state.nextId, this.live.nextId);
    }
    // Live revisions can update visible raw nodes; hidden source refs belong to the adopted snapshot.
    const visible = new Set(currentIds(state));
    for (const [id, node] of Object.entries(this.originalNodes())) {
      if (!state.nodes[id] || visible.has(id)) state.nodes[id] = node;
    }
    return state;
  }

  append(state: State, added: Node[]): void {
    for (const node of added) {
      const key = this.remember(node);
      if (this.originals.get(node.id) !== key) this.appendEvent({ kind: 'original', id: node.id, key });
    }
    this.publish(state);
  }

  publish(state: State): void {
    const value = { session: state.session, nextId: state.nextId, base: [...state.base] };
    if (JSON.stringify(value) !== JSON.stringify(this.live)) this.appendEvent({ kind: 'live', value });
    this.publishCache(state.session, state.nextId, state.base, state.edits);
  }

  private publishCache(session: string, nextId: number, base: string[], edits: Edit[]): void {
    const value = {
      schema_version: 1,
      session,
      through_sequence: this.sequence,
      adopted_version: this.active ?? null,
      next_id: nextId,
      active_ids: currentIds({ session, nextId, base, edits, nodes: {} }),
    };
    const text = JSON.stringify(value, null, 2) + '\n',
      file = join(this.directory, 'active.json');
    if (!existsSync(file) || readFileSync(file, 'utf8') !== text) writeFileSync(file, text, { mode: 0o600 });
  }

  commit(candidate: State, _summaries: Node[], _message = 'Replace context'): string {
    const { nodes, commit, ...meta } = candidate;
    const refs = Object.fromEntries(Object.entries(nodes).map(([id, node]) => [id, this.remember(node)]));
    const id = `v${String(this.lastVersion + 1).padStart(6, '0')}`;
    this.appendEvent({
      kind: 'version',
      value: { id, parent: this.active, meta: structuredClone(meta), refs },
    });
    return id;
  }

  activate(commit: string): void {
    const value = this.saved.get(commit);
    if (!value) throw new Error(`Unknown saved version: ${commit}`);
    this.appendEvent({ kind: 'adopt', version: commit });
    const session = this.live?.session ?? value.meta.session;
    const base = this.live?.base ?? value.meta.base;
    const nextId = Math.max(value.meta.nextId, this.live?.nextId ?? 0);
    // The adopt record is durable. A cache failure cannot undo it.
    try {
      this.publishCache(session, nextId, base, value.meta.edits);
    } catch {
      // The next publication rebuilds this derived file.
    }
  }

  private rawVersionMeta(commit: string): Version['meta'] | undefined {
    return this.saved.get(commit)?.meta;
  }

  versionMeta(commit: string): Version['meta'] | undefined {
    const meta = this.saved.get(commit)?.meta;
    return meta ? structuredClone(meta) : undefined;
  }

  versionNodes(commit: string, ids: Iterable<string>): Record<string, Node> {
    const version = this.saved.get(commit);
    if (!version) throw new Error(`Unknown saved version: ${commit}`);
    const nodes: Record<string, Node> = {};
    const stack = [...ids];
    while (stack.length) {
      const id = stack.pop()!;
      if (Object.hasOwn(nodes, id)) continue;
      const node = this.facts.get(version.refs[id]);
      if (!node) throw new Error(`Unknown message node: ${id}`);
      nodes[id] = structuredClone(node);
      for (const source of node.sources) stack.push(source);
    }
    return nodes;
  }

  findVersionWithReceipt(callId: string): string | undefined {
    return this.versions().find((id) => Object.hasOwn(this.saved.get(id)!.meta.receipts ?? {}, callId));
  }

  versionEditSources(commit: string | undefined, callId: string): { ids: string[]; fingerprints: string[] }[] | undefined {
    const target = commit ?? this.findVersionWithReceipt(callId);
    if (!target) return undefined;
    const version = this.saved.get(target);
    if (!version || !Object.hasOwn(version.meta.receipts ?? {}, callId)) return undefined;
    const previous = version.parent ? this.rawVersionMeta(version.parent) : undefined;
    const priorOrders = new Set(previous?.edits.map((edit) => edit.order));
    const edits = version.meta.edits.filter((edit) => !priorOrders.has(edit.order));
    const nodes = this.versionNodes(target, edits.flatMap((edit) => edit.sources));
    const state = { ...version.meta, nodes };
    return edits.map((edit) => {
      const messages = edit.sources.flatMap((id) => sourceMessages(state, id));
      return { ids: messages.map((m) => m.id), fingerprints: messages.map(messageSemanticFingerprint) };
    });
  }

  readVersion(commit: string): State {
    const version = this.saved.get(commit);
    if (!version) throw new Error(`Unknown saved version: ${commit}`);
    // Only load revisions captured by this snapshot. Live originals belong to load().
    const nodes = Object.fromEntries(
      Object.entries(version.refs).map(([id, key]) => [id, structuredClone(this.facts.get(key)!)]),
    );
    return { ...structuredClone(version.meta), nodes, commit };
  }

  private chain(commit?: string): string[] {
    const ids: string[] = [];
    for (let id = commit; id; id = this.saved.get(id)?.parent) ids.push(id);
    return ids.reverse();
  }

  versions(): string[] {
    return this.chain(this.active);
  }

  versionAtNode(id: string, summary: boolean): string | undefined {
    const versions = this.versions();
    if (summary)
      return versions.find((version) => {
        const key = this.saved.get(version)!.refs[id];
        return key && this.facts.get(key)?.text !== undefined;
      });
    let prior: string | undefined;
    for (const version of versions) {
      if (this.saved.get(version)!.meta.nextId > Number(id.slice(1))) break;
      prior = version;
    }
    return prior;
  }

  baseThrough(id: string): string[] {
    return this.baseThroughWithSequence(id).base;
  }

  baseThroughWithSequence(id: string): { base: string[]; sequence: number } {
    for (const { value, sequence } of this.liveHistory) {
      const position = value.base.indexOf(id);
      if (position >= 0) return { base: value.base.slice(0, position + 1), sequence };
    }
    throw new Error(`No historical message position: ${id}`);
  }

  seed(state: State, parent: Storage, maxSequence?: number): string {
    if (this.sequence || existsSync(join(this.directory, 'history.txt')))
      throw Error('Fork destination is not empty');
    // A fact in the log is readable even when no visible version refers to it.
    // Replay only selected past revisions and live positions so multi-hop forks
    // preserve exact boundary revisions without importing future facts.
    const limit = maxSequence ?? parent.sequence;

    const visibleIds = new Set(currentIds(state));
    const pinnedHiddenKeys = new Map<string, string>();
    for (const [id, node] of Object.entries(state.nodes)) {
      if (node.messages && !visibleIds.has(id)) pinnedHiddenKeys.set(id, this.encodeFact(node).key);
    }
    type TimelineEvent =
      | { sequence: number; kind: 'original'; id: string; key: string }
      | { sequence: number; kind: 'live'; value: Live };
    const timeline: TimelineEvent[] = [];
    const earliestOriginalSeq = new Map<string, number>();
    const pushOriginal = (sequence: number, id: string, key: string) => {
      timeline.push({ sequence, kind: 'original', id, key });
      if (!earliestOriginalSeq.has(id) || sequence < earliestOriginalSeq.get(id)!) {
        earliestOriginalSeq.set(id, sequence);
      }
    };
    for (const entry of parent.originalHistory) {
      if (entry.sequence > limit) break;
      if (!Object.hasOwn(state.nodes, entry.id)) continue;
      const target = state.nodes[entry.id];
      const fact = parent.facts.get(entry.key);
      if (!target.messages || !fact?.messages) continue;
      if (!visibleIds.has(entry.id)) {
        if (entry.key === pinnedHiddenKeys.get(entry.id)) pushOriginal(entry.sequence, entry.id, entry.key);
        continue;
      }
      if (fact.messages.length === target.messages.length &&
          fact.messages.every((m, i) => messageIdentity(m) === messageIdentity(target.messages![i]))) {
        pushOriginal(entry.sequence, entry.id, entry.key);
      }
    }
    const earliestLiveSeq = new Map<string, number>();
    for (const entry of parent.liveHistory) {
      if (entry.sequence > limit) break;
      if (entry.value.base.every((id) => Object.hasOwn(state.nodes, id))) {
        timeline.push({
          sequence: entry.sequence,
          kind: 'live',
          value: { session: state.session, nextId: entry.value.nextId, base: [...entry.value.base] },
        });
        for (const id of entry.value.base) {
          if (!earliestLiveSeq.has(id) || entry.sequence < earliestLiveSeq.get(id)!) {
            earliestLiveSeq.set(id, entry.sequence);
          }
        }
      }
    }
    // Every raw node referenced by a replayed live snapshot must already have an
    // original entry before that live sequence so multi-hop through-forks succeed.
    const preTimelineOriginals: Node[] = [];
    for (const [id, liveSeq] of earliestLiveSeq) {
      const node = state.nodes[id];
      if (!node?.messages) continue;
      const origSeq = earliestOriginalSeq.get(id);
      if (origSeq === undefined || origSeq > liveSeq) {
        const first = visibleIds.has(id) && node.complete ? parent.firstCompleteOriginalAt(id, limit) : undefined;
        const seedNode = first?.messages && first.messages.length === node.messages.length &&
            first.messages.every((m, i) => messageIdentity(m) === messageIdentity(node.messages![i]))
          ? first
          : node;
        preTimelineOriginals.push(seedNode);
      }
    }
    timeline.sort((a, b) => a.sequence - b.sequence || (a.kind === 'original' ? 0 : 1) - (b.kind === 'original' ? 0 : 1));

    for (const node of preTimelineOriginals) {
      const key = this.remember(node);
      if (this.originals.get(node.id) !== key) this.appendEvent({ kind: 'original', id: node.id, key });
    }
    for (const entry of timeline) {
      if (entry.kind === 'original') {
        const key = this.remember(parent.facts.get(entry.key)!);
        if (this.originals.get(entry.id) !== key) this.appendEvent({ kind: 'original', id: entry.id, key });
      } else {
        if (JSON.stringify(entry.value) !== JSON.stringify(this.live))
          this.appendEvent({ kind: 'live', value: entry.value });
      }
    }

    const trailing: Node[] = [];
    for (const node of Object.values(state.nodes)) {
      const messages = node.messages;
      const first = messages && node.complete ? parent.firstCompleteOriginalAt(node.id, limit) : undefined;
      if (messages && first?.messages && first.messages.length === messages.length &&
          first.messages.every((m, i) => messageIdentity(m) === messageIdentity(messages[i]))) {
        const firstKey = this.remember(first);
        if (!this.originals.has(node.id)) this.appendEvent({ kind: 'original', id: node.id, key: firstKey });
        const liveKey = this.remember(node);
        if (this.originals.get(node.id) !== liveKey) trailing.push(node);
      } else {
        const key = this.remember(node);
        if (messages && this.originals.get(node.id) !== key) {
          if (!this.originals.has(node.id)) this.appendEvent({ kind: 'original', id: node.id, key });
          else trailing.push(node);
        }
      }
    }
    for (const id of parent.chain(state.origin?.commit)) {
      const version = parent.saved.get(id)!;
      if (!Object.values(version.refs).every((key) => this.facts.has(key))) continue;
      this.appendEvent({ kind: 'version', value: { ...version, parent: this.active } });
      this.appendEvent({ kind: 'adopt', version: id });
    }
    this.publish(state);
    if (trailing.length) this.append(state, trailing);
    this.lastVersion = parent.lastVersion;
    const commit = this.commit(state, [], 'Start historical conversation');
    this.activate(commit);
    return commit;
  }
}
