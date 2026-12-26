import { createHash, randomUUID } from 'node:crypto';
import { existsSync, openSync, closeSync, readFileSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { defaults, footer, loadPreferences, settings, starline } from './pi-settings.ts';
import {
  PenroLoop,
  renderMessages,
  sessionDirectory,
  type ContentBlock,
  type HostOptions,
  type Message,
  type MessageContent,
} from '../src/spi.ts';
import { summaryMessage, receiptMessage, withContextInstructions, contextInstructions } from '../src/prompts.ts';
import { formatHits } from '../src/lookup.ts';
import { PiSession } from './pi-session.ts';
import { tool, validatePenroContextArgs } from '../src/tool.ts';
import { estimateTextTokens } from '../src/measure.ts';

// Only the host-owned event boundary is dynamic. No SDK resolution at load time.
type Host = Record<string, any>;
type AgentMessage = Host;
export type PiOptions = HostOptions & {
  agentDir?: string;
  storageRoot?: string;
  reserveTokens?: number;
  onCore?: (core: PenroLoop) => void;
};
function blocks(m: AgentMessage): Host[] {
  return Array.isArray(m.content) ? m.content : [];
}
function messageKey(message: AgentMessage): string {
  const value = JSON.stringify({
    role: message.role,
    content: 'content' in message ? message.content : message,
    toolCallId: 'toolCallId' in message ? message.toolCallId : undefined,
  });
  return createHash('sha256').update(value).digest('hex');
}

export function publicMessage(message: AgentMessage, id: string): Message {
  if (!('content' in message)) {
    const content = String(message.summary ?? message.output ?? JSON.stringify(message));
    return { id, role: message.role, content };
  }
  const content: MessageContent =
    typeof message.content === 'string'
      ? message.content
      : blocks(message).map((block): ContentBlock => {
          if (block.type === 'toolCall')
            return { type: 'tool_call', name: String(block.name ?? ''), arguments: block.arguments };
          if (block.type === 'text') return { type: 'text', text: String(block.text ?? '') };
          if (block.type === 'thinking') return { type: 'thinking', text: String(block.thinking ?? '') };
          return block as ContentBlock;
        });
  return {
    id,
    role: message.role,
    content,
    calls:
      message.role === 'assistant'
        ? blocks(message)
            .filter((block) => block.type === 'toolCall')
            .map((block) => block.id)
        : [],
    bodyContent:
      message.role === 'assistant' &&
      blocks(message).some((block) => block.type !== 'toolCall' && block.type !== 'thinking')
        ? JSON.stringify(
            blocks(message).filter((block) => block.type !== 'toolCall' && block.type !== 'thinking'),
          )
        : undefined,
    callContents:
      message.role === 'assistant'
        ? Object.fromEntries(
            blocks(message)
              .filter((block) => block.type === 'toolCall')
              .map((block) => [block.id, `${block.name} ${JSON.stringify(block.arguments)}`]),
          )
        : undefined,
    ...(message.role === 'toolResult' && message.isError === true ? { isError: true } : {}),
    resultFor: message.role === 'toolResult' ? message.toolCallId : undefined,
  };
}

export function deferStaleThreshold(
  event: Host,
  receipts: Readonly<Record<string, string>> | ReadonlySet<string>,
) {
  if (event.reason !== 'threshold') return false;
  const has = (id: string) =>
    receipts instanceof Set ? receipts.has(id) : Object.hasOwn(receipts, id);
  for (const entry of [...(event.branchEntries ?? [])].reverse()) {
    if (entry.type === 'compaction') return false;
    const m = entry.message;
    if (m?.role !== 'assistant' || !m.usage || ['error', 'aborted'].includes(m.stopReason)) continue;
    return blocks(m).some((b) => b.type === 'toolCall' && has(b.id));
  }
  return false;
}
export const overheadMargin = (window: number) => Math.min(8000, Math.round(0.08 * window));
function hasRoom(messages: AgentMessage[], window: number, estimate = estimateTextTokens) {
  return (
    messages.reduce((n, m) => n + estimate(JSON.stringify(m.content ?? m)), 0) + overheadMargin(window) <
    0.85 * window
  );
}
export function phantomLengthThreshold(
  messages: AgentMessage[],
  window: number,
  estimate = estimateTextTokens,
) {
  const last = messages.findLast((m) => m.role === 'assistant');
  if (last?.stopReason !== 'length') return false;
  const text = blocks(last)
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('')
    .trim();
  const thinking = blocks(last)
    .filter((b) => b.type === 'thinking')
    .map((b) => b.thinking)
    .join('');
  return thinking.length < 1000 && text.length < 64 && hasRoom(messages, window, estimate);
}
interface SnapshotEntry {
  sourceEntry: Host;
  messages: AgentMessage[];
}
interface Snapshot {
  messages: AgentMessage[];
  entries?: SnapshotEntry[];
  scope?: { branch: string[]; boundary?: string };
  pathVerified?: boolean;
}
interface FallbackState {
  nonce?: string;
  current?: { ids: string[]; keys: string[]; open: string[] };
}
function entryMessages(entry: Host): AgentMessage[] {
  if (entry.type === 'message') return entry.message ? [entry.message] : [];
  if (entry.type === 'custom_message')
    return [
      {
        role: 'custom',
        customType: entry.customType,
        content: entry.content ?? [],
        display: entry.display,
        details: entry.details,
        timestamp: entry.timestamp ? new Date(entry.timestamp).getTime() : undefined,
      },
    ];
  if (entry.type === 'branch_summary')
    return entry.summary
      ? [
          {
            role: 'branchSummary',
            summary: entry.summary,
            fromId: entry.fromId,
            timestamp: entry.timestamp ? new Date(entry.timestamp).getTime() : undefined,
          },
        ]
      : [];
  if (entry.type === 'compaction') {
    const summary = {
      role: 'compactionSummary',
      summary: entry.summary,
      tokensBefore: entry.tokensBefore,
      timestamp: entry.timestamp ? new Date(entry.timestamp).getTime() : undefined,
    };
    return entry.systemMessage ? [entry.systemMessage, summary] : [summary];
  }
  return [];
}
function contextPath(path: Host[]): Host[] {
  let compaction: Host | undefined;
  for (const entry of path) if (entry?.type === 'compaction') compaction = entry;
  if (!compaction) return path;
  const index = path.findIndex((entry) => entry.id === compaction!.id);
  if (index < 0) return path;
  const out: Host[] = [compaction];
  let found = false;
  for (let i = 0; i < index; i++) {
    const entry = path[i];
    if (entry.id === compaction.firstKeptEntryId) found = true;
    if (found && !(entry.type === 'message' && entry.message?.role === 'system')) out.push(entry);
  }
  for (let i = index + 1; i < path.length; i++) out.push(path[i]);
  return out;
}
function projectEntries(path: Host[]): SnapshotEntry[] {
  const context = contextPath(path);
  const edits = new Map<string, Host>();
  for (const entry of context)
    if (entry.type === 'context_edit' && typeof entry.id === 'string') edits.set(entry.targetId, entry);
  return context.map((sourceEntry, index) => {
    let messages = sourceEntry.type === 'compaction' && index > 0 ? [] : entryMessages(sourceEntry);
    const edit = edits.get(sourceEntry.id);
    if (edit && messages.length) {
      const replacement = edit.replacement;
      if (replacement === null) messages = [];
      else
        messages = messages.map((message) => {
          if (!['user', 'assistant', 'toolResult', 'custom'].includes(message.role)) return message;
          const content =
            (message.role === 'assistant' || message.role === 'toolResult') &&
            typeof replacement.content === 'string'
              ? [{ type: 'text', text: replacement.content }]
              : replacement.content;
          return { ...message, content };
        });
    }
    return { sourceEntry, messages };
  });
}
function snapshot(ctx: Host): Snapshot | undefined {
  const sm = ctx.sessionManager;
  const proj = sm?.buildSessionProjection?.();
  const branch = sm?.getBranch?.();
  const branchIds = Array.isArray(branch) && branch.length > 0 && branch.every((e: Host) => typeof e?.id === 'string');
  const projEntries =
    Array.isArray(proj?.entries) &&
    proj.entries.length > 0 &&
    proj.entries.every((e: Host) => typeof e?.sourceEntry?.id === 'string')
      ? proj.entries.map((e: Host) => ({
          sourceEntry: e.sourceEntry,
          messages: Array.isArray(e.messages) ? e.messages : [],
        }))
      : undefined;
  const builtContext = sm?.buildContextEntries?.();
  let entries: SnapshotEntry[] | undefined = projEntries;
  let messages: AgentMessage[] | undefined;
  if (entries) messages = Array.isArray(proj?.messages) ? proj.messages : entries.flatMap((e) => e.messages);
  else if (
    Array.isArray(builtContext) &&
    builtContext.length > 0 &&
    builtContext.every((e: Host) => typeof e?.id === 'string')
  ) {
    entries = projectEntries(builtContext);
    messages = entries.flatMap((e) => e.messages);
  } else if (branchIds) {
    entries = projectEntries(branch);
    messages = entries.flatMap((e) => e.messages);
  } else if (Array.isArray(proj?.messages)) {
    messages = proj.messages;
  } else {
    const context = sm?.buildSessionContext?.();
    if (Array.isArray(context?.messages)) messages = context.messages;
    else if (Array.isArray(branch) && branch.every((e: Host) => e?.type === 'message' || !e?.type)) {
      messages = branch.flatMap((e: Host) => (e.type === 'message' ? [e.message] : e.type ? [] : [e]));
    } else if (Array.isArray(branch)) {
      messages = projectEntries(branch).flatMap((e) => e.messages);
    }
  }
  if (!Array.isArray(messages)) return undefined;
  if (entries) {
    const pathIds: string[] = [];
    if (branchIds) {
      for (const entry of branch) if (entry.type !== 'label') pathIds.push(entry.id);
    } else {
      for (const entry of entries) if (typeof entry.sourceEntry?.id === 'string') pathIds.push(entry.sourceEntry.id);
    }
    const ids = [...new Set(pathIds)];
    const boundary = branchIds
      ? ids.at(-1)
      : entries[0]?.sourceEntry?.type === 'compaction'
        ? entries[0].sourceEntry.id
        : ids.at(-1);
    return {
      messages,
      entries,
      scope: ids.length ? { branch: ids, boundary } : undefined,
      pathVerified: branchIds,
    };
  }
  return { messages };
}
function resultText(message: Host): string {
  if (typeof message?.content === 'string') return message.content;
  return blocks(message)
    .filter((block) => block?.type === 'text')
    .map((block) => String(block.text ?? ''))
    .join('\n');
}
function validateReceipts(core: PenroLoop, messages: AgentMessage[], toolName = 'penro_context'): Set<string> {
  const valid = new Set<string>();
  const receipts = core.receipts;
  for (const callId of Object.keys(receipts)) {
    const calls: { message: AgentMessage; call: Host }[] = [];
    const results: Host[] = [];
    for (const message of messages) {
      if (message?.role === 'assistant') {
        for (const block of blocks(message))
          if (block?.type === 'toolCall' && block.id === callId) calls.push({ message, call: block });
      }
      if (message?.role === 'toolResult' && message.toolCallId === callId) results.push(message);
    }
    if (calls.length !== 1 || results.length !== 1) continue;
    const { message: assistant, call } = calls[0];
    if (call.name !== toolName) continue;
    if (blocks(assistant).filter((block) => block?.type === 'toolCall').length !== 1) continue;
    let args: Host | undefined;
    try {
      args = typeof call.arguments === 'string' ? JSON.parse(call.arguments) : call.arguments;
    } catch {
      args = undefined;
    }
    if (!args || args.action !== 'replace') continue;
    const commit = core.receiptCommit(callId);
    if (!commit) continue;
    if (!core.receiptActive(callId)) continue;
    const result = results[0];
    if (result.isError === true) continue;
    const details =
      result.details && typeof result.details === 'object' ? (result.details as Host) : undefined;
    const resultName = result.toolName ?? details?.toolName;
    if (resultName !== undefined && resultName !== toolName) continue;
    if (details?.commit !== undefined && details.commit !== commit) continue;
    if (details?.status !== undefined && details.status !== 'replaced') continue;
    const stored = receipts[callId];
    const text = resultText(result).trim();
    if (text === '' || text !== stored.trim()) continue;
    valid.add(callId);
  }
  return valid;
}
function openToolCalls(messages: AgentMessage[]): Set<string> {
  const open = new Set<string>();
  for (const message of messages) {
    if (message.role === 'assistant') {
      for (const block of blocks(message))
        if (block?.type === 'toolCall' && block.id) open.add(String(block.id));
    } else if (message.role === 'toolResult' && message.toolCallId) {
      open.delete(String(message.toolCallId));
    }
  }
  return open;
}
function fallbackIds(body: AgentMessage[], state: FallbackState): string[] {
  const keys = body.map(messageKey);
  const previous = state.current;
  const nonce = (state.nonce ??= randomUUID().slice(0, 12));
  const snapshotHash = createHash('sha256').update(JSON.stringify(keys)).digest('hex').slice(0, 16);
  const fresh = (index: number) => `fb:${nonce}:${snapshotHash}:${index}`;
  if (
    previous &&
    previous.keys.length === keys.length &&
    previous.keys.every((key, index) => key === keys[index])
  )
    return previous.ids;
  let ids: string[] | undefined;
  if (previous && previous.keys.length > 0 && previous.keys.length < keys.length) {
    let isPrefix = true;
    for (let i = 0; i < previous.keys.length; i++) {
      if (previous.keys[i] !== keys[i]) {
        isPrefix = false;
        break;
      }
    }
    if (isPrefix) {
      const open = new Set(previous.open);
      let inTurnAppend = true;
      for (let i = previous.keys.length; i < body.length; i++) {
        const message = body[i];
        if (message.role === 'toolResult') {
          const id = String(message.toolCallId ?? '');
          if (!id || !open.has(id)) {
            inTurnAppend = false;
            break;
          }
          open.delete(id);
        } else if (message.role === 'assistant') {
          if (open.size) {
            inTurnAppend = false;
            break;
          }
          for (const block of blocks(message))
            if (block?.type === 'toolCall' && block.id) open.add(String(block.id));
        } else {
          inTurnAppend = false;
          break;
        }
      }
      if (inTurnAppend)
        ids = keys.map((_, index) => (index < previous.ids.length ? previous.ids[index] : fresh(index)));
    }
  }
  if (!ids) ids = keys.map((_, index) => fresh(index));
  state.current = { ids, keys, open: [...openToolCalls(body)] };
  return ids;
}

function previousSession(path: string) {
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(65536);
    const header = JSON.parse(buffer.toString('utf8', 0, readSync(fd, buffer)).split('\n', 1)[0]);
    return header.type === 'session' && typeof header.id === 'string' ? header.id : undefined;
  } finally {
    closeSync(fd);
  }
}
function prepareHostRecords(
  snap: Snapshot,
  core: PenroLoop,
  options: { messages?: AgentMessage[]; fallback?: FallbackState } = {},
) {
  core.setHostContext({ strict: true, scope: snap.scope });
  const override = Array.isArray(options.messages) ? options.messages : undefined;
  const prefix: AgentMessage[] = [],
    originals = new Map<string, AgentMessage>(),
    records: Message[] = [];
  let receipts = new Set<string>();
  let includePrefix = true;
  if (snap.entries) {
    const sourceMessages = override ?? snap.messages;
    let same = !override || override === snap.messages;
    let prefixBodyCount: number | undefined;
    if (override && !same) {
      let expected = snap.messages;
      if (expected[0]?.role === 'system' && override[0]?.role !== 'system') {
        const firstNonSystem = expected.findIndex((message) => message.role !== 'system');
        expected = firstNonSystem < 0 ? [] : expected.slice(firstNonSystem);
      }
      same =
        override.length === expected.length &&
        override.every((message, index) => messageKey(message) === messageKey(expected[index]));
      if (
        !same &&
        override[0]?.role !== 'system' &&
        override.length < expected.length &&
        override.every((message, index) => messageKey(message) === messageKey(expected[index]))
      )
        prefixBodyCount = override.length;
    }
    const buildSlots = (maxBody?: number) => {
      const retained = new Set<string>();
      for (const entry of snap.entries!)
        entry.messages.forEach((_, index) => retained.add(entry.sourceEntry.id + ':' + index));
      let seen = false;
      let bodyCount = 0;
      const slots: { id: string; original: AgentMessage }[] = [];
      for (const entry of snap.entries!) {
        const idBase = entry.sourceEntry.id;
        for (let index = 0; index < entry.messages.length; index++) {
          const original = entry.messages[index];
          const id = idBase + ':' + index;
          if (original.role === 'system') {
            if (!seen) prefix.push(original);
            continue;
          }
          seen = true;
          if (maxBody !== undefined && bodyCount >= maxBody) continue;
          bodyCount++;
          slots.push({ id, original });
          if (original.role === 'compactionSummary') {
            const replacement = core.resolveHostReplacement(id, {
              summary: original.summary,
              retainedIds: retained,
            });
            originals.set(id, original);
            const record = publicMessage(original, id);
            if (replacement) record.replacement = replacement;
            records.push(record);
            continue;
          }
          let message = original;
          let isReceipt = false;
          if (original.role === 'toolResult' && receipts.has(original.toolCallId)) {
            message = {
              role: 'user',
              content: receiptMessage(core.receipts[original.toolCallId]),
              timestamp: original.timestamp,
            };
            isReceipt = true;
          }
          originals.set(id, message);
          const record = publicMessage(message, id);
          if (isReceipt) record.receipt = true;
          records.push(record);
        }
      }
      return slots;
    };
    if (same || prefixBodyCount !== undefined) {
      receipts = validateReceipts(core, sourceMessages);
      buildSlots(prefixBodyCount);
      includePrefix = !override || override[0]?.role === 'system';
      return { prefix, originals, records, receipts, includePrefix };
    }
    receipts = validateReceipts(core, override!);
    const slots = buildSlots();
    const ov = override!.filter((message) => message.role !== 'system');
    const matched: (string | undefined)[] = new Array(ov.length).fill(undefined);
    const n = ov.length,
      m = slots.length;
    const keyOf = (message: AgentMessage) =>
      message.role === 'compactionSummary'
        ? 'cs:' + String(message.summary ?? '')
        : messageKey(message);
    if (n && m) {
      if (n * m <= 4_000_000) {
        const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
        for (let i = n - 1; i >= 0; i--) {
          for (let j = m - 1; j >= 0; j--) {
            dp[i][j] =
              keyOf(ov[i]) === keyOf(slots[j].original)
                ? dp[i + 1][j + 1] + 1
                : Math.max(dp[i + 1][j], dp[i][j + 1]);
          }
        }
        let i = 0,
          j = 0;
        while (i < n && j < m) {
          if (keyOf(ov[i]) === keyOf(slots[j].original)) {
            matched[i] = slots[j].id;
            i++;
            j++;
          } else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
          else j++;
        }
      } else {
        let j = 0;
        for (let i = 0; i < n && j < m; i++) {
          while (j < m && keyOf(ov[i]) !== keyOf(slots[j].original)) j++;
          if (j < m) {
            matched[i] = slots[j].id;
            j++;
          }
        }
      }
    }
    includePrefix = override![0]?.role === 'system';
    return {
      prefix,
      originals,
      records,
      receipts,
      includePrefix,
      overrideView: { messages: ov, matched },
    };
  }
  const source = override ?? snap.messages;
  let start = 0;
  while (start < source.length && source[start]?.role === 'system') prefix.push(source[start++]);
  const body = source.slice(start).filter((message) => message.role !== 'system');
  receipts = validateReceipts(core, source);
  const ids = fallbackIds(body, options.fallback ?? {});
  const retained = new Set(ids);
  for (let index = 0; index < body.length; index++) {
    const original = body[index];
    const id = ids[index];
    if (original.role === 'compactionSummary') {
      const replacement = core.resolveHostReplacement(id, {
        summary: original.summary,
        retainedIds: retained,
      });
      originals.set(id, original);
      const record = publicMessage(original, id);
      if (replacement) record.replacement = replacement;
      records.push(record);
      continue;
    }
    let message = original;
    let isReceipt = false;
    if (original.role === 'toolResult' && receipts.has(original.toolCallId)) {
      message = {
        role: 'user',
        content: receiptMessage(core.receipts[original.toolCallId]),
        timestamp: original.timestamp,
      };
      isReceipt = true;
    }
    originals.set(id, message);
    const record = publicMessage(message, id);
    if (isReceipt) record.receipt = true;
    records.push(record);
  }
  includePrefix = !override || override[0]?.role === 'system';
  return { prefix, originals, records, receipts, includePrefix };
}
function exchangeDetailed(
  snap: Snapshot,
  core: PenroLoop,
  options: { messages?: AgentMessage[]; fallback?: FallbackState } = {},
) {
  const built = prepareHostRecords(snap, core, options);
  const nodes = core.syncFromHost(built.records, { strict: true, scope: snap.scope }, built.receipts);
  let rendered: AgentMessage[];
  if ('overrideView' in built && built.overrideView) {
    const summaryByMessage = new Map<string, (typeof nodes)[number]>();
    const visibleRaw = new Set<string>();
    for (const node of nodes) {
      if (node.text !== undefined) {
        for (const source of core.sources(node.id)) summaryByMessage.set(source.id, node);
      } else {
        for (const message of node.messages ?? []) visibleRaw.add(message.id);
      }
    }
    const emitted = new Set<string>();
    rendered = [];
    built.overrideView.messages.forEach((message, index) => {
      const slotId = built.overrideView.matched[index];
      if (slotId === undefined) {
        rendered.push(message);
        return;
      }
      const summaryNode = summaryByMessage.get(slotId);
      if (summaryNode) {
        if (!emitted.has(summaryNode.id)) {
          emitted.add(summaryNode.id);
          rendered.push({ role: 'user', content: summaryMessage(summaryNode), timestamp: 0 });
        }
        return;
      }
      if (visibleRaw.has(slotId)) {
        const original = built.originals.get(slotId);
        if (original) rendered.push(original);
      }
    });
  } else {
    rendered = renderMessages(nodes, built.originals, (node) => ({
      role: 'user',
      content: summaryMessage(node),
      timestamp: 0,
    }));
  }
  return {
    messages: built.includePrefix ? [...built.prefix, ...rendered] : rendered,
    receipts: built.receipts,
  };
}
function exchange(
  snap: Snapshot,
  core: PenroLoop,
  _ctx: Host,
  options: { messages?: AgentMessage[]; fallback?: FallbackState } = {},
) {
  return exchangeDetailed(snap, core, options).messages;
}
function notifyDegraded(ctx: Host, core: PenroLoop) {
  for (const warning of core.drainWarnings()) ctx.ui?.notify?.(warning, 'warning');
}
function observe(core: PenroLoop, m: Host) {
  if (m?.role !== 'assistant' || !m.usage || ['error', 'aborted'].includes(m.stopReason)) return;
  const u = m.usage;
  const cached: number | undefined = u.cacheRead ?? u.input_tokens_details?.cached_tokens;
  const input = u.input_tokens ?? u.input + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
  if (!Number.isSafeInteger(input)) return;
  core.recordUsage({ input, cached, output: u.output ?? u.output_tokens ?? 0, cost: u.cost?.total });
  return { cached };
}
function tokens(n: number) {
  return n < 1000 ? String(n) : Number((n / 1000).toFixed(1)) + 'K';
}
const DEFAULT_PI_RESERVE_TOKENS = 16384;

function readJsonObject(path: string): Record<string, any> | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Align Penro Loop's usable window with Pi's compaction reserveTokens (including
 * per-model `compaction.modelOverrides`) so Penro Loop acts before host compaction.
 */
export function resolvePiReserveTokens(
  window: number,
  options: PiOptions,
  pi: Host,
  ctx: Host,
  agentDir: string,
  model = ctx.model,
): number {
  const defaultReserve = Math.min(DEFAULT_PI_RESERVE_TOKENS, Math.floor(window / 2));
  if (options.reserveTokens !== undefined) {
    return Math.min(Math.max(0, options.reserveTokens), Math.max(0, window - 1));
  }
  let compaction: Host | undefined;
  try {
    compaction = pi.getSettings?.()?.compaction;
  } catch {
    compaction = undefined;
  }
  if (!compaction) {
    const globalSettings = readJsonObject(join(agentDir, 'settings.json'));
    const projectSettings = ctx.cwd ? readJsonObject(join(ctx.cwd, '.pi', 'settings.json')) : undefined;
    const globalCompaction = globalSettings?.compaction;
    const projectCompaction = projectSettings?.compaction;
    if (globalCompaction || projectCompaction) {
      const mergedOverrides: Record<string, any> = {};
      for (const source of [globalCompaction?.modelOverrides, projectCompaction?.modelOverrides]) {
        if (!source || typeof source !== 'object' || Array.isArray(source)) continue;
        for (const [key, entry] of Object.entries(source)) {
          if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
            mergedOverrides[key] = { ...(mergedOverrides[key] ?? {}), ...entry };
          }
        }
      }
      compaction = {
        ...(globalCompaction && typeof globalCompaction === 'object' ? globalCompaction : {}),
        ...(projectCompaction && typeof projectCompaction === 'object' ? projectCompaction : {}),
        modelOverrides: mergedOverrides,
      };
    }
  }
  if (!compaction || compaction.enabled === false) return defaultReserve;
  const modelKey = model?.provider && model?.id ? `${model.provider}/${model.id}` : undefined;
  const override = modelKey ? finiteNonNegative(compaction.modelOverrides?.[modelKey]?.reserveTokens) : undefined;
  const ordinary = finiteNonNegative(compaction.reserveTokens);
  const configured = override ?? ordinary;
  if (configured === undefined) return defaultReserve;
  const maxReserve = Math.max(0, window - Math.min(1024, Math.floor(window / 2)));
  return Math.min(configured, maxReserve);
}

export function resolvePiAgentDir(configured?: string, envDir = process.env.PI_CODING_AGENT_DIR): string {
  if (configured?.trim()) return configured.trim();
  const raw = envDir?.trim();
  if (!raw) return join(homedir(), '.pi', 'agent');
  if (raw === '~') return homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return join(homedir(), raw.slice(2));
  return raw;
}

export function createPiExtension(options: PiOptions = {}) {
  return (pi: Host) => {
    const fallback = randomUUID();
    const agentDir = resolvePiAgentDir(options.agentDir);
    const file = join(agentDir, 'penro-loop.json');
    let prefs = defaults;
    try { prefs = loadPreferences(file); } catch { /* Never block session startup on UI settings. */ }
    let pendingCompaction:
      | {
          core: PenroLoop;
          session: string;
          preBranch: string[];
          pathVerified: boolean;
          kept: string;
          prefixIds: string[];
          retainedIds: string[];
          retainedEntries: { id: string; keys: string[] }[];
        }
      | undefined;
    const fallbackState: FallbackState = { nonce: randomUUID().slice(0, 12) };
    const seenCompactions = new Set<string>();
    let active: PenroLoop | undefined,
      identity = '',
      newTurn = false,
      lastAssistant: string | undefined;
    let panel = false;
    let noticeKind: '' | 'notice' | 'urgent' = '';
    let action = '';
    function refresh(ctx: Host, core: PenroLoop, window = ctx.model?.contextWindow ?? 128000) {
      const ui = ctx.ui;
      if (!ui?.setStatus && !(panel && ui?.setWidget)) return;
      const stats = core.status();
      const title = `Penro[${core.preset}]`;
      const input = `${tokens(stats.input ?? 0)}/${tokens(window)}`;
      const peak = stats.peakInput !== undefined ? `(peak ${tokens(stats.peakInput)})` : '';
      const cachePct = stats.cacheHitRate !== undefined ? `cache ${Math.round(stats.cacheHitRate * 100)}%` : '';
      const offload = stats.bash_ingress_offload_count
        ? `offload ${stats.bash_ingress_offload_count} (-${tokens(stats.bash_ingress_saved_tokens)})`
        : 'offload 0';
      const nativeLabel = stats.native_compaction_count > 0
        ? `⚠ native ${stats.native_compaction_count}`
        : 'native 0';
      const tau = stats.policy_tau.toFixed(1);
      const ready = stats.input === undefined && !stats.compaction_count && !stats.bash_ingress_offload_count;
      ui.setStatus?.('penro-loop', footer(prefs, {
        preset: '[' + core.preset + ']', input, peak, saved: 'saved ' + tokens(stats.savedTokens),
        cache: cachePct, compact: 'compact ' + stats.local_compaction_count,
        native: nativeLabel, offload: 'offload ' + stats.bash_ingress_offload_count,
      }, ready, noticeKind));
      if (!panel || !ui.setWidget) return;
      const nodes = core.view();
      const summaries = nodes.filter((node) => node.text !== undefined).length;
      const logical =
        stats.logicalInput !== undefined
          ? ` · logical ~${tokens(stats.logicalInput)} (saved ${tokens(stats.savedTokens)})`
          : ` · saved ${tokens(stats.savedTokens)}`;
      const peakPart = stats.peakInput !== undefined ? ` · peak ${tokens(stats.peakInput)}` : '';
      ui.setWidget('penro-loop', [
        `${title} · active ${input}${peakPart}${logical}${cachePct ? ' · ' + cachePct : ''}`,
        `compact ${stats.local_compaction_count} (append ${stats.append_count} · fold ${stats.fold_count} · del ${stats.delete_count}) · ${nativeLabel} · summaries ${summaries} · nodes ${nodes.length} · ${offload}`,
        `τ=${tau} · offload_q=${stats.offload_q} · miss=${stats.archive_miss_count} · reread=${stats.offload_reread_count} · reqs ${stats.requests}` +
          (action ? ' · ' + action : ''),
      ]);
    }
    function modelSettingsFor(ctx: Host, model = ctx.model) {
      const window = model?.contextWindow ?? 128000;
      const agentDir = resolvePiAgentDir(options.agentDir);
      const reserve = resolvePiReserveTokens(window, options, pi, ctx, agentDir, model);
      return {
        agentDir,
        settings: {
          model: model?.id ?? options.model,
          cost: model?.cost ?? options.cost,
          usableWindow: options.usableWindow ?? Math.max(1, window - reserve),
        },
      };
    }
    function coreFor(ctx: Host, start?: Host) {
      const session =
        ctx.sessionManager?.getSessionId?.() ?? ctx.sessionManager?.getHeader?.()?.id ?? fallback;
      const { agentDir, settings } = modelSettingsFor(ctx);
      const dirFor = (id: string) =>
        sessionDirectory(
          agentDir,
          id,
          options.storageRoot,
        );
      const directory = dirFor(session);
      if (!active || identity !== directory) {
        const workspace = ctx.cwd ?? process.cwd();
        if (
          start?.reason === 'fork' &&
          start.previousSessionFile &&
          !existsSync(join(directory, 'history.jsonl'))
        ) {
          const parent = previousSession(start.previousSessionFile);
          const snap = snapshot(ctx);
          if (parent && snap && existsSync(join(dirFor(parent), 'history.jsonl'))) {
            const source = new PenroLoop({
              ...settings,
              preset: options.preset,
              tokenEstimator: options.tokenEstimator,
              session: parent,
              directory: dirFor(parent),
              workspace,
              workspaceLink: false,
            });
            source.setHostContext({ strict: true, scope: snap.scope });
            const built = prepareHostRecords(snap, source);
            source.forkFromHost({
              session,
              directory,
              messages: built.records,
              host: { strict: true, scope: snap.scope },
              consumed: built.receipts,
            });
          }
        }
        active = new PiSession({ ...options, session, directory, workspace, ...settings });
        identity = directory;
        noticeKind = '';
        action = '';
        lastAssistant = undefined;
        newTurn = false;
        pendingCompaction = undefined;
        fallbackState.current = undefined;
        options.onCore?.(active);
      } else active.updateModel(settings);
      return active;
    }
    function on(name: string, fn: (e: Host, ctx: Host) => unknown) {
      try {
        pi.on(name, fn);
      } catch (error) {
        if (!['agent_settled', 'message_end', 'turn_end', 'model_select', 'session_shutdown', 'session_tree', 'session_compact_failed'].includes(name)) throw error;
      }
    }
    let unregister: (() => void) | undefined;
    const disposeStarline = () => {
      try { unregister?.(); } catch { /* Optional third-party pill cleanup must never block session lifecycle. */ }
      unregister = undefined;
    };
    on('session_start', (event, ctx) => {
      const core = coreFor(ctx, event);
      const snap = snapshot(ctx);
      if (snap) {
        exchange(snap, core, ctx, { fallback: fallbackState });
        notifyDegraded(ctx, core);
      }
      refresh(ctx, core);
      disposeStarline();
      try {
        unregister = starline(ctx)?.register?.('penro-loop', (payload: Host) => {
          try {
            const current = payload?.ctx;
            if (current) return openSettings(current, coreFor(current), payload?.pill);
          } catch { /* Optional third-party pill click handler must never crash host. */ }
        });
      } catch {
        unregister = undefined;
      }
    });
    on('model_select', (event, ctx) => {
      // A model selection can precede session_start, which owns fork initialization.
      if (active) {
        const selected = event.model ?? ctx.model;
        if (selected) active.updateModel(modelSettingsFor(ctx, selected).settings);
        refresh(ctx, active, selected?.contextWindow);
      }
    });
    on('session_shutdown', (_, ctx) => {
      disposeStarline();
      panel = false;
      ctx.ui?.setStatus?.('penro-loop', undefined);
      ctx.ui?.setWidget?.('penro-loop', undefined);
    });
    on('before_agent_start', (event, ctx) => {
      const core = coreFor(ctx);
      newTurn = true;
      const instructions =
        contextInstructions(core.archive) + (core.fidelityContract ? '\n' + core.fidelityContract : '');
      const options = event.systemPromptOptions;
      if (options && typeof options === 'object' && options.sections && typeof options.sections === 'object') {
        options.sections['penro-loop'] = instructions;
        return;
      }
      return {
        systemPrompt: withContextInstructions(event.systemPrompt, instructions),
      };
    });
    on('context', (event, ctx) => {
      const core = coreFor(ctx);
      const snap = snapshot(ctx) ?? { messages: [] };
      const messages = exchange(snap, core, ctx, {
        messages: Array.isArray(event.messages) ? event.messages : undefined,
        fallback: fallbackState,
      });
      notifyDegraded(ctx, core);
      const transient = core.buildTransientNotice(newTurn);
      newTurn = false;
      noticeKind = !transient ? '' : /\burgent\b/i.test(transient) ? 'urgent' : 'notice';
      if (transient) messages.push({ role: 'user', content: transient, timestamp: 0 });
      refresh(ctx, core);
      return { messages };
    });
    on('session_tree', (_, ctx) => {
      pendingCompaction = undefined;
      noticeKind = '';
      action = '';
      lastAssistant = undefined;
      newTurn = false;
      const core = coreFor(ctx);
      const snap = snapshot(ctx);
      if (snap) {
        exchange(snap, core, ctx, { fallback: fallbackState });
        notifyDegraded(ctx, core);
      }
      refresh(ctx, core);
    });
    on('message_end', (e, ctx) => {
      const core = coreFor(ctx);
      if (e.message?.role === 'assistant') {
        observe(core, e.message);
        lastAssistant = messageKey(e.message);
      }
      refresh(ctx, core);
    });
    on('turn_end', (e, ctx) => {
      const core = coreFor(ctx);
      if (e.message && messageKey(e.message) !== lastAssistant) observe(core, e.message);
      lastAssistant = undefined;
      noticeKind = '';
      refresh(ctx, core);
    });
    on('tool_result', (e, ctx) => {
      if (e.parentToolCallId) return;
      const parts = blocks(e),
        text = parts
          .filter((b) => b.type === 'text')
          .map((b) => b.text)
          .join('\n');
      if (!text) return;
      const core = coreFor(ctx);
      const saved = core.maybeOffloadToolOutput({
        toolName: e.toolName,
        path: e.input?.path,
        command: e.input?.command,
        isError: e.isError,
        text,
      });
      if (!saved) return;
      action = `Offloaded ${tokens(saved.savedTokens)} tokens`;
      refresh(ctx, core);
      return {
        content: [{ type: 'text', text: saved.preview }, ...parts.filter((b) => b.type !== 'text')],
      };
    });
    on('session_before_compact', (e, ctx) => {
      pendingCompaction = undefined;
      const snap = snapshot(ctx);
      if (!snap?.messages.length) return;
      const core = coreFor(ctx);
      const { messages, receipts } = exchangeDetailed(snap, core, { fallback: fallbackState });
      notifyDegraded(ctx, core);
      const window = ctx.model?.contextWindow ?? 128000;
      const kept = e.preparation?.firstKeptEntryId;
      const session = ctx.sessionManager?.getSessionId?.() ?? ctx.sessionManager?.getHeader?.()?.id ?? fallback;
      if (kept && snap.entries && snap.scope) {
        const index = snap.entries.findIndex((row) => row.sourceEntry?.id === kept);
        if (index >= 0) {
          const prefixIds: string[] = [];
          const retainedIds: string[] = [];
          snap.entries.forEach((row, rowIndex) => {
            row.messages.forEach((message, i) => {
              if (message?.role === 'system') return;
              const id = row.sourceEntry.id + ':' + i;
              if (rowIndex < index) prefixIds.push(id);
              else retainedIds.push(id);
            });
          });
          pendingCompaction = {
            core,
            session,
            preBranch: [...snap.scope.branch],
            pathVerified: snap.pathVerified === true,
            kept,
            prefixIds,
            retainedIds,
            retainedEntries: snap.entries
              .slice(index)
              .map((row) => ({
                id: row.sourceEntry.id,
                keys: row.messages
                  .filter((message) => message?.role !== 'system')
                  .map((message) => messageKey(message)),
              }))
              .filter((row) => row.keys.length > 0),
          };
        }
      }
      if (e.reason !== 'threshold') return;
      if (
        (deferStaleThreshold(e, receipts) && hasRoom(messages, window, options.tokenEstimator)) ||
        phantomLengthThreshold(messages, window, options.tokenEstimator)
      ) {
        pendingCompaction = undefined;
        return { cancel: true };
      }
    });
    on('session_compact_failed', () => {
      pendingCompaction = undefined;
    });
    on('session_compact', (event, ctx) => {
      const core = coreFor(ctx);
      const saved = event.compactionEntry;
      const pending = pendingCompaction;
      pendingCompaction = undefined;
      const snap = snapshot(ctx);
      const session = ctx.sessionManager?.getSessionId?.() ?? ctx.sessionManager?.getHeader?.()?.id ?? fallback;
      let binding:
        | {
            key: string;
            summary: string;
            prefixIds: string[];
            retainedIds: string[];
            branch: string;
            checkpointId: string;
          }
        | undefined;
      if (saved?.id && typeof saved.summary === 'string' && saved.summary) {
        if (seenCompactions.has(saved.id)) {
          if (snap) {
            exchange(snap, core, ctx, { fallback: fallbackState });
            notifyDegraded(ctx, core);
          }
          refresh(ctx, core);
          return;
        }
        seenCompactions.add(saved.id);
        if (
          pending &&
          pending.core === core &&
          pending.session === session &&
          snap?.entries &&
          snap.scope &&
          saved.firstKeptEntryId === pending.kept
        ) {
          const pre = pending.preBranch;
          const post = snap.scope.branch;
          const branchOk =
            !pending.pathVerified ||
            (post.length === pre.length + 1 &&
              pre.every((id, index) => post[index] === id) &&
              post[pre.length] === saved.id);
          const postTail = snap.entries
            .slice(1)
            .map((row) => ({
              id: row.sourceEntry?.id,
              keys: row.messages
                .filter((message) => message?.role !== 'system')
                .map((message) => messageKey(message)),
            }))
            .filter((row) => row.keys.length > 0);
          const retainedOk =
            postTail.length === pending.retainedEntries.length &&
            postTail.every(
              (row, rowIndex) =>
                row.id === pending.retainedEntries[rowIndex].id &&
                row.keys.length === pending.retainedEntries[rowIndex].keys.length &&
                row.keys.every(
                  (key, messageIndex) =>
                    key === pending.retainedEntries[rowIndex].keys[messageIndex],
                ),
            );
          const firstEntry = snap.entries[0];
          let slots = 0;
          let slotIndex = -1;
          if (firstEntry?.sourceEntry?.id === saved.id) {
            firstEntry.messages.forEach((message, index) => {
              if (message?.role === 'compactionSummary' && message.summary === saved.summary) {
                slots++;
                slotIndex = index;
              }
            });
          }
          if (branchOk && retainedOk && firstEntry?.sourceEntry?.id === saved.id && slots === 1 && slotIndex >= 0) {
            binding = {
              key: saved.id + ':' + slotIndex,
              summary: saved.summary,
              prefixIds: pending.prefixIds,
              retainedIds: pending.retainedIds,
              branch: saved.id,
              checkpointId: saved.id,
            };
          }
        }
      }
      if (binding) {
        core.nativeCompacted(binding);
      } else if (saved?.id && typeof saved.summary === 'string' && saved.summary) {
        core.nativeCompacted({
          key: saved.id + ':0',
          summary: saved.summary,
          prefixIds: [],
          checkpointId: saved.id,
        });
      } else {
        core.nativeCompacted();
      }
      if (snap) {
        exchange(snap, core, ctx, { fallback: fallbackState });
        notifyDegraded(ctx, core);
      }
      noticeKind = '';
      action = 'Native compaction';
      ctx.ui?.notify?.(
        `Penro Loop: host native compaction ran (#${core.status().native_compaction_count}); worth checking /penro status.`,
        'info',
      );
      refresh(ctx, core);
    });
    on('agent_settled', (_, ctx) => {
      const core = coreFor(ctx);
      const snap = snapshot(ctx);
      if (snap) {
        exchange(snap, core, ctx, { fallback: fallbackState });
      }
      notifyDegraded(ctx, core);
      noticeKind = '';
      refresh(ctx, core);
    });
    async function openSettings(ctx: Host, core: PenroLoop, anchor?: unknown) {
      try {
        const warning = await settings(ctx, file, core, next => {
          prefs = next;
          refresh(ctx, core);
        }, anchor);
        if (warning) ctx.ui?.notify?.(warning, 'warning');
        return warning;
      } catch {
        ctx.ui?.notify?.('Could not read or save Penro settings: ' + file, 'error');
      }
    }
    pi.registerCommand?.('penro', {
      description: 'Penro Loop status, settings, panel on|off or preset latest|paper-v1|experimental',
      handler: async (args: string, ctx: Host) => {
        const cmd = args.trim();
        const core = coreFor(ctx);
        let message = 'Usage: /penro status | /penro settings | /penro panel on|off | /penro preset latest|paper-v1|experimental';
        const value = cmd.split(/\s+/)[1];
        if (!cmd || cmd === 'status') message = 'Penro Loop ' + JSON.stringify(core.status());
        else if (cmd === 'settings') return openSettings(ctx, core);
        else if (/^(panel|widget)\s+(on|off)$/.test(cmd)) {
          panel = value === 'on';
          if (!panel) ctx.ui?.setWidget?.('penro-loop', undefined);
          refresh(ctx, core);
          message = 'Penro Loop panel ' + value;
        } else if (/^preset\s+\S+$/.test(cmd) &&
          (value === 'latest' || value === 'paper-v1' || value === 'vnext' || value === 'experimental')) {
          core.setPreset(value);
          refresh(ctx, core);
          message = 'Penro Loop preset ' + core.preset + ' active';
        }
        ctx.ui?.notify?.(message, 'info');
        return message;
      },
    });
    pi.registerTool({
      name: 'penro_context',
      label: 'Penro Loop',
      description: tool.description,
      promptSnippet: 'Find or condense complete context groups',
      parameters: tool.schema,
      executionMode: 'sequential',
      async execute(callId: string, args: Host, _signal: unknown, _update: unknown, ctx: Host) {
        const actionName = validatePenroContextArgs(args);
        const core = coreFor(ctx);
        const snap = snapshot(ctx);
        if (snap) {
          exchange(snap, core, ctx, { fallback: fallbackState });
          notifyDegraded(ctx, core);
        }
        if (actionName === 'find') {
          const self = core.view().find((n) => n.messages?.some((m) => m.calls?.includes(callId)));
          const text = `self_id: ${self?.id ?? 'unavailable'}\n${formatHits(core.find(args.queries)) || 'No matching current groups. Try a shorter case-sensitive literal from a completed group.'}`;
          return {
            content: [{ type: 'text', text }],
            details: { status: 'context_lookup', self_id: self?.id },
          };
        }
        const result = core.replace(args.changes, callId);
        notifyDegraded(ctx, core);
        noticeKind = '';
        const isCorrection = core.preset === 'experimental' && Object.hasOwn(args.changes[0], 'correction') && args.changes[0].correction;
        action = isCorrection ? 'Correction' : result.receipt.replace(/\s+/g, ' ').slice(0, 40);
        try {
          refresh(ctx, core);
        } catch {
          notifyDegraded(ctx, core);
        }
        return {
          content: [{ type: 'text', text: result.receipt }],
          details: { status: 'replaced', commit: result.commit },
        };
      },
    });
  };
}
export default createPiExtension();
