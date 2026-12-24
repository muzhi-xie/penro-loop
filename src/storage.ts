import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { applyEdit, type Node, type State } from './messages.ts';
import { historyIndex, retainedState, type HistoryIndex } from './history.ts';
import { rehomeArchive } from './fork-archive.ts';

type Meta = Omit<State, 'nodes' | 'commit'>;
type Version = { id: string; parent?: string; meta: Meta; refs: Record<string, string> };
type Live = { session: string; nextId: number; base: string[] };
type Event =
  | { kind: 'fact'; key: string; node: Node }
  | { kind: 'original'; id: string; key: string }
  | { kind: 'live'; value: Live }
  | { kind: 'version'; value: Version }
  | { kind: 'adopt'; version?: string };

function fact({ commit, ...node }: Node) {
  const encoded = JSON.stringify(node);
  const key = createHash('sha256').update(encoded).digest('hex');
  return { encoded, key };
}

export class Storage {
  readonly directory: string;
  private facts = new Map<string, Node>();
  private originals = new Map<string, string>();
  private saved = new Map<string, Version>();
  private readonly index: HistoryIndex;
  private live: Live | undefined;
  private origin?: State['origin'];
  private liveHistory: { base: string[]; commit?: string }[] = [];
  private active: string | undefined;
  private sequence = 0;
  private lastVersion = 0;

  constructor(directory: string, index = historyIndex()) {
    this.index = index;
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
    if (this.live && (this.live.base !== this.liveHistory.at(-1)?.base || !existsSync(join(this.directory, 'active.json'))))
      this.publishCache();
  }

  private accept(event: Event): void {
    this.sequence++;
    if (event.kind === 'fact') this.facts.set(event.key, event.node);
    else if (event.kind === 'original') this.originals.set(event.id, event.key);
    else if (event.kind === 'version') {
      this.saved.set(event.value.id, event.value);
      if (event.value.meta.session === this.live?.session) this.origin ??= event.value.meta.origin;
      this.lastVersion = Math.max(this.lastVersion, Number(event.value.id.slice(1)));
    } else if (event.kind === 'adopt') {
      // Older journals could reset the head without expanding host replacements.
      if (!event.version && this.live) this.live = this.rawLive();
      this.active = event.version;
      if (this.active) {
        const { meta, refs, parent } = this.saved.get(this.active)!;
        const previous = parent ? this.saved.get(parent)?.meta : undefined;
        this.index.adopt(this.active, meta, (id) => this.facts.get(refs[id])!, previous);
      }
    } else {
      this.live = event.value;
      this.liveHistory.push({ base: event.value.base, commit: this.active });
    }
  }

  private appendEvent(event: Event): void {
    appendFileSync(join(this.directory, 'history.jsonl'), JSON.stringify(event) + '\n', { mode: 0o600 });
    this.accept(structuredClone(event));
  }

  private remember(node: Node): string {
    const { encoded, key } = fact(node);
    if (!this.facts.has(key)) this.appendEvent({ kind: 'fact', key, node: JSON.parse(encoded) });
    return key;
  }

  private rawLive(): Live {
    const live = this.live!;
    if (live.base.every((id) => this.originals.has(id))) return live;
    const refs = this.saved.get(this.active!)!.refs;
    const expand = (id: string): string[] => {
      if (this.originals.has(id)) return [id];
      const sources = this.facts.get(refs[id])?.sources;
      if (!sources?.length) throw Error(`Cannot restore originals for ${id}`);
      return sources.flatMap(expand);
    };
    return { ...live, base: live.base.flatMap(expand) };
  }

  load(session: string, at?: { commit?: string; base?: string[] }): State {
    if (this.live && this.live.session !== session)
      throw new Error('Use a separate Penro Loop directory for each conversation.');
    const commit = at ? at.commit : this.active;
    const state: State = commit
      ? this.readVersion(commit)
      : { session, origin: structuredClone(this.origin), nextId: 1, base: [], edits: [], nodes: {} };
    if (this.live) {
      if (!at) state.base = [...this.live.base];
      else if (at.base) state.base = at.base;
      else if (!commit) state.base = [...this.rawLive().base];
    }
    return this.withOriginals(state);
  }

  withOriginals(state: State): State {
    const version = state.commit ? this.saved.get(state.commit) : undefined;
    for (const [id, key] of this.originals) {
      if (version?.refs[id] === key) continue;
      // A pending group consumed here can have completed on a different branch.
      if (state.nodes[id] && state.edits.some((edit) => !edit.insertAfter && edit.sources.includes(id))) continue;
      state.nodes[id] = structuredClone(this.facts.get(key)!);
    }
    if (this.live) state.nextId = Math.max(state.nextId, this.live.nextId);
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
    this.updateLive(state);
    this.publishCache();
  }

  private updateLive(state: Live): void {
    const value = {
      session: this.live?.session ?? state.session,
      nextId: Math.max(this.live?.nextId ?? 1, state.nextId),
      base: state.base,
    };
    if (JSON.stringify(value) !== JSON.stringify(this.live)) this.appendEvent({ kind: 'live', value });
  }

  private publishCache(): void {
    const { session, nextId, base } = this.live!;
    const meta = this.active ? this.saved.get(this.active)!.meta : undefined;
    const value = {
      schema_version: 1,
      session,
      through_sequence: this.sequence,
      adopted_version: this.active ?? null,
      next_id: nextId,
      active_ids: meta ? meta.edits.reduce(applyEdit, base) : base,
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

  activate(commit: string | undefined): void {
    const meta = commit === undefined ? undefined : this.saved.get(commit)?.meta;
    if (commit === undefined ? !this.live : !meta) throw new Error(`Unknown saved version: ${commit}`);
    this.updateLive(meta ?? this.rawLive());
    this.appendEvent({ kind: 'adopt', version: commit });
    this.publishCache();
  }

  readVersion(commit: string): State {
    const version = this.saved.get(commit);
    if (!version) throw new Error(`Unknown saved version: ${commit}`);
    // Only load revisions captured by this snapshot. Live originals belong to load().
    const nodes = Object.fromEntries(
      Object.entries(version.refs).map(([id, key]) => [id, structuredClone(this.facts.get(key)!)]),
    );
    const session = this.live?.session ?? version.meta.session;
    const origin = this.origin ?? version.meta.origin;
    return { ...structuredClone({ ...version.meta, session, origin }), nodes, commit };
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

  private position(id: string) {
    for (const live of this.liveHistory) {
      const position = live.base.indexOf(id);
      if (position >= 0) return { live, base: live.base.slice(0, position + 1) };
    }
    throw new Error(`No historical message position: ${id}`);
  }

  baseThrough(id: string): string[] {
    return this.position(id).base;
  }

  loadThrough(session: string, id: string): State {
    const { live, base } = this.position(id);
    let commit = live.commit;
    // A fork can import ancestors before its first live record. Ignore edits made after this raw ID.
    if (live === this.liveHistory[0]) {
      while (commit && this.saved.get(commit)!.refs[id]) commit = this.saved.get(commit)!.parent;
      // A native replacement may postdate the raw ID but already be in the child's first base.
      const summaries = base.filter((node) => !this.originals.has(node));
      if (summaries.some((node) => !commit || !this.saved.get(commit)!.refs[node])) {
        for (const version of this.saved.values()) {
          if (!summaries.every((node) => version.refs[node])) continue;
          const state = this.load(session, { base, commit: version.id });
          state.edits = state.edits.filter((edit) => edit.order < Number(id.slice(1)));
          return state;
        }
        throw Error(`No version contains the historical replacements through ${id}`);
      }
    }
    return this.load(session, { base, commit });
  }

  seed(state: State, parent: Storage): string {
    if (this.sequence || existsSync(join(this.directory, 'history.txt')))
      throw Error('Fork destination is not empty');
    state = retainedState(state, (id) => state.nodes[id]);
    const rehome = rehomeArchive(state, parent.directory, this.directory, parent.index.transfers);
    // A fact in the log is readable even when no visible version refers to it.
    // Ancestors may also index unrelated originals. Check exact revisions of the projection and its sources.
    const rewritten = new Map<string, string>();
    // Rehome sources and transferred evidence before their dependent summaries.
    const ordered = Object.values(state.nodes).sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
    const originals: Node[] = [];
    for (const original of ordered) {
      const copy = rehome(original);
      const key = this.remember(copy);
      if (copy.messages) originals.push(copy);
      rewritten.set(copy === original ? key : fact(original).key, key);
      state.nodes[original.id] = copy;
    }
    for (const id of parent.chain(state.origin?.commit)) {
      const version = parent.saved.get(id)!;
      const { nodes, ...meta } = retainedState(version.meta, (node) => parent.facts.get(version.refs[node])!);
      const needed = Object.keys(nodes);
      if (!needed.every((node) => rewritten.has(version.refs[node]))) continue;
      const refs = Object.fromEntries(needed.map((node) => [node, rewritten.get(version.refs[node])!]));
      meta.session = state.session;
      meta.origin = state.origin;
      this.appendEvent({ kind: 'version', value: { id, parent: this.active, meta, refs } });
      this.appendEvent({ kind: 'adopt', version: id });
    }
    const live = state;
    // A filtered ancestor may be missing. Seed at the adopted call, then publish later shared originals.
    if (state.origin?.commit && !state.origin.through && !this.saved.has(state.origin.commit)) {
      const tail = state.base.findLastIndex((id) => {
        const node = state.nodes[id];
        const call = node.messages?.[0].calls?.[0];
        return !node.complete && call && Object.hasOwn(state.receipts ?? {}, call);
      });
      if (tail >= 0 && tail + 1 < state.base.length)
        state = retainedState({ ...state, base: state.base.slice(0, tail + 1) }, (id) => live.nodes[id]);
    }
    this.append(state, originals);
    this.lastVersion = parent.lastVersion;
    const commit = this.commit(state, [], 'Start historical conversation');
    this.activate(commit);
    if (live !== state) this.publish(live);
    return commit;
  }
}
