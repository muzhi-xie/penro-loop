import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Message, PenroLoop } from '../src/spi.ts';

// Hosts replay the original preview even after several forks. Only its path span changes.
type Evidence = {
  name: string;
  bytes: string;
  preview: string;
  replay?: { hash: string; start: number; end: number };
};
const inherited = new WeakMap<PenroLoop, Map<string, Evidence>>();
const index = 'omp-offloads.jsonl';

function digest(data: string | Buffer) {
  return createHash('sha256').update(data).digest('hex');
}

function previewHash(text: string) {
  // Character clipping can leave a lone surrogate. Bind the exact JS string, not a UTF-8 replacement.
  return createHash('sha256').update(text, 'utf16le').digest('hex');
}

function regular(file: string, append = false) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat ? !stat.isFile() || stat.nlink !== 1 : !append) return;
  const flags = append ? constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY : constants.O_RDONLY;
  const fd = openSync(file, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  const opened = fstatSync(fd);
  if (opened.isFile() && opened.nlink === 1) return fd;
  closeSync(fd);
}

function read(file: string) {
  const fd = regular(file);
  if (fd === undefined) return;
  try { return readFileSync(fd); } finally { closeSync(fd); }
}

function load(root: string, fork: boolean) {
  const entries = new Map<string, Evidence>();
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return entries;
  const data = read(join(root, index));
  if (!data) return entries;
  for (const line of data.toString('utf8').split('\n')) {
    if (!line) continue;
    let entry: Evidence;
    try { entry = JSON.parse(line); } catch { continue; }
    if (typeof entry?.name !== 'string' || !/^t\d+\.(?:txt|jsonl?)$/.test(entry.name)) continue;
    if (fork) entries.set(entry.preview, entry);
    if (entry.replay) entries.set(entry.replay.hash, entry);
  }
  return entries;
}

function save(core: PenroLoop, entry: Evidence) {
  if (!lstatSync(core.archive).isDirectory()) return;
  const fd = regular(join(core.archive, index), true);
  if (fd === undefined) return;
  try { writeFileSync(fd, JSON.stringify(entry) + '\n'); } finally { closeSync(fd); }
  if (entry.replay) inherited.get(core)?.set(entry.replay.hash, entry);
}

export function rememberOffload(core: PenroLoop, saved: { file: string; preview: string }, text: string) {
  save(core, { name: basename(saved.file), bytes: digest(text), preview: previewHash(saved.preview) });
}

function copy(root: string, core: PenroLoop, entry: Evidence, text: string, hash: string) {
  const source = join(root, 'tool-out', entry.name);
  const target = join(core.archive, 'tool-out', entry.name);
  const start = text.lastIndexOf(source);
  if (start < 0 || !lstatSync(join(root, 'tool-out'), { throwIfNoEntry: false })?.isDirectory() ||
      !lstatSync(core.archive).isDirectory() || !lstatSync(join(core.archive, 'tool-out')).isDirectory() ||
      lstatSync(target, { throwIfNoEntry: false })) return;
  const bytes = read(source);
  if (!bytes || digest(bytes) !== entry.bytes) return;
  const replay = entry.replay?.hash === hash ? entry.replay : { hash, start, end: start + source.length };
  const local = text.slice(0, start) + target + text.slice(start + source.length);
  writeFileSync(target, bytes, { flag: 'wx', mode: 0o600 });
  save(core, { name: entry.name, bytes: entry.bytes, preview: previewHash(local), replay });
  return local;
}

// A root alone is a read-only comparison against the parent's canonical records before a fork.
export function relocate(records: Message[], core: PenroLoop | string, parent?: string): void {
  const root = typeof core === 'string' ? core : core.archive;
  let local = typeof core === 'string' ? undefined : inherited.get(core);
  if (!local) {
    local = load(root, false);
    if (typeof core !== 'string') inherited.set(core, local);
  }
  const source = parent ? load(parent, true) : undefined;
  if (!local.size && !source?.size) return;
  for (const record of records) {
    if (record.role !== 'toolResult') continue;
    const { content } = record;
    const text = typeof content === 'string' ? content : content[0]?.type === 'text' && content[0].text;
    if (typeof text !== 'string' || !text.includes('tool-out')) continue;
    const hash = previewHash(text);
    const cached = local.get(hash);
    const entry = cached ?? source?.get(hash);
    if (!entry) continue;
    let preview = text;
    if (entry.replay?.hash === hash) {
      const { start, end } = entry.replay;
      const file = join(cached ? root : parent!, 'tool-out', entry.name);
      preview = text.slice(0, start) + file + text.slice(end);
      if (previewHash(preview) !== entry.preview) continue;
    }
    if (!cached && parent && typeof core !== 'string') preview = copy(parent, core, entry, preview, hash) ?? text;
    if (preview !== text) record.content = typeof content === 'string' ? preview
      : content.with(0, { ...content[0], text: preview });
  }
}
