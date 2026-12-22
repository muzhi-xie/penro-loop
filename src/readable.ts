import { journalEvents } from './journal-io.ts';
import type { Runtime } from './runtime.ts';
const views = new WeakMap<Runtime, ViewState>();
import { appendFileSync, chmodSync, existsSync, readFileSync, statSync, openSync, readSync, closeSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import { readable } from './structure-view.ts';
type Original = { id: string; revision: string; first_line: number; last_line: number; complete: boolean };
type ViewState = { offset: number; lines: number; seen: Set<string>; records: Original[] };
/** Append a readable projection once per complete revision, without per-message files. */
export function refreshOrganization(core: Runtime): Original[] {
  const root = core.storage.directory,
    source = join(root, 'history.jsonl'),
    file = join(root, 'history.txt');
  let state = views.get(core);
  if (!state) {
    if (existsSync(file)) chmodSync(file, 0o600);
    const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
    const lines = text ? text.split('\n').slice(0, -1) : [];
    const records: Original[] = [];
    // Only a complete header AND its declared, newline-terminated body count as
    // published. A killed append can end at any byte, including a body newline.
    let done = 0;
    while (done < lines.length) {
      const m = /^@@ ([rx]\d+) revision=([a-f0-9]+) body_lines=(\d+)$/.exec(lines[done]);
      if (!m) throw Error('Invalid readable archive header at line ' + (done + 1));
      const count = Number(m[3]);
      if (!Number.isSafeInteger(count) || count < 1) throw Error('Invalid readable archive length');
      if (done + 1 + count > lines.length) break;
      records.push({ id: m[1], revision: m[2], first_line: done + 2, last_line: done + 1 + count, complete: true });
      done += count + 1;
    }
    // history.txt is a derived view. Remove only the incomplete suffix and
    // replay the authoritative fact log. Valid earlier line references survive.
    if (done !== lines.length || (text && !text.endsWith('\n')))
      truncateSync(file, done ? Buffer.byteLength(lines.slice(0, done).join('\n')) + 1 : 0);
    state = { offset: 0, lines: done, seen: new Set(records.map((r) => r.revision)), records };
    views.set(core, state);
  }
  if (!existsSync(source)) return state.records;
  const size = statSync(source).size;
  if (size === state.offset) return state.records;
  const buffer = Buffer.alloc(size - state.offset),
    fd = openSync(source, 'r');
  try {
    for (let at = 0; at < buffer.length;) {
      const n = readSync(fd, buffer, at, buffer.length - at, state.offset + at);
      if (!n) throw Error('Journal changed while rendering archive');
      at += n;
    }
  } finally {
    closeSync(fd);
  }
  // Other writer processes can be between filesystem writes; a physical record
  // is visible to this projection only after its terminating LF.
  const consumed = buffer.lastIndexOf(10) + 1;
  if (!consumed) return state.records;
  const pending: Original[] = [], revisions = new Set<string>();
  let lineCount = state.lines;
  const additions: string[] = [];
  for (const line of buffer.toString('utf8', 0, consumed).split('\n').filter(Boolean)) for (const item of journalEvents(JSON.parse(line))) {
    const event = item as {kind: string; key: string; node?: import('./messages.ts').Node}, n = event.node;
    if (event.kind !== 'fact' || !n?.complete || (state.seen.has(event.key) || revisions.has(event.key))) continue;
    const body =
      n.text !== undefined
        ? readable(n.text)
        : n.messages?.map((m: any) => `message: ${m.role}\n${readable(m.content)}`).join('\n\n');
    if (body === undefined) continue;
    const count = body.split('\n').length;
    const header = `@@ ${n.id} revision=${event.key} body_lines=${count}`;
    additions.push(header + '\n' + body + '\n');
    pending.push({
      id: n.id,
      revision: event.key,
      first_line: lineCount + 2,
      last_line: lineCount + 1 + count,
      complete: true,
    });
    lineCount += count + 1;
    revisions.add(event.key);
  }
  if (additions.length) {
    try { appendFileSync(file, additions.join(''), { mode: 0o600 }); }
    catch (error) { views.delete(core); throw error; } // retry must rescan the on-disk suffix
    for (const r of pending) { state.seen.add(r.revision); state.records.push(r); }
  }
  state.lines = lineCount;
  state.offset += consumed;
  views.set(core, state);
  return state.records;
}
