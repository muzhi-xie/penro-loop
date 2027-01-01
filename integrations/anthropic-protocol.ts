import { createHash } from 'node:crypto';
import { textBlocks } from '../src/content.ts';

export interface AnthropicContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  is_error?: boolean;
  content?: string | AnthropicContentBlock[];
  cache_control?: unknown;
  [key: string]: unknown;
}

export interface AnthropicMessage {
  role: 'user' | 'assistant' | 'system';
  content: string | AnthropicContentBlock[];
  [key: string]: unknown;
}

export interface AnthropicRequest {
  messages: AnthropicMessage[];
  system?: string | AnthropicContentBlock[];
  tools?: { name?: string; [key: string]: unknown }[];
  model?: string;
  max_tokens?: number;
  thinking?: { type?: string; [key: string]: unknown };
  cache_control?: unknown;
  stream?: boolean;
  [key: string]: unknown;
}

export interface AnthropicUsage {
  input_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  output_tokens?: number;
}

export const PENRO_TOOL_RE = /(?:^|__)penro_context$/;
export const REMINDER_RE = /<system-reminder>([\s\S]*?)<\/system-reminder>/g;
const DEFERRED_PENRO_RE = /(?:^|[\s,:])(?:mcp__[A-Za-z0-9_-]+__)?penro_context\b/;

export const TRANSIENT_NOTICE = Symbol('transient');
export type MarkedBlock = AnthropicContentBlock & { [TRANSIENT_NOTICE]?: true };

export function blocks(message: AnthropicMessage): AnthropicContentBlock[] {
  return typeof message.content === 'string'
    ? [{ type: 'text', text: message.content }]
    : Array.isArray(message.content)
      ? message.content
      : [];
}

export function plainText(content: AnthropicMessage['content']): string {
  if (typeof content === 'string') return content.replace(REMINDER_RE, '').trim();
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text!.replace(REMINDER_RE, ''))
    .filter((s) => s.trim().length > 0)
    .join('\n')
    .trim();
}

export function hash16(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

/** Stable JSON serialization stripping Anthropic cache_control metadata on content blocks (never tool args). */
export function canonicalJson(value: unknown, stripBlockMarkers = true): string {
  return JSON.stringify(value, (_key, item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const obj = item as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    return Object.fromEntries(
      keys
        .filter((key) => !(stripBlockMarkers && key === 'cache_control' && typeof obj.type === 'string'))
        .map((key) => [key, obj[key]]),
    );
  });
}

export function messageFingerprint(text: string, all: AnthropicContentBlock[]): string {
  const nonText = all.filter((block) => block.type !== 'text');
  return nonText.length ? canonicalJson([text, nonText]) : text;
}

export function isMainPenroContinuation(pathname: string, body: AnthropicRequest): boolean {
  if (
    (pathname !== '/v1/messages' && pathname !== '/v1/messages/count_tokens') ||
    !Array.isArray(body?.messages) ||
    !body.messages.length ||
    body.max_tokens === 1 ||
    !Array.isArray(body.tools)
  ) {
    return false;
  }
  const names = new Set(body.tools.map((tool) => tool?.name));
  if ([...names].some((name) => typeof name === 'string' && PENRO_TOOL_RE.test(name))) return true;
  return names.has('ToolSearch') || (names.has('Bash') && names.has('Read'));
}

export function isMainPenroRequest(pathname: string, body: AnthropicRequest): boolean {
  if (!isMainPenroContinuation(pathname, body)) return false;
  const names = new Set(body.tools!.map((tool) => tool?.name));
  if ([...names].some((name) => typeof name === 'string' && PENRO_TOOL_RE.test(name))) return true;
  const mentionsTool = (content: unknown, allowPlain = false): boolean => {
    const text = textBlocks(content);
    if (allowPlain && DEFERRED_PENRO_RE.test(text)) return true;
    for (const match of text.matchAll(REMINDER_RE)) {
      if (DEFERRED_PENRO_RE.test(match[1])) return true;
    }
    return false;
  };
  return (
    mentionsTool(body.system) ||
    body.messages.some((msg) => mentionsTool(msg?.content, msg?.role === 'system'))
  );
}

export function deriveStreamKey(body: AnthropicRequest, sessionId?: string): string {
  let opening: string | undefined;
  for (const message of body.messages) {
    if (message?.role !== 'user') continue;
    const identity = messageFingerprint(plainText(message.content), blocks(message));
    if (identity) {
      opening = identity;
      break;
    }
  }
  if (!opening) {
    const first = body.messages[0];
    opening = JSON.stringify([first?.role, first?.content]);
  }
  return hash16(sessionId ? `session:${sessionId}\0${opening}` : opening);
}

export function isSystemReminderOnly(msg: AnthropicMessage): boolean {
  const all = blocks(msg);
  return msg.role === 'user' && all.length > 0 && all.every((b) => b.type === 'text') && !plainText(msg.content);
}

function markerCount(value: unknown): number {
  if (Array.isArray(value)) return value.reduce<number>((sum, item) => sum + markerCount(item), 0);
  return value && typeof value === 'object' && 'cache_control' in value ? 1 : 0;
}

export function enforceCacheControlBudget(
  tools: unknown,
  system: unknown,
  messages: AnthropicMessage[],
  maxTotal = 4,
  requestCacheControl?: unknown,
): AnthropicMessage[] {
  const requestMarker = requestCacheControl && typeof requestCacheControl === 'object' ? 1 : 0;
  const budget = Math.max(0, maxTotal - requestMarker - markerCount(tools) - markerCount(system));
  const marked: AnthropicContentBlock[] = [];
  const output = messages.map((msg) => {
    if (typeof msg.content === 'string') return { ...msg };
    const content = msg.content.map((block: MarkedBlock) => {
      const copy: MarkedBlock = { ...block };
      if (copy[TRANSIENT_NOTICE] || (copy.type === 'text' && /^\s*<penro_notice>/.test(copy.text ?? ''))) {
        delete copy.cache_control;
      }
      delete copy[TRANSIENT_NOTICE];
      if ('cache_control' in copy) marked.push(copy);
      return copy;
    });
    return { ...msg, content };
  });
  for (let i = 0; i < marked.length - budget; i++) delete marked[i].cache_control;
  return output;
}

export function validateAnthropicMessages(messages: AnthropicMessage[]): { valid: boolean; reason?: string } {
  const invalid = (reason: string) => ({ valid: false, reason });
  const firstTurn = messages.find((msg) => msg?.role !== 'system');
  if (!messages.length || firstTurn?.role !== 'user') return invalid('Expected a leading user message');
  const open = new Set<string>();
  const seen = new Set<string>();
  let prevRole: AnthropicMessage['role'] | undefined;
  for (const msg of messages) {
    if (msg.role !== 'user' && msg.role !== 'assistant' && msg.role !== 'system') {
      return invalid('Unsupported message role');
    }
    if (msg.role === prevRole) return invalid('Expected alternating roles');
    if (open.size && msg.role !== 'user') return invalid('Missing immediate tool_result');
    prevRole = msg.role;
    const content = blocks(msg);
    if (!Array.isArray(content) || !content.length) return invalid('Empty message');
    let seenNonToolResult = false;
    for (const block of content) {
      if (!block?.type || (block.type === 'text' && !block.text?.trim())) return invalid('Empty block');
      if (block.type === 'tool_use') {
        if (msg.role !== 'assistant' || !block.id || seen.has(block.id)) return invalid('Invalid tool_use ID');
        seen.add(block.id);
        open.add(block.id);
      } else if (block.type === 'tool_result') {
        if (msg.role !== 'user' || !block.tool_use_id || !open.delete(block.tool_use_id)) {
          return invalid('Unmatched tool_result');
        }
        if (seenNonToolResult) return invalid('tool_result blocks must precede other content blocks');
      } else if (msg.role === 'user') {
        seenNonToolResult = true;
      }
    }
    if (msg.role === 'user' && open.size) return invalid('Missing immediate tool_result');
  }
  return open.size ? invalid('Unclosed tool_use') : { valid: true };
}
