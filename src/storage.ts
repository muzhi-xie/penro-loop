import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { applyEdit, type Node, type State } from './messages.ts';
import { retainedState } from './history.ts';

type Meta = Omit<State, 'nodes' | 'commit'>;
type Version = { id: string; parent?: string; meta: Meta; refs: Record<string, string> };
type Live = { session: string; nextId: number; base: string[] };
type Event =
  | { kind: 'fact'; key: string; node: Node }
  | { kind: 'original'; id: string; key: string }
  | { kind: 'live'; value: Live }
  | { kind: 'version'; value: Version }
  | { kind: 'adopt'; version?: string };

export class Storage {
  readonly directory: string;
  private facts = new Map<string, Node>();
  private originals = new Map<string, string>();
  private saved = new Map<string, Version>();
  readonly hosted = new Map<string, { version: string; call: string }>();
  private live: Live | undefined;
  private origin?: State['origin'];
  private liveHistory: Live[] = [];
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
    if (this.live && !existsSync(join(this.directory, 'active.json'))) this.publishCache();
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
      this.active = event.version;
      if (!this.active) return;
      // A hosted edit consumes its own pending tail. Index only adopted versions, never preparations.
      const { meta, refs } = this.saved.get(this.active)!;
      const tail = this.facts.get(refs[meta.base.at(-1)!]);
      const message = tail?.messages?.[0];
      if (!tail?.complete && message?.calls?.length === 1 && Object.hasOwn(meta.receipts ?? {}, message.calls[0]))
        this.hosted.set(message.id, { version: this.active, call: message.calls[0] });
    } else {
      this.live = event.value;
      this.liveHistory.push(event.value);
    }
  }

  private appendEvent(event: Event): void {
    appendFileSync(join(this.directory, 'history.jsonl'), JSON.stringify(event) + '\n', { mode: 0o600 });
    this.accept(structuredClone(event));
  }

  private remember(node: Node): string {
    const { commit, ...withoutCommit } = node;
    const encoded = JSON.stringify(withoutCommit);
    const key = createHash('sha256').update(encoded).digest('hex');
    if (!this.facts.has(key)) this.appendEvent({ kind: 'fact', key, node: JSON.parse(encoded) });
    return key;
  }

  load(session: string): State {
    if (this.live && this.live.session !== session)
      throw new Error('Use a separate Penro Loop directory for each conversation.');
    const version = this.active ? this.saved.get(this.active) : undefined;
    const state: State = version
      ? this.readVersion(version.id)
      : { session, origin: structuredClone(this.origin), nextId: 1, base: [], edits: [], nodes: {} };
    for (const [id, key] of this.originals) {
      if (version?.refs[id] === key) continue;
      // A pending group consumed here can have completed on a different branch.
      if (state.nodes[id] && state.edits.some((edit) => !edit.insertAfter && edit.sources.includes(id))) continue;
      state.nodes[id] = structuredClone(this.facts.get(key)!);
    }
    if (this.live) {
      state.base = [...this.live.base];
      state.nextId = Math.max(state.nextId, this.live.nextId);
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

  hostedVersion(newestFirst: Iterable<string>) {
    if (!this.hosted.size) return;
    for (const id of newestFirst) {
      const edit = this.hosted.get(id);
      if (edit) return edit.version;
    }
  }

  activate(commit: string | undefined): void {
    const meta = commit === undefined ? undefined : this.saved.get(commit)?.meta;
    if (commit === undefined ? !this.live : !meta) throw new Error(`Unknown saved version: ${commit}`);
    if (meta) this.updateLive(meta);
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

  baseThrough(id: string): string[] {
    for (const live of this.liveHistory) {
      const position = live.base.indexOf(id);
      if (position >= 0) return live.base.slice(0, position + 1);
    }
    throw new Error(`No historical message position: ${id}`);
  }

  seed(state: State, parent: Storage): string {
    if (this.sequence || existsSync(join(this.directory, 'history.txt')))
      throw Error('Fork destination is not empty');
    // A fact in the log is readable even when no visible version refers to it.
    // Ancestors may also index unrelated originals. Check exact revisions of the projection and its sources.
    for (const node of Object.values(state.nodes)) this.remember(node);
    for (const id of parent.chain(state.origin?.commit)) {
      const version = parent.saved.get(id)!;
      const { nodes, ...meta } = retainedState(version.meta, (node) => parent.facts.get(version.refs[node])!);
      const needed = Object.keys(nodes);
      if (!needed.every((node) => this.facts.has(version.refs[node]))) continue;
      const refs = Object.fromEntries(needed.map((node) => [node, version.refs[node]]));
      meta.session = state.session;
      meta.origin = state.origin;
      this.appendEvent({ kind: 'version', value: { id, parent: this.active, meta, refs } });
      this.appendEvent({ kind: 'adopt', version: id });
    }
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
