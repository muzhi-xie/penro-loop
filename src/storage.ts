import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { currentIds, type Node, type State } from './messages.ts';

type Meta = Omit<State, 'nodes' | 'commit'>;
type Version = { id: string; parent?: string; meta: Meta; refs: Record<string, string> };
type Live = { session: string; nextId: number; base: string[] };
type Event =
  | { kind: 'fact'; key: string; node: Node }
  | { kind: 'original'; id: string; key: string }
  | { kind: 'live'; value: Live }
  | { kind: 'version'; value: Version }
  | { kind: 'adopt'; version?: string; restaged?: string };

const versionId = (number: number) => `v${String(number).padStart(6, '0')}`;

export class Storage {
  readonly directory: string;
  private facts = new Map<string, Node>();
  private originals = new Map<string, string>();
  private saved = new Map<string, Version>();
  private readonly forkSeeds = new Set<string>();
  private live: Live | undefined;
  private liveHistory: Live[] = [];
  private readonly historicalPrefixes = new Set<string>();
  private active: string | undefined;
  private restaged: string | undefined;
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
    if (this.live && !existsSync(join(this.directory, 'active.json'))) this.publishCache(this.live.session);
  }

  private accept(event: Event): void {
    this.sequence++;
    if (event.kind === 'fact') {
      this.facts.set(event.key, event.node);
      // A native checkpoint can seal a still-pending tail before any later
      // live message. Replaying facts must pin it on reload and on fork too.
      if (event.node.hostKey) for (const id of event.node.sources) this.historicalPrefixes.add(id);
    } else if (event.kind === 'original') this.originals.set(event.id, event.key);
    else if (event.kind === 'version') {
      this.saved.set(event.value.id, event.value);
      const { id, meta } = event.value;
      // A local seed snapshots the published counter; an edit advances it before publishing.
      if (meta.origin && meta.nextId === this.live?.nextId)
        this.forkSeeds.add(id);
      this.lastVersion = Math.max(this.lastVersion, Number(event.value.id.slice(1)));
    } else if (event.kind === 'adopt') {
      // Copied ancestors arrive as version/adopt pairs before the first live projection.
      // Only a fork starts a new origin; subsequent edits inherit its selected commit.
      if (!this.live && event.version) {
        const { parent, meta } = this.saved.get(event.version)!;
        const parentOrigin = parent ? this.saved.get(parent)!.meta.origin : undefined;
        if (meta.origin && (!parent || parentOrigin?.commit !== meta.origin.commit || parentOrigin?.through !== meta.origin.through))
          this.forkSeeds.add(event.version);
      }
      this.active = event.version;
      this.restaged = event.restaged;
    } else {
      this.live = event.value;
      this.liveHistory.push(event.value);
      // Once a later group has followed this fact, upgrading it in place would
      // also change the past reconstructed by baseThrough() on another branch.
      const base = event.value.base;
      for (let i = 0; i + 1 < base.length; i++) this.historicalPrefixes.add(base[i]);
    }
  }

  private appendEvents(events: Event[]): void {
    if (!events.length) return;
    const payload = events.map((event) => JSON.stringify(event) + '\n').join('');
    appendFileSync(join(this.directory, 'history.jsonl'), payload, { mode: 0o600 });
    for (const event of events) this.accept(structuredClone(event));
  }

  private stageNode(node: Node, staged: Map<string, Node>, batch: Event[]): string {
    const { commit, ...withoutCommit } = node;
    const encoded = JSON.stringify(withoutCommit);
    const key = createHash('sha256').update(encoded).digest('hex');
    if (!this.facts.has(key) && !staged.has(key)) {
      const parsed = JSON.parse(encoded) as Node;
      staged.set(key, parsed);
      batch.push({ kind: 'fact', key, node: parsed });
    }
    return key;
  }

  private originalNodes(): Record<string, Node> {
    return Object.fromEntries(
      [...this.originals].map(([id, key]) => [id, structuredClone(this.facts.get(key)!)]),
    );
  }

  load(session: string): State {
    if (this.live && this.live.session !== session)
      throw new Error('Use a separate Penro Loop directory for each conversation.');
    const state: State = this.active
      ? this.readVersion(this.active)
      : { session, nextId: 1, base: [], edits: [], nodes: {} };
    Object.assign(state.nodes, this.originalNodes());
    if (this.live) {
      state.base = [...this.live.base];
      state.nextId = Math.max(state.nextId, this.live.nextId);
    }
    return state;
  }

  append(state: State, added: Node[]): void {
    const batch: Event[] = [];
    const staged = new Map<string, Node>();
    const stagedOriginals = new Map<string, string>();
    for (const node of added) {
      const key = this.stageNode(node, staged, batch);
      const prevKey = stagedOriginals.get(node.id) ?? this.originals.get(node.id);
      if (prevKey !== key) {
        stagedOriginals.set(node.id, key);
        batch.push({ kind: 'original', id: node.id, key });
      }
    }
    const value = { session: state.session, nextId: state.nextId, base: [...state.base] };
    if (JSON.stringify(value) !== JSON.stringify(this.live)) batch.push({ kind: 'live', value });
    this.appendEvents(batch);
    this.publishCache(state.session);
  }

  publish(state: State): void {
    const value = { session: state.session, nextId: state.nextId, base: [...state.base] };
    if (JSON.stringify(value) !== JSON.stringify(this.live)) this.appendEvents([{ kind: 'live', value }]);
    this.publishCache(state.session);
  }

  private publishCache(session: string): void {
    const state = this.load(session);
    const value = {
      schema_version: 1,
      session,
      through_sequence: this.sequence,
      adopted_version: this.active ?? null,
      next_id: state.nextId,
      active_ids: currentIds(state),
    };
    const text = JSON.stringify(value, null, 2) + '\n',
      file = join(this.directory, 'active.json');
    if (!existsSync(file) || readFileSync(file, 'utf8') !== text) {
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      try {
        writeFileSync(tmp, text, { mode: 0o600 });
        renameSync(tmp, file);
      } catch (error) {
        try { rmSync(tmp, { force: true }); } catch {}
        throw error;
      }
    }
  }

  commit(candidate: State, _summaries: Node[], _message = 'Replace context'): string {
    const { nodes, commit, ...meta } = candidate;
    const batch: Event[] = [];
    const staged = new Map<string, Node>();
    const refs = Object.fromEntries(Object.entries(nodes).map(([id, node]) => [id, this.stageNode(node, staged, batch)]));
    const id = versionId(this.lastVersion + 1);
    batch.push({
      kind: 'version',
      value: { id, parent: this.active, meta: structuredClone(meta), refs },
    });
    this.appendEvents(batch);
    return id;
  }

  /** Convert an eager hosted edit back to a candidate before opening the runtime.
   * Keep the live originals and reserved IDs, including for the first edit (no
   * parent). The journal also identifies the candidate if sidecar migration is
   * interrupted between the two durable writes. */
  restageLegacyEdit(session: string, owner: string, callId: string, receipt: string, replacements: (string | null)[]) {
    const commit = this.restaged ?? this.active;
    const version = commit && this.saved.get(commit);
    if (!version || version.meta.session !== session || version.meta.receipts?.[callId] !== receipt) return;
    // A later checkpoint can inherit the same receipt. Require the exact new
    // edit batch and its standalone assistant message, not just a provider ID.
    const prior = version.parent ? this.saved.get(version.parent)!.meta.edits.length : 0;
    const edits = version.meta.edits.slice(prior);
    const self = edits.at(-1);
    if (!self || self.sources.length !== 1 || edits.length !== replacements.length ||
        edits.some((edit, i) => edit.replacement !== replacements[i])) return;
    const node = this.facts.get(version.refs[self.sources[0]]);
    const message = node?.messages?.[0];
    if (node?.complete || node?.messages?.length !== 1 || message?.id !== owner ||
        message.calls?.length !== 1 || message.calls[0] !== callId) return;
    if (!this.restaged) this.appendEvents([{ kind: 'adopt', version: version.parent, restaged: version.id }]);
    this.publishCache(session);
    return version.id;
  }

  canAdopt(commit: string): boolean {
    const version = this.saved.get(commit);
    return !!version && version.parent === this.active;
  }

  activate(commit: string): void {
    const value = this.saved.get(commit);
    if (!value) throw new Error(`Unknown saved version: ${commit}`);
    this.appendEvents([{ kind: 'adopt', version: commit }]);
    this.publishCache(this.live?.session ?? value.meta.session);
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

  forkSeedThrough(id: string): State | undefined {
    for (let commit = this.active; commit; ) {
      const seed = this.saved.get(commit)!;
      commit = seed.parent;
      if (!this.forkSeeds.has(seed.id)) continue;
      const origin = seed.meta.origin;
      if (!origin?.through) continue;
      const { through } = origin;
      const node = this.facts.get(seed.refs[id]);
      if (!node?.complete || !node.messages) continue;
      // As in readPoint, a node ID takes precedence over a host message ID.
      if (through !== (Object.hasOwn(seed.refs, through) ? id : node.messages.at(-1)?.id)) continue;
      if (!seed.meta.base.includes(id)) continue;
      // A thin copy can lose the seed but keep a later edit with its origin.
      // Only an explicitly selected version can include edits after this endpoint.
      const last = seed.meta.edits.at(-1);
      if (last && last.order >= Number(id.slice(1))) {
        if (!origin.commit || Number(origin.commit.slice(1)) >= Number(seed.id.slice(1))) continue;
        const selected = this.saved.get(origin.commit);
        if (selected && last.order >= selected.meta.nextId) continue;
      }
      const state = this.readVersion(seed.id);
      if (currentIds(state).at(-1) === id) return state;
    }
  }

  /** Return the next version after `priorCommit` when skipped ancestors or a fork seed precede `id`. */
  skippedVersionAfter(priorCommit: string | undefined, id: string): State | undefined {
    const versions = this.versions();
    const next = versions[priorCommit ? versions.indexOf(priorCommit) + 1 : 0];
    if (!next) return undefined;
    const prevNum = priorCommit ? Number(priorCommit.slice(1)) : 0;
    const nextNum = Number(next.slice(1));
    let hasGap = false;
    for (let number = prevNum + 1; number < nextNum; number++) {
      if (!this.saved.has(versionId(number))) {
        hasGap = true;
        break;
      }
    }
    const seed = this.forkSeeds.has(next);
    if (!hasGap && !seed) return undefined;
    const snapshot = this.saved.get(next)!;
    if (snapshot.meta.nextId <= Number(id.slice(1))) return undefined;
    // A seed keeps only selected facts. A materialized checkpoint may have
    // retained the exact group as a source rather than a base entry.
    if (!snapshot.meta.base.includes(id) &&
        !(seed && snapshot.refs[id] && snapshot.refs[id] === this.originals.get(id))) return undefined;
    return this.readVersion(next);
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

  /** Use the original request order even if a native cut later unwraps a summary. */
  directoryRecipients(commit?: string) {
    const recipients = new Map<number, string[]>();
    let firstOrder = 0;
    let previous = 0;
    for (const id of this.chain(commit)) {
      let gap = false;
      const number = Number(id.slice(1));
      // A discarded draft is a known sibling, not missing ancestry.
      for (let version = previous + 1; version < number; version++) {
        if (this.saved.has(versionId(version))) continue;
        gap = true;
        break;
      }
      previous = number;
      const { edits, nextId } = this.saved.get(id)!.meta;
      let i = edits.length;
      while (i && edits[i - 1].order >= firstOrder) i--;
      // replaceRanges transfers every deleted cue to the first summary.
      // A legacy seed with missing transactions can have several candidates.
      const ids: string[] = [];
      for (; i < edits.length; i++) {
        const edit = edits[i];
        if (!edit.replacement) recipients.set(edit.order, ids);
        else if (!edit.insertAfter && (!ids.length || gap)) ids.push(edit.replacement);
      }
      firstOrder = nextId;
    }
    return recipients;
  }

  canExtend(id: string): boolean {
    return !this.historicalPrefixes.has(id);
  }

  baseThrough(id: string): string[] | undefined {
    for (const live of this.liveHistory) {
      const position = live.base.indexOf(id);
      if (position >= 0) return live.base.slice(0, position + 1);
    }
    // A published fold can retain a tool revision but not its live event.
    // Recover only the raw position, never the edits made at that version.
    const key = this.originals.get(id);
    if (!key) return;
    for (const commit of this.versions()) {
      const { refs, meta } = this.saved.get(commit)!;
      if (refs[id] !== key) continue;
      const position = meta.base.indexOf(id);
      if (position < 0) continue;
      // Re-publishing an older group can put a newer checkpoint before it.
      const order = Number(id.slice(1));
      for (let i = 0; i < position; i++) if (Number(meta.base[i].slice(1)) > order) return;
      return meta.base.slice(0, position + 1);
    }
  }

  seed(state: State, parent: Storage): string {
    if (this.sequence || existsSync(join(this.directory, 'history.txt')))
      throw Error('Fork destination is not empty');
    // A fact in the log is readable even when no visible version refers to it.
    // Write only selected revisions, then retain ancestors wholly contained in them.
    const batch: Event[] = [];
    const staged = new Map<string, Node>();
    for (const node of Object.values(state.nodes)) this.stageNode(node, staged, batch);
    let activeId = this.active;
    const start = batch.length;
    let gap = false;
    for (const id of parent.chain(state.origin?.commit)) {
      const version = parent.saved.get(id)!;
      if (!Object.values(version.refs).every((key) => this.facts.has(key) || staged.has(key))) continue;
      batch.push({ kind: 'version', value: { ...version, parent: activeId } });
      batch.push({ kind: 'adopt', version: id });
      if (Number(id.slice(1)) !== Number(activeId?.slice(1) ?? 0) + 1) gap = true;
      activeId = id;
    }
    // A skipped draft looks like a missing transaction in the child.
    // Preserve known recipients on copied snapshots, not just the new seed.
    if (gap) {
      const recipients = parent.directoryRecipients(state.origin?.commit);
      for (let i = start; i < batch.length; i++) {
        const event = batch[i];
        if (event.kind !== 'version') continue;
        const { meta } = event.value;
        const edits = meta.edits.map(edit => {
          const ids = recipients.get(edit.order);
          return ids && ids.length <= 1 ? { directoryRecipient: ids[0] ?? null, ...edit } : edit;
        });
        event.value.meta = { ...meta, edits };
      }
    }
    this.appendEvents(batch);
    this.append(
      state,
      Object.values(state.nodes).filter((node) => node.messages),
    );
    this.lastVersion = parent.lastVersion;
    const commit = this.commit(state, [], 'Start historical conversation');
    this.activate(commit);
    return commit;
  }
}
