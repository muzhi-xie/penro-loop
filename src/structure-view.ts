import { fitsTokenBudget } from './measure.ts';
import type { MessageContent } from './messages.ts';
const lex = /"(?:\\[\s\S]|[^"\\])*"|[{}\[\],:]|[^\s{}\[\],:"]+/g;
function pretty(text: string) {
  if (!/^\s*[\[{]/.test(text)) return text;
  try {
    JSON.parse(text);
  } catch {
    return text;
  }
  const terms = Array.from(text.matchAll(lex));
  let depth = 0,
    previous = '',
    formatted = '',
    offset = 0;
  const gaps: [number, string][] = [];
  for (const [index, term] of terms.entries()) {
    if (term.index > offset) gaps.push([index, text.slice(offset, term.index)]);
    offset = term.index + term[0].length;
    const token = term[0],
      closing = token === ']' || token === '}';
    if (closing) depth--;
    const newline =
      (closing && !['{', '['].includes(previous)) || (!closing && ['{', '[', ','].includes(previous));
    formatted += (newline ? '\n' + '  '.repeat(depth) : previous === ':' ? ' ' : '') + token;
    if (token === '{' || token === '[') depth++;
    previous = token;
  }
  if (offset < text.length) gaps.push([terms.length, text.slice(offset)]);
  if (formatted === text) return text;
  return `@@json-layout ${JSON.stringify(gaps)}\n` + formatted;
}
function render(content: MessageContent) {
  if (Array.isArray(content))
    return content
      .map((block) => {
        if (block.type === 'text') return pretty(String(block.text ?? ''));
        if (block.type === 'tool_call') {
          const body =
            typeof block.arguments === 'string'
              ? pretty(block.arguments)
              : JSON.stringify(block.arguments, null, 2);
          return `tool: ${block.name}\n${body}`;
        }
        return JSON.stringify(block, null, 2);
      })
      .join('\n');
  return pretty(content);
}
export function readable(content: MessageContent) {
  // A literal source is allowed to start with our layout header or the escape
  // itself. Quote it once; only a header emitted by pretty() is executable here.
  const quote = typeof content === 'string' && content.startsWith('@@json-layout ');
  return (quote ? '@@continued literal\n' : '') + render(content)
    .split('\n')
    .map((line) => {
      if (
        Buffer.byteLength(line) < 3000 &&
        fitsTokenBudget(line + '\n', 2048) &&
        !/^@@ (?:r|x)\d+ revision=/.test(line) &&
        !line.startsWith('@@continued ')
      )
        return line;
      const parts: string[] = [];
      let start = 0, end = 0, bytes = 0;
      for (const char of line) {
        end += char.length;
        const cp = char.codePointAt(0)!;
        bytes += cp < 128 ? 1 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
        if (bytes >= 1000) { parts.push(line.slice(start, end)); start = end; bytes = 0; }
      }
      if (start < end) parts.push(line.slice(start));
      for (let i = 0; i < parts.length; i++) {
        if (fitsTokenBudget(JSON.stringify(parts[i]) + '\n', 2048)) continue;
        const chars = Array.from(parts[i]);
        if (chars.length === 1) throw Error('Token estimator exceeds archive line budget');
        const mid = Math.floor(chars.length / 2);
        parts.splice(i, 1, chars.slice(0, mid).join(''), chars.slice(mid).join(''));
        i--;
      }
      return `@@continued ${parts.length}\n` + parts.map((value) => JSON.stringify(value)).join('\n');
    })
    .join('\n');
}
export function recoverBody(view: string) {
  const input = view.split('\n'),
    lines: string[] = [];
  const literal = input[0] === '@@continued literal';
  for (let index = literal ? 1 : 0; index < input.length; index++) {
    const marker = /^@@continued (\d+)$/.exec(input[index]);
    if (!marker) {
      lines.push(input[index]);
      continue;
    }
    const count = Number(marker[1]);
    lines.push(
      input
        .slice(index + 1, index + 1 + count)
        .map((part) => JSON.parse(part))
        .join(''),
    );
    index += count;
  }
  const marker = lines[0]?.match(/^@@json-layout (\[.*\])$/);
  if (literal || !marker) return lines.join('\n');
  const gaps = new Map<number, string>(JSON.parse(marker[1]));
  const terms = lines.slice(1).join('\n').match(lex) ?? [];
  return terms.map((term, index) => (gaps.get(index) ?? '') + term).join('') + (gaps.get(terms.length) ?? '');
}
