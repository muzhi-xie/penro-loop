import { resolvePreset, type Preset } from './presets.ts';
import { basename, join, resolve } from 'node:path';
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  symlinkSync,
  existsSync,
  realpathSync,
  statSync,
  lstatSync,
} from 'node:fs';
import { estimateNodeTokens, estimateTextTokens as tokens } from './measure.ts';
import { firstToolCall, textBlocks } from './content.ts';
import { isReceiptContent } from './context-map.ts';
import { evidenceCodec } from './evidence.ts';
import { catalog, type Entry } from './catalog.ts';
import type { Node as Group } from './messages.ts';
function ensureGitExclude(workspace: string, entry: string) {
  try {
    const gitPath = join(workspace, '.git');
    if (!existsSync(gitPath)) return;
    let gitDir = gitPath;
    if (statSync(gitPath).isFile()) {
      const match = /^gitdir:\s*(.+)$/im.exec(readFileSync(gitPath, 'utf8'));
      if (!match) return;
      gitDir = resolve(workspace, match[1].trim());
      const common = join(gitDir, 'commondir');
      if (existsSync(common)) gitDir = resolve(gitDir, readFileSync(common, 'utf8').trim());
    }
    const infoDir = join(gitDir, 'info'),
      excludeFile = join(infoDir, 'exclude');
    mkdirSync(infoDir, { recursive: true });
    const existing = existsSync(excludeFile) ? readFileSync(excludeFile, 'utf8') : '';
    const lines = existing.split(/\r?\n/).map((line) => line.trim());
    const bare = entry.replace(/^\//, '');
    if (lines.includes(entry) || lines.includes(bare)) return;
    const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
    writeFileSync(excludeFile, `${prefix}${entry}\n`, { flag: 'a' });
  } catch {
    // Git metadata may be read-only. Archive access does not depend on it.
  }
}
const short = (text: string) => Array.from(text.trim().replace(/\s+/g, ' ')).slice(0, 100).join('');
export function cue(group: Group) {
  const message = group.messages?.[0];
  const raw = message?.content ?? group.text ?? '';
  let body = typeof raw === 'string' ? raw : textBlocks(raw),
    tool = '';
  const call = firstToolCall(raw);
  if (call) {
    let args: unknown = call.arguments;
    if (typeof args === 'string') {
      try {
        const parsed: unknown = JSON.parse(args);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed;
      } catch {}
    }
    const obj =
      args && typeof args === 'object' && !Array.isArray(args)
        ? (args as { path?: unknown; command?: unknown })
        : undefined;
    const preview = obj
      ? String(obj.path ?? obj.command ?? JSON.stringify(obj))
      : typeof args === 'string'
        ? args
        : JSON.stringify(args ?? {});
    tool = `${call.name}(${short(preview).slice(0, 64)})`;
  }
  if (message?.role === 'user') {
    const question = body.match(/^\s*Question\s*:\s*([\s\S]+)/im);
    if (question) body = question[1];
  }
  const lines = body
    .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !/^(?:context\s*:|question\s*:\s*$|-{3,}$|\*\*.*\*\*$)/i.test(line));
  const marked =
    message?.role === 'user'
      ? lines.find((line) => /\?|^(?:question\s*:|stage\b|task\b)/i.test(line))
      : lines.find((line) => /^##\s+/.test(line));
  return short((marked ?? lines[0] ?? (tool || group.id)).replace(/^(?:##\s+|Question:\s*)/i, ''));
}

function cleanBashAnchor(command: string): string {
  const line =
    command
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean) ?? '';
  const seg = line.split(/\|\||&&|\||;|<</)[0]?.trim() ?? '';
  const words = seg
    .split(/\s+/)
    .filter(Boolean)
    .filter((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
  if (!words.length) return '';
  const cmd = basename(words[0].replace(/^['"]|['"]$/g, ''));
  const idx = words.findIndex((w) => w === '-e' || w === '-c');
  if (idx === 1 || idx === 2)
    return `bash ${words
      .slice(0, idx + 1)
      .map((w) => w.replace(/^['"]|['"]$/g, ''))
      .join(' ')}`.slice(0, 38);
  const cleaned = [cmd];
  for (const w of words.slice(1)) {
    const token = w.replace(/^['"]|['"]$/g, '');
    if (!token || /[{}()\[\]$!"';]/.test(token)) break;
    if (/\//.test(token)) cleaned.push(token.split('/').filter(Boolean).slice(-2).join('/'));
    else cleaned.push(token);
    if (cleaned.length >= 3) break;
  }
  return `bash ${cleaned.join(' ')}`.slice(0, 38);
}

function targetOf(group: Group): string {
  const m = group.messages?.[0];
  if (!m?.callContents) return m?.role ?? '';
  const firstVal = Object.values(m.callContents)[0];
  if (!firstVal) return '';
  const sep = firstVal.indexOf(' '),
    tool = firstVal.slice(0, sep);
  try {
    const args = JSON.parse(firstVal.slice(sep + 1));
    const tgt = String(args.path ?? args.file ?? args.command ?? '')
      .trim()
      .split(/\s+/)[0]
      .slice(0, 48);
    return tgt ? `${tool}:${tgt}` : tool;
  } catch {
    return tool;
  }
}
export function anchorOf(group: Group): string {
  const m = group.messages?.[0];
  if (m && isReceiptContent(m.content)) return '';
  if (m?.callContents) {
    const firstVal = Object.values(m.callContents)[0];
    if (firstVal) {
      const sep = firstVal.indexOf(' '),
        tool = firstVal.slice(0, sep);
      try {
        const args = JSON.parse(firstVal.slice(sep + 1));
        if (args.path !== undefined || args.file !== undefined) {
          const raw = String(args.path ?? args.file ?? '').trim();
          const piece = raw.split('/').filter(Boolean).slice(-2).join('/') || raw.slice(0, 28);
          if (piece) return `${tool} ${piece}`.slice(0, 38);
        }
        if (typeof args.command === 'string') {
          const cleaned = cleanBashAnchor(args.command);
          if (cleaned) return cleaned;
        }
      } catch {}
    }
  }
  return short(cue(group)).slice(0, 44);
}
function joinAnchors(anchors: string[]): string {
  const uniq = [...new Set(anchors.map((a) => a.trim()).filter(Boolean))].slice(0, 3);
  return Array.from(uniq.join(' | ')).slice(0, 76).join('');
}

import type { Runtime, Change } from './runtime.ts';
import { refreshOrganization } from './readable.ts';
import { selectRange } from './messages.ts';

export function bindArchive(root: string, workspace: string, link = false) {
  for (const dir of ['catalog', 'tool-out']) mkdirSync(join(root, dir), { recursive: true, mode: 0o700 });
  if (!link) return root;
  const alias = join(workspace, '.penro');
  ensureGitExclude(workspace, '/.penro');
  const existing = lstatSync(alias, { throwIfNoEntry: false });
  if (!existing) symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  else if (existing.isSymbolicLink() && !existsSync(alias)) return root;
  if (realpathSync(alias) !== realpathSync(root)) throw Error('Workspace archive mismatch');
  return '.penro';
}

export type Replacement = {
  start_id: string;
  end_id?: string;
  text: string | null;
  override?: boolean;
  correction?: boolean;
};

function legacyEntries(group: Group, root: string, prefix: string): Entry[] | undefined {
  const directory = group.text?.match(/<penro_directory>\n([\s\S]*?)\n<\/penro_directory>$/)?.[1];
  if (!directory || group.hostKey) return;
  function parse(body: string): Entry[] {
    return body.split('\n').flatMap((line) => {
      const match = /^- (.*) \[(\d+)\] → (.+)$/.exec(line);
      if (match) return [{ cue: match[1], count: Number(match[2]), ref: match[3] }];
      if (!line || /^## \d+: /.test(line)) return [];
      throw Error('Invalid legacy directory row; context unchanged');
    });
  }
  return parse(directory).flatMap((entry) => {
    const ref = entry.ref.replaceAll('\\', '/');
    if (![prefix, root, '.penro'].some((base) => ref === `${base.replaceAll('\\', '/')}/catalog/${group.id}.md`))
      return [entry];
    return parse(readFileSync(join(root, 'catalog', group.id + '.md'), 'utf8'));
  });
}

/** Rebind a selected summary to this archive rather than returning its parent paths. */
export function localizeEvidence(core: Runtime, prefix: string, groups: Group[]): Group[] {
  const legacyBody = (g: Group) => core.isFork && !g.evidence && !g.hostKey && g.text?.endsWith('</penro_directory>')
    ? g.text.lastIndexOf('\n<penro_directory>\n') : -1;
  if (!groups.some(g => (g.evidence && g.evidence.prefix !== prefix) || legacyBody(g) >= 0)) return groups;
  const root = core.storage.directory;
  const codec = evidenceCodec(refreshOrganization(core), prefix, root);
  return groups.map(g => {
    const e = g.evidence;
    if (!e) {
      const end = legacyBody(g);
      return end < 0 ? g : { ...g, text: g.text!.slice(0, end) + '\n[Legacy directory not portable; use recover(id) for the selected source messages.]' };
    }
    if (e.prefix === prefix) return g;
    if (typeof g.text !== 'string' || !Number.isSafeInteger(e.bodyEnd) || e.bodyEnd < 0 || e.bodyEnd > g.text.length)
      throw Error('Unresolvable summary body boundary');
    const body = g.text.slice(0, e.bodyEnd);
    const local = catalog(root, g.id + '.local', codec.render(e), prefix).text;
    return { ...g, text: body + (local ? '\n' + local : ''), evidence: { ...e, prefix } };
  });
}

export function replaceRanges(
  core: Runtime,
  prefix: string,
  changes: Replacement[],
  callId: string | undefined,
  measure: (chosen: Group[], text: string | null) => void,
  preset: Preset = resolvePreset(),
) {
  if (!Array.isArray(changes) || !changes.length) throw Error('No selected changes');
  const root = core.storage.directory,
    groups = core.view(),
    ids = groups.map((g) => g.id),
    self = groups.at(-1);
  if (
    callId !== undefined &&
    (!callId ||
      !self ||
      self.complete ||
      self.messages?.[0]?.calls?.length !== 1 ||
      self.messages[0].calls[0] !== callId)
  )
    throw Error('Run replace alone.');
  const latest = groups.findLast((g) =>
    g.messages?.some((m) => m.role === 'user' && !isReceiptContent(m.content)),
  );
  const seen = new Set<string>();
  const fields = ['start_id', 'end_id', 'text'];
  if (preset === 'experimental') fields.push('correction', 'override');
  const validated = changes.map((change) => {
    if (
      !change ||
      Object.keys(change).some((k) => !fields.includes(k)) ||
      ![change.start_id, change.end_id === undefined ? change.start_id : change.end_id].every(
        (id) => typeof id === 'string' && /^[rx]\d{6,}$/.test(id),
      )
    )
      throw Error('Invalid range');
    const end = change.end_id ?? change.start_id;
    const chosen = selectRange(ids, change.start_id, end).map((id) => groups[ids.indexOf(id)]);
    for (const group of chosen) {
      if (!group.complete || seen.has(group.id)) throw Error('Overlapping or incomplete groups');
      if (group === latest) throw Error('Latest user request is protected');
      seen.add(group.id);
    }
    if (
      change.text !== null &&
      (typeof change.text !== 'string' || !change.text.trim() || /<\/?penro_directory\b/.test(change.text))
    )
      throw Error('Supply nonempty plain summary text or null');
    const correction = preset === 'experimental' && Object.hasOwn(change, 'correction') ? change.correction : undefined;
    const override = preset === 'experimental' && Object.hasOwn(change, 'override') ? change.override : undefined;
    if ([correction, override].some((v) => v !== undefined && typeof v !== 'boolean'))
      throw Error('Expected boolean correction or override');
    if ((correction || override) &&
        (chosen.length !== 1 || chosen[0].text === undefined || change.text === null || (correction && override)))
      throw Error('Choose one correction mode for a single summary');
    return { chosen, text: change.text, correction, override, base: { start_id: change.start_id, end_id: end } };
  });
  if (preset === 'experimental' && validated.some((v) => v.correction)) {
    if (validated.length !== 1) throw Error('Append one correction at a time');
    return core.appendCorrection(validated[0].base.start_id, validated[0].text!, callId);
  }
  if (preset === 'paper-v1') {
    for (const { chosen, text } of validated) measure(chosen, text);
  }
  const readableRecords = refreshOrganization(core);
  const records = new Map(readableRecords.map((r) => [r.id, r]));
  const codec = evidenceCodec(readableRecords, prefix, root);
  const lines = readFileSync(join(root, 'history.txt'), 'utf8').split('\n');
  function spans(chosen: Group[]) {
    const items: Entry[] = [];
    let part: string[] = [],
      anchors: string[] = [],
      first = 0,
      last = 0,
      start = '',
      end = '',
      target = '',
      heading = '';
    function flush() {
      if (!part.length) return;
      const size = tokens(part.join('\n') + '\n');
      if (size > 2048) throw Error('Archive line exceeds token budget');
      items.push({
        cue: `${joinAnchors(anchors) || heading} (~${(size / 1000).toFixed(1)}K tok) · ${start}–${end}`,
        ref: `${prefix}/history.txt:${first}-${last}`,
        count: 1,
      });
      part = [];
      anchors = [];
      target = '';
    }
    for (const group of chosen) {
      if (group.text !== undefined) {
        flush();
        if (!group.evidence && !group.hostKey && core.isFork && group.text.endsWith('</penro_directory>'))
          throw Error('Re-fold the legacy summary in its original session before forking; context unchanged');
        const entries = group.evidence ? codec.render(group.evidence) : legacyEntries(group, root, prefix);
        if (entries) { items.push(...entries); continue; }
        if (group.sources.length) {
          items.push(...spans(group.sources.map(id => {
            const source = core.historicalNode(id);
            if (!source) throw Error('Unavailable summary source: ' + id);
            return source;
          })));
          continue;
        }
        // A correction with no raw ancestors is itself evidence.
      }
      const rec = records.get(group.id);
      if (!rec) throw Error('Missing readable range ' + group.id);
      const next = targetOf(group),
        anchor = anchorOf(group);
      const semantic = group.messages?.[0]?.role === 'user' || (next && target && next !== target);
      if (
        part.length &&
        (rec.first_line > last + 2 || rec.first_line <= last || (semantic && tokens(part.join('\n')) >= 1000))
      )
        flush();
      const begin = part.length && rec.first_line === last + 2 ? last + 1 : rec.first_line;
      for (let pos = begin; pos <= rec.last_line; pos++) {
        const line = lines[pos - 1];
        if (part.length && tokens([...part, line, ''].join('\n')) > 2048) flush();
        if (!part.length) {
          first = pos;
          start = group.id;
          heading = cue(group);
        }
        if (anchor && (pos === begin || !anchors.length)) anchors.push(anchor);
        target ||= next;
        part.push(line);
        last = pos;
        end = group.id;
      }
    }
    flush();
    return items;
  }
  const primary = validated.findIndex((v) => v.text !== null);
  const deleted = primary < 0 ? [] : validated.flatMap((v) => (v.text === null ? spans(v.chosen) : []));
  const edits: Change[] = validated.map(({ chosen, text, base, override }, index) => {
    if (text === null) {
      if (preset !== 'paper-v1') measure(chosen, null);
      return { ...base, replacement_file: null };
    }
    const entries = spans(chosen);
    if (index === primary) entries.push(...deleted);
    const evidence = { version: 1 as const, prefix, bodyEnd: text.length, spans: codec.capture(entries) };
    const directory = catalog(root, core.nextSummaryId(index), entries, prefix).text;
    const markdown = text + (directory ? '\n' + directory : '');
    // Measure the retained directory too, before publishing the edit.
    if (preset !== 'paper-v1') measure(chosen, markdown);
    // A non-adjacent fold can transfer text and index entries from deleted spans.
    const transferred = index === primary && preset === 'experimental'
      ? validated.filter(v => v.text === null).flatMap(v => v.chosen)
          .reduce((sum, group) => sum + estimateNodeTokens(group), 0)
      : 0;
    if (preset === 'experimental' && chosen.length === 1 && chosen[0].text !== undefined && !override &&
        tokens(markdown) >= tokens(chosen[0].text) + transferred)
      throw Error('No summary reduction. Append with correction: true or explicitly rewrite with override: true.');
    return { ...base, replacement_markdown: markdown, evidence };
  });
  if (callId) edits.push({ start_id: self!.id, end_id: '@end', replacement_file: null });
  return core.replace(edits, undefined, callId, '', false, false);
}
