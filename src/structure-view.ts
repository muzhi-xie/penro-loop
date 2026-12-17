import { estimateTextTokens as tokens } from './measure.ts';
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
  return render(content)
    .split('\n')
    .map((line) => {
      if (
        Buffer.byteLength(line) < 3000 &&
        tokens(line + '\n') <= 2048 &&
        !/^@@ (?:r|x)\d+ revision=/.test(line) &&
        !line.startsWith('@@continued ')
      )
        return line;
      const parts: string[] = [];
      let part = '';
      for (const char of line) {
        part += char;
        if (Buffer.byteLength(part) >= 1000) {
          parts.push(part);
          part = '';
        }
      }
      if (part) parts.push(part);
      for (let i = 0; i < parts.length; i++) {
        if (tokens(JSON.stringify(parts[i]) + '\n') <= 2048) continue;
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
  for (let index = 0; index < input.length; index++) {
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
  if (!marker) return lines.join('\n');
  const gaps = new Map<number, string>(JSON.parse(marker[1]));
  const terms = lines.slice(1).join('\n').match(lex) ?? [];
  return terms.map((term, index) => (gaps.get(index) ?? '') + term).join('') + (gaps.get(terms.length) ?? '');
}
