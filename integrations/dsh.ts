import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  PenroLoop,
  hostInternals,
  sessionDirectory,
  type PendingPolicyCommit,
  type ContentBlock,
  type HostOptions,
  type Message,
  type MessageContent,
  type Node,
} from '../src/spi.ts';
import type { Preset } from '../src/presets.ts';
import { summaryMessage, receiptMessage } from '../src/prompts.ts';
import { formatHits } from '../src/lookup.ts';
import { tool, validatePenroContextArgs } from '../src/tool.ts';
import { textBlocks } from '../src/content.ts';

// Only the host-owned Cordis/DSH event boundary is dynamic. Zero runtime imports of DSH packages.
type Host = Record<string, any>;

export type DshOptions = HostOptions & {
  dshHome?: string;
  storageRoot?: string;
  reserveTokens?: number;
  /** Set false to disable Penro ingress offloading (e.g. when relying solely on dsh-spill-policy). */
  offload?: boolean;
  /** Prompt section order for ctx.systemPrompt.section(); defaults to 200. */
  promptOrder?: number;
  onCore?: (core: PenroLoop, sessionId: string) => void;
};

interface PendingEdit {
  startSeq: number;
  endSeq: number;
  replacement: string | null;
  insertAfter?: boolean;
  summaryNode?: Node;
  expectedMessageIds?: string[];
  expectedSeqs?: number[];
}

interface PendingSurfaceCommit {
  callId: string;
  edits: PendingEdit[];
  receipt: string;
  txId?: string;
  commit?: string;
  replaceGeneration?: number;
  contentGeneration?: number;
  originTurn?: number;
  originStep?: number;
  policyCommit?: PendingPolicyCommit;
}

interface PersistedTelemetry {
  localCompactions: number;
  nativeCompactions: number;
  appendCount: number;
  foldCount: number;
  deleteCount: number;
  savedTokens: number;
  offloadCount: number;
  offloadSavedTokens: number;
}

interface PersistedDshState {
  frozen: boolean;
  abandonedCalls?: string[];
  preset?: Preset;
  pendingCommit?: PendingSurfaceCommit;
  telemetry?: PersistedTelemetry;
  lastNativeCheckpointSeq?: number;
}

interface SessionState {
  core: PenroLoop;
  abandonedCalls: Set<string>;
  directory: string;
  frozen: boolean;
  preset?: Preset;
  newTurn: boolean;
  window: number;
  usableWindow?: number;
  model?: string;
  noticeKind: '' | 'notice' | 'urgent';
  lastAction: string;
  nodeCount: number;
  summaryCount: number;
  persistedTelemetry: PersistedTelemetry;
  seqByMessageId: Map<string, number>;
  messageIdBySeq: Map<number, string>;
  replacedBySeq: Map<number, number>;
  prunedSourceSeqs: Set<number>;
  downgradedSeqs: Set<number>;
  downgradedMessageIds: Set<string>;
  toolCallBySeq: Map<number, string>;
  resultSeqByCall: Map<string, number>;
  lastTurn?: number;
  lastStep?: number;
  pendingCommit?: PendingSurfaceCommit;
  lastNoticeSeq?: number;
  lastObservedUsageSeq: number;
  lastHydratedCheckpointSeq: number;
  legacyNativeCount: number;
  unhydratedCheckpoints: Set<number>;
  liveCountedCheckpoints: Set<number>;
  hydrated: boolean;
  hydrating?: Promise<void>;
}

class PendingResultError extends Error {}

const PLUGIN_SOURCE_KIND = 'penro-loop';
const STATE_FILE = 'dsh-state.json';

function emptyTelemetry(): PersistedTelemetry {
  return {
    localCompactions: 0,
    nativeCompactions: 0,
    appendCount: 0,
    foldCount: 0,
    deleteCount: 0,
    savedTokens: 0,
    offloadCount: 0,
    offloadSavedTokens: 0,
  };
}

function normalizePreset(value: unknown): Preset | undefined {
  if (value === 'latest' || value === 'vnext') return 'latest';
  if (value === 'paper-v1' || value === 'experimental') return value;
  return undefined;
}

function resolveDshHome(override?: string): string {
  const fromOverride = typeof override === 'string' ? override.trim() : '';
  if (fromOverride) return fromOverride;
  const fromEnv = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : '';
  if (fromEnv) return fromEnv;
  return join(homedir(), '.dsh');
}

function isSafeSessionId(sessionId: string): boolean {
  if (!sessionId || sessionId.length > 200) return false;
  if (sessionId === '.' || sessionId === '..') return false;
  if (/[\\/\0:]/.test(sessionId)) return false;
  return true;
}

function safeParseJson(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function dshBlocks(message: Host | undefined): Host[] {
  return Array.isArray(message?.content) ? message.content : [];
}

function isPenroNotice(message: Host): boolean {
  return (
    message?.source?.kind === PLUGIN_SOURCE_KIND &&
    message?.source?.form === 'notice' &&
    message?.source?.isReceipt !== true &&
    message?.source?.isDeleted !== true
  );
}

function isPenroDeleted(message: Host): boolean {
  return message?.source?.kind === PLUGIN_SOURCE_KIND && message?.source?.isDeleted === true;
}

function isUrgentNoticeText(text: string): boolean {
  return /\bContext space is low\b|\burgent\b/i.test(text);
}

const PROTECTED_HOST_SOURCE_KINDS = new Set([
  'agent-instructions',
  'runtime-context',
  'skill-catalog',
]);
const PROTECTED_HOST_FORMS = new Set(['instructions', 'catalog', 'snapshot']);

/**
 * Host-managed durable context messages (system/developer updates, AGENTS.md,
 * runtime-context, skill catalog) that must stay out of replaceable spans.
 */
function isProtectedHostContext(message: Host): boolean {
  if (!message || typeof message !== 'object') return false;
  if (message.role === 'system' || message.role === 'developer') return true;
  if (message.role !== 'user') return false;
  const kind = message?.source?.kind;
  const form = message?.source?.form;
  if (kind === PLUGIN_SOURCE_KIND || kind === 'user' || kind === 'compaction' || kind === 'compact-checkpoint') {
    return false;
  }
  return PROTECTED_HOST_SOURCE_KINDS.has(kind) || PROTECTED_HOST_FORMS.has(form);
}

function isPenroSummary(message: Host): boolean {
  return message?.source?.kind === PLUGIN_SOURCE_KIND && typeof message?.source?.replacementId === 'string';
}

function isDshCompactionCheckpoint(message: Host): boolean {
  const kind = message?.source?.kind;
  return message?.role === 'user' && (kind === 'compact-checkpoint' || kind === 'compaction');
}

function makeUserMessage(text: string, source: Host): Host {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    source: Object.freeze({ ...source }),
  });
}

function makeDeletedTombstone(): Host {
  return makeUserMessage('<penro_deleted/>', {
    kind: PLUGIN_SOURCE_KIND,
    form: 'notice',
    summary: 'Removed obsolete context span',
    isDeleted: true,
  });
}

function readPersistedState(directory: string): PersistedDshState {
  const path = join(directory, STATE_FILE);
  if (!existsSync(path)) return { frozen: false };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Host;
    const rawTelemetry = parsed?.telemetry;
    const telemetry: PersistedTelemetry | undefined =
      rawTelemetry && typeof rawTelemetry === 'object'
        ? {
            localCompactions: Number.isFinite(rawTelemetry.localCompactions) ? Math.max(0, rawTelemetry.localCompactions) : 0,
            nativeCompactions: Number.isFinite(rawTelemetry.nativeCompactions) ? Math.max(0, rawTelemetry.nativeCompactions) : 0,
            appendCount: Number.isFinite(rawTelemetry.appendCount) ? Math.max(0, rawTelemetry.appendCount) : 0,
            foldCount: Number.isFinite(rawTelemetry.foldCount) ? Math.max(0, rawTelemetry.foldCount) : 0,
            deleteCount: Number.isFinite(rawTelemetry.deleteCount) ? Math.max(0, rawTelemetry.deleteCount) : 0,
            savedTokens: Number.isFinite(rawTelemetry.savedTokens) ? Math.max(0, rawTelemetry.savedTokens) : 0,
            offloadCount: Number.isFinite(rawTelemetry.offloadCount) ? Math.max(0, rawTelemetry.offloadCount) : 0,
            offloadSavedTokens: Number.isFinite(rawTelemetry.offloadSavedTokens) ? Math.max(0, rawTelemetry.offloadSavedTokens) : 0,
          }
        : undefined;
    const pendingCommit: PendingSurfaceCommit | undefined =
      parsed?.pendingCommit &&
      typeof parsed.pendingCommit === 'object' &&
      typeof parsed.pendingCommit.callId === 'string' &&
      Array.isArray(parsed.pendingCommit.edits)
        ? parsed.pendingCommit
        : undefined;
    return {
      frozen: Boolean(parsed?.frozen),
      abandonedCalls: Array.isArray(parsed.abandonedCalls) ? parsed.abandonedCalls : undefined,
      preset: normalizePreset(parsed?.preset),
      pendingCommit,
      telemetry,
      lastNativeCheckpointSeq: Number.isSafeInteger(parsed?.lastNativeCheckpointSeq)
        ? parsed.lastNativeCheckpointSeq : undefined,
    };
  } catch {
    return { frozen: false };
  }
}

function writePersistedState(directory: string, data: PersistedDshState): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const target = join(directory, STATE_FILE);
  const tmp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify(data) + '\n', { mode: 0o600 });
  renameSync(tmp, target);
}

function buildPersistedPayload(state: SessionState): PersistedDshState {
  const live = state.core.status();
  const base = state.persistedTelemetry;
  const telemetry: PersistedTelemetry = {
    localCompactions: Math.max(0, base.localCompactions + live.local_compaction_count),
    nativeCompactions: Math.max(0, base.nativeCompactions + live.native_compaction_count),
    appendCount: Math.max(0, base.appendCount + live.append_count),
    foldCount: Math.max(0, base.foldCount + live.fold_count),
    deleteCount: Math.max(0, base.deleteCount + live.delete_count),
    savedTokens: Math.max(0, base.savedTokens + live.savedTokens),
    offloadCount: Math.max(0, base.offloadCount + live.bash_ingress_offload_count),
    offloadSavedTokens: Math.max(0, base.offloadSavedTokens + live.bash_ingress_saved_tokens),
  };
  return {
    frozen: state.frozen,
    ...(state.abandonedCalls.size ? { abandonedCalls: [...state.abandonedCalls] } : {}),
    ...(state.preset ? { preset: state.preset } : {}),
    ...(state.pendingCommit ? { pendingCommit: state.pendingCommit } : {}),
    telemetry,
    ...(state.hydrated || state.lastHydratedCheckpointSeq >= 0 || !state.legacyNativeCount
      ? { lastNativeCheckpointSeq: state.lastHydratedCheckpointSeq } : {}),
  };
}

function persistStateBestEffort(state: SessionState): void {
  try {
    writePersistedState(state.directory, buildPersistedPayload(state));
  } catch {
    // Best-effort telemetry persistence must never crash an active agent turn.
  }
}

function extractMessageFromEvent(event: Host): Host | undefined {
  if (!event || typeof event !== 'object') return undefined;
  if (event.type === 'user/message') return event.data;
  if (
    event.type === 'system/message' ||
    event.type === 'developer/message' ||
    event.type === 'assistant/message' ||
    event.type === 'tool/result'
  ) {
    return event.data?.message;
  }
  return undefined;
}

function recordEventIndex(state: SessionState, event: Host): void {
  if (event.type === 'compaction/prune' && Array.isArray(event.data?.shadowedSeqs)) {
    for (const seq of event.data.shadowedSeqs) if (Number.isSafeInteger(seq)) state.prunedSourceSeqs.add(seq);
  }
  if (event.type === 'image/offload' && Array.isArray(event.data?.targets)) {
    for (const target of event.data.targets) {
      if (!Number.isSafeInteger(target?.seq)) continue;
      state.downgradedSeqs.add(target.seq);
      const id = state.messageIdBySeq.get(target.seq);
      if (id && state.seqByMessageId.get(id) === target.seq) state.downgradedMessageIds.add(id);
    }
  }
  const msg = extractMessageFromEvent(event);
  if (event.surfaceOp?.op === 'replace' && Array.isArray(event.sourceEventSeqs) &&
      event.sourceEventSeqs.length === 1 && Number.isSafeInteger(event.sourceEventSeqs[0]) &&
      Number.isSafeInteger(event.seq)) {
    const source = event.sourceEventSeqs[0];
    state.replacedBySeq.set(source, event.seq);
    if (event.type === 'tool/result' && state.prunedSourceSeqs.has(source) &&
        state.messageIdBySeq.get(source) === String(msg?.id) &&
        state.toolCallBySeq.get(source) === String(msg?.toolCallId)) {
      state.downgradedSeqs.add(event.seq);
    }
  }
  if (msg?.id !== undefined && Number.isSafeInteger(event.seq)) {
    const id = String(msg.id);
    if (event.seq >= (state.seqByMessageId.get(id) ?? -1)) {
      state.seqByMessageId.set(id, event.seq);
      // A later semantic rewrite must not inherit a previous prune marker.
      if (state.downgradedSeqs.has(event.seq)) state.downgradedMessageIds.add(id);
      else state.downgradedMessageIds.delete(id);
    }
    state.messageIdBySeq.set(event.seq, id);
    if (msg.role === 'tool' && msg.toolCallId !== undefined) {
      const call = String(msg.toolCallId);
      state.toolCallBySeq.set(event.seq, call);
      if (event.seq > (state.resultSeqByCall.get(call) ?? -1)) state.resultSeqByCall.set(call, event.seq);
    }
  }
}

function resolveCurrentSeq(state: SessionState, seq: number, surfacePosBySeq: Map<number, number>): number | undefined {
  const id = state.messageIdBySeq.get(seq);
  const maxHops = state.replacedBySeq.size;
  for (let hops = 0; hops <= maxHops; hops++) {
    if (surfacePosBySeq.has(seq)) return seq;
    const replacement = state.replacedBySeq.get(seq);
    if (replacement === undefined || replacement <= seq || !state.downgradedSeqs.has(replacement) ||
        !id || state.messageIdBySeq.get(replacement) !== id) return undefined;
    seq = replacement;
  }
  return undefined;
}

function inheritedEventCutoff(session: Host | undefined): number {
  const n = session?.inheritedEventCount;
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

function hydrateFromEvents(state: SessionState, events: Host[], session?: Host, complete = true): void {
  const inheritedCutoff = inheritedEventCutoff(session);
  for (const event of events) {
    recordEventIndex(state, event);
    const seq = Number.isSafeInteger(event?.seq) ? (event.seq as number) : -1;
    if (event?.type === 'assistant/message' && seq >= inheritedCutoff && seq > state.lastObservedUsageSeq) {
      if (observeUsage(state.core, event.data?.usage)) {
        state.lastObservedUsageSeq = seq;
      }
    }
    if (event.type === 'user/message' && isDshCompactionCheckpoint(event.data) && seq >= inheritedCutoff) {
      state.unhydratedCheckpoints.add(seq);
    }
  }
  if (complete) {
    for (const seq of [...state.unhydratedCheckpoints].sort((a, b) => a - b)) {
      if (seq <= state.lastHydratedCheckpointSeq) continue;
      if (state.liveCountedCheckpoints.has(seq)) {
        state.lastHydratedCheckpointSeq = seq;
        continue;
      }
      if (state.legacyNativeCount > 0) state.legacyNativeCount--;
      // Historical checkpoints contribute telemetry without resetting the live
      // policy baseline reconstructed from assistant usage during hydration.
      else state.persistedTelemetry.nativeCompactions++;
      state.lastHydratedCheckpointSeq = seq;
    }
    state.unhydratedCheckpoints.clear();
    state.liveCountedCheckpoints.clear();
    state.hydrated = true;
    persistStateBestEffort(state);
  }
}

function hydrateSyncFromSession(state: SessionState, session: Host): void {
  if (state.hydrated) return;
  if (typeof session?.snapshotEvents === 'function') {
    const events = session.snapshotEvents();
    if (Array.isArray(events)) {
      hydrateFromEvents(state, events, session, true);
      return;
    }
  }
  if (typeof session?.eventAt === 'function' && Array.isArray(session?.surface?.nodes)) {
    const events: Host[] = [];
    for (const seq of session.surface.nodes) {
      const event = session.eventAt(seq);
      if (event) events.push(event);
    }
    // Surface-only fallback cannot see compacted-away assistant events; leave hydrated=false if readEvents exists.
    hydrateFromEvents(state, events, session, typeof session?.readEvents !== 'function');
  }
}

async function ensureHydrated(state: SessionState, session: Host): Promise<void> {
  if (state.hydrated) return;
  if (typeof session?.readEvents === 'function') {
    if (!state.hydrating) {
      state.hydrating = Promise.resolve(session.readEvents())
        .then((events: Host[]) => {
          hydrateFromEvents(state, Array.isArray(events) ? events : [], session, true);
        })
        .catch((err) => {
          state.hydrating = undefined;
          throw err;
        });
    }
    await state.hydrating;
    return;
  }
  hydrateSyncFromSession(state, session);
}

/** Translate one DSH surface message into the canonical Penro Loop SPI Message. */
export function publicMessage(message: Host, core: PenroLoop): Message {
  const id = String(message.id);
  const blocks = dshBlocks(message);
  const content: MessageContent =
    typeof message.content === 'string'
      ? message.content
      : blocks.map((block): ContentBlock => {
          if (block.type === 'tool-call') {
            return {
              type: 'tool_call',
              name: String(block.name ?? ''),
              arguments: safeParseJson(block.arguments),
            };
          }
          if (block.type === 'reasoning') return { type: 'thinking', text: String(block.text ?? '') };
          if (block.type === 'text') return { type: 'text', text: String(block.text ?? '') };
          return block as ContentBlock;
        });

  const isAssistant = message.role === 'assistant';
  const calls = isAssistant
    ? blocks.filter((b) => b.type === 'tool-call').map((b) => String(b.id))
    : [];
  const callContents = isAssistant && calls.length
    ? Object.fromEntries(
        blocks
          .filter((b) => b.type === 'tool-call')
          .map((b) => [
            String(b.id),
            `${b.name} ${typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.arguments ?? {})}`,
          ]),
      )
    : undefined;
  const bodyContent =
    isAssistant && calls.length && blocks.some((b) => b.type !== 'tool-call' && b.type !== 'reasoning')
      ? JSON.stringify(blocks.filter((b) => b.type !== 'tool-call' && b.type !== 'reasoning'))
      : undefined;

  let replacement: string | undefined;
  if (isPenroSummary(message)) {
    const candidate = String(message.source.replacementId);
    // Guard forked/inherited summaries whose parent archive does not belong to this session.
    if (core.historicalNode(candidate)) {
      replacement = candidate;
    }
  } else if (isDshCompactionCheckpoint(message)) {
    const key = message.source?.compactionId !== undefined ? String(message.source.compactionId) : id;
    const candidate = core.replacementFor(key);
    if (candidate && core.historicalNode(candidate)) {
      replacement = candidate;
    }
  }

  // Only genuine human prompts (or unlabelled user messages) keep role='user' so host reminders
  // and unmapped compaction checkpoints can never steal latest-user protection from the actual human request.
  const sourceKind = message?.source?.kind;
  const isHostInjectedUserNotice =
    message.role === 'user' &&
    !replacement &&
    !isPenroSummary(message) &&
    typeof sourceKind === 'string' &&
    sourceKind !== 'user';
  const role =
    message.role === 'tool'
      ? 'toolResult'
      : isHostInjectedUserNotice
        ? 'hostNotice'
        : String(message.role);

  return {
    id,
    role,
    content,
    calls,
    ...(blocks.some((b) => b.type === 'image' && b.offloaded === true) ? { representationDowngrade: true } : {}),
    ...(bodyContent !== undefined ? { bodyContent } : {}),
    ...(callContents !== undefined ? { callContents } : {}),
    ...(replacement !== undefined ? { replacement } : {}),
    ...(message.role === 'tool' && message.isError === true ? { isError: true } : {}),
    ...(message.role === 'tool' ? { resultFor: String(message.toolCallId) } : {}),
  };
}

/**
 * Report DSH TokenUsage to PenroLoop.
 * In DSH v0.3, `inputTokens`, `cacheReadTokens`, and `cacheWriteTokens` are disjoint;
 * PenroLoop expects total `input` including cached tokens. Missing `cacheReadTokens`
 * normalizes to 0 to match DSH's own cumulative cache-hit denominator.
 */
export function observeUsage(core: PenroLoop, usage: Host | undefined): boolean {
  if (!usage || typeof usage !== 'object') return false;
  const uncached = usage.inputTokens;
  const output = usage.outputTokens;
  if (!Number.isSafeInteger(uncached) || uncached < 0 || !Number.isSafeInteger(output) || output < 0) return false;
  const cacheRead = Number.isSafeInteger(usage.cacheReadTokens) && usage.cacheReadTokens >= 0 ? usage.cacheReadTokens : 0;
  const cacheWrite = Number.isSafeInteger(usage.cacheWriteTokens) && usage.cacheWriteTokens >= 0 ? usage.cacheWriteTokens : 0;
  const input = uncached + cacheRead + cacheWrite;
  core.recordUsage({ input, output, cached: cacheRead });
  return true;
}

function safeRead<T>(fn: (() => T) | undefined): T | undefined {
  if (typeof fn !== 'function') return undefined;
  try {
    return fn();
  } catch {
    return undefined;
  }
}

function modelSettingsFor(session: Host, agent: Host | undefined, options: DshOptions, selectedModel?: string) {
  const reqCtx = safeRead(() => session?.requestContext?.());
  const header = safeRead(() => session?.requestHeader?.());
  const model = selectedModel ?? reqCtx?.model ?? header?.config?.model ?? agent?.options?.model ?? options.model;
  const rawWindow = Number.isSafeInteger(reqCtx?.contextWindow) && reqCtx.contextWindow > 0 ? (reqCtx.contextWindow as number) : undefined;
  const requestedReserve =
    Number.isSafeInteger(options.reserveTokens) && options.reserveTokens! >= 0
      ? options.reserveTokens!
      : rawWindow
        ? Math.min(16000, Math.floor(rawWindow / 2))
        : 16000;
  const reserve = rawWindow ? Math.min(requestedReserve, Math.max(0, rawWindow - 1)) : requestedReserve;
  let usableWindow: number | undefined;
  if (Number.isSafeInteger(options.usableWindow) && options.usableWindow! > 0) {
    usableWindow = rawWindow ? Math.min(options.usableWindow!, rawWindow) : options.usableWindow!;
  } else if (rawWindow) {
    usableWindow = Math.max(1, rawWindow - reserve);
  }
  const window = rawWindow ?? (usableWindow ? usableWindow + reserve : 128000);
  return { model, cost: options.cost, usableWindow, window };
}

function updateNodeCounts(state: SessionState, nodes: readonly Node[]): void {
  state.nodeCount = nodes.length;
  let summaries = 0;
  for (const n of nodes) {
    if (n.text !== undefined) summaries += 1;
  }
  state.summaryCount = summaries;
}

function syncSessionMessages(session: Host, state: SessionState): Node[] {
  hydrateSyncFromSession(state, session);
  const derived: Host[] = typeof session?.deriveMessages === 'function' ? session.deriveMessages() : [];
  // A stranded call must not open a tool block around all subsequent turns.
  // Include it again if its matching result eventually becomes visible.
  const abandoned = new Set(state.abandonedCalls);
  if (abandoned.size) {
    for (const msg of derived) if (msg.role === 'tool') abandoned.delete(String(msg.toolCallId));
  }
  const records: Message[] = [];
  for (const msg of derived) {
    if (isPenroNotice(msg) || isPenroDeleted(msg) || isProtectedHostContext(msg)) continue;
    const record = publicMessage(msg, state.core);
    if (record.calls?.length === 1 && abandoned.has(record.calls[0])) continue;
    const seq = state.seqByMessageId.get(record.id);
    if ((seq !== undefined && state.downgradedSeqs.has(seq)) || state.downgradedMessageIds.has(record.id))
      record.representationDowngrade = true;
    records.push(record);
  }
  const nodes = state.core.sync(records);
  updateNodeCounts(state, nodes);
  return nodes;
}

interface SurfaceIndex {
  order: number[];
  posBySeq: Map<number, number>;
  msgs: Host[];
  msgBySeq: Map<number, Host>;
  summarySeqByReplacement: Map<string, number>;
}

function buildSurfaceIndex(session: Host, state: SessionState): SurfaceIndex {
  const order: number[] = Array.isArray(session?.surface?.nodes) ? [...session.surface.nodes] : [];
  const posBySeq = new Map<number, number>();
  const msgBySeq = new Map<number, Host>();
  for (let i = 0; i < order.length; i++) posBySeq.set(order[i], i);
  // The live surface is authoritative even when a host rewrite was missed during attach.
  if (typeof session.eventAt === 'function') {
    for (const seq of order) {
      const event = session.eventAt(seq);
      if (event) {
        recordEventIndex(state, event);
        const msg = extractMessageFromEvent(event);
        if (msg) msgBySeq.set(seq, msg);
      }
    }
  }

  const msgs: Host[] = typeof session?.deriveMessages === 'function' ? session.deriveMessages() : [];
  const summarySeqByReplacement = new Map<string, number>();
  for (const msg of msgs) {
    const seq = state.seqByMessageId.get(String(msg.id));
    if (seq === undefined || !posBySeq.has(seq)) continue;
    msgBySeq.set(seq!, msg);
    if (isPenroSummary(msg)) {
      summarySeqByReplacement.set(String(msg.source.replacementId), seq!);
    } else if (isDshCompactionCheckpoint(msg)) {
      const key = msg.source?.compactionId !== undefined ? String(msg.source.compactionId) : String(msg.id);
      const repl = state.core.replacementFor(key);
      if (repl) summarySeqByReplacement.set(repl, seq!);
    }
  }
  return { order, posBySeq, msgs, msgBySeq, summarySeqByReplacement };
}

function nodeSurfacePositions(node: Node, state: SessionState, index: SurfaceIndex): number[] {
  if (node.text !== undefined) {
    const seq = index.summarySeqByReplacement.get(node.id);
    if (seq === undefined) return [];
    const pos = index.posBySeq.get(seq);
    return pos === undefined ? [] : [pos];
  }
  if (node.messages?.length) {
    const positions: number[] = [];
    for (const m of node.messages) {
      const seq = state.seqByMessageId.get(m.id);
      if (!Number.isSafeInteger(seq)) return [];
      const pos = index.posBySeq.get(seq!);
      if (pos === undefined) return [];
      positions.push(pos);
    }
    return positions;
  }
  const directSeq =
    state.seqByMessageId.get(node.id) ?? (node.hostKey ? state.seqByMessageId.get(node.hostKey) : undefined);
  if (directSeq === undefined) return [];
  const pos = index.posBySeq.get(directSeq);
  return pos === undefined ? [] : [pos];
}

function validateToolClosure(
  index: SurfaceIndex,
  minPos: number,
  maxPos: number,
  activeCallId?: string,
): void {
  const callsInside = new Set<string>();
  const resultsInside = new Set<string>();
  for (let p = minPos; p <= maxPos; p++) {
    const msg = index.msgBySeq.get(index.order[p]);
    if (!msg) continue;
    if (msg.role === 'assistant') {
      for (const b of dshBlocks(msg)) {
        if (b.type === 'tool-call' && b.id !== undefined) callsInside.add(String(b.id));
      }
    } else if (msg.role === 'tool' && msg.toolCallId !== undefined) {
      resultsInside.add(String(msg.toolCallId));
    }
  }
  // Ensure no tool/result inside the span loses its owning assistant call outside, and no call inside strands a result outside.
  for (const callId of resultsInside) {
    if (!callsInside.has(callId)) {
      throw Error(`Cannot replace partial tool pair: result ${callId} has its call outside the selected span.`);
    }
  }
  for (const callId of callsInside) {
    if (callId !== activeCallId && !resultsInside.has(callId)) {
      throw Error(`Cannot replace partial tool pair: call ${callId} has no result inside the selected span.`);
    }
  }
  for (let p = 0; p < index.order.length; p++) {
    if (p >= minPos && p <= maxPos) continue;
    const msg = index.msgBySeq.get(index.order[p]);
    if (msg?.role === 'tool' && msg.toolCallId !== undefined) {
      const cid = String(msg.toolCallId);
      if (callsInside.has(cid) && cid !== activeCallId) {
        throw Error(`Cannot replace partial tool pair: call ${cid} has a surviving result outside the selected span.`);
      }
    }
  }
}

interface SurfaceSpan {
  start: number;
  end: number;
  self: boolean;
  summary: boolean;
  summaryNode?: Node;
}

type SurfacePart = { seqs: number[]; kind: 'summary' | 'delete' | 'receipt'; summaryNode?: Node };

function supportsAtomicBatchAppend(session: Host): boolean {
  const surface = session.surface ?? {};
  return typeof session.append === 'function' && (session.supportsBatchAppend === true ||
    (session.supportsBatchAppend !== false && 'replaceGeneration' in surface && 'contentGeneration' in surface));
}

function requireAtomicAppend(session: Host, count: number): void {
  if (count > 1 && !supportsAtomicBatchAppend(session)) {
    throw Error('Replacement not applied: this DSH host does not support atomic multi-operation surface commits. Use a batch-capable host.');
  }
}

// Preflight and publication must agree on protected anchors, notices and receipts.
function planSurfaceOperations(index: SurfaceIndex, spans: SurfaceSpan[], receipt: boolean): SurfacePart[] {
  const parts: SurfacePart[] = [];
  const claimed = new Set<number>();
  for (const span of spans) {
    if (span.start < 0) continue;
    for (let i = span.start; i <= span.end; i++) claimed.add(index.order[i]);
  }
  for (const span of spans) {
    if (span.start < 0) {
      parts.push({ seqs: [], kind: 'summary', summaryNode: span.summaryNode });
      continue;
    }
    let start = span.start;
    if (span.self) {
      while (start > 0) {
        const seq = index.order[start - 1];
        const msg = index.msgBySeq.get(seq);
        if (claimed.has(seq) || !msg || (!isPenroNotice(msg) && !isPenroDeleted(msg))) break;
        start--;
      }
    }
    let segment: number[] = [];
    for (let i = start; i <= span.end; i++) {
      const seq = index.order[i];
      const msg = index.msgBySeq.get(seq);
      if (!msg || !isProtectedHostContext(msg)) {
        segment.push(seq);
        continue;
      }
      // Preserve a tiny prompt ahead of bootstrap anchors to keep their KV prefix warm.
      const prompt = segment.length === 1 ? index.msgBySeq.get(segment[0]) : undefined;
      if (segment.length && !(prompt?.role === 'user' && (!prompt.source?.kind || prompt.source.kind === 'user') &&
          textBlocks(prompt.content).length <= 2000)) parts.push({ seqs: segment, kind: 'delete' });
      segment = [];
    }
    if (!segment.length) continue;
    if (span.summary) {
      parts.push({ seqs: segment, kind: 'summary', summaryNode: span.summaryNode });
    } else if (span.self && receipt) {
      // A contiguous deletion and the consuming call can share one receipt replacement.
      const previous = parts.at(-1);
      if (parts.length === 1 && previous?.kind === 'delete' &&
          index.posBySeq.get(previous.seqs.at(-1)!) === start - 1) {
        parts.pop();
        segment = previous.seqs.concat(segment);
      }
      parts.push({ seqs: segment, kind: 'receipt' });
      receipt = false;
    } else parts.push({ seqs: segment, kind: 'delete' });
  }
  if (receipt) parts.push({ seqs: [], kind: 'receipt' });
  return parts;
}

function spanMessageSeqs(index: SurfaceIndex, start: number, end: number): number[] {
  return index.order.slice(start, end + 1).filter((seq) => {
    const msg = index.msgBySeq.get(seq);
    return msg && !isProtectedHostContext(msg);
  });
}

function preflightRequestedChanges(
  changes: unknown,
  beforeNodes: readonly Node[],
  session: Host,
  state: SessionState,
  activeCallId: string,
): Omit<PendingEdit, 'replacement'>[] {
  if (!Array.isArray(changes) || !changes.length) return [];
  const ids = beforeNodes.map((n) => n.id);
  const index = buildSurfaceIndex(session, state);
  const spans: SurfaceSpan[] = [];
  function mapSpan(nodes: readonly Node[], self: boolean, summary: boolean) {
    let start = Infinity;
    let end = -1;
    for (const node of nodes) {
      const positions = nodeSurfacePositions(node, state, index);
      if (!positions.length) throw Error(`Missing DSH sequence mapping for Penro node ${node.id}.`);
      for (const pos of positions) {
        start = Math.min(start, pos);
        end = Math.max(end, pos);
      }
    }
    validateToolClosure(index, start, end, activeCallId);
    spans.push({ start, end, self, summary });
  }

  // Hosted corrections only replace the executing call. Ordinary changes also
  // consume that call in a final deletion, with its result arriving after execute.
  const correction = state.core.preset === 'experimental' && changes[0]?.correction === true;
  if (!correction) {
    for (const change of changes) {
      const start = ids.indexOf(change?.start_id);
      const end = ids.indexOf(change?.end_id ?? change?.start_id);
      if (start < 0 || end < start) return []; // Core reports the canonical range error.
      mapSpan(beforeNodes.slice(start, end + 1), false, change.text !== null);
    }
  }
  const tail = beforeNodes.at(-1);
  if (!tail?.messages?.[0]?.calls?.includes(activeCallId)) return []; // Core rejects a missing self call.
  mapSpan([tail], true, correction);
  requireAtomicAppend(session, planSurfaceOperations(index, spans, true).length);
  return spans.map(({ start, end, self }) => {
    const expectedSeqs = spanMessageSeqs(index, start, end);
    return {
      startSeq: index.order[start],
      endSeq: self ? -1 : index.order[end],
      expectedSeqs,
      expectedMessageIds: expectedSeqs.map((seq) => String(index.msgBySeq.get(seq)!.id)),
    };
  });
}

type SurfaceOp = [type: string, data: Host, opts: Host];

function appendSurfaceBatch(session: Host, state: SessionState, ops: SurfaceOp[]): void {
  if (!ops.length) return;
  requireAtomicAppend(session, ops.length);
  const events: Host[] = ops.length === 1 ? [session.append(...ops[0])] : session.append(ops);
  for (const event of events) recordEventIndex(state, event);
}

function confirmPendingCommit(state: SessionState, pending: PendingSurfaceCommit): void {
  if (!pending.policyCommit) return;
  hostInternals.get(state.core)?.confirmReplace(pending.policyCommit);
  pending.policyCommit = undefined;
}

function clearPending(state: SessionState): void {
  state.pendingCommit = undefined;
  state.lastNoticeSeq = undefined;
  persistStateBestEffort(state);
}

function reconcileStaleCommit(session: Host, state: SessionState, sync = true): false {
  const pending = state.pendingCommit;
  if (pending) hostInternals.get(state.core)?.discardPending(pending.callId, pending.commit);
  state.noticeKind = '';
  state.lastAction = 'Reconciled stale surface commit';
  clearPending(state);
  if (sync) syncSessionMessages(session, state);
  return false;
}

function callsTool(message: Host, callId: string): boolean {
  return message.role === 'assistant' && dshBlocks(message).some((b) =>
    b.type === 'tool-call' && String(b.id) === callId);
}

function pendingApplied(pending: PendingSurfaceCommit, index: SurfaceIndex): boolean {
  const receipt = index.msgs.some((msg) => msg.source?.kind === PLUGIN_SOURCE_KIND &&
    msg.source?.isReceipt === true && (pending.txId
      ? msg.source.txId === pending.txId
      : msg.source.callId === pending.callId || textBlocks(msg.content) === receiptMessage(pending.receipt)));
  if (receipt && pending.txId) return true;
  // Legacy receipts lack transaction IDs; require the consuming call to be gone
  // and every required summary to be present before accepting a replay.
  const summaries = pending.edits.flatMap((edit) => edit.replacement ? [edit.replacement] : []);
  return !index.msgs.some((msg) => callsTool(msg, pending.callId) ||
    (msg.role === 'tool' && String(msg.toolCallId) === pending.callId)) &&
    summaries.every((id) => index.summarySeqByReplacement.has(id)) &&
    (receipt || summaries.length > 0);
}

type FlushPosition = { turn?: number; step?: number; hasUserPrompt?: boolean; incomingCallId?: string };

function isAbandonedCall(state: SessionState, pending: PendingSurfaceCommit, index: SurfaceIndex, position: FlushPosition) {
  const call = index.msgs.findLast((msg) => callsTool(msg, pending.callId));
  const callSeq = call ? state.seqByMessageId.get(String(call.id)) : undefined;
  const callPos = callSeq === undefined ? undefined : index.posBySeq.get(callSeq);
  if (callSeq === undefined || callPos === undefined ||
      (state.resultSeqByCall.get(pending.callId) ?? -1) >= callSeq ||
      (position.incomingCallId !== undefined && position.incomingCallId !== pending.callId) ||
      position.hasUserPrompt ||
      (Number.isSafeInteger(pending.originTurn) && Number.isSafeInteger(position.turn) &&
       position.turn! > pending.originTurn!)) return true;
  return index.order.slice(callPos + 1).some((seq) => {
    const msg = index.msgBySeq.get(seq);
    if (!msg || isProtectedHostContext(msg)) return false;
    return msg.role === 'assistant' || (msg.role === 'tool' && String(msg.toolCallId) !== pending.callId) ||
      (msg.role === 'user' && (!msg.source?.kind || msg.source.kind === 'user'));
  });
}

function resolvePendingSpans(
  state: SessionState,
  pending: PendingSurfaceCommit,
  index: SurfaceIndex,
  position: FlushPosition,
): SurfaceSpan[] | undefined {
  const resultMsg = index.msgs.findLast((m) => m.role === 'tool' && String(m.toolCallId) === pending.callId);
  const resultSeq = resultMsg ? state.seqByMessageId.get(String(resultMsg.id)) : undefined;
  if (pending.edits.some((edit) => !edit.insertAfter && edit.endSeq === -1) && resultSeq === undefined) {
    if (!isAbandonedCall(state, pending, index, position)) {
      throw new PendingResultError(`Cannot commit DSH surface replacement: missing tool/result seq for call ${pending.callId}.`);
    }
    state.abandonedCalls.add(pending.callId);
    return undefined;
  }

  // Surface order can differ from log order after pruning.
  const spans: SurfaceSpan[] = [];
  const claimed = new Set<number>();
  for (const edit of pending.edits) {
    if (edit.insertAfter && edit.summaryNode) {
      spans.push({ start: -1, end: -1, self: false, summary: true, summaryNode: edit.summaryNode });
      continue;
    }
    const self = edit.endSeq === -1;
    const startSeq = resolveCurrentSeq(state, edit.startSeq, index.posBySeq);
    const endSeq = self ? resultSeq : resolveCurrentSeq(state, edit.endSeq, index.posBySeq);
    const start = startSeq === undefined ? undefined : index.posBySeq.get(startSeq);
    const end = endSeq === undefined ? undefined : index.posBySeq.get(endSeq);
    if (start === undefined || end === undefined || end < start) return undefined;
    const expected = edit.expectedMessageIds;
    if (expected?.length) {
      const seqs = spanMessageSeqs(index, start, end);
      const wanted = self ? [...expected, String(resultMsg?.id)] : expected;
      if (seqs.length !== wanted.length ||
          seqs.some((seq, i) => String(index.msgBySeq.get(seq)!.id) !== wanted[i]) ||
          edit.expectedSeqs?.some((seq, i) => resolveCurrentSeq(state, seq, index.posBySeq) !== seqs[i])) return undefined;
    }
    try {
      validateToolClosure(index, start, end);
    } catch {
      return undefined;
    }
    for (const seq of index.order.slice(start, end + 1)) {
      if (claimed.has(seq)) return undefined;
      claimed.add(seq);
    }
    spans.push({ start, end, self, summary: !!edit.summaryNode, summaryNode: edit.summaryNode });
  }
  return spans;
}

function surfaceOp(part: SurfacePart, pending: PendingSurfaceCommit): SurfaceOp {
  const { seqs, kind, summaryNode } = part;
  const intent = seqs.length ? {
    surfaceOp: { op: 'replace', startSeq: seqs[0], endSeq: seqs.at(-1)! },
    sourceEventSeqs: seqs,
  } : { surfaceOp: 'append' };
  let msg: Host;
  if (kind === 'summary' && summaryNode) {
    msg = makeUserMessage(summaryMessage(summaryNode), {
      kind: PLUGIN_SOURCE_KIND,
      replacementId: summaryNode.id,
    });
  } else if (kind === 'receipt') {
    msg = makeUserMessage(receiptMessage(pending.receipt), {
      kind: PLUGIN_SOURCE_KIND,
      form: 'notice',
      summary: pending.receipt.slice(0, 120),
      isReceipt: true,
      callId: pending.callId,
      ...(pending.txId ? { txId: pending.txId } : {}),
    });
  } else msg = makeDeletedTombstone();
  return ['user/message', msg, intent];
}

const TRANSIENT_HOST_CODES = new Set(['EBUSY', 'EAGAIN', 'EMFILE', 'ENFILE', 'ETIMEDOUT', 'ELOCKED', 'EIO']);
function isTransientHostError(err: unknown): boolean {
  const error = err as Host | undefined;
  return error?.retryable === true || TRANSIENT_HOST_CODES.has(error?.code);
}

function refreshEventIndex(session: Host, state: SessionState): void {
  const events = session.snapshotEvents?.();
  if (Array.isArray(events)) for (const event of events) recordEventIndex(state, event);
}

function finishPublished(state: SessionState, pending: PendingSurfaceCommit): true {
  confirmPendingCommit(state, pending);
  clearPending(state);
  return true;
}

// A partial batch must retain its published summaries without learning the
// savings of the entire plan. This also covers a restart before error handling.
function alignPartialPublication(state: SessionState, pending: PendingSurfaceCommit, index: SurfaceIndex): boolean {
  const published = new Set(pending.edits.flatMap(({ replacement }) =>
    replacement && index.summarySeqByReplacement.has(replacement) ? [replacement] : []));
  if (!published.size) return false;
  hostInternals.get(state.core)?.alignPublished(pending.callId, pending.commit, published);
  clearPending(state);
  return true;
}

/** Flush queued DSH surface replacements after the tool result settles. */
export function flushPendingSurfaceCommit(
  session: Host,
  state: SessionState,
  position: FlushPosition = {},
): boolean {
  const pending = state.pendingCommit;
  if (!pending) return false;

  if (pending.replaceGeneration !== undefined && pending.replaceGeneration !== session.surface?.replaceGeneration)
    refreshEventIndex(session, state);
  const index = buildSurfaceIndex(session, state);
  if (pendingApplied(pending, index)) return finishPublished(state, pending);
  if (alignPartialPublication(state, pending, index)) {
    syncSessionMessages(session, state);
    return false;
  }
  const spans = resolvePendingSpans(state, pending, index, position);
  if (!spans) return reconcileStaleCommit(session, state);
  const batchOps = planSurfaceOperations(index, spans, !!pending.receipt).map((part) => surfaceOp(part, pending));
  const replaceGenBefore = session.surface?.replaceGeneration;
  try {
    appendSurfaceBatch(session, state, batchOps);
  } catch (err) {
    // A listener may have thrown after the host durably published the batch.
    refreshEventIndex(session, state);
    const freshIndex = buildSurfaceIndex(session, state);
    if (pendingApplied(pending, freshIndex)) return finishPublished(state, pending);
    if (alignPartialPublication(state, pending, freshIndex)) {
      syncSessionMessages(session, state);
      return false;
    }
    if (!isTransientHostError(err) || session.surface?.replaceGeneration !== replaceGenBefore ||
        !resolvePendingSpans(state, pending, freshIndex, position)) return reconcileStaleCommit(session, state);
    throw err;
  }
  return finishPublished(state, pending);
}

function alreadySpilledByHost(text: string): boolean {
  return (
    /Full formatted result stored at:/i.test(text) ||
    /\[(?:output truncated|some output was dropped from memory); full output:/i.test(text) ||
    /\[.*omitted.*spill|Full output saved to:|read this file directly for omitted lines\./i.test(text)
  );
}

/** Create a DeepSeek Harness (v0.3+) Cordis plugin for Penro Loop. */
export function createDshPlugin(defaults: DshOptions = {}) {
  const apply = (ctx: Host, runtimeConfig: DshOptions = {}) => {
    const baseOptions: DshOptions = Object.freeze({ ...defaults, ...runtimeConfig });
    const sessions = new Map<string, SessionState>();
    const agentBySession = new Map<string, Host>();

    function resolveDirForSession(sessionId: string): string {
      if (!isSafeSessionId(sessionId)) {
        throw Error('Invalid sessionId');
      }
      return sessionDirectory(resolveDshHome(baseOptions.dshHome), sessionId, baseOptions.storageRoot);
    }

    function stateFor(session: Host, agent?: Host, selectedModel?: string): SessionState {
      const sessionId = String(session.id);
      if (agent) agentBySession.set(sessionId, agent);
      const resolvedAgent = agent ?? agentBySession.get(sessionId);
      const existing = sessions.get(sessionId);
      const settings = modelSettingsFor(session, resolvedAgent, baseOptions, selectedModel);
      if (existing) {
        if (
          existing.model !== settings.model ||
          existing.window !== settings.window ||
          existing.usableWindow !== settings.usableWindow
        ) {
          existing.model = settings.model;
          existing.window = settings.window;
          existing.usableWindow = settings.usableWindow;
          existing.core.updateModel(settings);
        }
        return existing;
      }
      const workspace = session?.header?.cwd ?? process.cwd();
      const directory = resolveDirForSession(sessionId);
      const persisted = readPersistedState(directory);
      const effectivePreset = persisted.preset ?? baseOptions.preset;
      const core = new PenroLoop({
        ...baseOptions,
        ...(effectivePreset ? { preset: effectivePreset } : {}),
        ...settings,
        session: sessionId,
        directory,
        workspace,
      });
      const state: SessionState = {
        core,
        abandonedCalls: new Set(persisted.abandonedCalls),
        directory,
        frozen: persisted.frozen,
        preset: persisted.preset,
        newTurn: false,
        window: settings.window,
        usableWindow: settings.usableWindow,
        model: settings.model,
        noticeKind: '',
        lastAction: '',
        nodeCount: 0,
        summaryCount: 0,
        persistedTelemetry: persisted.telemetry ?? emptyTelemetry(),
        seqByMessageId: new Map(),
        messageIdBySeq: new Map(),
        replacedBySeq: new Map(),
        prunedSourceSeqs: new Set(),
        downgradedSeqs: new Set(),
        downgradedMessageIds: new Set(),
        toolCallBySeq: new Map(),
        resultSeqByCall: new Map(),
        pendingCommit: persisted.pendingCommit,
        lastObservedUsageSeq: -1,
        lastHydratedCheckpointSeq: persisted.lastNativeCheckpointSeq ?? -1,
        legacyNativeCount: persisted.lastNativeCheckpointSeq === undefined ? persisted.telemetry?.nativeCompactions ?? 0 : 0,
        unhydratedCheckpoints: new Set(),
        liveCountedCheckpoints: new Set(),
        hydrated: false,
      };
      hydrateSyncFromSession(state, session);
      // Initialize cached node/summary counts once on attach without calling view() on every poll.
      updateNodeCounts(state, core.view());
      sessions.set(sessionId, state);
      baseOptions.onCore?.(core, sessionId);
      return state;
    }

    function mergedStatusFor(state: SessionState): Host {
      const live = state.core.status();
      const base = state.persistedTelemetry;
      const localCompactions = Math.max(0, base.localCompactions + live.local_compaction_count);
      const nativeCompactions = Math.max(0, base.nativeCompactions + live.native_compaction_count);
      const savedTokens = Math.max(0, base.savedTokens + live.savedTokens);
      const offloadCount = Math.max(0, base.offloadCount + live.bash_ingress_offload_count);
      const offloadSavedTokens = Math.max(0, base.offloadSavedTokens + live.bash_ingress_saved_tokens);
      return {
        ...live,
        local_compaction_count: localCompactions,
        native_compaction_count: nativeCompactions,
        compaction_count: localCompactions + nativeCompactions,
        append_count: Math.max(0, base.appendCount + live.append_count),
        fold_count: Math.max(0, base.foldCount + live.fold_count),
        delete_count: Math.max(0, base.deleteCount + live.delete_count),
        savedTokens,
        logicalInput: live.input !== undefined ? live.input + savedTokens : live.logicalInput,
        bash_ingress_offload_count: offloadCount,
        bash_ingress_saved_tokens: offloadSavedTokens,
      };
    }

    async function snapshotFor(sessionId: string): Promise<Host> {
      let state = sessions.get(sessionId);
      const liveSession =
        safeRead(() => ctx.sessions?.get?.(sessionId)) ?? safeRead(() => ctx.agents?.get?.(sessionId)?.session);
      if (!state && liveSession) {
        state = stateFor(liveSession, safeRead(() => ctx.agents?.get?.(sessionId)));
      }
      if (state && liveSession) {
        await ensureHydrated(state, liveSession);
      }
      if (!state) {
        const dir = resolveDirForSession(sessionId);
        const persisted = readPersistedState(dir);
        return {
          sessionId,
          ready: true,
          preset: persisted.preset ?? baseOptions.preset ?? 'latest',
          frozen: persisted.frozen,
          window: baseOptions.usableWindow ? baseOptions.usableWindow + (baseOptions.reserveTokens ?? 16000) : 128000,
          noticeKind: '',
          lastAction: '',
          summaries: 0,
          nodes: 0,
          status: null,
        };
      }
      return {
        sessionId,
        ready: false,
        preset: state.core.preset,
        frozen: state.frozen,
        window: state.window,
        noticeKind: state.noticeKind,
        lastAction: state.lastAction,
        summaries: state.summaryCount,
        nodes: state.nodeCount,
        status: mergedStatusFor(state),
      };
    }

    ctx.systemPrompt.section({
      name: 'penro-loop',
      order: baseOptions.promptOrder ?? 200,
      text: (assembleCtx?: Host) => {
        const session = assembleCtx?.session;
        if (!session) {
          return 'Penro Loop: use penro_context to condense obsolete work when worthwhile. Preserve the latest request, exact facts and unresolved work.';
        }
        const state = stateFor(session);
        if (state.frozen) return '';
        return (
          `Penro Loop: use penro_context to condense obsolete work when worthwhile. Preserve the latest request, exact facts and unresolved work. Summaries, receipts and notices are context metadata. Read original evidence in ${state.core.archive}/history.txt using the indexed line numbers. Continue the task after a successful edit.` +
          (state.core.fidelityContract ? '\n' + state.core.fidelityContract : '')
        );
      },
    });

    ctx.on?.('agent/created', async (payload: Host) => {
      const agent = payload?.agent;
      if (!agent?.session) return;
      const state = stateFor(agent.session, agent);
      await ensureHydrated(state, agent.session);
    });

    const evictSession = (id: unknown) => {
      if (id === undefined || id === null) return;
      const key = String(id);
      sessions.delete(key);
      agentBySession.delete(key);
    };

    ctx.on?.('agent/disposed', (payload: Host) => {
      evictSession(payload?.agent?.session?.id);
    });

    ctx.on?.('session/disposed', (payload: Host) => {
      evictSession(payload?.session?.id ?? payload?.id);
    });

    ctx.on?.('session/event', (session: Host, event: Host) => {
      if (!session?.id || !event) return;
      const state = stateFor(session);
      recordEventIndex(state, event);

      if (event.type === 'assistant/message') {
        const seq = Number.isSafeInteger(event.seq) ? (event.seq as number) : -1;
        if (seq < 0 || seq > state.lastObservedUsageSeq) {
          if (observeUsage(state.core, event.data?.usage) && seq >= 0) {
            state.lastObservedUsageSeq = seq;
          }
        }
        return;
      }

      if (event.type === 'user/message' && isPenroNotice(event.data) && Number.isSafeInteger(event.seq)) {
        state.lastNoticeSeq = event.seq;
        return;
      }

      if (event.type === 'user/message' && isDshCompactionCheckpoint(event.data)) {
        const msg = event.data;
        const seq = Number.isSafeInteger(event.seq) ? event.seq as number : -1;
        const key = msg.source?.compactionId !== undefined ? String(msg.source.compactionId) : String(msg.id);
        const sourceSeqs: number[] = Array.isArray(event.sourceEventSeqs) ? event.sourceEventSeqs : [];
        const prefixIds = sourceSeqs.flatMap((sourceSeq) => {
          const source = safeRead(() => session.eventAt?.(sourceSeq));
          const original = source && extractMessageFromEvent(source);
          const id = state.messageIdBySeq.get(sourceSeq) ?? original?.id;
          if (original && isPenroSummary(original) && state.core.historicalNode(original.source.replacementId)) {
            return [String(id), ...state.core.sources(original.source.replacementId).map((m) => m.id)];
          }
          return id === undefined ? [] : [String(id)];
        });

        const pending = state.pendingCommit;
        let reconciled = false;
        if (pending) {
          const index = buildSurfaceIndex(session, state);
          if (pendingApplied(pending, index)) finishPublished(state, pending);
          else if (alignPartialPublication(state, pending, index)) reconciled = true;
          else {
            const shadowed = new Set([...prefixIds, ...sourceSeqs.map((sourceSeq) => state.messageIdBySeq.get(sourceSeq))]);
            const liveIds = new Set([...index.msgBySeq.values()].map((m) => String(m.id)));
            const touchesPending = pending.edits.some((edit) => {
              if (edit.insertAfter) return false;
              if (sourceSeqs.includes(edit.startSeq) || sourceSeqs.includes(edit.endSeq)) return true;
              if (edit.expectedMessageIds?.length) {
                return edit.expectedMessageIds.some((id) => shadowed.has(id) || !liveIds.has(id));
              }
              return state.hydrated && (resolveCurrentSeq(state, edit.startSeq, index.posBySeq) === undefined ||
                (edit.endSeq !== -1 && resolveCurrentSeq(state, edit.endSeq, index.posBySeq) === undefined));
            });
            const shadowedResult = sourceSeqs.some((sourceSeq) => {
              const source = safeRead(() => session.eventAt?.(sourceSeq));
              const original = source && extractMessageFromEvent(source);
              return original?.role === 'tool' && String(original.toolCallId) === pending.callId;
            });
            if (touchesPending || shadowedResult) {
              if (index.msgs.some((m) => callsTool(m, pending.callId)) &&
                  !index.msgs.some((m) => m.role === 'tool' && String(m.toolCallId) === pending.callId))
                state.abandonedCalls.add(pending.callId);
              reconcileStaleCommit(session, state, false);
              reconciled = true;
            }
          }
        }
        if (seq >= inheritedEventCutoff(session) && seq > state.lastHydratedCheckpointSeq &&
            !state.liveCountedCheckpoints.has(seq)) {
          try {
            state.core.nativeCompacted(prefixIds.length ? { key, summary: textBlocks(msg.content), prefixIds } : undefined);
          } catch {
            // Host boundaries can cut a previously observed tool block.
            state.core.nativeCompacted();
          }
          if (state.hydrated) {
            state.lastHydratedCheckpointSeq = seq;
          } else {
            // Live checkpoint arrived before async log replay finished: record it so
            // hydrateFromEvents advances the watermark without double-counting it.
            state.liveCountedCheckpoints.add(seq);
            state.unhydratedCheckpoints.add(seq);
          }
        }
        syncSessionMessages(session, state);
        state.noticeKind = '';
        if (!reconciled) state.lastAction = 'Native compaction';
        persistStateBestEffort(state);
      }
    });

    ctx.on?.('agent/pre-step', async function (this: Host, payload: Host, next: () => Promise<Host>) {
      const agent = payload?.agent ?? this?.agent ?? this;
      const session = payload?.session ?? agent?.session;
      if (!session) return next();
      const state = stateFor(session, agent, payload?.modelSelection?.model);
      await ensureHydrated(state, session);

      const turn = state.lastTurn = Number.isSafeInteger(payload?.turn) ? payload.turn : undefined;
      const step = state.lastStep = Number.isSafeInteger(payload?.step) ? payload.step : undefined;
      const hasUserPrompt = Array.isArray(payload?.messages) &&
        payload.messages.some((m: Host) => m?.role === 'user' && m.source?.kind === 'user');

      // Flush any surface replacement committed during the immediately preceding penro_context call.
      let flushed = false;
      if (state.pendingCommit) {
        try {
          flushed = flushPendingSurfaceCommit(session, state, { turn, step, hasUserPrompt });
        } catch (err) {
          // Keep in-flight calls and retryable appends pending for the next step.
          flushed = false;
          if (!(err instanceof PendingResultError)) state.noticeKind = '';
        }
      }

      const decision = await next();
      if (!decision || decision.kind !== 'enter') return decision;

      const incoming: Host[] = Array.isArray(decision.messages) ? decision.messages : [];
      if (hasUserPrompt || incoming.some((m) => m?.role === 'user' && m?.source?.kind === 'user')) state.newTurn = true;

      // Never feed an unconfirmed projection into the policy on a retry.
      if (state.frozen || state.pendingCommit) {
        return decision;
      }

      syncSessionMessages(session, state);
      if (flushed) {
        // Keep state.newTurn intact if a user prompt arrived on the same step as a flush.
        return decision;
      }

      const transient = state.core.buildTransientNotice(state.newTurn);
      state.newTurn = false;
      const nextKind: '' | 'notice' | 'urgent' = !transient ? '' : isUrgentNoticeText(transient) ? 'urgent' : 'notice';
      const prevKind = state.noticeKind;
      state.noticeKind = nextKind;
      if (!transient) return decision;

      // Trust Penro Loop's core rent-reset and headroom-step cooldown (never block emergency braking);
      // only guard against stacking an identical notice directly at the tail with no intervening work.
      const escalated = nextKind === 'urgent' && prevKind !== 'urgent';
      const tailSeq = Array.isArray(session?.surface?.nodes) ? session.surface.nodes.at(-1) : undefined;
      if (state.lastNoticeSeq !== undefined && tailSeq === state.lastNoticeSeq && !hasUserPrompt && !escalated) {
        return decision;
      }

      const noticeMsg = makeUserMessage(transient, {
        kind: PLUGIN_SOURCE_KIND,
        form: 'notice',
        summary: nextKind === 'urgent' ? 'Penro Loop urgent context notice' : 'Penro Loop compaction notice',
      });
      return {
        ...decision,
        messages: [...incoming, noticeMsg],
      };
    }, { prepend: true });

    if (baseOptions.offload !== false) {
      ctx.on?.('tools/post-execute', async (exec: Host, result: Host, next: () => Promise<Host>) => {
        const decision = await next();
        if (!decision || decision.kind !== 'accept' || Object.hasOwn(decision, 'value')) return decision;
        if (exec?.name === 'penro_context' || exec?.parent !== undefined) return decision;
        const session = exec?.agent?.session;
        if (!session) return decision;
        const state = stateFor(session, exec.agent);
        if (state.frozen) return decision;

        const content: Host[] = decision.content ?? result?.content ?? [];
        const text = content
          .filter((b) => b?.type === 'text')
          .map((b) => String(b.text ?? ''))
          .join('\n');
        if (!text || alreadySpilledByHost(text)) return decision;

        const args = (exec.arguments && typeof exec.arguments === 'object' ? exec.arguments : {}) as Host;
        const filePath =
          typeof args.file_path === 'string'
            ? args.file_path
            : typeof args.path === 'string'
              ? args.path
              : undefined;
        const saved = state.core.maybeOffloadToolOutput({
          toolName: String(exec.name ?? ''),
          path: filePath,
          command: typeof args.command === 'string' ? args.command : undefined,
          isError: Boolean(result?.isError),
          text,
        });
        if (!saved) return decision;
        state.lastAction = `Offloaded ${saved.savedTokens < 1000 ? saved.savedTokens : Number((saved.savedTokens / 1000).toFixed(1)) + 'K'} tokens`;
        persistStateBestEffort(state);
        return {
          ...decision,
          kind: 'accept',
          content: [{ type: 'text', text: saved.preview }, ...content.filter((b) => b?.type !== 'text')],
        };
      });
    }

    ctx.tools.register({
      name: 'penro_context',
      description: tool.description,
      parameters: tool.schema,
      host: 'independent',
      isConcurrencySafe: () => false,
      output: {
        schema: {
          type: 'object',
          properties: {
            status: { type: 'string' },
            text: { type: 'string' },
            commit: { type: 'string' },
            self_id: { type: 'string' },
          },
          required: ['status', 'text'],
        },
        render(_args: unknown, value: unknown) {
          const text = String((value as { text?: string })?.text ?? '');
          return [{ type: 'text', text }];
        },
      },
      async execute(args: unknown, exec: Host) {
        const actionName = validatePenroContextArgs(args);
        const input = args as Host;
        const session = exec?.agent?.session;
        if (!session) throw Error('penro_context requires an active DSH session');
        const state = stateFor(session, exec.agent);
        await ensureHydrated(state, session);

        // Flush any unapplied surface edit before computing the current map.
        const callId = String(exec.callId);
        flushPendingSurfaceCommit(session, state, {
          turn: state.lastTurn, step: state.lastStep, incomingCallId: callId,
        });
        const before = syncSessionMessages(session, state);

        if (actionName === 'find') {
          const self = before.find((n) => n.messages?.some((m) => m.calls?.includes(String(exec.callId))));
          const text = `self_id: ${self?.id ?? 'unavailable'}\n${formatHits(state.core.find(input.queries)) || 'No matching current groups.'}`;
          return {
            status: 'context_lookup',
            text,
            ...(self?.id ? { self_id: self.id } : {}),
          };
        }

        if (state.frozen) {
          throw Error(
            'Penro Loop is frozen for this session. Existing summaries remain active while new messages pass through untouched. Run /penro unfreeze to resume.',
          );
        }

        // Preflight DSH surface spans & tool-pair closure BEFORE committing to Penro disk storage.
        const spans = preflightRequestedChanges(input.changes, before, session, state, callId);

        const { result, policyCommit } = hostInternals.get(state.core)!.stageReplace(input.changes, callId);
        updateNodeCounts(state, result.messages);
        const afterById = new Map(result.messages.map((n) => [n.id, n]));
        const mappedEdits: PendingEdit[] = result.changes.map((edit, i) => {
          const summaryNode = edit.replacement ? afterById.get(edit.replacement) : undefined;
          return { ...spans[i], replacement: edit.replacement, summaryNode };
        });

        state.pendingCommit = {
          callId,
          edits: mappedEdits,
          receipt: result.receipt,
          txId: randomUUID(),
          commit: result.commit,
          replaceGeneration: session.surface?.replaceGeneration,
          contentGeneration: session.surface?.contentGeneration,
          originTurn: state.lastTurn,
          originStep: state.lastStep,
          policyCommit,
        };
        state.noticeKind = '';
        state.lastAction = result.receipt.replace(/\s+/g, ' ').slice(0, 48);
        persistStateBestEffort(state);
        return {
          status: 'replaced',
          commit: result.commit,
          text: result.receipt,
        };
      },
    });

    const setFrozenAtomic = (state: SessionState, nextFrozen: boolean) => {
      const nextPayload = { ...buildPersistedPayload(state), frozen: nextFrozen };
      writePersistedState(state.directory, nextPayload);
      state.frozen = nextFrozen;
    };

    const setPresetAtomic = (state: SessionState, nextPreset: Preset) => {
      const nextPayload = { ...buildPersistedPayload(state), preset: nextPreset };
      writePersistedState(state.directory, nextPayload);
      state.preset = nextPreset;
      state.core.setPreset(nextPreset);
    };

    const registerCommands = (targetCtx: Host) => {
      targetCtx.commands?.register?.({
        name: 'penro',
        description: 'Penro Loop status, preset (latest|paper-v1|experimental), or freeze|unfreeze',
        input: { hint: 'status | preset latest|paper-v1|experimental | freeze | unfreeze' },
        handler: async (invocation: Host) => {
          const agent = invocation?.agent;
          const session = agent?.session;
          if (!session) return { kind: 'error', text: 'No active session for /penro.' };
          const state = stateFor(session, agent);
          await ensureHydrated(state, session);
          const cmd = String(invocation?.rawInput ?? '').trim();
          const [verb, value] = cmd.split(/\s+/);

          if (!cmd || verb === 'status') {
            return {
              kind: 'success',
              text: `Penro Loop (${state.frozen ? 'frozen' : 'active'}) ${JSON.stringify(mergedStatusFor(state))}`,
            };
          }
          if (verb === 'freeze') {
            try {
              setFrozenAtomic(state, true);
            } catch (err) {
              return { kind: 'error', text: `Failed to persist freeze state: ${(err as Error).message}` };
            }
            return {
              kind: 'success',
              text: 'Penro Loop frozen: existing summaries remain active and all new messages will pass through untouched.',
            };
          }
          if (verb === 'unfreeze') {
            try {
              setFrozenAtomic(state, false);
            } catch (err) {
              return { kind: 'error', text: `Failed to persist unfreeze state: ${(err as Error).message}` };
            }
            return { kind: 'success', text: 'Penro Loop resumed for this session.' };
          }
          const normalized = normalizePreset(value);
          if (verb === 'preset' && normalized) {
            try {
              setPresetAtomic(state, normalized);
            } catch (err) {
              return { kind: 'error', text: `Failed to persist preset: ${(err as Error).message}` };
            }
            return { kind: 'success', text: `Penro Loop preset ${state.core.preset} active.` };
          }
          return {
            kind: 'error',
            text: 'Usage: /penro status | /penro preset latest|paper-v1|experimental | /penro freeze | /penro unfreeze',
          };
        },
      });
    };

    if (typeof ctx.inject === 'function') {
      ctx.inject(['commands'], registerCommands);
    } else {
      registerCommands(ctx);
    }

    const registerWebRoutes = (webCtx: Host) => {
      const ws = webCtx?.webServer;
      if (typeof ws?.register !== 'function') return;

      const sendJson = (res: Host, code: number, payload: unknown, extraHeaders?: Record<string, string>) => {
        const body = JSON.stringify(payload);
        res.statusCode = code;
        res.setHeader?.('Content-Type', 'application/json; charset=utf-8');
        res.setHeader?.('Cache-Control', 'no-store');
        if (extraHeaders) {
          for (const [k, v] of Object.entries(extraHeaders)) res.setHeader?.(k, v);
        }
        res.end(body);
      };

      const isOwnerPeer = (peer: Host | undefined): boolean => {
        if (!peer || !peer.principal) return true;
        return peer.principal.kind === 'owner';
      };

      const registerManaged = (def: Host) => {
        if (typeof webCtx.effect === 'function') {
          webCtx.effect(() => ws.register(def));
        } else {
          ws.register(def);
        }
      };

      registerManaged({
        kind: 'exact',
        path: '/api/penro-loop/status',
        async handler(req: Host, res: Host, peer?: Host) {
          if (!isOwnerPeer(peer)) {
            sendJson(res, 403, { error: 'Forbidden' });
            return;
          }
          if (req.method !== 'GET') {
            sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
            return;
          }
          const parsed = new URL(req.url ?? '/', 'http://dsh.local');
          const sessionId = parsed.searchParams.get('sessionId')?.trim() ?? '';
          if (!sessionId || !isSafeSessionId(sessionId)) {
            sendJson(res, 400, { error: 'Invalid or missing sessionId' });
            return;
          }
          try {
            sendJson(res, 200, await snapshotFor(sessionId));
          } catch (err) {
            sendJson(res, 500, { error: (err as Error).message || 'Failed to read status' });
          }
        },
      });

      registerManaged({
        kind: 'exact',
        path: '/api/penro-loop/action',
        async handler(req: Host, res: Host, peer?: Host) {
          if (!isOwnerPeer(peer)) {
            sendJson(res, 403, { error: 'Forbidden' });
            return;
          }
          if (req.method !== 'POST') {
            sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          try {
            for await (const chunk of req as AsyncIterable<Buffer | string>) {
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              total += buf.length;
              if (total > 8192) {
                sendJson(res, 413, { error: 'Payload too large' });
                return;
              }
              chunks.push(buf);
            }
          } catch {
            sendJson(res, 400, { error: 'Failed to read request body' });
            return;
          }
          let body: Host;
          try {
            body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            sendJson(res, 400, { error: 'Invalid JSON body' });
            return;
          }
          const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : '';
          const action = typeof body?.action === 'string' ? body.action : '';
          if (!sessionId || !isSafeSessionId(sessionId)) {
            sendJson(res, 400, { error: 'Invalid or missing sessionId' });
            return;
          }
          const liveSession =
            safeRead(() => ctx.sessions?.get?.(sessionId)) ??
            safeRead(() => ctx.agents?.get?.(sessionId)?.session);
          let state = sessions.get(sessionId);
          if (!state && liveSession) {
            state = stateFor(liveSession, safeRead(() => ctx.agents?.get?.(sessionId)));
          }
          let dir: string;
          try {
            dir = state ? state.directory : resolveDirForSession(sessionId);
          } catch {
            sendJson(res, 400, { error: 'Invalid sessionId' });
            return;
          }
          // Do not create brand-new directories on disk for arbitrary unknown sessionIds.
          if (!state && !liveSession && !existsSync(dir)) {
            sendJson(res, 404, { error: 'Session not found' });
            return;
          }

          if (action === 'freeze' || action === 'unfreeze') {
            const nextFrozen = action === 'freeze';
            try {
              if (state) {
                setFrozenAtomic(state, nextFrozen);
              } else {
                const existing = readPersistedState(dir);
                writePersistedState(dir, { ...existing, frozen: nextFrozen });
              }
              sendJson(res, 200, await snapshotFor(sessionId));
            } catch (err) {
              sendJson(res, 500, { error: (err as Error).message || 'Failed to update freeze state' });
            }
            return;
          }

          const nextPreset = normalizePreset(body?.preset);
          if (action === 'preset' && nextPreset) {
            try {
              if (state) {
                setPresetAtomic(state, nextPreset);
              } else {
                const existing = readPersistedState(dir);
                writePersistedState(dir, { ...existing, preset: nextPreset });
              }
              sendJson(res, 200, await snapshotFor(sessionId));
            } catch (err) {
              sendJson(res, 500, { error: (err as Error).message || 'Failed to update preset' });
            }
            return;
          }

          sendJson(res, 400, { error: 'Unsupported action' });
        },
      });
    };

    if (typeof ctx.inject === 'function') {
      ctx.inject(['webServer'], registerWebRoutes);
    } else if (ctx.webServer) {
      registerWebRoutes(ctx);
    }
  };

  return {
    name: PLUGIN_SOURCE_KIND,
    inject: ['tools', 'systemPrompt'] as const,
    apply,
  };
}

export const name = PLUGIN_SOURCE_KIND;
export const inject = ['tools', 'systemPrompt'] as const;
const defaultPlugin = createDshPlugin();
export const apply = defaultPlugin.apply;
export default defaultPlugin;
