import { createHash } from 'node:crypto';
import { textBlocks, visibleContent } from '../src/content.ts';
import { receiptMessage, summaryMessage } from '../src/prompts.ts';
import type { ContentBlock, Message, Node, PenroLoop } from '../src/spi.ts';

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
export interface ProjectionResult {
  body: AnthropicRequest;
  projected: boolean;
  synced: boolean;
  noticeKind: '' | 'notice' | 'urgent';
  fallbackReason?: string;
}

export const PENRO_TOOL_RE = /(?:^|__)penro_context$/;
const reminder = /<system-reminder>([\s\S]*?)<\/system-reminder>/g;
const deferred = /(?:^|[\s,:])(?:mcp__[A-Za-z0-9_-]+__)?penro_context\b/;

function blocks(message: AnthropicMessage): AnthropicContentBlock[] {
  return typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content;
}

function plain(content: AnthropicMessage['content']) {
  return textBlocks(content).replace(reminder, '').trim();
}

export function isMainPenroRequest(pathname: string, body: AnthropicRequest): boolean {
  if ((pathname !== '/v1/messages' && pathname !== '/v1/messages/count_tokens') ||
      !Array.isArray(body?.messages) || !body.messages.length || body.max_tokens === 1 ||
      !Array.isArray(body.tools)) return false;
  const names = new Set(body.tools.map((tool) => tool?.name));
  if ([...names].some((name) => typeof name === 'string' && PENRO_TOOL_RE.test(name))) return true;
  if (!names.has('ToolSearch') && !(names.has('Bash') && names.has('Read'))) return false;
  function mentionsTool(content: unknown, allowPlain = false) {
    const text = textBlocks(content);
    if (allowPlain && deferred.test(text)) return true;
    for (const match of text.matchAll(reminder)) if (deferred.test(match[1])) return true;
    return false;
  }
  return mentionsTool(body.system) ||
    body.messages.some((msg) => mentionsTool(msg?.content, msg?.role === 'system'));
}

function hash(value: string) {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

// Tool arguments are application data, even when they resemble cache-marked blocks.
export function canonicalJson(value: unknown, stripBlockMarkers = true): string {
  return JSON.stringify(value, (_key, item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const keys = Object.keys(item).sort();
    return Object.fromEntries(keys
      .filter((key) => !(stripBlockMarkers && key === 'cache_control' && typeof item.type === 'string'))
      .map((key) => [key, item[key]]));
  });
}

function messageIdentity(text: string, all: AnthropicContentBlock[]) {
  const nonText = all.filter((block) => block.type !== 'text');
  return nonText.length ? canonicalJson([text, nonText]) : text;
}

export function deriveStreamKey(body: AnthropicRequest): string {
  for (const message of body.messages) {
    if (message.role !== 'user') continue;
    const identity = messageIdentity(plain(message.content), blocks(message));
    if (identity) return hash(identity);
  }
  const first = body.messages[0];
  return hash(JSON.stringify([first?.role, first?.content]));
}

export function isSystemReminderOnly(msg: AnthropicMessage): boolean {
  return msg.role === 'user' && blocks(msg).every((b) => b.type === 'text') && !plain(msg.content);
}

function toContent(block: AnthropicContentBlock): ContentBlock {
  switch (block.type) {
    case 'tool_use': return { type: 'tool_call', name: block.name!, arguments: block.input };
    case 'thinking': return { type: 'thinking', text: block.thinking };
    case 'text': return { type: 'text', text: block.text ?? '' };
    case 'tool_result': return { type: 'tool_result', content: resultContent(block) };
    default: return block;
  }
}

function resultContent(block: AnthropicContentBlock) {
  return Array.isArray(block.content) ? block.content.map(toContent) : block.content ?? '';
}

function isThinking(block: AnthropicContentBlock) {
  return block.type === 'thinking' || block.type === 'redacted_thinking';
}

function groupId(prefix: string, ids: string[]) {
  return prefix + ids.toSorted().join(',');
}

function isConsumed(call: AnthropicContentBlock, receipts: Readonly<Record<string, string>>) {
  return call.type === 'tool_use' && PENRO_TOOL_RE.test(call.name ?? '') &&
    !!call.id && Object.hasOwn(receipts, call.id);
}

export function toPenroMessages(messages: AnthropicMessage[], receipts: Readonly<Record<string, string>>) {
  const records: Message[] = [];
  const originals = new Map<string, AnthropicMessage>();
  const occurrences = new Map<string, number>();
  const consumed = new Set<string>();
  let lastUserHash = '';
  let hasNewUserTurn = false;

  function unique(prefix: string, value: string) {
    const key = prefix + hash(value);
    const occurrence = occurrences.get(key) ?? 0;
    occurrences.set(key, occurrence + 1);
    return key + ':' + occurrence;
  }

  for (const msg of messages) {
    const all = blocks(msg);
    const calls = all.filter((b) => b.type === 'tool_use' && msg.role === 'assistant');
    const results = all.filter((b) => b.type === 'tool_result' && msg.role === 'user');
    let record: Message;
    if (calls.length) {
      const id = groupId('a:tu:', calls.map((b) => b.id!));
      hasNewUserTurn = false;
      for (const call of calls) if (isConsumed(call, receipts)) consumed.add(call.id!);
      const active = calls.filter((b) => !consumed.has(b.id!));
      const body = all.filter((b) => b.type !== 'tool_use' && !isThinking(b));
      if (!active.length && !body.length) {
        originals.set(id, msg);
        continue;
      }
      const kept = active.length ? all.filter((b) => b.type !== 'tool_use' || !consumed.has(b.id!)) : body;
      record = { id, role: 'assistant', content: kept.map(toContent) };
      if (active.length) {
        record.calls = active.map((b) => b.id!);
        record.callContents = Object.fromEntries(active.map((b) => [
          b.id!, b.name + ' ' + canonicalJson(b.input ?? {}, false),
        ]));
      }
      if (body.length) record.bodyContent = canonicalJson(body);
    } else if (results.length) {
      const id = groupId('u:tr:', results.map((b) => b.tool_use_id!));
      const active = results.filter((b) => !consumed.has(b.tool_use_id!));
      const extra = all.filter((b) => b.type !== 'tool_result');
      const human = !isSystemReminderOnly({ role: 'user', content: extra });
      hasNewUserTurn = human;
      if (human) lastUserHash = hash(id + plain(extra));
      if (results.length === 1 && active.length && !human) {
        const result = active[0];
        record = {
          id, role: 'toolResult', resultFor: result.tool_use_id, content: resultContent(result),
          ...(result.is_error === true ? { isError: true } : {}),
        };
      } else {
        // A reminder alongside a receipt must not become the latest human request.
        const content = compactResults(!human && !active.length ? results : all, consumed, receipts);
        record = { id, role: human || !active.length ? 'user' : 'toolResult', content: content.map(toContent) };
        if (active.length) {
          record.resultContents = Object.fromEntries(active.map((b) => [
            b.tool_use_id!, visibleContent(resultContent(b)),
          ]));
          record.resultErrors = Object.fromEntries(active.map((b) => [b.tool_use_id!, b.is_error === true]));
        }
      }
    } else if (isSystemReminderOnly(msg)) {
      record = { id: unique('u:rem:', textBlocks(msg.content)), role: 'hostNotice', content: textBlocks(msg.content) };
    } else {
      const text = plain(msg.content);
      const id = unique(msg.role[0] + ':txt:', messageIdentity(text, all) || JSON.stringify(msg.content));
      hasNewUserTurn = msg.role === 'user';
      if (hasNewUserTurn) lastUserHash = hash(id);
      const content = all.every((b) => b.type === 'text') ? textBlocks(msg.content) : all.map(toContent);
      record = { id, role: msg.role, content };
    }
    records.push(record);
    originals.set(record.id, msg);
  }
  return { records, originals, consumed, hasNewUserTurn, lastUserHash };
}

// Keep tool results first in mixed batches. One successful call leaves one receipt.
function compactResults(
  all: AnthropicContentBlock[], consumed: Set<string>, receipts: Readonly<Record<string, string>>,
): AnthropicContentBlock[] {
  const kept: AnthropicContentBlock[] = [];
  const notes: AnthropicContentBlock[] = [];
  for (const block of all) {
    if (block.type === 'tool_result' && consumed.has(block.tool_use_id!))
      notes.push({ type: 'text', text: receiptMessage(receipts[block.tool_use_id!]) });
    else kept.push(block);
  }
  return notes.length ? [...kept, ...notes] : all;
}

const transient = Symbol('transient');
type Notice = AnthropicContentBlock & { [transient]?: true };

function markerCount(value: unknown): number {
  if (Array.isArray(value)) return value.reduce<number>((n, item) => n + markerCount(item), 0);
  return value && typeof value === 'object' && 'cache_control' in value ? 1 : 0;
}

export function enforceCacheControlBudget(
  tools: unknown, system: unknown, messages: AnthropicMessage[], maxTotal = 4, requestCacheControl?: unknown,
): AnthropicMessage[] {
  const requestMarker = requestCacheControl && typeof requestCacheControl === 'object' ? 1 : 0;
  const budget = Math.max(0, maxTotal - requestMarker - markerCount(tools) - markerCount(system));
  const marked: AnthropicContentBlock[] = [];
  const output = messages.map((msg) => {
    if (typeof msg.content === 'string') return { ...msg };
    const content = msg.content.map((block: Notice) => {
      const copy = { ...block };
      if (copy[transient] || (copy.type === 'text' && /^\s*<penro_notice>/.test(copy.text ?? '')))
        delete copy.cache_control;
      delete copy[transient];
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
    if (msg.role !== 'user' && msg.role !== 'assistant' && msg.role !== 'system')
      return invalid('Unsupported message role');
    if (msg.role === prevRole) return invalid('Expected alternating roles');
    if (open.size && msg.role !== 'user') return invalid('Missing immediate tool_result');
    prevRole = msg.role;
    const content = blocks(msg);
    if (!Array.isArray(content) || !content.length) return invalid('Empty message');
    for (const block of content) {
      if (!block?.type || (block.type === 'text' && !block.text?.trim())) return invalid('Empty block');
      if (block.type === 'tool_use') {
        if (msg.role !== 'assistant' || !block.id || seen.has(block.id)) return invalid('Invalid tool_use ID');
        seen.add(block.id);
        open.add(block.id);
      } else if (block.type === 'tool_result') {
        if (msg.role !== 'user' || !block.tool_use_id || !open.delete(block.tool_use_id))
          return invalid('Unmatched tool_result');
      }
    }
    if (msg.role === 'user' && open.size) return invalid('Missing immediate tool_result');
  }
  return open.size ? invalid('Unclosed tool_use') : { valid: true };
}

function mergeRoles(messages: AnthropicMessage[]) {
  const merged: AnthropicMessage[] = [];
  for (let i = 0; i < messages.length;) {
    const first = messages[i];
    if (messages[i + 1]?.role !== first.role) {
      merged.push({ ...first });
      i++;
      continue;
    }
    // Partition the whole run once, preserving order within each kind of block.
    const thinking: AnthropicContentBlock[] = [];
    const content: AnthropicContentBlock[] = [];
    while (messages[i]?.role === first.role) {
      for (const block of blocks(messages[i++])) {
        if (first.role === 'assistant' && isThinking(block)) thinking.push(block);
        else content.push(block);
      }
    }
    merged.push({ ...first, content: thinking.length ? thinking.concat(content) : content });
  }
  return merged;
}

type Translation = ReturnType<typeof toPenroMessages>;

// Merge new host records with the accepted view and preserve prior deletions.
function readOnlyNodes(core: PenroLoop, view: Node[], records: Message[], knownIds?: ReadonlySet<string>) {
  const live = new Set<string>();
  const covered = new Map<string, Node>();
  const corrections = new Map<string, Node[]>();
  let anchor: string | undefined;
  for (const node of view) {
    if (node.messages) {
      for (const message of node.messages) live.add(message.id);
      anchor = node.messages.at(-1)?.id;
    } else if (node.sources.length) {
      for (const message of core.sources(node.id)) covered.set(message.id, node);
      anchor = node.id;
    } else if (anchor) {
      // An appended correction has no raw sources of its own.
      const after = corrections.get(anchor) ?? [];
      after.push(node);
      corrections.set(anchor, after);
    }
  }
  const nodes: Node[] = [];
  const emitted = new Set<string>();
  for (const record of records) {
    const summary = covered.get(record.id);
    if (summary) {
      if (!emitted.has(summary.id)) nodes.push(summary, ...(corrections.get(summary.id) ?? []));
      emitted.add(summary.id);
    } else if (live.has(record.id) || !knownIds?.has(record.id)) {
      nodes.push({ id: record.id, sources: [], complete: true, messages: [record] });
      nodes.push(...(corrections.get(record.id) ?? []));
    }
  }
  return nodes;
}

function renderAnthropicNodes(
  nodes: Node[], originals: Map<string, AnthropicMessage>,
  slice: (original: AnthropicMessage, parts: Message[], first: boolean) => AnthropicMessage,
) {
  // Bucket by host index, then distribute each selection to its run in host order.
  // This also handles reordered and split messages without sorting or rescanning per summary.
  type Selection = { run: number; id: string; parts: Message[] };
  const index = new Map<string, number>();
  for (const id of originals.keys()) index.set(id, index.size);
  const buckets: Selection[][] = Array.from({ length: index.size }, () => []);
  const runs: Selection[][] = [[]];
  const summaries: Node[] = [];
  for (const node of nodes) {
    if (!node.messages) {
      summaries.push(node);
      runs.push([]);
      continue;
    }
    for (const message of node.messages) {
      const position = index.get(message.id);
      if (position === undefined) continue;
      const bucket = buckets[position];
      const last = bucket.at(-1);
      if (last?.run === summaries.length) last.parts.push(message);
      else bucket.push({ run: summaries.length, id: message.id, parts: [message] });
    }
  }
  for (const bucket of buckets) {
    for (const selection of bucket) runs[selection.run].push(selection);
  }
  const output: AnthropicMessage[] = [];
  const emitted = new Set<string>();
  for (const [run, selected] of runs.entries()) {
    for (const { id, parts } of selected) {
      output.push(slice(originals.get(id)!, parts, !emitted.has(id)));
      emitted.add(id);
    }
    if (run < summaries.length)
      output.push({ role: 'user', content: [{ type: 'text', text: summaryMessage(summaries[run]) }] });
  }
  return output;
}

export function projectAnthropicRequest(
  body: AnthropicRequest, core: PenroLoop,
  opts: {
    readOnly?: boolean; deferSync?: boolean; frozen?: boolean; newTurn?: boolean;
    translation?: Translation; previous?: Message[]; knownIds?: ReadonlySet<string>;
  } = {},
): ProjectionResult {
  const fallback = (synced: boolean, fallbackReason?: string): ProjectionResult => ({
    body, projected: false, synced, noticeKind: '', ...(fallbackReason ? { fallbackReason } : {}),
  });
  const view = opts.readOnly || opts.deferSync ? core.view() : undefined;
  if (opts.readOnly && !view?.length) return fallback(false);
  const receipts = core.receipts;
  const { records, originals, consumed } = opts.translation ?? toPenroMessages(body.messages, receipts);
  if (new Set(records.map((m) => m.id)).size !== records.length) return fallback(false, 'Duplicate message IDs');
  const nodes = view
    ? readOnlyNodes(core, view, records, opts.knownIds ?? new Set(opts.previous?.map((m) => m.id)))
    : core.sync(records);
  const synced = !view;
  const rendered = renderAnthropicNodes(
    nodes, originals,
    (msg) => {
      if (!consumed.size || typeof msg.content === 'string') return msg;
      if (msg.role === 'user') return { ...msg, content: compactResults(msg.content, consumed, receipts) };
      const kept = msg.content.filter((b) => b.type !== 'tool_use' || !consumed.has(b.id!));
      if (kept.length === msg.content.length) return msg;
      return { ...msg, content: kept.some((b) => b.type === 'tool_use') ? kept : kept.filter((b) => !isThinking(b)) };
    },
  );
  const merged = mergeRoles(rendered);
  if (merged.find((msg) => msg.role !== 'system')?.role === 'assistant') {
    merged.unshift({ role: 'user', content: [{ type: 'text', text: receiptMessage('Earlier context removed.') }] });
  }
  let noticeKind: ProjectionResult['noticeKind'] = '';
  if (synced && !opts.frozen) {
    const notice = core.buildTransientNotice(Boolean(opts.newTurn));
    if (notice) {
      const block: Notice = { type: 'text', text: notice, [transient]: true };
      const last = merged.at(-1);
      if (last?.role === 'user') last.content = [...blocks(last), block];
      else merged.push({ role: 'user', content: [block] });
      noticeKind = /Context space is low/i.test(notice) ? 'urgent' : 'notice';
    }
  }
  const messages = enforceCacheControlBudget(body.tools, body.system, merged, 4, body.cache_control);
  const validation = validateAnthropicMessages(messages);
  if (!validation.valid) return fallback(synced, validation.reason);
  return { body: { ...body, messages }, projected: true, synced, noticeKind };
}
