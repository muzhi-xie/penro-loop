import { classifyNoticeKind, type NoticeKind } from '../src/context-map.ts';
import { textBlocks, visibleContent } from '../src/content.ts';
import { receiptMessage, summaryMessage } from '../src/prompts.ts';
import type { ContentBlock, Message, Node, PenroLoop } from '../src/spi.ts';
import {
  blocks,
  canonicalJson,
  deriveStreamKey,
  enforceCacheControlBudget,
  hash16,
  isMainPenroContinuation,
  isMainPenroRequest,
  isSystemReminderOnly,
  messageFingerprint,
  PENRO_TOOL_RE,
  plainText,
  REMINDER_RE,
  TRANSIENT_NOTICE,
  validateAnthropicMessages,
  type AnthropicContentBlock,
  type AnthropicMessage,
  type AnthropicRequest,
  type AnthropicUsage,
  type MarkedBlock,
} from './anthropic-protocol.ts';

export {
  canonicalJson,
  deriveStreamKey,
  enforceCacheControlBudget,
  isMainPenroContinuation,
  isMainPenroRequest,
  isSystemReminderOnly,
  PENRO_TOOL_RE,
  validateAnthropicMessages,
  type AnthropicContentBlock,
  type AnthropicMessage,
  type AnthropicRequest,
  type AnthropicUsage,
};

export interface ProjectionResult {
  body: AnthropicRequest;
  projected: boolean;
  synced: boolean;
  noticeKind: NoticeKind;
  fallbackReason?: string;
}

export interface AnthropicTranslation {
  records: Message[];
  originals: Map<string, AnthropicMessage>;
  originalIndices: Map<string, number>;
  consumed: Set<string>;
  hasNewUserTurn: boolean;
  lastUserHash?: string;
}

function isThinkingBlock(block: AnthropicContentBlock): boolean {
  return block.type === 'thinking' || block.type === 'redacted_thinking';
}

function isBlankText(block: AnthropicContentBlock): boolean {
  return block.type === 'text' && !(typeof block.text === 'string' && block.text.trim().length > 0);
}

function hasThinkingBlocks(msg: AnthropicMessage): boolean {
  return msg.role === 'assistant' && Array.isArray(msg.content) && msg.content.some(isThinkingBlock);
}

function isThinkingEnabled(body: AnthropicRequest): boolean {
  const type = body.thinking && typeof body.thinking === 'object' ? body.thinking.type : undefined;
  return typeof type === 'string' && type !== 'disabled';
}

function nodeNumber(id?: string): number {
  if (!id || !/^[rx]\d+$/.test(id)) return -1;
  return Number(id.slice(1));
}

function normalizeResultForFingerprint(content: AnthropicContentBlock['content']): unknown {
  if (typeof content === 'string') return content.replace(REMINDER_RE, '').trim();
  if (!Array.isArray(content)) return '';
  const normalized: unknown[] = [];
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      const cleaned = block.text.replace(REMINDER_RE, '').trim();
      if (cleaned) normalized.push({ ...block, text: cleaned });
    } else {
      normalized.push(block);
    }
  }
  return normalized;
}

function toContentBlock(block: AnthropicContentBlock): ContentBlock {
  switch (block.type) {
    case 'tool_use':
      return { type: 'tool_call', name: String(block.name ?? ''), arguments: block.input };
    case 'thinking':
      return { type: 'thinking', text: typeof block.thinking === 'string' ? block.thinking : '' };
    case 'text':
      return { type: 'text', text: typeof block.text === 'string' ? block.text : '' };
    case 'tool_result':
      return {
        type: 'tool_result',
        toolCallId: typeof block.tool_use_id === 'string' ? block.tool_use_id : undefined,
        content: resultContent(block),
        ...(block.is_error === true ? { isError: true } : {}),
      };
    default:
      return block as ContentBlock;
  }
}

function resultContent(block: AnthropicContentBlock): Message['content'] {
  if (typeof block.content === 'string') return block.content;
  if (!Array.isArray(block.content)) return '';
  if (block.content.every((b) => b?.type === 'text')) return textBlocks(block.content);
  return block.content.map(toContentBlock);
}

function isConsumedPenroCall(block: AnthropicContentBlock, receipts: Readonly<Record<string, string>>): boolean {
  return (
    block.type === 'tool_use' &&
    typeof block.id === 'string' &&
    typeof block.name === 'string' &&
    PENRO_TOOL_RE.test(block.name) &&
    Object.hasOwn(receipts, block.id)
  );
}

function compactResults(
  all: AnthropicContentBlock[],
  consumed: ReadonlySet<string>,
  receipts: Readonly<Record<string, string>>,
): AnthropicContentBlock[] {
  const kept: AnthropicContentBlock[] = [];
  const notes: AnthropicContentBlock[] = [];
  for (const block of all) {
    if (block.type === 'tool_result' && typeof block.tool_use_id === 'string' && consumed.has(block.tool_use_id)) {
      notes.push({ type: 'text', text: receiptMessage(receipts[block.tool_use_id]) });
    } else {
      kept.push(block);
    }
  }
  return notes.length ? [...kept, ...notes] : all;
}

export function toPenroMessages(
  messages: readonly AnthropicMessage[],
  receipts: Readonly<Record<string, string>> = {},
): AnthropicTranslation {
  const records: Message[] = [];
  const originals = new Map<string, AnthropicMessage>();
  const originalIndices = new Map<string, number>();
  const consumed = new Set<string>();
  const seenCounts = new Map<string, number>();
  const uniqueId = (prefix: string, seed: string): string => {
    const base = prefix + hash16(seed);
    const n = (seenCounts.get(base) ?? 0) + 1;
    seenCounts.set(base, n);
    return n === 1 ? base : `${base}#${n}`;
  };
  const groupId = (prefix: string, ids: string[]): string => uniqueId(prefix, ids.join(','));

  let hasNewUserTurn = false;
  let lastUserHash: string | undefined;

  for (let origIdx = 0; origIdx < messages.length; origIdx++) {
    const msg = messages[origIdx];
    const all = blocks(msg);
    const calls = msg.role === 'assistant' ? all.filter((b) => b.type === 'tool_use' && typeof b.id === 'string') : [];
    const results =
      msg.role === 'user' ? all.filter((b) => b.type === 'tool_result' && typeof b.tool_use_id === 'string') : [];
    let record: Message;

    if (calls.length) {
      const id = groupId('a:tu:', calls.map((b) => b.id!));
      hasNewUserTurn = false;
      for (const call of calls) {
        if (isConsumedPenroCall(call, receipts)) consumed.add(call.id!);
      }
      const active = calls.filter((b) => !consumed.has(b.id!));
      const bodyBlocks = all.filter((b) => b.type !== 'tool_use' && !isThinkingBlock(b) && !isBlankText(b));
      if (!active.length && !bodyBlocks.length) {
        continue;
      }
      const kept = active.length ? all.filter((b) => b.type !== 'tool_use' || !consumed.has(b.id!)) : bodyBlocks;
      record = { id, role: 'assistant', content: kept.map(toContentBlock) };
      if (active.length) {
        record.calls = active.map((b) => b.id!);
        record.callContents = Object.fromEntries(
          active.map((b) => [b.id!, `${b.name} ${canonicalJson(b.input ?? {}, false)}`]),
        );
      }
      if (bodyBlocks.length) record.bodyContent = canonicalJson(bodyBlocks);
    } else if (results.length) {
      const active = results.filter((b) => !consumed.has(b.tool_use_id!));
      const extra = all.filter((b) => b.type !== 'tool_result');
      const human = !isToolContinuationExtra(extra);
      // Fingerprint structured result content (images, tool_reference, etc.) while ignoring reminders & cache_control.
      const resultSig = results
        .map(
          (b) =>
            `${b.tool_use_id!}:${b.is_error === true ? '1' : '0'}:${hash16(canonicalJson(normalizeResultForFingerprint(b.content), true))}`,
        )
        .join(',');
      const extraSig = human ? messageFingerprint(plainText(extra), extra) : '';
      const id = uniqueId('u:tr:', extraSig ? `${resultSig}\0${extraSig}` : resultSig);
      hasNewUserTurn = human;
      if (human) lastUserHash = hash16(id + plainText(extra));
      if (results.length === 1 && active.length && !human) {
        const result = active[0];
        record = {
          id,
          role: 'toolResult',
          resultFor: result.tool_use_id,
          content: resultContent(result),
          ...(result.is_error === true ? { isError: true } : {}),
        };
      } else {
        const compacted = compactResults(!human && !active.length ? results : all, consumed, receipts);
        record = {
          id,
          role: human || !active.length ? 'user' : 'toolResult',
          content: compacted.map(toContentBlock),
        };
        if (active.length) {
          record.resultContents = Object.fromEntries(
            active.map((b) => [b.tool_use_id!, visibleContent(resultContent(b))]),
          );
          record.resultErrors = Object.fromEntries(active.map((b) => [b.tool_use_id!, b.is_error === true]));
        }
      }
    } else if (isSystemReminderOnly(msg)) {
      record = { id: uniqueId('u:rem:', textBlocks(msg.content)), role: 'hostNotice', content: textBlocks(msg.content) };
    } else {
      const text = plainText(msg.content);
      const id = uniqueId(`${msg.role[0]}:txt:`, messageFingerprint(text, all) || JSON.stringify(msg.content));
      hasNewUserTurn = msg.role === 'user';
      if (hasNewUserTurn) lastUserHash = hash16(id);
      const content = all.every((b) => b.type === 'text') ? textBlocks(msg.content) : all.map(toContentBlock);
      record = { id, role: msg.role, content };
    }
    records.push(record);
    originals.set(record.id, msg);
    originalIndices.set(record.id, origIdx);
  }
  return { records, originals, originalIndices, consumed, hasNewUserTurn, lastUserHash };
}

interface EmittedEntry {
  msg: AnthropicMessage;
  origIdx?: number;
  nodeNum: number;
  recordIdx?: number;
  modified: boolean;
}

function mergeAdjacentEntries(entries: EmittedEntry[]): EmittedEntry[] {
  const merged: EmittedEntry[] = [];
  for (let i = 0; i < entries.length; ) {
    const first = entries[i];
    if (entries[i + 1]?.msg.role !== first.msg.role) {
      merged.push({ ...first, msg: { ...first.msg } });
      i++;
      continue;
    }
    const content: AnthropicContentBlock[] = [];
    while (entries[i]?.msg.role === first.msg.role) {
      for (const block of blocks(entries[i++].msg)) content.push(block);
    }
    merged.push({
      msg: { ...first.msg, content },
      origIdx: undefined,
      nodeNum: first.nodeNum,
      recordIdx: undefined,
      modified: true,
    });
  }
  return merged;
}

function renderAnthropicNodes(
  nodes: readonly Node[],
  records: readonly Message[],
  originals: ReadonlyMap<string, AnthropicMessage>,
  originalIndices: ReadonlyMap<string, number>,
  transform: (original: AnthropicMessage) => { msg: AnthropicMessage; modified: boolean },
): { entries: EmittedEntry[]; maxSummaryNum: number } {
  type Selection = { run: number; id: string; nodeNum: number };
  const index = new Map<string, number>();
  const nonNoticeIndex = new Map<string, number>();
  let nonNoticePos = 0;
  for (const record of records) {
    index.set(record.id, index.size);
    if (record.role !== 'hostNotice') nonNoticeIndex.set(record.id, nonNoticePos++);
  }
  const buckets: Selection[][] = Array.from({ length: index.size }, () => []);
  const runs: Selection[][] = [[]];
  const summaries: Node[] = [];
  let maxSummaryNum = -1;
  for (const node of nodes) {
    if (!node.messages) {
      summaries.push(node);
      maxSummaryNum = Math.max(maxSummaryNum, nodeNumber(node.id));
      runs.push([]);
      continue;
    }
    const nNum = nodeNumber(node.id);
    for (const message of node.messages) {
      const pos = index.get(message.id);
      if (pos === undefined) continue;
      const bucket = buckets[pos];
      if (bucket.at(-1)?.run !== summaries.length) bucket.push({ run: summaries.length, id: message.id, nodeNum: nNum });
    }
  }
  for (const bucket of buckets) {
    for (const sel of bucket) runs[sel.run].push(sel);
  }
  const entries: EmittedEntry[] = [];
  for (const [run, selected] of runs.entries()) {
    for (const { id, nodeNum } of selected) {
      const { msg, modified } = transform(originals.get(id)!);
      entries.push({
        msg,
        origIdx: originalIndices.get(id),
        nodeNum,
        recordIdx: nonNoticeIndex.get(id),
        modified,
      });
    }
    if (run < summaries.length) {
      entries.push({
        msg: { role: 'user', content: [{ type: 'text', text: summaryMessage(summaries[run]) }] },
        origIdx: undefined,
        nodeNum: nodeNumber(summaries[run].id),
        recordIdx: undefined,
        modified: true,
      });
    }
  }
  return { entries, maxSummaryNum };
}

function isToolContinuationExtra(extra: readonly AnthropicContentBlock[]): boolean {
  return (
    !extra.length ||
    extra.every(
      (b) =>
        isSystemReminderOnly({ role: 'user', content: [b] }) ||
        (b.type === 'text' && /^\s*<penro_receipt>[\s\S]*<\/penro_receipt>\s*$/.test(b.text ?? '')),
    )
  );
}

function isToolContinuationUser(msg: AnthropicMessage): boolean {
  if (msg.role !== 'user') return false;
  const all = blocks(msg);
  if (!all.some((b) => b.type === 'tool_result')) return false;
  return isToolContinuationExtra(all.filter((b) => b.type !== 'tool_result'));
}

function stripThinking(msg: AnthropicMessage): AnthropicMessage | undefined {
  if (msg.role !== 'assistant' || typeof msg.content === 'string') return msg;
  const kept = msg.content.filter((b) => !isThinkingBlock(b) && !isBlankText(b));
  return kept.length ? { ...msg, content: kept } : undefined;
}

// @signpost anthropic-preview-projection
// Project outgoing Anthropic requests via PenroLoop.preview() before upstream acceptance so
// rejected turns and early stream errors never mutate archive files or break retry continuity.
// Strip stale signed thinking on historical turns after prefix edits and fail closed whenever
// active-turn signed thinking or role/tool-pairing invariants cannot be preserved.
export function projectAnthropicRequest(
  body: AnthropicRequest,
  core: PenroLoop,
  opts: {
    readOnly?: boolean;
    frozen?: boolean;
    newTurn?: boolean;
    transientNotice?: string;
    translation?: AnthropicTranslation;
    receipts?: Readonly<Record<string, string>>;
    editWatermark?: number;
  } = {},
): ProjectionResult {
  const fallback = (synced: boolean, fallbackReason?: string): ProjectionResult => ({
    body,
    projected: false,
    synced,
    noticeKind: '',
    ...(fallbackReason ? { fallbackReason } : {}),
  });
  const receipts = opts.receipts ?? core.receipts;
  const { records, originals, originalIndices, consumed } = opts.translation ?? toPenroMessages(body.messages, receipts);
  if (new Set(records.map((m) => m.id)).size !== records.length) {
    return fallback(false, 'Duplicate message IDs');
  }
  const synced = !opts.readOnly;
  const nodes = opts.readOnly ? core.preview(records) : core.sync(records);
  const { entries: rendered, maxSummaryNum } = renderAnthropicNodes(
    nodes,
    records,
    originals,
    originalIndices,
    (msg) => {
      if (!consumed.size || typeof msg.content === 'string') return { msg, modified: false };
      if (msg.role === 'user') {
        const next = compactResults(msg.content, consumed, receipts);
        return next === msg.content ? { msg, modified: false } : { msg: { ...msg, content: next }, modified: true };
      }
      const kept = msg.content.filter((b) => b.type !== 'tool_use' || !consumed.has(b.id!));
      if (kept.length === msg.content.length) return { msg, modified: false };
      return { msg: { ...msg, content: kept }, modified: true };
    },
  );
  let mergedEntries = mergeAdjacentEntries(rendered);
  if (mergedEntries.find((entry) => entry.msg.role !== 'system')?.msg.role === 'assistant') {
    mergedEntries.unshift({
      msg: { role: 'user', content: [{ type: 'text', text: receiptMessage('Earlier context removed.') }] },
      origIdx: undefined,
      nodeNum: -1,
      recordIdx: undefined,
      modified: true,
    });
  }

  // Handle Anthropic preserved-thinking prefix checks:
  // - Untouched leading prefix keeps signed thinking intact for KV-cache alignment.
  // - Historical assistant turns (< activeTurnStart) after any prefix rewrite strip stale thinking/redacted_thinking.
  // - Active-turn assistant turns (>= activeTurnStart) fail closed if thinking is enabled and a rewrite invalidated their signature.
  const thinkingEnabled = isThinkingEnabled(body);
  let committedIds: Set<string> | undefined;
  let hasEditsCache: boolean | undefined;
  const hasEdits = () => (hasEditsCache ??= maxSummaryNum >= 0 || core.history().length > 0);
  let activeTurnStart = -1;
  for (let i = mergedEntries.length - 1; i >= 0; i--) {
    if (mergedEntries[i].msg.role === 'user' && !isToolContinuationUser(mergedEntries[i].msg)) {
      activeTurnStart = i;
      break;
    }
  }
  const sanitized: EmittedEntry[] = [];
  let prefixChanged = false;
  let droppedEmpty = false;
  for (let i = 0; i < mergedEntries.length; i++) {
    const entry = mergedEntries[i];
    const unchangedPosition = !prefixChanged && !entry.modified && entry.origIdx === i;
    if (!unchangedPosition) prefixChanged = true;

    if ((prefixChanged || entry.modified) && hasThinkingBlocks(entry.msg)) {
      const inActiveTurn = activeTurnStart >= 0 && i >= activeTurnStart;
      if (!inActiveTurn) {
        const cleaned = stripThinking(entry.msg);
        if (!cleaned) {
          droppedEmpty = true;
          continue;
        }
        sanitized.push({ ...entry, msg: cleaned, modified: true });
        continue;
      }
      let predatesEdit = entry.modified;
      if (!predatesEdit && hasEdits()) {
        if (maxSummaryNum >= 0 && entry.nodeNum >= 0 && entry.nodeNum < maxSummaryNum) {
          predatesEdit = true;
        } else if (opts.editWatermark !== undefined && entry.recordIdx !== undefined && entry.recordIdx < opts.editWatermark) {
          predatesEdit = true;
        } else if (opts.editWatermark === undefined && maxSummaryNum < 0 && entry.nodeNum >= 0) {
          committedIds ??= new Set(core.view().map((n) => n.id));
          predatesEdit = committedIds.has(`r${String(entry.nodeNum).padStart(6, '0')}`);
        }
      }
      if (predatesEdit) {
        if (thinkingEnabled) {
          return fallback(synced, 'Active-turn signed thinking predates prefix modification');
        }
        const cleaned = stripThinking(entry.msg);
        if (!cleaned) {
          droppedEmpty = true;
          continue;
        }
        sanitized.push({ ...entry, msg: cleaned, modified: true });
        continue;
      }
    }
    sanitized.push(entry);
  }
  if (droppedEmpty) mergedEntries = mergeAdjacentEntries(sanitized);
  else mergedEntries = sanitized;

  const merged = mergedEntries.map((entry) => entry.msg);
  let noticeKind: NoticeKind = '';
  const notice =
    opts.frozen
      ? undefined
      : opts.transientNotice !== undefined
        ? opts.transientNotice
        : synced
          ? core.buildTransientNotice(Boolean(opts.newTurn))
          : undefined;
  if (notice) {
    const block: MarkedBlock = { type: 'text', text: notice, [TRANSIENT_NOTICE]: true };
    const last = merged.at(-1);
    if (last?.role === 'user') last.content = [...blocks(last), block];
    else merged.push({ role: 'user', content: [block] });
    noticeKind = classifyNoticeKind(notice);
  }
  const messages = enforceCacheControlBudget(body.tools, body.system, merged, 4, body.cache_control);
  const validation = validateAnthropicMessages(messages);
  if (!validation.valid) return fallback(synced, validation.reason);
  return { body: { ...body, messages }, projected: true, synced, noticeKind };
}
