type PreviewDetails = { preview: string; contentPreview: string };

function textIngressPreview(
  fullText: string,
  relPath: string,
  totalTokens: number,
  label: string,
): PreviewDetails {
  const lines = fullText.split('\n');
  const headLines = lines.slice(0, 25);
  let head = headLines.join('\n');
  const headCharClipped = head.length > 1200;
  if (headCharClipped) head = head.slice(0, 1200) + '\n... (head truncated)';
  const tailStart = Math.max(25, lines.length - 30);
  const tailLines = lines.slice(tailStart);
  let tail = tailLines.join('\n') || (fullText.length > 2600 ? fullText.slice(-1400) : '');
  const tailCharClipped = tail.length > 1400;
  if (tailCharClipped) tail = '... (tail truncated)\n' + tail.slice(-1400);
  const errRe = /Error\b|Exception\b|\b(?:FAIL|FATAL|panic:|Traceback|TS\d+|HTTP [45]\d\d)/i;
  let midErr = '';
  const errorLine = lines.findIndex((line) => errRe.test(line));
  if (errorLine >= 0 && !errRe.test(head)) {
    const line = lines[errorLine],
      offset = line.search(errRe);
    const excerpt = line.slice(Math.max(0, offset - 150), offset + 350);
    midErr = `\n--- [excerpt: first error @ line ${errorLine + 1}] ---\n${excerpt}`;
  }
  const omitted = Math.max(0, lines.length - headLines.length - tailLines.length);
  const omitStart = headLines.length + 1,
    omitEnd = tailStart;
  const omitMarker =
    omitted === 0
      ? '\n'
      : headCharClipped || tailCharClipped
        ? `\n--- [omitted ${omitted} middle lines (lines ${omitStart}-${omitEnd}; head/tail also char-truncated)] ---\n`
        : `\n--- [omitted lines ${omitStart}-${omitEnd} (${omitted} lines)] ---\n`;
  const contentPreview = head + midErr + omitMarker + tail;
  const omitNote = omitted ? `; ${omitted} middle lines omitted` : '';
  const footer = `[Penro Loop ${label} preview: ${lines.length} lines / ${fullText.length} chars / ~${totalTokens} tokens total${omitNote}. Full verbatim output saved at ${relPath} — search or read this file directly for omitted lines.]`;
  return { contentPreview, preview: `${contentPreview}\n\n${footer}` };
}

export function buildBashIngressPreview(fullText: string, relPath: string, totalTokens: number): string {
  return textIngressPreview(fullText, relPath, totalTokens, 'bash').preview;
}

type ToolOutput =
  | { format: 'txt' }
  | { format: 'json'; value: unknown }
  | { format: 'jsonl'; lines: string[]; first: object };
export function classifyToolOutput(fullText: string, formatHint = ''): ToolOutput {
  const trimmed = fullText.trimStart();
  if (!/^[{["\dtnf-]/.test(trimmed) && !/(?:^|\.)jsonl?$/i.test(formatHint)) return { format: 'txt' };
  try {
    return { format: 'json', value: JSON.parse(fullText) };
  } catch {}
  const lines = fullText
    .trim()
    .split(/\r?\n/)
    .filter((line) => line.trim());
  if (lines.length > 1) {
    try {
      const first = JSON.parse(lines[0]);
      const sample = lines.length <= 32 ? lines : [...lines.slice(0, 16), ...lines.slice(-16)];
      if (
        first &&
        typeof first === 'object' &&
        !Array.isArray(first) &&
        sample.every((line) => {
          if (!line.trimStart().startsWith('{')) return false;
          const parsed = JSON.parse(line);
          return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
        })
      )
        return { format: 'jsonl', lines, first };
    } catch {}
  }
  return { format: 'txt' };
}
function skipWhitespace(text: string, index: number): number {
  while (index < text.length && /\s/.test(text[index])) index++;
  return index;
}
function scanJsonString(text: string, index: number): number {
  index++;
  while (index < text.length) {
    if (text[index] === '\\') {
      index += 2;
      continue;
    }
    if (text[index] === '"') return index + 1;
    index++;
  }
  return text.length;
}
function scanJsonValue(text: string, index: number): number {
  index = skipWhitespace(text, index);
  const first = text[index];
  if (first === '"') return scanJsonString(text, index);
  if (first === '{' || first === '[') {
    let depth = 0;
    while (index < text.length) {
      const char = text[index];
      if (char === '"') {
        index = scanJsonString(text, index);
        continue;
      }
      if (char === '{' || char === '[') depth++;
      else if (char === '}' || char === ']') {
        depth--;
        if (depth === 0) return index + 1;
      }
      index++;
    }
    return text.length;
  }
  while (index < text.length && !/[\s,}\]]/.test(text[index])) index++;
  return index;
}
function rawObjectValues(text: string): Map<string, string> {
  const values = new Map<string, string>();
  let index = skipWhitespace(text, 0);
  if (text[index] !== '{') return values;
  index++;
  while (index < text.length) {
    index = skipWhitespace(text, index);
    if (text[index] === '}' || text[index] === undefined) break;
    if (text[index] === ',') {
      index++;
      continue;
    }
    if (text[index] !== '"') break;
    const keyEnd = scanJsonString(text, index);
    let key: string;
    try {
      key = JSON.parse(text.slice(index, keyEnd));
    } catch {
      key = text.slice(index + 1, keyEnd - 1);
    }
    index = skipWhitespace(text, keyEnd);
    if (text[index] !== ':') break;
    index = skipWhitespace(text, index + 1);
    const start = index;
    const end = scanJsonValue(text, index);
    values.set(key, text.slice(start, end).trim());
    index = skipWhitespace(text, end);
  }
  return values;
}
function rawArrayItems(text: string): { first: string[]; last: string } {
  const first: string[] = [];
  let last = '';
  let index = skipWhitespace(text, 0);
  if (text[index] !== '[') return { first, last };
  index++;
  let seen = 0;
  while (index < text.length) {
    index = skipWhitespace(text, index);
    if (text[index] === ']' || text[index] === undefined) break;
    if (text[index] === ',') {
      index++;
      continue;
    }
    const start = index;
    const end = scanJsonValue(text, index);
    const raw = text.slice(start, end).trim();
    if (seen < 2) first.push(raw);
    last = raw;
    seen++;
    index = skipWhitespace(text, end);
  }
  return { first, last };
}
function summarizeRawJson(raw: string, parsed: unknown): string {
  if (raw.length <= 60) return raw.replace(/\r?\n/g, ' ');
  if (Array.isArray(parsed)) return `array(${parsed.length})`;
  if (parsed && typeof parsed === 'object') return `object(${Object.keys(parsed).length} keys)`;
  if (typeof parsed === 'string') return `str(${parsed.length} chars)`;
  if (typeof parsed === 'number') {
    if (raw.length <= 80) return raw;
    return `number(${raw.length} chars)`;
  }
  if (raw.length <= 80) return raw;
  return raw.slice(0, 60) + '…';
}
function rawLineSnippet(line: string, limit = 400): string {
  if (line.length <= limit) return line;
  const head = line.slice(0, limit);
  let inString = false;
  let escaped = false;
  let lastComma = -1;
  for (let index = 0; index < head.length; index++) {
    const char = head[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === '\\' && inString) {
      escaped = true;
      continue;
    }
    if (char === '"') {
      inString = !inString;
      continue;
    }
    if (!inString && char === ',') lastComma = index;
  }
  if (lastComma > 0) return head.slice(0, lastComma + 1) + ' … [line preview truncated; read original]';
  return '[line preview omitted; read original]';
}
export function buildToolIngressPreviewDetails(
  fullText: string,
  relPath: string,
  totalTokens: number,
  formatHint: string | ToolOutput = '',
): PreviewDetails {
  const output = typeof formatHint === 'string' ? classifyToolOutput(fullText, formatHint) : formatHint;
  if (output.format === 'txt') return textIngressPreview(fullText, relPath, totalTokens, 'tool');
  const keys = (value: object) => {
    const names = Object.keys(value);
    return names
      .slice(0, 12)
      .concat(names.length > 12 ? names.slice(Math.max(12, names.length - 3)) : [])
      .map((name) => name.slice(0, 80))
      .join(', ');
  };
  let detail: string;
  if (output.format === 'jsonl') {
    detail = `NDJSON, ${output.lines.length} lines. Keys: ${keys(output.first)}\nFirst: ${rawLineSnippet(output.lines[0])}\nLast: ${rawLineSnippet(output.lines.at(-1)!)}`;
  } else if (Array.isArray(output.value)) {
    const arr = output.value;
    const raw = rawArrayItems(fullText.trimStart());
    const firstParts = raw.first.map((item, index) => summarizeRawJson(item, arr[index]));
    const lastPart = arr.length ? summarizeRawJson(raw.last, arr.at(-1)) : '(empty)';
    detail = `JSON array, length ${arr.length}. First items: ${firstParts.join(', ')}\nLast: ${lastPart}`;
  } else if (output.value && typeof output.value === 'object') {
    const obj = output.value as Record<string, unknown>;
    const names = Object.keys(obj);
    const picked = names.length <= 18 ? names : [...names.slice(0, 15), ...names.slice(-3)];
    const rawValues = rawObjectValues(fullText.trimStart());
    const parts: string[] = [];
    let chars = 0;
    for (const name of picked) {
      const raw = rawValues.get(name);
      const summary = raw === undefined ? '[value omitted; read original]' : summarizeRawJson(raw, obj[name]);
      const item = `${name.slice(0, 60)}: ${summary}`;
      if (parts.length && chars + item.length + 2 > 1200) break;
      parts.push(item);
      chars += item.length + 2;
    }
    const omitted = Math.max(0, names.length - parts.length);
    detail = `JSON object (${names.length} top-level keys): ${parts.join(', ')}${omitted ? ` (+${omitted} more)` : ''}`;
  } else {
    detail = `JSON value: ${summarizeRawJson(fullText.trim(), output.value)}`;
  }
  return {
    contentPreview: detail,
    preview: `${detail}\n[Penro Loop tool ingress preview: ~${totalTokens} tokens. Read ${relPath} with offset/limit for details.]`,
  };
}

export function buildToolIngressPreview(
  fullText: string,
  relPath: string,
  totalTokens: number,
  formatHint: string | ToolOutput = '',
): string {
  return buildToolIngressPreviewDetails(fullText, relPath, totalTokens, formatHint).preview;
}
