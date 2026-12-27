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
type RawJsonLike = { rawJSON: string };
type JsonWithRaw = typeof JSON & {
  rawJSON?: (text: string) => RawJsonLike;
  isRawJSON?: (value: unknown) => value is RawJsonLike;
};
const jsonApi = JSON as JsonWithRaw;

function parseJsonPreservingBigInts(text: string): unknown {
  // Fast path: avoid reviver overhead unless a 16+ digit integer appears.
  if (!/\d{16}/.test(text) || typeof jsonApi.rawJSON !== 'function') return JSON.parse(text);
  return (JSON.parse as (s: string, reviver: (k: string, v: unknown, ctx?: { source?: string }) => unknown) => unknown)(
    text,
    (_key, value, ctx) => {
      if (
        typeof value === 'number' &&
        ctx?.source &&
        /^-?\d{16,}$/.test(ctx.source) &&
        !Number.isSafeInteger(value)
      ) {
        return jsonApi.rawJSON!(ctx.source);
      }
      return value;
    },
  );
}

export function classifyToolOutput(fullText: string, formatHint = ''): ToolOutput {
  const trimmed = fullText.trimStart();
  if (!/^[{["\dtnf-]/.test(trimmed) && !/(?:^|\.)jsonl?$/i.test(formatHint)) return { format: 'txt' };
  try {
    return { format: 'json', value: parseJsonPreservingBigInts(fullText) };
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
function summarizeJsonValue(value: unknown): string {
  if (value === null) return 'null';
  if (typeof jsonApi.isRawJSON === 'function' && jsonApi.isRawJSON(value)) return value.rawJSON.slice(0, 40);
  if (Array.isArray(value)) return `array(${value.length})`;
  if (typeof value === 'object') return `object(${Object.keys(value).length} keys)`;
  if (typeof value === 'string')
    return value.length <= 60 ? JSON.stringify(value) : `str(${value.length} chars)`;
  if (typeof value === 'number' && !Number.isSafeInteger(value) && Number.isInteger(value))
    return 'bigint-like';
  return String(value).slice(0, 40);
}
export function buildToolIngressPreviewDetails(
  fullText: string,
  relPath: string,
  totalTokens: number,
  formatHint: string | ToolOutput = '',
): PreviewDetails {
  const output = typeof formatHint === 'string' ? classifyToolOutput(fullText, formatHint) : formatHint;
  if (output.format === 'txt') return textIngressPreview(fullText, relPath, totalTokens, 'tool');
  const sample = (value: unknown) => JSON.stringify(value).slice(0, 400);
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
    detail = `NDJSON, ${output.lines.length} lines. Keys: ${keys(output.first)}\nFirst: ${output.lines[0].slice(0, 400)}\nLast: ${output.lines.at(-1)!.slice(0, 400)}`;
  } else if (Array.isArray(output.value)) {
    const arr = output.value;
    detail = `JSON array, length ${arr.length}. First items: ${arr.slice(0, 2).map(sample).join(', ')}\nLast: ${arr.length ? sample(arr.at(-1)) : '(empty)'}`;
  } else if (output.value && typeof output.value === 'object') {
    const obj = output.value as Record<string, unknown>;
    const names = Object.keys(obj);
    const picked = names.length <= 18 ? names : [...names.slice(0, 15), ...names.slice(-3)];
    const parts: string[] = [];
    let chars = 0;
    for (const name of picked) {
      const item = `${name.slice(0, 60)}: ${summarizeJsonValue(obj[name])}`;
      if (parts.length && chars + item.length + 2 > 1200) break;
      parts.push(item);
      chars += item.length + 2;
    }
    const omitted = Math.max(0, names.length - parts.length);
    detail = `JSON object (${names.length} top-level keys): ${parts.join(', ')}${omitted ? ` (+${omitted} more)` : ''}`;
  } else detail = `JSON value: ${sample(output.value)}`;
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
