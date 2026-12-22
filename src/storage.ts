import { chmodSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { JournalFile } from './journal-io.ts';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { applyEdit, type Node, type State } from './messages.ts';

type Meta = Omit<State, 'nodes' | 'commit'>;
type Version = { id: string; parent?: string; meta: Meta; refs: Record<string, string> };
type Live = { session: string; nextId: number; base: string[] };
type Delta = { session: string; nextId: number; keep: number; append: string[] };
type Prefix = { id: string; prior?: Prefix };
function sharedPrefix(a: string[], b: string[]): number {
  let k = 0;
  while (k < a.length && k < b.length && a[k] === b[k]) k++;
  return k;
}
type Event =
  | { kind: 'fact'; key: string; node: Node }
  | { kind: 'original'; id: string; key: string }
  | { kind: 'live'; value: Live } // v1 snapshots remain readable
  | { kind: 'live-delta'; value: Delta }
  | { kind: 'version'; value: Version }
  | { kind: 'adopt'; version: string };

/** Durable journal state changed even though the rebuildable manifest could not be published. */
export class CommittedProjectionError extends Error {
  readonly committed = true;
  constructor(cause: unknown) {super('Journal committed; projection unavailable. Reopen before retrying.', {cause});}
}

export class Storage {
  readonly directory: string;
  private readonly journal: JournalFile;
  private facts = new Map<string, Node>();
  private readonly factIds = new Set<string>();
  private originals = new Map<string, string>();
  private saved = new Map<string, Version>();
  private live: Live | undefined;
  // One link per changed suffix item, not a copy of the full base per event.
  private readonly firstPrefix = new Map<string, Prefix>();
  private readonly spine: Prefix[] = [];
  private active: string | undefined;
  private sequence = 0;
  private lastVersion = 0;

  constructor(directory: string) {
    this.directory = resolve(directory);
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const file = join(this.directory, 'history.jsonl');
    if (existsSync(file) || !readdirSync(this.directory).length) chmodSync(this.directory, 0o700);
    if (existsSync(file)) chmodSync(file, 0o600);
    this.journal = new JournalFile(file);
    this.journal.replay(e => this.accept(e as Event, true));
    if (this.live) this.publishCache(this.live.session); // repair stale as well as missing derived views
  }

  private accept(event: Event, replay = false): void {
    // New writes go through stage(); on recovery reject broken references at the storage boundary.
    if (replay) {
      if (!event || typeof event !== 'object') throw Error('Invalid journal record');
      if (event.kind === 'fact' && (typeof event.key !== 'string' || typeof event.node?.id !== 'string' ||
          !Array.isArray(event.node.sources) || typeof event.node.complete !== 'boolean'))
        throw Error('Invalid archived fact');
      if (event.kind === 'original' && this.facts.get(event.key)?.id !== event.id)
        throw Error('Invalid original fact reference');
      if (event.kind === 'version') {
        const v=event.value;
        if (!v || typeof v.id !== 'string' || !/^v[0-9]+$/.test(v.id) || this.saved.has(v.id) ||
            (v.parent !== undefined && !this.saved.has(v.parent)) ||
            typeof v.meta?.session !== 'string' || !Array.isArray(v.meta.base) || !Array.isArray(v.meta.edits) ||
            !v.refs || typeof v.refs !== 'object' || Array.isArray(v.refs) ||
            Object.entries(v.refs).some(([id,key]) => this.facts.get(key)?.id !== id) ||
            v.meta.base.some(id => !Object.hasOwn(v.refs,id)))
          throw Error('Invalid saved version references');
      }
    }
    this.sequence++;
    if (event.kind === 'fact') {
      this.facts.set(event.key, event.node);
      this.factIds.add(event.node.id);
    } else if (event.kind === 'original') this.originals.set(event.id, event.key);
    else if (event.kind === 'version') {
      this.saved.set(event.value.id, event.value);
      this.lastVersion = Math.max(this.lastVersion, Number(event.value.id.slice(1)));
    } else if (event.kind === 'adopt') {
      if (!this.saved.has(event.version)) throw Error('Unknown adopted version');
      this.active = event.version;
    } else if (event.kind === 'live' || event.kind === 'live-delta') {
      const { session, nextId } = event.value;
      const base = this.live?.base ?? [];
      const keep = event.kind === 'live' ? sharedPrefix(base, event.value.base) : event.value.keep;
      const add = event.kind === 'live' ? event.value.base.slice(keep) : event.value.append;
      if (!Number.isSafeInteger(keep) || keep < 0 || keep > base.length ||
          typeof session !== 'string' || !Number.isSafeInteger(nextId) || nextId < 1 ||
          !Array.isArray(add) || !add.every(id => typeof id === 'string' && this.factIds.has(id)) ||
          (this.live && session !== this.live.session))
        throw Error('Invalid live history delta');
      base.length = this.spine.length = keep;
      let prior = this.spine[keep - 1];
      for (const id of add) {
        prior = { id, prior };
        this.spine.push(prior);
        base.push(id);
        if (!this.firstPrefix.has(id)) this.firstPrefix.set(id, prior);
      }
      this.live = { session, nextId, base };
    } else throw Error('Unknown journal event');
  }

  /** Assemble immutable events before taking one lock and one durable journal append. */
  private stage() {
    const events: Event[] = [];
    const keys = new Set<string>(), ids = new Set<string>();
    const has = (key: string) => keys.has(key) || this.facts.has(key);
    const remember = (node: Node) => {
      const { commit, ...fact } = node;
      const encoded = JSON.stringify(fact);
      const key = createHash('sha256').update(encoded).digest('hex');
      if (!has(key)) {
        keys.add(key);
        ids.add(node.id);
        events.push({ kind: 'fact', key, node: JSON.parse(encoded) });
      }
      return key;
    };
    const flush = () => {
      if (!events.length) return;
      this.journal.appendMany(events);
      for (const event of events) this.accept(event);
    };
    return { events, ids, has, remember, flush };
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

  private stageLive(state: State, batch: ReturnType<Storage['stage']>) {
    if (this.live && this.live.session !== state.session) throw Error('Session mismatch');
    const previous = this.live?.base ?? [];
    const keep = sharedPrefix(previous, state.base);
    if (!this.live || this.live.nextId !== state.nextId || keep !== previous.length || keep !== state.base.length) {
      const append = state.base.slice(keep);
      if (!append.every(id => this.factIds.has(id) || batch.ids.has(id)) ||
          typeof state.session !== 'string' || !Number.isSafeInteger(state.nextId) || state.nextId < 1)
        throw Error('Invalid live history delta');
      batch.events.push({kind: 'live-delta', value: {session: state.session, nextId: state.nextId, keep, append}});
    }
  }

  private stageOriginals(added: Node[], batch: ReturnType<Storage['stage']>) {
    const updated = new Map<string, string>();
    for (const node of added) {
      const key = batch.remember(node);
      if ((updated.get(node.id) ?? this.originals.get(node.id)) !== key) {
        batch.events.push({kind: 'original', id: node.id, key});
        updated.set(node.id, key);
      }
    }
  }

  append(state: State, added: Node[]): void {
    const batch = this.stage();
    this.stageOriginals(added, batch);
    this.stageLive(state, batch);
    batch.flush();
    this.publishCache(state.session, !!batch.events.length);
  }

  publish(state: State): void {
    this.append(state, []);
  }

  private publishCache(session: string, committed = false): void {
    // The human-readable cache depends on IDs and edits, never on message bodies.
    const meta = this.active ? this.saved.get(this.active)?.meta : undefined;
    const base = this.live?.base ?? meta?.base ?? [];
    const value = {
      schema_version: 1,
      session,
      through_sequence: this.sequence,
      adopted_version: this.active ?? null,
      next_id: Math.max(this.live?.nextId ?? 1, meta?.nextId ?? 1),
      active_ids: (meta?.edits ?? []).reduce(applyEdit, [...base]),
    };
    const text = JSON.stringify(value, null, 2) + '\n',
      file = join(this.directory, 'active.json');
    try { this.journal.publishDerived(file, text); }
    catch (cause) {
      if (committed) throw new CommittedProjectionError(cause);
      throw cause;
    }
  }

  private stageVersion(candidate: State, batch: ReturnType<Storage['stage']>, ordinal: number, parent?: string) {
    const { nodes, commit, ...meta } = candidate;
    const refs = Object.fromEntries(Object.entries(nodes).map(([id, node]) => [id, batch.remember(node)]));
    const id = 'v' + String(ordinal).padStart(6, '0');
    batch.events.push({kind: 'version', value: {id, parent, meta: structuredClone(meta), refs}});
    return id;
  }

  commit(candidate: State, _summaries: Node[], _message = 'Replace context'): string {
    const batch = this.stage();
    const id = this.stageVersion(candidate, batch, this.lastVersion + 1, this.active);
    batch.flush();
    return id;
  }

  activate(commit: string, state?: State): void {
    const value = this.saved.get(commit);
    if (!value) throw new Error(`Unknown saved version: ${commit}`);
    const batch = this.stage();
    if (state) this.stageLive(state, batch);
    if (commit !== this.active) batch.events.push({kind: 'adopt', version: commit});
    batch.flush();
    this.publishCache(this.live?.session ?? value.meta.session, !!batch.events.length);
  }

  /** Read small immutable metadata without cloning a full historical context. */
  hasReceiptAt(version: string, callId: string): boolean {
    return Object.hasOwn(this.saved.get(version)?.meta.receipts ?? {}, callId);
  }
  editCountAt(version: string): number {
    const v = this.saved.get(version);
    if (!v) throw Error('Unknown saved version: ' + version);
    return v.meta.edits.length;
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
    let p = this.firstPrefix.get(id);
    if (!p) throw new Error(`No historical message position: ${id}`);
    const result: string[] = [];
    for (; p; p = p.prior) result.push(p.id);
    return result.reverse();
  }

  seed(state: State, parent: Storage): string {
    if (this.sequence || existsSync(join(this.directory, 'history.txt')))
      throw Error('Fork destination is not empty');
    // Make a selected fork all-or-nothing; unsaved parent revisions never enter its batch.
    const batch = this.stage();
    for (const node of Object.values(state.nodes)) batch.remember(node);
    let ancestor: string | undefined;
    for (const id of parent.chain(state.origin?.commit)) {
      const version = parent.saved.get(id)!;
      if (!Object.values(version.refs).every(batch.has)) continue;
      batch.events.push({ kind: 'version', value: { ...structuredClone(version), parent: ancestor } });
      ancestor = id;
    }
    this.stageOriginals(Object.values(state.nodes).filter(node => node.messages), batch);
    this.stageLive(state, batch);
    const commit = this.stageVersion(state, batch, parent.lastVersion + 1, ancestor);
    batch.events.push({ kind: 'adopt', version: commit });
    batch.flush();
    this.publishCache(state.session, !!batch.events.length);
    return commit;
  }
}
