import type { Runtime } from './runtime.ts';
const views = new WeakMap<Runtime, ViewState>();
import { appendFileSync, chmodSync, existsSync, readFileSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { estimateNodeTokens } from './measure.ts';
import { boundaries } from './lookup.ts';
import { readable } from './structure-view.ts';
type Original = { id: string; revision: string; first_line: number; last_line: number; complete: boolean };
type ViewState = { offset: number; lines: number; seen: Set<string>; records: Original[] };
export function currentRows(core: Runtime) {
  return core
    .view()
    .map((n) => ({
      id: n.id,
      tokens: estimateNodeTokens(n),
      selectable: n.complete,
      ...boundaries(n.messages?.map((m) => m.content) ?? [n.text ?? '']),
      ...(n.messages ? { messages: n.messages } : { content: n.text }),
    }));
}

/** Append the first complete raw message group and each summary, without per-message files. */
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
    lines.forEach((line, i) => {
      const m = /^@@ ([rx]\d+) revision=([a-f0-9]+) body_lines=(\d+)$/.exec(line);
      if (m)
        records.push({
          id: m[1],
          revision: m[2],
          first_line: i + 2,
          last_line: i + 1 + Number(m[3]),
          complete: true,
        });
    });
    state = { offset: 0, lines: lines.length, seen: new Set(records.map((r) => r.revision)), records };
    views.set(core, state);
  }
  if (!existsSync(source)) return state.records;
  const size = statSync(source).size;
  if (size === state.offset) return state.records;
  const buffer = Buffer.alloc(size - state.offset),
    fd = openSync(source, 'r');
  try {
    readSync(fd, buffer, 0, buffer.length, state.offset);
  } finally {
    closeSync(fd);
  }
  state = { ...state, seen: new Set(state.seen), records: [...state.records] };
  const additions: string[] = [];
  const recorded = new Set(state.records.map((r) => r.id));
  for (const line of buffer.toString('utf8').split('\n').filter(Boolean)) {
    const event = JSON.parse(line),
      n = event.node;
    if (event.kind !== 'fact' || !n?.complete || state.seen.has(event.key)) continue;
    if (n.text === undefined && recorded.has(n.id)) {
      state.seen.add(event.key);
      continue;
    }
    const body =
      n.text !== undefined
        ? readable(n.text)
        : n.messages?.map((m: any) => `message: ${m.role}\n${readable(m.content)}`).join('\n\n');
    if (body === undefined) continue;
    const count = body.split('\n').length;
    const header = `@@ ${n.id} revision=${event.key} body_lines=${count}`;
    additions.push(header + '\n' + body + '\n');
    state.records.push({
      id: n.id,
      revision: event.key,
      first_line: state.lines + 2,
      last_line: state.lines + 1 + count,
      complete: true,
    });
    state.lines += count + 1;
    recorded.add(n.id);
    state.seen.add(event.key);
  }
  if (additions.length) appendFileSync(file, additions.join(''), { mode: 0o600 });
  state.offset = size;
  views.set(core, state);
  return state.records;
}
