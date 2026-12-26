import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { currentIds, replayEdits, sourceMessages, type HostScope, type Node, type State } from './messages.ts';

type Meta = Omit<State, 'nodes' | 'commit'>;
type Version = { id: string; parent?: string; meta: Meta; refs: Record<string, string> };
type Live = {
  session: string;
  nextId: number;
  base: string[];
  scope?: HostScope;
  strict?: boolean;
  nativeKeys?: string[];
};
type Event =
  | { kind: 'fact'; key: string; node: Node }
  | { kind: 'original'; id: string; key: string }
  | { kind: 'live'; value: Live }
  | { kind: 'version'; value: Version }
  | { kind: 'adopt'; version: string };

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function readRange(file: string, position: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  const fd = openSync(file, 'r');
  try {
    let read = 0;
    while (read < length) {
      const count = readSync(fd, buffer, read, length - read, position + read);
      if (count <= 0) break;
      read += count;
    }
    return read === length ? buffer : buffer.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

const numericId = (id: string) => {
  const match = /^[rx](\d+)$/.exec(id);
  return match ? Number(match[1]) : 0;
};

export class Storage {
  readonly directory: string;
  private readonly historyFile: string;
  private facts = new Map<string, Node>();
  private originals = new Map<string, string>();
  private saved = new Map<string, Version>();
  private live: Live | undefined;
  private liveHistory: Live[] = [];
  private active: string | undefined;
  private adoptSeq = 0;
  private liveSeq = 0;
  private readonly originalSeqs = new Map<string, number>();
  private readonly knownNodeIds = new Set<string>();
  private readonly nativeKeys = new Set<string>();
  private readonly adoptedVersions: string[] = [];
  private readonly timeline: Array<{ version?: Version; live?: Live }> = [];
  private sequence = 0;
  private lastVersion = 0;
  private maxSeenId = 0;
  private fileLength = 0;
  private poisoned: Error | undefined;
  private staged: Event[] | undefined;
  private stagedFacts = new Set<string>();
  private stagedOriginals = new Map<string, string>();
  private stagedLive: Live | undefined;
  private cacheWarning: string | undefined;

  constructor(directory: string) {
    this.directory = resolve(directory);
    this.historyFile = join(this.directory, 'history.jsonl');
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if (existsSync(this.historyFile) || !readdirSync(this.directory).length) chmodSync(this.directory, 0o700);
    if (existsSync(this.historyFile)) {
      chmodSync(this.historyFile, 0o600);
      this.restoreArchive();
    }
    if (this.live && this.cacheNeedsRepair(this.live.session)) this.tryPublishCache(this.live.session);
  }

  hasNativeKey(key: string): boolean {
    return this.nativeKeys.has(key);
  }

  allNativeKeys(): string[] {
    return [...this.nativeKeys];
  }

  private cacheNeedsRepair(session: string): boolean {
    try {
      const file = join(this.directory, 'active.json');
      if (!existsSync(file)) return true;
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (
        parsed?.session !== session ||
        parsed?.adopted_version !== (this.active ?? null) ||
        !Array.isArray(parsed?.active_ids)
      )
        return true;
      const expected = currentIds(this.snapshotState(session, false));
      return JSON.stringify(parsed.active_ids) !== JSON.stringify(expected);
    } catch {
      return true;
    }
  }

  private corrupt(reason: string): Error {
    return new Error(
      `Penro Loop archive integrity error (${reason}) at ${this.historyFile}. ` +
        'The existing archive was not overwritten. Rebuild a fresh session copy from the host projection in an isolated directory.',
    );
  }

  private restoreArchive(): void {
    const raw = readFileSync(this.historyFile);
    let validLength = raw.length;
    if (raw.length && raw[raw.length - 1] !== 0x0a) {
      const lastNewline = raw.lastIndexOf(0x0a);
      const end = lastNewline + 1;
      const torn = raw.subarray(end);
      if (torn.some((byte) => byte !== 0x20 && byte !== 0x09 && byte !== 0x0d && byte !== 0x0a)) {
        try {
          appendFileSync(join(this.directory, 'history.jsonl.torn'), torn, { mode: 0o600 });
          truncateSync(this.historyFile, end);
        } catch (error) {
          throw this.corrupt('could not preserve a torn trailing log line: ' + errorText(error));
        }
      } else {
        try {
          truncateSync(this.historyFile, end);
        } catch (error) {
          throw this.corrupt('could not trim an unfinished trailing line: ' + errorText(error));
        }
      }
      validLength = end;
    }
    const buffer = validLength === raw.length ? raw : raw.subarray(0, validLength);
    let start = 0;
    while (start < buffer.length) {
      const newline = buffer.indexOf(0x0a, start);
      const end = newline < 0 ? buffer.length : newline;
      const line = buffer.subarray(start, end).toString('utf8');
      if (line) {
        let event: Event;
        try {
          event = JSON.parse(line);
        } catch (error) {
          throw this.corrupt('malformed log record: ' + errorText(error));
        }
        try {
          this.apply(event, true);
        } catch (error) {
          throw this.corrupt(errorText(error));
        }
      }
      start = end + 1;
    }
    this.fileLength = validLength;
    if (this.active) {
      try {
        this.chain(this.active);
      } catch (error) {
        throw this.corrupt(errorText(error));
      }
    }
    if (this.live && this.active && this.liveSeq > this.adoptSeq) {
      if (this.saved.get(this.active)?.meta.session !== this.live.session)
        throw this.corrupt('live session differs from the adopted version');
    }
  }

  private apply(event: Event, check: boolean): void {
    this.sequence++;
    const seenId = (id: string, order?: number) => {
      this.maxSeenId = Math.max(this.maxSeenId, numericId(id), order ?? 0);
    };
    if (event.kind === 'fact') {
      if (!event.key || !event.node?.id) throw Error('invalid fact event');
      if (check) {
        const { commit: _commit, ...withoutCommit } = event.node;
        const digest = createHash('sha256').update(JSON.stringify(withoutCommit)).digest('hex');
        if (digest !== event.key) throw Error(`fact key mismatch for ${event.node.id}`);
        const prior = this.facts.get(event.key);
        if (prior && JSON.stringify(prior) !== JSON.stringify(event.node))
          throw Error(`conflicting fact for key ${event.key}`);
      }
      this.facts.set(event.key, event.node);
      this.knownNodeIds.add(event.node.id);
      seenId(event.node.id);
    } else if (event.kind === 'original') {
      if (!this.facts.has(event.key)) throw Error(`original ${event.id} references a missing fact`);
      if (check && this.facts.get(event.key)!.id !== event.id)
        throw Error(`original ${event.id} references a fact of ${this.facts.get(event.key)!.id}`);
      this.originals.set(event.id, event.key);
      this.originalSeqs.set(event.id, this.sequence);
      seenId(event.id);
    } else if (event.kind === 'version') {
      const version = event.value;
      if (!version?.id || !version.meta || !version.refs || !Array.isArray(version.meta.base) || !Array.isArray(version.meta.edits))
        throw Error('invalid version event');
      seenId('', Number(version.id.slice(1)));
      for (const id of Object.keys(version.refs)) seenId(id);
      for (const edit of version.meta.edits ?? []) seenId('', edit.order);
      if (this.saved.has(version.id)) {
        if (check && JSON.stringify(this.saved.get(version.id)) === JSON.stringify(version)) return;
        if (check) throw Error(`conflicting duplicate version id ${version.id}`);
      }
      if (version.parent && !this.saved.has(version.parent)) throw Error(`version ${version.id} has a missing parent`);
      if (check) {
        for (const [id, key] of Object.entries(version.refs)) {
          if (!this.facts.has(key)) throw Error(`version ${version.id} references a missing fact for ${id}`);
          if (this.facts.get(key)!.id !== id) throw Error(`version ${version.id} refs ${id} points to ${this.facts.get(key)!.id}`);
        }
        const referenced = this.versionNodeIds(version.meta);
        for (const id of referenced) if (!Object.hasOwn(version.refs, id)) throw Error(`version ${version.id} misses node ${id}`);
        for (const edit of version.meta.edits) {
          if (!Array.isArray(edit.sources)) throw Error(`version ${version.id} has an invalid edit`);
          if (edit.replacement && !Object.hasOwn(version.refs, edit.replacement))
            throw Error(`version ${version.id} edit replacement ${edit.replacement} is missing from refs`);
        }
      }
      this.saved.set(version.id, version);
      this.timeline.push({ version });
      this.lastVersion = Math.max(this.lastVersion, Number(version.id.slice(1)));
      for (const key of version.meta.nativeKeys ?? []) this.nativeKeys.add(key);
    } else if (event.kind === 'adopt') {
      if (!this.saved.has(event.version)) throw Error(`adopted version ${event.version} is missing`);
      this.active = event.version;
      this.adoptSeq = this.sequence;
      this.adoptedVersions.push(event.version);
      seenId(event.version);
    } else if (event.kind === 'live') {
      const value = event.value;
      if (!value || !Array.isArray(value.base) || !value.session || !Number.isFinite(value.nextId))
        throw Error('invalid live event');
      if (check) {
        if (new Set(value.base).size !== value.base.length) throw Error('duplicate node id in live base');
        for (const id of value.base)
          if (!this.knownNodeIds.has(id) && !this.originals.has(id))
            throw Error(`live base references unknown node ${id}`);
        if (this.live && this.live.session !== value.session)
          throw Error('live session differs from earlier live events');
      }
      this.live = value;
      this.liveHistory.push(value);
      this.timeline.push({ live: value });
      this.liveSeq = this.sequence;
      for (const key of value.nativeKeys ?? []) this.nativeKeys.add(key);
      for (const id of value.base) seenId(id);
    } else throw Error('unknown archive event');
  }

  private versionNodeIds(meta: Meta): Set<string> {
    const ids = new Set<string>();
    for (const id of meta.base) ids.add(id);
    for (const edit of meta.edits) {
      for (const source of edit.sources) ids.add(source);
      if (edit.replacement) ids.add(edit.replacement);
    }
    return ids;
  }

  private writeEvents(events: Event[]): void {
    if (!events.length) return;
    if (this.poisoned) throw this.poisoned;
    const payload = events.map((event) => JSON.stringify(event) + '\n').join('');
    const payloadBuffer = Buffer.from(payload, 'utf8');
    const before = this.fileLength;
    const file = this.historyFile;
    let thrown: unknown;
    let size: number | undefined;
    try {
      appendFileSync(file, payload, { mode: 0o600 });
    } catch (error) {
      thrown = error;
    }
    let actual: Buffer | undefined;
    try {
      size = existsSync(file) ? statSync(file).size : 0;
      if (size >= before) {
        const extra = size - before;
        actual = readRange(file, before, Math.min(extra, payloadBuffer.length + 1));
      }
    } catch {
      actual = undefined;
    }
    if (actual && actual.length === payloadBuffer.length && actual.equals(payloadBuffer)) {
      this.fileLength = before + payloadBuffer.length;
      for (const event of events) this.apply(event, false);
      return;
    }
    if (!thrown) thrown = new Error(`short archive write at ${file}`);
    const exists = existsSync(file);
    if ((!exists && before === 0) || (size !== undefined && size === before)) {
      this.fileLength = before;
      throw thrown;
    }
    const partial =
      actual !== undefined &&
      size !== undefined &&
      size >= before &&
      actual.length === size - before &&
      actual.length < payloadBuffer.length &&
      payloadBuffer.subarray(0, actual.length).equals(actual);
    if (partial) {
      if (size === before) {
        this.fileLength = before;
        throw thrown;
      }
      const completeEnd = actual!.lastIndexOf(0x0a);
      if (completeEnd >= 0) {
        const text = actual!.subarray(0, completeEnd + 1).toString('utf8');
        const completeLines = text.split('\n').slice(0, -1).filter(Boolean);
        if (completeLines.some((line) => line.includes('"kind":"adopt"'))) {
          let committed: Event[] | undefined;
          try {
            const parsed = completeLines.map((line) => JSON.parse(line) as Event);
            if (parsed.some((event) => event.kind === 'adopt')) committed = parsed;
          } catch {
            committed = undefined;
          }
          if (committed) {
            try {
              truncateSync(file, before + completeEnd + 1);
              if (statSync(file).size !== before + completeEnd + 1)
                throw new Error('commit boundary size mismatch');
            } catch (trimError) {
              this.poisoned = new Error(
                `Penro Loop archive commit boundary uncertain at ${file}: ${errorText(trimError)}. Stop writing and copy this session directory for recovery.`,
                { cause: thrown },
              );
              throw this.poisoned;
            }
            this.fileLength = before + completeEnd + 1;
            for (const event of committed) this.apply(event, false);
            return;
          }
        }
      }
      try {
        truncateSync(file, before);
        if (existsSync(file) && statSync(file).size !== before) throw new Error('rollback size mismatch');
        this.fileLength = before;
        throw thrown;
      } catch (rollbackError) {
        if (rollbackError === thrown) throw thrown;
        this.poisoned = new Error(
          `Penro Loop archive write failed and rollback failed at ${file}. ` +
            `Write error: ${errorText(thrown)}; rollback error: ${errorText(rollbackError)}. ` +
            'Stop writing and copy this session directory for recovery.',
          { cause: thrown },
        );
        throw this.poisoned;
      }
    }
    this.poisoned = new Error(
      `Penro Loop archive write state is uncertain at ${file}: ${errorText(thrown)}. ` +
        'Stop writing and copy this session directory for recovery.',
      { cause: thrown },
    );
    throw this.poisoned;
  }

  private stageEvent(event: Event): void {
    if (this.staged) this.staged.push(event);
    else this.writeEvents([event]);
  }

  private transact<T>(run: () => T): T {
    if (this.staged) return run();
    if (this.poisoned) throw this.poisoned;
    this.staged = [];
    this.stagedFacts = new Set();
    this.stagedOriginals = new Map();
    this.stagedLive = undefined;
    try {
      const result = run();
      const events = this.staged;
      this.staged = undefined;
      this.stagedFacts.clear();
      this.stagedOriginals.clear();
      this.stagedLive = undefined;
      this.writeEvents(events);
      return result;
    } catch (error) {
      this.staged = undefined;
      this.stagedFacts.clear();
      this.stagedOriginals.clear();
      this.stagedLive = undefined;
      throw error;
    }
  }

  private remember(node: Node): string {
    const { commit, ...withoutCommit } = node;
    const encoded = JSON.stringify(withoutCommit);
    const key = createHash('sha256').update(encoded).digest('hex');
    if (!this.facts.has(key) && !(this.staged && this.stagedFacts.has(key))) {
      if (this.staged) this.stagedFacts.add(key);
      this.stageEvent({ kind: 'fact', key, node: JSON.parse(encoded) });
    }
    return key;
  }

  private rememberOriginal(id: string, key: string): void {
    const current = this.staged ? (this.stagedOriginals.get(id) ?? this.originals.get(id)) : this.originals.get(id);
    if (current === key) return;
    if (this.staged) this.stagedOriginals.set(id, key);
    this.stageEvent({ kind: 'original', id, key });
  }

  private stageLive(state: Pick<State, 'session' | 'nextId' | 'base'> & Partial<Pick<State, 'scope' | 'strict' | 'nativeKeys'>>): void {
    const value: Live = { session: state.session, nextId: state.nextId, base: [...state.base] };
    if (state.scope) value.scope = { branch: [...state.scope.branch], ...(state.scope.boundary !== undefined ? { boundary: state.scope.boundary } : {}) };
    if (state.strict) value.strict = true;
    const keys = [...new Set([...(this.live?.nativeKeys ?? []), ...(state.nativeKeys ?? [])])];
    if (keys.length) value.nativeKeys = keys;
    const current = this.staged ? (this.stagedLive ?? this.live) : this.live;
    if (JSON.stringify(value) === JSON.stringify(current)) return;
    if (this.staged) this.stagedLive = value;
    this.stageEvent({ kind: 'live', value });
  }

  private snapshotState(session: string, cloneNodes: boolean): State {
    const version = this.active ? this.saved.get(this.active) : undefined;
    const useLive = Boolean(this.live) && (!version || this.liveSeq > this.adoptSeq);
    const state: State = version
      ? { ...structuredClone(version.meta), nodes: {}, commit: this.active }
      : { session, nextId: 1, base: [], edits: [], nodes: {} };
    if (version) {
      for (const [id, key] of Object.entries(version.refs)) {
        const node = this.facts.get(key);
        if (!node) throw this.corrupt(`version ${version.id} references a missing fact`);
        state.nodes[id] = cloneNodes ? structuredClone(node) : node;
      }
    }
    const allowed = this.live ? new Set<string>(this.live.base) : new Set<string>();
    for (const [id, key] of this.originals) {
      if (!allowed.has(id)) continue;
      const seq = this.originalSeqs.get(id) ?? 0;
      if (seq <= this.adoptSeq) continue;
      const node = this.facts.get(key);
      if (!node) throw this.corrupt(`original ${id} references a missing fact`);
      state.nodes[id] = cloneNodes ? structuredClone(node) : node;
    }
    if (this.live) {
      if (this.live.session !== session)
        throw new Error('Use a separate Penro Loop directory for each conversation.');
    }
    if (useLive && this.live) {
      for (const id of this.live.base)
        if (!state.nodes[id]) throw this.corrupt(`live base references unknown node ${id}`);
      state.base = [...this.live.base];
      if (this.live.scope)
        state.scope = { branch: [...this.live.scope.branch], ...(this.live.scope.boundary !== undefined ? { boundary: this.live.scope.boundary } : {}) };
      else if (!version) delete state.scope;
      if (this.live.strict) state.strict = true;
      state.nextId = Math.max(state.nextId, this.live.nextId, this.maxSeenId + 1);
    } else {
      state.base = [...state.base];
      for (const id of state.base)
        if (!state.nodes[id]) throw this.corrupt(`version base references unknown node ${id}`);
      state.nextId = Math.max(state.nextId, this.maxSeenId + 1);
    }
    this.recoverLegacyBranches(state);
    const keys = [...new Set([
      ...(version?.meta.nativeKeys ?? []),
      ...(useLive && this.live?.nativeKeys ? this.live.nativeKeys : []),
    ])];
    if (keys.length) state.nativeKeys = keys;
    else delete state.nativeKeys;
    return state;
  }

  minNextId(): number {
    return Math.max(1, this.maxSeenId + 1);
  }

  load(session: string): State {
    if (this.live && this.live.session !== session)
      throw new Error('Use a separate Penro Loop directory for each conversation.');
    return this.snapshotState(session, true);
  }

  append(state: State, added: Node[]): void {
    this.transact(() => {
      for (const node of added) {
        const key = this.remember(node);
        this.rememberOriginal(node.id, key);
      }
      this.stageLive(state);
    });
    this.tryPublishCache(state.session);
  }

  publish(state: State): void {
    this.transact(() => this.stageLive(state));
    this.tryPublishCache(state.session);
  }

  cacheIssue(): string | undefined {
    return this.cacheWarning;
  }

  private tryPublishCache(session: string): void {
    try {
      this.publishCache(session);
      this.cacheWarning = undefined;
    } catch (error) {
      this.cacheWarning =
        `active.json projection unavailable at ${join(this.directory, 'active.json')}: ${errorText(error)}`;
    }
  }

  private publishCache(session: string): void {
    const state = this.snapshotState(session, false);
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
    if (existsSync(file) && readFileSync(file, 'utf8') === text) return;
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
      if (statSync(tmp).size !== Buffer.byteLength(text)) throw new Error('short write of active.json');
      renameSync(tmp, file);
      chmodSync(file, 0o600);
    } finally {
      try { rmSync(tmp, { force: true }); } catch {}
    }
  }

  commit(candidate: State, _summaries: Node[], _message = 'Replace context'): string {
    return this.transact(() => {
      const refs: Record<string, string> = {};
      for (const [id, node] of Object.entries(candidate.nodes)) refs[id] = this.remember(node);
      const { nodes, commit, ...meta } = candidate;
      const id = `v${String(this.lastVersion + 1).padStart(6, '0')}`;
      this.stageEvent({
        kind: 'version',
        value: { id, parent: this.active, meta: structuredClone(meta), refs },
      });
      return id;
    });
  }

  activate(commit: string): void {
    const value = this.saved.get(commit);
    if (!value) throw new Error(`Unknown saved version: ${commit}`);
    this.transact(() => {
      this.stageEvent({ kind: 'adopt', version: commit });
    });
    this.tryPublishCache(value.meta.session);
  }

  readVersion(commit: string): State {
    const version = this.saved.get(commit);
    if (!version) throw new Error(`Unknown saved version: ${commit}`);
    const nodes = Object.fromEntries(
      Object.entries(version.refs).map(([id, key]) => {
        const node = this.facts.get(key);
        if (!node) throw this.corrupt(`version ${commit} references a missing fact for ${id}`);
        return [id, structuredClone(node)];
      }),
    );
    const state: State = { ...structuredClone(version.meta), nodes, commit };
    this.recoverLegacyBranches(state);
    return state;
  }

  /**
   * Legacy strict edits lack `branch`. Restore provenance on in-memory state only
   * when version scope, contiguous base segment and source entry positions all
   * agree; otherwise leave the edit unattributed (inactive under strict scope).
   */
  private recoverLegacyBranches(state: State): void {
    if (!state.strict || !state.edits.some((edit) => !edit.branch)) return;
    const nodes: Record<string, Node> = { ...state.nodes };
    for (const node of this.facts.values()) if (!nodes[node.id]) nodes[node.id] = node;
    const sourceState = { ...state, nodes };
    const proven = new Map<string, string>();
    for (const version of this.saved.values()) {
      const branch = version.meta.scope?.branch;
      if (!version.meta.strict || !branch?.length) continue;
      const boundary = version.meta.scope?.boundary ?? branch.at(-1);
      if (!boundary || !branch.includes(boundary)) continue;
      const boundaryIndex = branch.indexOf(boundary);
      const base = version.meta.base;
      for (const edit of version.meta.edits) {
        if (edit.branch || !Array.isArray(edit.sources) || !edit.sources.length) continue;
        const key = `${edit.order}|${edit.replacement ?? ''}|${edit.sources.join(',')}`;
        if (proven.has(key)) continue;
        const at = base.indexOf(edit.sources[0]);
        if (at < 0 || at + edit.sources.length > base.length) continue;
        if (!edit.sources.every((id, i) => base[at + i] === id)) continue;
        if (!edit.sources.every((id) => nodes[id])) continue;
        const sourcesOk = edit.sources.every((id) => {
          const messages = sourceMessages(sourceState, id);
          return messages.length > 0 && messages.every((message) => {
            if (typeof message.id !== 'string' || !message.id) return false;
            const entry = branch.includes(message.id) ? message.id : message.id.split(':')[0];
            const position = branch.indexOf(entry);
            return position >= 0 && position <= boundaryIndex;
          });
        });
        if (sourcesOk) proven.set(key, boundary);
      }
    }
    if (!proven.size) return;
    for (const edit of state.edits) {
      if (edit.branch) continue;
      const boundary = proven.get(`${edit.order}|${edit.replacement ?? ''}|${edit.sources.join(',')}`);
      if (boundary) edit.branch = boundary;
    }
  }

  isPoisoned(): boolean {
    return Boolean(this.poisoned);
  }

  receiptCommit(callId: string): string | undefined {
    for (const version of this.versions()) {
      if (Object.hasOwn(this.saved.get(version)!.meta.receipts ?? {}, callId)) return version;
    }
    return undefined;
  }

  private chain(commit?: string): string[] {
    const ids: string[] = [];
    const seen = new Set<string>();
    for (let id = commit; id; id = this.saved.get(id)?.parent) {
      if (seen.has(id)) throw this.corrupt(`cycle in version parent chain at ${id}`);
      seen.add(id);
      ids.push(id);
    }
    return ids.reverse();
  }

  versions(): string[] {
    return this.chain(this.active);
  }

  private candidateVersions(): string[] {
    const ids = [...new Set([...this.versions(), ...this.adoptedVersions])];
    return ids.sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  }

  private versionViewIds(version: Version): string[] {
    const nodes: Record<string, Node> = {};
    for (const [id, key] of Object.entries(version.refs)) {
      const node = this.facts.get(key);
      if (node) nodes[id] = node;
    }
    const state = { ...version.meta, nodes } as State;
    return replayEdits(state).ids;
  }

  versionAtNode(id: string, summary: boolean): string | undefined {
    const versions = this.candidateVersions();
    if (summary)
      return versions.find((version) => {
        const saved = this.saved.get(version)!;
        const key = saved.refs[id];
        return Boolean(key && this.facts.get(key)?.text !== undefined && this.versionViewIds(saved).includes(id));
      });
    let prior: string | undefined;
    let exact: string | undefined;
    for (const version of versions) {
      const saved = this.saved.get(version)!;
      if (saved.meta.nextId > Number(id.slice(1))) continue;
      prior = version;
      if (saved.meta.base.includes(id)) exact = version;
    }
    return exact ?? prior;
  }

  nodeById(id: string): Node | undefined {
    for (const node of this.facts.values()) if (node.id === id) return structuredClone(node);
    return undefined;
  }

  /** Reconstruct the earliest persisted moment a raw node was visible on its own branch. */
  historyPoint(id: string): State | undefined {
    const byId = new Map<string, Node>();
    for (const node of this.facts.values()) if (!byId.has(node.id)) byId.set(node.id, node);
    if (!byId.has(id)) return undefined;
    for (let i = 0; i < this.timeline.length; i++) {
      const entry = this.timeline[i];
      const base = entry.live ? entry.live.base : entry.version!.meta.base;
      if (!base.includes(id)) continue;
      let lastVersion: Version | undefined = entry.version;
      for (let j = entry.version ? i - 1 : i; j >= 0 && !lastVersion; j--) {
        lastVersion = this.timeline[j].version;
      }
      const meta = lastVersion?.meta;
      const session = entry.live?.session ?? meta?.session;
      if (!session) continue;
      const state: State = {
        session,
        nextId: entry.live?.nextId ?? meta?.nextId ?? this.minNextId(),
        base: [...base],
        edits: structuredClone(meta?.edits ?? []),
        nodes: {},
      };
      if (entry.live?.strict ?? meta?.strict) state.strict = true;
      const scope = entry.live ? entry.live.scope : meta?.scope;
      if (scope) state.scope = structuredClone(scope);
      if (meta?.receipts) state.receipts = structuredClone(meta.receipts);
      if (meta?.receiptMeta) state.receiptMeta = structuredClone(meta.receiptMeta);
      if (meta?.omittedCalls) state.omittedCalls = [...meta.omittedCalls];
      if (lastVersion) state.commit = lastVersion.id;
      const keep = new Set<string>();
      const include = (nid: string): void => {
        if (keep.has(nid)) return;
        const node = byId.get(nid);
        if (!node) return;
        keep.add(nid);
        state.nodes[nid] = structuredClone(node);
        node.sources.forEach(include);
      };
      state.base.forEach(include);
      for (const edit of state.edits) {
        edit.sources.forEach(include);
        if (edit.replacement) include(edit.replacement);
      }
      const pointReplay = state.strict ? { strict: true, scope: state.scope } : undefined;
      if (!replayEdits(state, pointReplay).ids.includes(id)) continue;
      this.recoverLegacyBranches(state);
      return state;
    }
    return undefined;
  }

  baseThrough(id: string, versionId?: string): string[] {
    if (versionId && this.saved.has(versionId)) {
      const position = this.saved.get(versionId)!.meta.base.indexOf(id);
      if (position >= 0) return this.saved.get(versionId)!.meta.base.slice(0, position + 1);
    }
    for (const live of this.liveHistory.toReversed()) {
      const position = live.base.indexOf(id);
      if (position >= 0) return live.base.slice(0, position + 1);
    }
    throw new Error(`No historical message position: ${id}`);
  }

  seed(state: State, parent: Storage): string {
    if (this.sequence || this.poisoned || existsSync(join(this.directory, 'history.txt')))
      throw Error('Fork destination is not empty');
    let commit = '';
    this.transact(() => {
      for (const node of Object.values(state.nodes)) this.remember(node);
      const childNodes = new Set(Object.keys(state.nodes));
      const childFacts = new Set([...this.facts.keys(), ...this.stagedFacts]);
      const childKeys = new Map<string, string>();
      for (const [id, node] of Object.entries(state.nodes)) {
        const { commit: _commit, ...withoutCommit } = node;
        childKeys.set(id, createHash('sha256').update(JSON.stringify(withoutCommit)).digest('hex'));
      }
      const calls = new Set<string>();
      for (const node of Object.values(state.nodes))
        for (const message of node.messages ?? []) for (const call of message.calls ?? []) calls.add(call);
      let active = this.active;
      let lastVersion = this.lastVersion;
      for (const id of parent.chain(state.origin?.commit)) {
        const version = parent.saved.get(id)!;
        if (!Object.keys(version.refs).every((nodeId) => childNodes.has(nodeId))) continue;
        if (!Object.entries(version.refs).every(([nodeId, key]) => childKeys.get(nodeId) === key)) continue;
        if (!Object.values(version.refs).every((key) => childFacts.has(key))) continue;
        if (this.saved.has(id)) continue;
        const meta = structuredClone(version.meta);
        delete meta.origin;
        if (meta.receipts)
          meta.receipts = Object.fromEntries(
            Object.entries(meta.receipts).filter(([call]) => calls.has(call)),
          );
        if (meta.receiptMeta)
          meta.receiptMeta = Object.fromEntries(
            Object.entries(meta.receiptMeta).filter(([call]) => calls.has(call)),
          );
        if (meta.omittedCalls) meta.omittedCalls = meta.omittedCalls.filter((call) => calls.has(call));
        this.stageEvent({
          kind: 'version',
          value: { id, parent: active, meta, refs: { ...version.refs } },
        });
        this.stageEvent({ kind: 'adopt', version: id });
        active = id;
        lastVersion = Math.max(lastVersion, Number(id.slice(1)));
      }
      for (const node of Object.values(state.nodes)) {
        if (!node.messages) continue;
        this.rememberOriginal(node.id, this.remember(node));
      }
      this.stageLive(state);
      lastVersion = Math.max(lastVersion, parent.lastVersion);
      const refs = Object.fromEntries(Object.entries(state.nodes).map(([id, node]) => [id, this.remember(node)]));
      const { nodes, commit: _, ...meta } = state;
      commit = `v${String(lastVersion + 1).padStart(6, '0')}`;
      this.stageEvent({ kind: 'version', value: { id: commit, parent: active, meta: structuredClone(meta), refs } });
      this.stageEvent({ kind: 'adopt', version: commit });
    });
    this.tryPublishCache(state.session);
    return commit;
  }

  seedProjection(state: State, parent: Storage, origKeys?: ReadonlyMap<string, string>): string {
    if (
      this.sequence ||
      this.poisoned ||
      existsSync(join(this.directory, 'history.txt')) ||
      existsSync(join(this.directory, 'active.json'))
    )
      throw new Error('Fork destination is not empty');
    let commit = '';
    this.transact(() => {
      for (const node of Object.values(state.nodes)) this.remember(node);
      for (const node of Object.values(state.nodes)) {
        if (!node.messages) continue;
        const key = this.remember(node);
        this.rememberOriginal(node.id, key);
      }
      this.stageLive(state);
      const childNodes = new Set(Object.keys(state.nodes));
      const childFacts = new Set([...this.facts.keys(), ...this.stagedFacts]);
      const childKeys = new Map<string, string>();
      for (const [id, node] of Object.entries(state.nodes)) {
        const { commit: _commit, ...withoutCommit } = node;
        childKeys.set(id, createHash('sha256').update(JSON.stringify(withoutCommit)).digest('hex'));
      }
      const matchesKey = (id: string, key: string) => childKeys.get(id) === key || origKeys?.get(id) === key;
      const calls = new Set<string>();
      for (const node of Object.values(state.nodes))
        for (const message of node.messages ?? []) for (const call of message.calls ?? []) calls.add(call);
      let active = this.active;
      let lastVersion = this.lastVersion;
      for (const vid of parent.versions()) {
        const version = parent.saved.get(vid)!;
        if (!Object.keys(version.refs).every((id) => childNodes.has(id))) continue;
        if (!Object.entries(version.refs).every(([id, key]) => matchesKey(id, key))) continue;
        if (!Object.keys(version.refs).every((id) => childFacts.has(childKeys.get(id)!))) continue;
        if (!version.meta.base.every((id) => childNodes.has(id))) continue;
        if (!version.meta.edits.every((edit) =>
          edit.sources.every((s) => Object.hasOwn(version.refs, s) && childNodes.has(s)) &&
          (!edit.replacement || (Object.hasOwn(version.refs, edit.replacement) && childNodes.has(edit.replacement)))
        )) continue;
        if (version.meta.scope) {
          const childBranch = state.scope?.branch;
          if (
            !childBranch ||
            !version.meta.scope.branch.every((id, index) => childBranch[index] === id)
          )
            continue;
        }
        if (this.saved.has(vid) || Number(vid.slice(1)) <= lastVersion) continue;
        const meta = structuredClone(version.meta);
        delete meta.origin;
        if (meta.receipts)
          meta.receipts = Object.fromEntries(
            Object.entries(meta.receipts).filter(([call]) => calls.has(call)),
          );
        if (meta.receiptMeta)
          meta.receiptMeta = Object.fromEntries(
            Object.entries(meta.receiptMeta).filter(([call]) => calls.has(call)),
          );
        if (meta.omittedCalls) meta.omittedCalls = meta.omittedCalls.filter((call) => calls.has(call));
        const refs: Record<string, string> = {};
        for (const [id, key] of Object.entries(version.refs)) refs[id] = childKeys.get(id) ?? key;
        this.stageEvent({
          kind: 'version',
          value: { id: vid, parent: active, meta, refs },
        });
        this.stageEvent({ kind: 'adopt', version: vid });
        active = vid;
        lastVersion = Math.max(lastVersion, Number(vid.slice(1)));
      }
      const refs = Object.fromEntries(
        Object.entries(state.nodes).map(([id, node]) => [id, this.remember(node)]),
      );
      const { nodes, commit: _, ...meta } = state;
      commit = `v${String(lastVersion + 1).padStart(6, '0')}`;
      this.stageEvent({
        kind: 'version',
        value: { id: commit, parent: active, meta: structuredClone(meta), refs },
      });
      this.stageEvent({ kind: 'adopt', version: commit });
    });
    this.tryPublishCache(state.session);
    return commit;
  }

  seedSnapshot(state: State): string {
    if (this.sequence || this.poisoned) throw new Error('Fork destination is not empty');
    let commit = '';
    this.transact(() => {
      for (const node of Object.values(state.nodes)) this.remember(node);
      for (const node of Object.values(state.nodes)) {
        if (!node.messages) continue;
        const key = this.remember(node);
        this.rememberOriginal(node.id, key);
      }
      this.stageLive(state);
      const refs = Object.fromEntries(Object.entries(state.nodes).map(([id, node]) => [id, this.remember(node)]));
      const { nodes, commit: _, ...meta } = state;
      commit = `v${String(this.lastVersion + 1).padStart(6, '0')}`;
      this.stageEvent({ kind: 'version', value: { id: commit, meta: structuredClone(meta), refs } });
      this.stageEvent({ kind: 'adopt', version: commit });
    });
    this.tryPublishCache(state.session);
    return commit;
  }
}
