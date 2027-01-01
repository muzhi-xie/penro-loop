import { createHash, randomUUID } from 'node:crypto';
import { existsSync, openSync, closeSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { defaults, loadPreferences, settings, starline } from './pi-settings.ts';
import {
  nativeCompaction,
  noticeKind,
  offloadAction,
  refresh,
  replacementAction,
  runCommand,
  type PiDisplay,
} from './pi-ui.ts';
import { findResult, previewResult, replacementResult, toolOutput, toolText } from './pi-tools.ts';
import {
  PenroLoop,
  renderMessages,
  sessionDirectory,
  type ContentBlock,
  type HistoryPoint,
  type HostOptions,
  type Message,
  type MessageContent,
  type Replacement,
} from '../src/spi.ts';
import { receiptAt } from '../src/runtime.ts';
import { separateToolBatches } from '../src/messages.ts';
import { activeContextInstructions, summaryMessage, receiptMessage, withContextInstructions } from '../src/prompts.ts';
import { PiSession } from './pi-session.ts';
import { parsePenroContextArgs, tool } from '../src/tool.ts';
import { estimateTextTokens } from '../src/measure.ts';
import { qualifyModelId } from '../src/policy-types.ts';
import {
  applyOpenAIResponsesNotice,
  extractTailAnchor,
  sanitizeInstructionsNotice,
  usesOpenAIResponsesInstructionsNotice,
  type PendingInstructionsNotice,
} from './pi-openai-responses.ts';
export { sanitizeInstructionsNotice, usesOpenAIResponsesInstructionsNotice } from './pi-openai-responses.ts';

// Only the host-owned event boundary is dynamic. No SDK resolution at load time.
type Host = Record<string, any>;
type AgentMessage = Host;
export type PiOptions = HostOptions & {
  agentDir?: string;
  storageRoot?: string;
  reserveTokens?: number;
  /** Follow Pi model.cost.tiers. Defaults on for experimental; ignored by paper-v1. */
  useModelCostTiers?: boolean;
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

// Tool IDs can recur on a different turn. Require a matching replacement and
// its successful result; never turn an unrelated tool's output into a receipt.
function matchedReceipt(call: Host, result: Host, receipts: Readonly<Record<string, string>>, owner?: string) {
  if (call?.name !== 'penro_context' || call.arguments?.action !== 'replace' ||
      result.isError || !Object.hasOwn(receipts, call.id)) return;
  const scoped = owner && receiptAt(receipts, owner);
  if (scoped) return scoped;
  const text = blocks(result)[0]?.text;
  if (typeof text === 'string' && (result.details?.status === 'replaced' || text === receipts[call.id])) return text;
}

export function deferStaleThreshold(event: Host, receipts: Readonly<Record<string, string>>) {
  if (event.reason !== 'threshold') return false;
  const results = new Map<string, Host>();
  for (const entry of [...(event.branchEntries ?? [])].reverse()) {
    if (entry.type === 'compaction') return false;
    const m = entry.message;
    if (m?.role === 'toolResult') results.set(m.toolCallId, m);
    if (m?.role !== 'assistant') continue;
    if (!m.usage || ['error', 'aborted'].includes(m.stopReason)) return false;
    return blocks(m).some(b => b.type === 'toolCall' && results.has(b.id) &&
      !!matchedReceipt(b, results.get(b.id)!, receipts, entry.id && entry.id + ':0'));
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
function projectionEntries(ctx: Host): Host[] {
  const sm = ctx.sessionManager;
  const projEntries = sm?.buildSessionProjection?.()?.entries;
  if (Array.isArray(projEntries)) return projEntries;
  const branch = sm?.getBranch?.();
  if (!Array.isArray(branch)) return [];
  let lastComp = -1;
  for (let i = branch.length - 1; i >= 0; i--) {
    if (branch[i]?.type === 'compaction') {
      lastComp = i;
      break;
    }
  }
  const out: Host[] = [];
  const pushRow = (row: Host) => {
    if (row?.type === 'message' && row.message) {
      out.push({ sourceEntry: { id: row.id }, messages: [row.message] });
    } else if (row?.type === 'custom_message') {
      out.push({
        sourceEntry: { id: row.id },
        messages: [
          {
            role: 'custom',
            ...(row.customType !== undefined ? { customType: row.customType } : {}),
            content: row.content,
            ...(row.display !== undefined ? { display: row.display } : {}),
            ...(row.details !== undefined ? { details: row.details } : {}),
            ...(row.timestamp !== undefined ? { timestamp: row.timestamp } : {}),
          },
        ],
      });
    } else if (row?.type === 'branch_summary') {
      out.push({
        sourceEntry: { id: row.id },
        messages: [
          {
            role: 'branchSummary',
            summary: String(row.summary ?? ''),
            ...(row.fromId !== undefined ? { fromId: row.fromId } : {}),
            ...(row.timestamp !== undefined ? { timestamp: row.timestamp } : {}),
          },
        ],
      });
    }
  };
  if (lastComp >= 0) {
    const comp = branch[lastComp];
    if (typeof comp.summary === 'string') {
      out.push({ sourceEntry: { id: comp.id }, messages: [{ role: 'compactionSummary', summary: comp.summary }] });
    }
    let start = lastComp + 1;
    if (typeof comp.firstKeptEntryId === 'string') {
      const found = branch.findIndex((r: Host) => r?.id === comp.firstKeptEntryId);
      if (found >= 0) start = found;
    }
    for (let i = start; i < branch.length; i++) {
      if (i !== lastComp) pushRow(branch[i]);
    }
  } else {
    for (const row of branch) pushRow(row);
  }
  return out;
}
function projection(ctx: Host): AgentMessage[] | undefined {
  const sm = ctx.sessionManager;
  const fromProj = sm?.buildSessionProjection?.()?.messages ?? sm?.buildSessionContext?.()?.messages;
  if (Array.isArray(fromProj)) return fromProj;
  const entries = projectionEntries(ctx);
  return entries.length ? entries.flatMap((e: Host) => e.messages ?? []) : undefined;
}
// Match cloned context messages by content and occurrence, then use persisted
// entry IDs so equal messages stay distinct after host compaction or branching.
function identities(ctx: Host) {
  const ids = new Map<string, string[]>();
  for (const entry of projectionEntries(ctx)) {
    if (!entry.sourceEntry?.id) continue;
    entry.messages?.forEach((m: AgentMessage, i: number) => {
      // Pi system messages (initial prompt and mid-session model/tool deltas) carry prompt
      // state outside Penro conversation nodes; excluding them keeps entry IDs aligned.
      if (m?.role === 'system') return;
      const key = messageKey(m),
        values = ids.get(key) ?? [];
      values.push(entry.sourceEntry.id + ':' + i);
      ids.set(key, values);
    });
  }
  return ids;
}
function liveEntryMessageIds(ctx: Host): { liveIds: Set<string>; entryIds: string[] } | undefined {
  const entries = projectionEntries(ctx);
  if (!entries.length) return undefined;
  const liveIds = new Set<string>();
  const entryIds: string[] = [];
  for (const entry of entries) {
    const msgs: AgentMessage[] = Array.isArray(entry?.messages) ? entry.messages : [];
    if (!msgs.length || msgs.every((m) => m?.role === 'system')) continue;
    const id = entry?.sourceEntry?.id;
    if (typeof id !== 'string' || !id) return undefined;
    let added = false;
    msgs.forEach((m, i) => {
      if (m?.role === 'system') return;
      liveIds.add(`${id}:${i}`);
      added = true;
    });
    if (added) entryIds.push(id);
  }
  return liveIds.size ? { liveIds, entryIds } : undefined;
}
function nodeCoveredByLive(
  core: PenroLoop,
  nodeId: string,
  liveIds: ReadonlySet<string>,
  seen = new Set<string>(),
): boolean {
  if (seen.has(nodeId)) return true;
  seen.add(nodeId);
  const node = core.historicalNode(nodeId);
  if (!node) return false;
  if (node.hostKey !== undefined) return liveIds.has(node.hostKey);
  if (node.messages?.length) {
    // Allow legacy standalone empty system delta nodes persisted before system-delta exclusion,
    // while keeping strict live coverage checks for every conversational or non-empty message.
    return (
      (node.messages.length === 1 && node.messages[0].role === 'system' && node.messages[0].content === '') ||
      node.messages.every((m) => liveIds.has(m.id))
    );
  }
  // Zero-source tail corrections follow their anchor node; other summaries require all sources covered.
  return !node.sources.length || node.sources.every((srcId) => nodeCoveredByLive(core, srcId, liveIds, seen));
}
function isArchiveCompatibleWithLive(
  core: PenroLoop,
  liveIds: ReadonlySet<string>,
  checkRawNodes = false,
  point?: HistoryPoint,
): boolean {
  const nodes = point ? core.at(point) : core.view();
  for (const node of nodes) {
    if (node.hostKey !== undefined) {
      if (!liveIds.has(node.hostKey)) return false;
      continue;
    }
    if (node.text !== undefined) {
      if (!nodeCoveredByLive(core, node.id, liveIds)) return false;
      continue;
    }
    if (checkRawNodes && node.messages?.length) {
      const isLegacyEmptySystem =
        node.messages.length === 1 && node.messages[0].role === 'system' && node.messages[0].content === '';
      if (!isLegacyEmptySystem && node.messages.some((m) => !liveIds.has(m.id))) return false;
    }
  }
  return true;
}
function findSummaryKey(ctx: Host, savedId: string): string {
  const entry = projectionEntries(ctx).find((row: Host) => row?.sourceEntry?.id === savedId);
  const idx = entry?.messages?.findIndex((m: AgentMessage) => m?.role === 'compactionSummary');
  return `${savedId}:${idx !== undefined && idx >= 0 ? idx : 0}`;
}
function previousSession(path: string) {
  try {
    const fd = openSync(path, 'r');
    try {
      const buffer = Buffer.alloc(65536);
      const header = JSON.parse(buffer.toString('utf8', 0, readSync(fd, buffer)).split('\n', 1)[0]);
      return header.type === 'session' && typeof header.id === 'string' ? header.id : undefined;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}
function summarySpan(
  core: PenroLoop,
  nodeId: string,
  recordOrder: ReadonlyMap<string, number>,
): [number, number] | undefined {
  let minIdx = Infinity,
    maxIdx = -1;
  const seen = new Set<string>();
  const stack = [nodeId];
  while (stack.length) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const node = core.historicalNode(id);
    if (!node) continue;
    if (node.hostKey !== undefined) {
      const pos = recordOrder.get(node.hostKey);
      if (pos !== undefined) {
        if (pos < minIdx) minIdx = pos;
        if (pos > maxIdx) maxIdx = pos;
        // Stop at live native checkpoints so compacted pre-checkpoint history is never expanded.
        continue;
      }
    }
    if (node.messages?.length) {
      for (const m of node.messages) {
        const pos = recordOrder.get(m.id);
        if (pos !== undefined) {
          if (pos < minIdx) minIdx = pos;
          if (pos > maxIdx) maxIdx = pos;
        }
      }
      continue;
    }
    for (const src of node.sources) stack.push(src);
  }
  return maxIdx >= 0 ? [minIdx, maxIdx] : undefined;
}
function syncContext(messages: AgentMessage[], core: PenroLoop, ctx: Host, captureRender: boolean) {
  const ids = identities(ctx);
  const prefix: AgentMessage[] = [],
    originals = new Map<string, AgentMessage>(),
    counts = new Map<string, number>();
  let midSystems: { afterIndex: number; message: AgentMessage }[] | undefined;
  const receipts = core.receipts;
  const records: Message[] = [];
  const calls = new Map<string, Host>();
  let owner: string | undefined;
  for (const original of messages) {
    if (original.role === 'system') {
      if (captureRender) {
        if (!records.length) prefix.push(original);
        else (midSystems ??= []).push({ afterIndex: records.length - 1, message: original });
      }
      continue;
    }
    const key = messageKey(original),
      count = counts.get(key) ?? 0;
    counts.set(key, count + 1);
    const id = ids.get(key)?.shift() ?? key + ':' + count;
    let message = original;
    if (original.role === 'assistant') {
      owner = id;
      calls.clear();
      for (const block of blocks(original)) if (block.type === 'toolCall') calls.set(block.id, block);
    } else if (original.role === 'toolResult') {
      const call = calls.get(original.toolCallId);
      calls.delete(original.toolCallId);
      const receipt = call && matchedReceipt(call, original, receipts, owner);
      if (receipt) message = { role: 'user', content: receiptMessage(receipt), timestamp: original.timestamp };
    }
    if (captureRender) originals.set(id, message);
    const record = publicMessage(message, id);
    if (original.role === 'compactionSummary') record.replacement = core.replacementFor(id);
    records.push(record);
  }
  // Pi completes a batch before starting another assistant turn.
  separateToolBatches(records);
  const nodes = core.sync(records);
  return { nodes, prefix, midSystems, originals, records };
}
function liveSummaryLeafStatus(
  core: PenroLoop,
  nodeId: string,
  sliceMsgById: ReadonlyMap<string, AgentMessage>,
  prevCompactionKey?: string,
): { allCovered: boolean; coveredMsgs: AgentMessage[]; hasPrevCompaction: boolean } {
  let allCovered = true;
  let hasPrevCompaction = false;
  const coveredMsgs: AgentMessage[] = [];
  const seen = new Set<string>();
  const stack = [nodeId];
  while (stack.length) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const node = core.historicalNode(id);
    if (!node) {
      allCovered = false;
      continue;
    }
    if (node.hostKey !== undefined && node.hostKey === prevCompactionKey) {
      hasPrevCompaction = true;
      continue;
    }
    if (node.messages?.length) {
      for (const m of node.messages) {
        if (m.role === 'system') continue;
        if (prevCompactionKey !== undefined && m.id === prevCompactionKey) {
          hasPrevCompaction = true;
          continue;
        }
        const orig = sliceMsgById.get(m.id);
        if (orig) coveredMsgs.push(orig);
        else allCovered = false;
      }
      continue;
    }
    for (let i = node.sources.length - 1; i >= 0; i--) stack.push(node.sources[i]);
  }
  return { allCovered, coveredMsgs, hasPrevCompaction };
}
function syncMessages(messages: AgentMessage[], core: PenroLoop, ctx: Host): void {
  syncContext(messages, core, ctx, false);
}
function exchange(messages: AgentMessage[], core: PenroLoop, ctx: Host, interleaveMidSystems = true) {
  const { nodes, prefix, midSystems, originals, records } = syncContext(messages, core, ctx, true);
  if (!midSystems || !interleaveMidSystems) {
    const rendered = renderMessages(nodes, originals, (node) => ({
      role: 'user',
      content: summaryMessage(node),
      timestamp: 0,
    }));
    return midSystems ? [...prefix, ...rendered, ...midSystems.map((item) => item.message)] : [...prefix, ...rendered];
  }
  // Preserve mid-session system deltas (e.g. Pi model/tool prompt patches) in chronological
  // order without letting them enter replaceable archive nodes or lose their prompt state.
  const recordOrder = new Map<string, number>();
  records.forEach((record, index) => recordOrder.set(record.id, index));
  const spans: ([number, number] | undefined)[] = [];
  const rendered = renderMessages(
    nodes,
    originals,
    (node) => {
      spans.push(summarySpan(core, node.id, recordOrder));
      return {
        role: 'user',
        content: summaryMessage(node),
        timestamp: 0,
      };
    },
    (original, selected) => {
      let minIdx = Infinity,
        maxIdx = -1;
      for (const part of selected) {
        const pos = recordOrder.get(part.id);
        if (pos !== undefined) {
          if (pos < minIdx) minIdx = pos;
          if (pos > maxIdx) maxIdx = pos;
        }
      }
      spans.push(maxIdx >= 0 ? [minIdx, maxIdx] : undefined);
      return original;
    },
  );
  const out: AgentMessage[] = [...prefix];
  let midIdx = 0;
  for (let i = 0; i < rendered.length; i++) {
    const span = spans[i];
    if (span) {
      while (midIdx < midSystems.length && midSystems[midIdx].afterIndex < span[0]) {
        out.push(midSystems[midIdx++].message);
      }
    }
    out.push(rendered[i]);
  }
  while (midIdx < midSystems.length) out.push(midSystems[midIdx++].message);
  return out;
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
    const display: PiDisplay = {
      status: core => core.status(),
      prefs: defaults, panel: false, noticeKind: '', action: '',
    };
    try { display.prefs = loadPreferences(file); } catch { /* Never block session startup on UI settings. */ }
    let pendingPrefix:
      | { core: PenroLoop; ids: string[]; kept: string; fallback?: { ids: string[]; kept: string } }
      | undefined;
    let pendingInstructionsNotice: PendingInstructionsNotice | undefined;
    let beforeProviderRequestObserved = false;
    let active: PiSession | undefined,
      identity = '',
      activeBaseSession = '',
      newTurn = false,
      lastAssistant: string | undefined;
    function modelSettingsFor(ctx: Host, model = ctx.model) {
      const window = model?.contextWindow ?? 128000;
      const agentDir = resolvePiAgentDir(options.agentDir);
      const reserve = resolvePiReserveTokens(window, options, pi, ctx, agentDir, model);
      return {
        agentDir,
        settings: {
          model: qualifyModelId(model?.provider, model?.id) ?? options.model,
          cost: model?.cost ?? options.cost,
          usableWindow: options.usableWindow ?? Math.max(1, window - reserve),
        },
      };
    }
    function activateSession(sessionId: string, directory: string, workspace: string, settings: Host) {
      active = new PiSession({ ...options, session: sessionId, directory, workspace, ...settings }, display.prefs.learning);
      identity = directory;
      pendingInstructionsNotice = undefined;
      display.noticeKind = '';
      display.action = '';
      lastAssistant = undefined;
      newTurn = false;
      options.onCore?.(active);
      return active;
    }
    const activeBranchFile = (baseDir: string) => join(baseDir, 'active-branch.txt');
    const readSavedBranch = (baseDir: string): string | undefined => {
      try {
        const file = activeBranchFile(baseDir);
        if (!existsSync(file)) return undefined;
        const id = readFileSync(file, 'utf8').trim();
        return id && !/[\\/]/.test(id) && id !== '.' && id !== '..' ? id : undefined;
      } catch {
        return undefined;
      }
    };
    const writeSavedBranch = (baseDir: string, branchSession?: string) => {
      try {
        const file = activeBranchFile(baseDir);
        if (!branchSession) rmSync(file, { force: true });
        else if (existsSync(baseDir)) writeFileSync(file, branchSession + '\n', { mode: 0o600 });
      } catch {
        // Best-effort branch continuity marker; never block session execution.
      }
    };
    function pickCleanBranchArchive(
      baseSession: string,
      dirFor: (id: string) => string,
      live: { liveIds: Set<string>; entryIds: string[] },
      workspace: string,
      settings: Host,
      checkRawNodes = false,
    ): PiSession {
      const baseDir = dirFor(baseSession);
      if (identity !== baseDir && existsSync(join(baseDir, 'history.jsonl'))) {
        try {
          const baseCandidate = new PenroLoop({ ...options, session: baseSession, directory: baseDir, workspace, ...settings });
          if (isArchiveCompatibleWithLive(baseCandidate, live.liveIds, checkRawNodes)) {
            writeSavedBranch(baseDir, undefined);
            return activateSession(baseSession, baseDir, workspace, settings);
          }
        } catch {}
      }
      const savedBranch = readSavedBranch(baseDir);
      if (savedBranch && savedBranch !== baseSession) {
        const savedDir = dirFor(savedBranch);
        if (identity !== savedDir && existsSync(join(savedDir, 'history.jsonl'))) {
          try {
            const savedCandidate = new PenroLoop({ ...options, session: savedBranch, directory: savedDir, workspace, ...settings });
            if (isArchiveCompatibleWithLive(savedCandidate, live.liveIds, checkRawNodes)) {
              return activateSession(savedBranch, savedDir, workspace, settings);
            }
          } catch {}
        }
      }
      // Simple reset on incompatible /tree branches: open a clean branch-scoped archive so old-branch
      // summaries never leak into the new branch, and record it so reloading on this branch stays continuous.
      const tag = createHash('sha256').update(live.entryIds.join('\0')).digest('hex').slice(0, 12);
      let branchSession = `${baseSession}__b_${tag}`;
      let branchDir = dirFor(branchSession);
      if (existsSync(join(branchDir, 'history.jsonl'))) {
        try {
          const existing = new PenroLoop({ ...options, session: branchSession, directory: branchDir, workspace, ...settings });
          if (!isArchiveCompatibleWithLive(existing, live.liveIds, true)) {
            branchSession = `${baseSession}__b_${randomUUID().slice(0, 12)}`;
            branchDir = dirFor(branchSession);
          }
        } catch {
          branchSession = `${baseSession}__b_${randomUUID().slice(0, 12)}`;
          branchDir = dirFor(branchSession);
        }
      }
      const created = activateSession(branchSession, branchDir, workspace, settings);
      writeSavedBranch(baseDir, branchSession);
      return created;
    }
    function coreFor(ctx: Host, start?: Host, opts?: { fromTreeSwitch?: boolean; skipBranchCheck?: boolean }) {
      const session =
        ctx.sessionManager?.getSessionId?.() ?? ctx.sessionManager?.getHeader?.()?.id ?? fallback;
      const { agentDir, settings } = modelSettingsFor(ctx);
      const workspace = ctx.cwd ?? process.cwd();
      const dirFor = (id: string) =>
        sessionDirectory(
          agentDir,
          id,
          options.storageRoot,
        );
      const directory = dirFor(session);
      const live = opts?.skipBranchCheck ? undefined : liveEntryMessageIds(ctx);
      if (!active || activeBaseSession !== session) {
        const headerParent = ctx.sessionManager?.getHeader?.()?.parentSession;
        const forkSourceFile =
          (start?.reason === 'fork' && typeof start.previousSessionFile === 'string' && start.previousSessionFile) ||
          (typeof headerParent === 'string' && headerParent ? headerParent : undefined);
        if (forkSourceFile && !existsSync(join(directory, 'history.jsonl'))) {
          const entries = projectionEntries(ctx);
          let lastPointId: string | undefined;
          for (let i = entries.length - 1; i >= 0 && !lastPointId; i--) {
            const entry = entries[i];
            if (!entry?.sourceEntry?.id || !Array.isArray(entry.messages)) continue;
            for (let j = entry.messages.length - 1; j >= 0; j--) {
              const msg = entry.messages[j];
              // Skip system prompt deltas and trailing aborted/open assistant tool calls,
              // which cannot serve as completed history boundaries in readPoint().
              if (msg?.role === 'system') continue;
              if (msg?.role === 'assistant' && blocks(msg).some((b) => b.type === 'toolCall')) continue;
              lastPointId = `${entry.sourceEntry.id}:${j}`;
              break;
            }
          }
          const parent = lastPointId ? previousSession(forkSourceFile) : undefined;
          if (lastPointId && parent && parent !== session) {
            try {
              const parentDir = dirFor(parent);
              const savedParentBranch = readSavedBranch(parentDir);
              const candidateIds =
                savedParentBranch && savedParentBranch !== parent && savedParentBranch !== session
                  ? [savedParentBranch, parent]
                  : [parent];
              for (const candidateId of candidateIds) {
                const candidateDir = dirFor(candidateId);
                if (!existsSync(join(candidateDir, 'history.jsonl'))) continue;
                try {
                  const source = new PenroLoop({
                    preset: options.preset,
                    session: candidateId,
                    directory: candidateDir,
                    workspace,
                  });
                  // Try the message's historical entry point first so earlier forks never see
                  // later edits; if that predates a live native compaction checkpoint, fall
                  // back to slicing that exact checkpoint's commit (never a later commit).
                  const resolvedThrough = source.replacementFor(lastPointId) ?? lastPointId;
                  let checkpointCommit: string | undefined;
                  for (let i = entries.length - 1; i >= 0 && !checkpointCommit; i--) {
                    const row = entries[i];
                    if (!row?.sourceEntry?.id || !Array.isArray(row.messages)) continue;
                    const compIdx = row.messages.findIndex((m: AgentMessage) => m?.role === 'compactionSummary');
                    if (compIdx >= 0) {
                      const repId = source.replacementFor(`${row.sourceEntry.id}:${compIdx}`);
                      if (repId) {
                        try {
                          checkpointCommit = source.at({ through: repId })[0]?.commit;
                        } catch {
                          // Ignore unresolvable checkpoints and fall back to default boundary.
                        }
                      }
                    }
                  }
                  const points: HistoryPoint[] = checkpointCommit
                    ? [{ through: resolvedThrough }, { commit: checkpointCommit, through: resolvedThrough }]
                    : [{ through: resolvedThrough }];
                  let forked = false;
                  for (const point of points) {
                    try {
                      if (live && isArchiveCompatibleWithLive(source, live.liveIds, true, point)) {
                        source.fork({
                          session,
                          directory,
                          workspace,
                          point,
                        });
                        forked = true;
                        break;
                      }
                    } catch {
                      // Try next point when the first boundary predates a live compaction checkpoint.
                    }
                  }
                  if (forked) break;
                } catch {
                  // Try fallback candidate if the saved branch archive does not match this fork point.
                }
              }
            } catch {
              // If parent history is invalid or belongs to an incompatible branch, start a clean forked archive.
            }
          }
        }
        activeBaseSession = session;
        const savedBranch = live && start?.reason !== 'fork' ? readSavedBranch(directory) : undefined;
        if (savedBranch && savedBranch !== session) {
          const savedDir = dirFor(savedBranch);
          if (existsSync(join(savedDir, 'history.jsonl'))) {
            try {
              const savedCandidate = new PenroLoop({ ...options, session: savedBranch, directory: savedDir, workspace, ...settings });
              if (isArchiveCompatibleWithLive(savedCandidate, live!.liveIds, true)) {
                return activateSession(savedBranch, savedDir, workspace, settings);
              }
            } catch {}
          }
        }
        activateSession(session, directory, workspace, settings);
        if (live && !isArchiveCompatibleWithLive(active!, live.liveIds, Boolean(opts?.fromTreeSwitch))) {
          return pickCleanBranchArchive(session, dirFor, live, workspace, settings, Boolean(opts?.fromTreeSwitch));
        }
        if (savedBranch) writeSavedBranch(directory, undefined);
      } else {
        // When returning via /tree from a shorter prefix branch back to the base branch tip,
        // restore the base archive so original summaries resume cleanly.
        if (opts?.fromTreeSwitch && live && identity !== directory && existsSync(join(directory, 'history.jsonl'))) {
          try {
            const baseCandidate = new PenroLoop({ ...options, session, directory, workspace, ...settings });
            if (isArchiveCompatibleWithLive(baseCandidate, live.liveIds, true)) {
              writeSavedBranch(directory, undefined);
              return activateSession(session, directory, workspace, settings);
            }
          } catch {}
        }
        if (live && !isArchiveCompatibleWithLive(active, live.liveIds, Boolean(opts?.fromTreeSwitch))) {
          return pickCleanBranchArchive(session, dirFor, live, workspace, settings, Boolean(opts?.fromTreeSwitch));
        }
        active.updateModel(settings);
      }
      return active!;
    }
    function on(name: string, fn: (e: Host, ctx: Host) => unknown) {
      try {
        pi.on(name, fn);
      } catch (error) {
        if (
          ![
            'agent_settled',
            'before_provider_request',
            'message_end',
            'turn_end',
            'model_select',
            'session_shutdown',
            'session_tree',
          ].includes(name)
        )
          throw error;
      }
    }
    let unregister: (() => void) | undefined;
    const disposeStarline = () => {
      try { unregister?.(); } catch { /* Optional third-party pill cleanup must never block session lifecycle. */ }
      unregister = undefined;
    };
    on('session_start', (event, ctx) => {
      pendingInstructionsNotice = undefined;
      display.noticeKind = '';
      const core = coreFor(ctx, event);
      refresh(ctx, core, display);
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
      pendingInstructionsNotice = undefined;
      // A model selection can precede session_start, which owns fork initialization.
      if (active) {
        const selected = event.model ?? ctx.model;
        if (selected) active.updateModel(modelSettingsFor(ctx, selected).settings);
        refresh(ctx, active, display, selected?.contextWindow);
      }
    });
    on('session_shutdown', (_, ctx) => {
      pendingInstructionsNotice = undefined;
      disposeStarline();
      display.panel = false;
      ctx.ui?.setStatus?.('penro-loop', undefined);
      ctx.ui?.setWidget?.('penro-loop', undefined);
    });
    on('session_tree', (_, ctx) => {
      pendingInstructionsNotice = undefined;
      pendingPrefix = undefined;
      const core = coreFor(ctx, undefined, { fromTreeSwitch: true });
      const messages = projection(ctx);
      if (messages) syncMessages(messages, core, ctx);
      refresh(ctx, core, display);
    });
    on('before_agent_start', (event, ctx) => {
      pendingInstructionsNotice = undefined;
      const core = coreFor(ctx);
      newTurn = true;
      return {
        systemPrompt: withContextInstructions(
          event.systemPrompt,
          activeContextInstructions(core.archive, core.fidelityContract),
        ),
      };
    });
    on('context', (event, ctx) => {
      const core = coreFor(ctx);
      const messages = exchange(event.messages, core, ctx);
      const generated = core.buildTransientNotice(newTurn);
      newTurn = false;
      const currentRequests = core.status().requests;
      // Preserve an undelivered notice across a pre-dispatch abort/rebuilt retry on the same request.
      const retryNotice =
        !generated &&
        pendingInstructionsNotice &&
        pendingInstructionsNotice.core === core &&
        pendingInstructionsNotice.requestsAtCreate === currentRequests
          ? pendingInstructionsNotice.rawText
          : undefined;
      const transient = generated ?? retryNotice;
      pendingInstructionsNotice = undefined;
      display.noticeKind = noticeKind(transient);
      if (transient) {
        // @signpost frozen-preset-notice-channel
        // Keep the frozen baseline preset's notices in the conversation messages list so its prompt shape stays unchanged.
        // Only active non-frozen presets route prefix-bound OpenAI Responses notices through top-level instructions.
        const tailAnchor =
          beforeProviderRequestObserved &&
          core.preset !== 'paper-v1' &&
          usesOpenAIResponsesInstructionsNotice(ctx.model)
            ? extractTailAnchor(messages)
            : undefined;
        if (tailAnchor) {
          const sessionId =
            ctx.sessionManager?.getSessionId?.() ?? ctx.sessionManager?.getHeader?.()?.id ?? fallback;
          pendingInstructionsNotice = {
            core,
            rawText: transient,
            instructionsText: sanitizeInstructionsNotice(transient),
            provider: typeof ctx.model.provider === 'string' ? ctx.model.provider : '',
            modelId: String(ctx.model.id),
            api: String(ctx.model.api),
            sessionId: String(sessionId),
            requestsAtCreate: currentRequests,
            tailAnchor,
            injected: false,
          };
        } else {
          messages.push({ role: 'user', content: transient, timestamp: 0 });
        }
      }
      refresh(ctx, core, display);
      return { messages };
    });
    on('before_provider_request', (event, ctx) => {
      beforeProviderRequestObserved = true;
      const currentSessionId =
        ctx?.sessionManager?.getSessionId?.() ?? ctx?.sessionManager?.getHeader?.()?.id;
      const result = applyOpenAIResponsesNotice(
        event?.payload,
        ctx,
        pendingInstructionsNotice,
        active,
        currentSessionId !== undefined ? String(currentSessionId) : undefined,
      );
      if (!result.applied) return;
      // Keep the retry copy until request completion or lifecycle reset, while preventing duplicate injection on this attempt.
      if (pendingInstructionsNotice) pendingInstructionsNotice.injected = true;
      return result.payload;
    });
    on('message_end', (e, ctx) => {
      const core = coreFor(ctx);
      if (e.message?.role === 'assistant') {
        if (!['error', 'aborted'].includes(e.message.stopReason)) {
          pendingInstructionsNotice = undefined;
        }
        observe(core, e.message);
        lastAssistant = messageKey(e.message);
      }
      refresh(ctx, core, display);
    });
    on('turn_end', (e, ctx) => {
      if (!e.message || !['error', 'aborted'].includes(e.message.stopReason)) {
        pendingInstructionsNotice = undefined;
      }
      const core = coreFor(ctx);
      if (e.message && messageKey(e.message) !== lastAssistant) observe(core, e.message);
      lastAssistant = undefined;
      display.noticeKind = '';
      refresh(ctx, core, display);
    });
    on('tool_result', (e, ctx) => {
      // Skip nested sub-tool executions (e.g. Pi codemode) so structured results stay intact.
      if (e?.parentToolCallId !== undefined && e.parentToolCallId !== null && e.parentToolCallId !== '') return;
      const parts = blocks(e),
        text = toolText(parts);
      if (!text) return;
      const core = coreFor(ctx);
      const saved = core.maybeOffloadToolOutput(toolOutput(e, text, core.preset === 'paper-v1'));
      if (!saved) return;
      display.action = offloadAction(saved.savedTokens);
      refresh(ctx, core, display);
      return previewResult(parts, saved.preview);
    });
    on('session_before_compact', (e, ctx) => {
      pendingPrefix = undefined;
      pendingInstructionsNotice = undefined;
      const raw = projection(ctx);
      if (!raw?.length) return;
      const core = coreFor(ctx),
        messages = e.reason === 'threshold' ? exchange(raw, core, ctx, false) : (syncMessages(raw, core, ctx), undefined),
        window = ctx.model?.contextWindow ?? 128000;
      if (
        e.reason === 'threshold' &&
        messages &&
        ((deferStaleThreshold(e, core.receipts) && hasRoom(messages, window, options.tokenEstimator)) ||
          phantomLengthThreshold(messages, window, options.tokenEstimator))
      ) {
        return { cancel: true };
      }
      const kept = e.preparation?.firstKeptEntryId;
      const entries = projectionEntries(ctx);
      const index = kept ? entries.findIndex((row: Host) => row.sourceEntry?.id === kept) : -1;
      if (index > 0) {
        let effectiveIndex = index;
        const canMutatePreparation =
          Boolean(e.preparation) &&
          typeof e.preparation === 'object' &&
          !Object.isFrozen(e.preparation) &&
          !e.preparation.isSplitTurn;
        if (canMutatePreparation) {
          const view = core.view();
          const entryIndexByMsgId = new Map<string, number>();
          let lastConvIdx = -1;
          entries.forEach((row: Host, rowIdx: number) => {
            if (!row.sourceEntry?.id) return;
            row.messages?.forEach((m: AgentMessage, i: number) => {
              if (m?.role === 'system') return;
              entryIndexByMsgId.set(`${row.sourceEntry.id}:${i}`, rowIdx);
              lastConvIdx = rowIdx;
            });
          });
          // Snap the host cut boundary past any straddling Penro summary so Pi compacts whole logical summaries,
          // while ensuring at least one real conversational entry remains in the kept tail.
          const penroSummaries = view.filter((n) => n.text !== undefined && !n.hostKey);
          let snapped = true;
          while (snapped) {
            snapped = false;
            for (const s of penroSummaries) {
              const span = summarySpan(core, s.id, entryIndexByMsgId);
              if (span && span[0] < effectiveIndex && effectiveIndex <= span[1] && span[1] < lastConvIdx) {
                effectiveIndex = span[1] + 1;
                snapped = true;
              }
            }
          }
          if (effectiveIndex !== index) {
            while (
              effectiveIndex < lastConvIdx &&
              entries[effectiveIndex]?.messages?.length > 0 &&
              entries[effectiveIndex].messages.every((m: AgentMessage) => m?.role === 'system')
            ) {
              effectiveIndex++;
            }
          }
          let boundaryStart = 0;
          let prevCompactionKey: string | undefined;
          for (let i = effectiveIndex - 1; i >= 0; i--) {
            const compIdx = entries[i]?.messages?.findIndex((m: AgentMessage) => m?.role === 'compactionSummary') ?? -1;
            if (compIdx >= 0) {
              boundaryStart = i + 1;
              if (entries[i]?.sourceEntry?.id) prevCompactionKey = `${entries[i].sourceEntry.id}:${compIdx}`;
              break;
            }
          }
          const sliceEntries = entries.slice(boundaryStart, effectiveIndex);
          const sliceMsgById = new Map<string, AgentMessage>();
          const sliceMsgKeys = new Set<string>();
          for (const row of sliceEntries) {
            row.messages?.forEach((m: AgentMessage, i: number) => {
              if (m?.role === 'system') return;
              if (row.sourceEntry?.id) sliceMsgById.set(`${row.sourceEntry.id}:${i}`, m);
              sliceMsgKeys.add(messageKey(m));
            });
          }
          const origToSummarize: AgentMessage[] | undefined = Array.isArray(e.preparation.messagesToSummarize)
            ? e.preparation.messagesToSummarize
            : undefined;
          const allRepresented =
            !origToSummarize ||
            origToSummarize.every((m) => m?.role === 'system' || sliceMsgKeys.has(messageKey(m)));
          if (allRepresented) {
            const nextKeptId = entries[effectiveIndex]?.sourceEntry?.id;
            if (effectiveIndex !== index && nextKeptId) e.preparation.firstKeptEntryId = nextKeptId;
            if (origToSummarize) {
              const logical: AgentMessage[] = [];
              for (const node of view) {
                if (node.messages) {
                  for (const m of node.messages) {
                    const orig = sliceMsgById.get(m.id);
                    if (orig) logical.push(orig);
                  }
                } else if (node.text !== undefined && !node.hostKey) {
                  const status = liveSummaryLeafStatus(core, node.id, sliceMsgById, prevCompactionKey);
                  if (status.allCovered && (status.coveredMsgs.length > 0 || status.hasPrevCompaction)) {
                    logical.push({ role: 'user', content: summaryMessage(node), timestamp: 0 });
                  } else {
                    for (const orig of status.coveredMsgs) logical.push(orig);
                  }
                }
              }
              e.preparation.messagesToSummarize = logical;
            }
          } else {
            effectiveIndex = index;
          }
        }
        const idsFor = (end: number) =>
          entries
            .slice(0, end)
            .flatMap((row: Host) =>
              (row.messages ?? []).flatMap((m: AgentMessage, i: number) =>
                m?.role === 'system' ? [] : [`${row.sourceEntry.id}:${i}`],
              ),
            );
        const effectiveKept = entries[effectiveIndex]?.sourceEntry?.id ?? kept;
        pendingPrefix = {
          core,
          ids: idsFor(effectiveIndex),
          kept: effectiveKept,
          ...(effectiveKept !== kept ? { fallback: { ids: idsFor(index), kept } } : {}),
        };
      }
    });
    on('session_compact', (event, ctx) => {
      pendingInstructionsNotice = undefined;
      const core = coreFor(ctx, undefined, { skipBranchCheck: true });
      const saved = event.compactionEntry;
      const prefix = pendingPrefix;
      pendingPrefix = undefined;
      const matchedIds =
        prefix?.core === core && saved?.id && saved.summary
          ? saved.firstKeptEntryId === prefix.kept
            ? prefix.ids
            : prefix.fallback && saved.firstKeptEntryId === prefix.fallback.kept
              ? prefix.fallback.ids
              : undefined
          : undefined;
      core.nativeCompacted(
        matchedIds && saved?.id && saved.summary
          ? { key: findSummaryKey(ctx, saved.id), summary: saved.summary, prefixIds: matchedIds }
          : undefined,
      );
      const messages = projection(ctx);
      if (messages) syncMessages(messages, core, ctx);
      nativeCompaction(ctx, core, display);
      refresh(ctx, core, display);
    });
    on('agent_settled', (_, ctx) => {
      pendingInstructionsNotice = undefined;
      const messages = projection(ctx);
      const core = coreFor(ctx);
      if (messages) syncMessages(messages, core, ctx);
      display.noticeKind = '';
      refresh(ctx, core, display);
    });
    async function openSettings(ctx: Host, core: PiSession, anchor?: unknown) {
      let lastPreset = core.preset;
      try {
        const warning = await settings(ctx, file, core, next => {
          if (display.prefs.learning !== next.learning) core.setLearning(next.learning);
          if (core.preset !== lastPreset) {
            lastPreset = core.preset;
            pendingInstructionsNotice = undefined;
            display.noticeKind = '';
          }
          display.prefs = next;
          refresh(ctx, core, display);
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
        if (cmd === 'settings') return openSettings(ctx, core);
        const beforePreset = core.preset;
        const message = runCommand(cmd, ctx, core, display,
          'Usage: /penro status | /penro settings | /penro panel on|off | /penro preset latest|paper-v1|experimental',
        );
        if (core.preset !== beforePreset) {
          pendingInstructionsNotice = undefined;
          display.noticeKind = '';
          refresh(ctx, core, display);
        }
        return message;
      },
    });
    pi.registerTool({
      name: 'penro_context',
      label: 'Penro Loop',
      description: tool.description,
      parameters: tool.schema,
      executionMode: 'sequential',
      async execute(callId: string, args: Host, _signal: unknown, _update: unknown, ctx: Host) {
        const parsed = parsePenroContextArgs(args);
        const core = coreFor(ctx),
          messages = projection(ctx);
        if (messages) syncMessages(messages, core, ctx);
        if (parsed.action === 'find') return findResult(core, callId, parsed.queries as string[]);
        const changes = parsed.changes as Replacement[];
        const result = core.replace(changes, callId);
        pendingInstructionsNotice = undefined;
        display.noticeKind = '';
        display.action = replacementAction(core.preset, changes, result.receipt);
        refresh(ctx, core, display);
        return replacementResult(result);
      },
    });
  };
}
export default createPiExtension();
