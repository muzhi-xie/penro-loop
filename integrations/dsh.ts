import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  PenroLoop,
  sessionDirectory,
  type ContentBlock,
  type HostOptions,
  type Message,
  type MessageContent,
  type Node,
  type Replacement,
} from '../src/spi.ts';
import { stagedReplacements, type PendingAdoption } from '../src/staging.ts';
import { Storage } from '../src/storage.ts';
import { separateToolBatches } from '../src/messages.ts';
import type { Preset } from '../src/presets.ts';
import { classifyNoticeKind, type NoticeKind } from '../src/context-map.ts';
import { activeContextInstructions, summaryMessage, receiptMessage } from '../src/prompts.ts';
import { findOpenCallNode, formatLookupText } from '../src/lookup.ts';
import { parsePenroContextArgs, tool } from '../src/tool.ts';
import { textBlocks } from '../src/content.ts';
import { qualifyModelId } from '../src/policy-types.ts';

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
}

interface SurfaceWrite { message: Host; segment?: number[] }

interface PendingSurfaceCommit {
  writes?: SurfaceWrite[];
  adoption?: PendingAdoption; // Older persisted plans were already adopted by execute().
  callId: string;
  edits: PendingEdit[];
  receipt: string;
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
  preset?: Preset;
  pendingCommit?: PendingSurfaceCommit;
  telemetry?: PersistedTelemetry;
}

interface SessionState {
  core: PenroLoop;
  directory: string;
  frozen: boolean;
  preset?: Preset;
  newTurn: boolean;
  window: number;
  usableWindow?: number;
  model?: string;
  noticeKind: NoticeKind;
  lastAction: string;
  nodeCount: number;
  summaryCount: number;
  persistedTelemetry: PersistedTelemetry;
  seqByMessageId: Map<string, number>;
  messageIdBySeq: Map<number, string>;
  stepBySeq: Map<number, string>;
  toolCallBySeq: Map<number, string>;
  prunedSourceSeqs: Set<number>;
  prunedResultSeqs: Set<number>;
  replacedBySeq: Map<number, number>;
  maxSeenSeq: number;
  pendingCommit?: PendingSurfaceCommit;
  lastNoticeSeq?: number;
  lastObservedUsageSeq: number;
  hydrated: boolean;
  hydrating?: Promise<void>;
}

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
function isProtectedHostContext(message: Host | undefined): boolean {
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
      preset: normalizePreset(parsed?.preset),
      pendingCommit,
      telemetry,
    };
  } catch {
    return { frozen: false };
  }
}

// Earlier releases activated replacements before DSH published the result.
// Reconcile once, before constructing the core, so even an open call followed
// by a retry after upgrade goes through the normal two-phase path.
function upgradePendingCommit(directory: string, session: Host, persisted: PersistedDshState): void {
  const pending = persisted.pendingCommit;
  if (!pending || pending.adoption || pending.writes || typeof pending.receipt !== 'string') return;
  const self = pending.edits.at(-1);
  if (!self || self.endSeq !== -1 || self.insertAfter) return;
  const messages: Host[] = session.deriveMessages?.() ?? [];
  const snapshot = session.snapshotEvents?.();
  const events: Host[] = Array.isArray(snapshot) ? snapshot : [];
  const ownerEvent = session.eventAt?.(self.startSeq) ?? events.find(e => e.seq === self.startSeq);
  const order: number[] = session.surface?.nodes ?? [];
  const owner = ownerEvent ? extractMessageFromEvent(ownerEvent)
    : order.length === messages.length ? messages[order.indexOf(self.startSeq)] : undefined;
  // Clearing the old sidecar was best-effort. Never undo a summary or receipt
  // already written, even if it has since left the visible surface.
  const replacements = pending.edits.map(edit => edit.replacement);
  const published = (msg: Host) =>
    (isPenroSummary(msg) && replacements.includes(msg.source.replacementId)) ||
    (msg?.source?.kind === PLUGIN_SOURCE_KIND && msg.source.isReceipt && textBlocks(msg.content) === receiptMessage(pending.receipt));
  const written = events.some(e => e.seq > self.startSeq && e.type === 'user/message' && (
    published(e.data) || (isPenroDeleted(e.data) && pending.edits.some(edit => e.sourceEventSeqs?.includes(edit.startSeq)))
  ));
  if (written || messages.some(published)) {
    persisted.pendingCommit = undefined;
  } else if (owner && callsPenro(owner, pending.callId)) {
    const commit = new Storage(directory).restageLegacyEdit(
      String(session.id), String(owner.id), pending.callId, pending.receipt, replacements,
    );
    if (commit) pending.adoption = { commit }; // Eager execution already counted this edit.
    else persisted.pendingCommit = undefined; // A different version owns the archive now.
  } else return;
  writePersistedState(directory, persisted);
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
    localCompactions: base.localCompactions + live.local_compaction_count,
    nativeCompactions: base.nativeCompactions + live.native_compaction_count,
    appendCount: base.appendCount + live.append_count,
    foldCount: base.foldCount + live.fold_count,
    deleteCount: base.deleteCount + live.delete_count,
    savedTokens: base.savedTokens + live.savedTokens,
    offloadCount: base.offloadCount + live.bash_ingress_offload_count,
    offloadSavedTokens: base.offloadSavedTokens + live.bash_ingress_saved_tokens,
  };
  return {
    frozen: state.frozen,
    ...(state.preset ? { preset: state.preset } : {}),
    ...(state.pendingCommit ? { pendingCommit: state.pendingCommit } : {}),
    telemetry,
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

// @signpost dsh-prune-rewrite-tracking
// Track DSH in-place tool-result prunes so pruned replacements keep their original turn:step
// pairing and queued surface commits resolve superseded sequence numbers to the live surface.
function recordEventIndex(state: SessionState, event: Host): void {
  if (!event || typeof event !== 'object') return;
  if (Number.isSafeInteger(event.seq)) {
    state.maxSeenSeq = Math.max(state.maxSeenSeq, event.seq as number);
  }
  if (event.type === 'compaction/prune' && Array.isArray(event.data?.shadowedSeqs)) {
    for (const seq of event.data.shadowedSeqs) {
      if (Number.isSafeInteger(seq)) state.prunedSourceSeqs.add(seq as number);
    }
  }
  const msg = extractMessageFromEvent(event);
  if (
    event.surfaceOp?.op === 'replace' &&
    Array.isArray(event.sourceEventSeqs) &&
    event.sourceEventSeqs.length === 1 &&
    Number.isSafeInteger(event.sourceEventSeqs[0]) &&
    Number.isSafeInteger(event.seq)
  ) {
    const source = event.sourceEventSeqs[0] as number;
    const seq = event.seq as number;
    state.replacedBySeq.set(source, seq);
    if (
      event.type === 'tool/result' &&
      msg?.role === 'tool' &&
      msg.id !== undefined &&
      msg.toolCallId !== undefined &&
      state.messageIdBySeq.get(source) === String(msg.id) &&
      state.toolCallBySeq.get(source) === String(msg.toolCallId) &&
      (state.prunedSourceSeqs.has(source) ||
        state.prunedResultSeqs.has(source) ||
        (event.surfaceOp.startSeq === source && event.surfaceOp.endSeq === source))
    ) {
      state.prunedResultSeqs.add(seq);
      const sourceStep = state.stepBySeq.get(source);
      if (sourceStep !== undefined) state.stepBySeq.set(seq, sourceStep);
    }
  }
  if (msg?.id !== undefined && Number.isSafeInteger(event.seq)) {
    const seq = event.seq as number;
    const id = String(msg.id);
    if (seq >= (state.seqByMessageId.get(id) ?? -1)) {
      state.seqByMessageId.set(id, seq);
    }
    state.messageIdBySeq.set(seq, id);
    if (msg.role === 'tool' && msg.toolCallId !== undefined) {
      state.toolCallBySeq.set(seq, String(msg.toolCallId));
    }
    if ((event.type === 'assistant/message' || event.type === 'tool/result') && !state.stepBySeq.has(seq)) {
      const { turn, step } = event.data ?? {};
      if (Number.isSafeInteger(turn) && Number.isSafeInteger(step)) state.stepBySeq.set(seq, `${turn}:${step}`);
    }
  }
}

function resolveCurrentSeq(state: SessionState, seq: number, posBySeq: ReadonlyMap<number, number>): number | undefined {
  if (posBySeq.has(seq)) return seq;
  const id = state.messageIdBySeq.get(seq);
  if (!id) return undefined;
  const maxHops = state.replacedBySeq.size;
  let current = seq;
  for (let hops = 0; hops < maxHops; hops++) {
    const replacement = state.replacedBySeq.get(current);
    if (
      replacement === undefined ||
      replacement <= current ||
      !state.prunedResultSeqs.has(replacement) ||
      state.messageIdBySeq.get(replacement) !== id
    ) {
      return undefined;
    }
    if (posBySeq.has(replacement)) return replacement;
    current = replacement;
  }
  return undefined;
}

// @signpost dsh-incremental-event-sync
// Catch silently appended host events without copying full event history on hot paths:
// fast-exit via session.seq or incremental eventAt(), and fall back to snapshotEvents()
// only when an unindexed surface seq indicates a missed listener event.
function refreshUnseenEvents(session: Host, state: SessionState, force = false): void {
  const latestSeq = Number.isSafeInteger(session?.seq) ? (session.seq as number) : undefined;
  if (latestSeq !== undefined && latestSeq <= state.maxSeenSeq) return;
  if (typeof session?.eventAt === 'function') {
    for (let seq = state.maxSeenSeq + 1; ; seq++) {
      const event = session.eventAt(seq);
      if (!event) break;
      recordEventIndex(state, event);
    }
    return;
  }
  if (typeof session?.snapshotEvents !== 'function') return;
  if (!force && latestSeq === undefined && state.maxSeenSeq >= 0) {
    const nodes: unknown = session?.surface?.nodes;
    if (Array.isArray(nodes) && nodes.every((seq) => Number.isSafeInteger(seq) && (seq as number) <= state.maxSeenSeq)) {
      return;
    }
  }
  const events = session.snapshotEvents();
  if (!Array.isArray(events) || !events.length) return;
  for (let i = events.length - 1; i >= 0; i--) {
    const seq = events[i]?.seq;
    if (Number.isSafeInteger(seq) && (seq as number) <= state.maxSeenSeq) {
      for (let j = i + 1; j < events.length; j++) recordEventIndex(state, events[j]);
      return;
    }
  }
  for (const event of events) recordEventIndex(state, event);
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
  }
  if (complete) state.hydrated = true;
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
          if (Array.isArray(events)) {
            hydrateFromEvents(state, events, session, true);
          } else {
            state.hydrated = true;
          }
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
  // like repeat-tool-reminder can never steal latest-user protection from the actual human request.
  const sourceKind = message?.source?.kind;
  const isHostInjectedUserNotice =
    message.role === 'user' &&
    !replacement &&
    !isPenroSummary(message) &&
    !isDshCompactionCheckpoint(message) &&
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
    bodyContent,
    callContents,
    replacement,
    ...(message.role === 'tool' && message.isError === true ? { isError: true } : {}),
    resultFor: message.role === 'tool' ? String(message.toolCallId) : undefined,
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

function modelSettingsFor(
  session: Host,
  agent: Host | undefined,
  options: DshOptions,
  selectedModel?: string,
  selectedProvider?: string,
) {
  const reqCtx = safeRead(() => session?.requestContext?.());
  const header = safeRead(() => session?.requestHeader?.());
  const rawModel = selectedModel ?? reqCtx?.model ?? header?.config?.model ?? agent?.options?.model ?? options.model;
  const matchingProvider = (source?: { provider?: unknown; model?: unknown }) =>
    typeof source?.provider === 'string' && (!source.model || source.model === rawModel) ? source.provider : undefined;
  const provider =
    selectedModel !== undefined
      ? selectedProvider ?? reqCtx?.provider ?? matchingProvider(header?.config) ?? matchingProvider(agent?.options)
      : reqCtx?.model !== undefined
        ? reqCtx?.provider ?? matchingProvider(header?.config) ?? matchingProvider(agent?.options)
        : header?.config?.model !== undefined
          ? header?.config?.provider ?? matchingProvider(agent?.options)
          : agent?.options?.model !== undefined
            ? agent?.options?.provider
            : undefined;
  const model = qualifyModelId(provider, rawModel) ?? rawModel;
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
  refreshUnseenEvents(session, state);
  const derived: Host[] = typeof session?.deriveMessages === 'function' ? session.deriveMessages() : [];
  const records: Message[] = [];
  for (const msg of derived) {
    if (isPenroNotice(msg) || isPenroDeleted(msg) || isProtectedHostContext(msg)) continue;
    records.push(publicMessage(msg, state.core));
  }
  // DSH surfaces group a step's calls in one assistant message, followed by tool results.
  separateToolBatches(records);
  const nodes = state.core.sync(records);
  updateNodeCounts(state, nodes);
  return nodes;
}

interface SurfaceIndex {
  order: number[];
  posBySeq: Map<number, number>;
  ownerPosByResult: Map<number, number>;
  lastResultPosByOwner: Map<number, number>;
  msgBySeq: Map<number, Host>;
  summarySeqByReplacement: Map<string, number>;
}

function buildSurfaceIndex(session: Host, state: SessionState): SurfaceIndex {
  const order: number[] = Array.isArray(session?.surface?.nodes) ? [...session.surface.nodes] : [];
  const posBySeq = new Map<number, number>();
  for (let i = 0; i < order.length; i++) posBySeq.set(order[i], i);

  const msgs: Host[] = typeof session?.deriveMessages === 'function' ? session.deriveMessages() : [];
  const msgBySeq = new Map<number, Host>();
  const summarySeqByReplacement = new Map<string, number>();
  for (const msg of msgs) {
    const seq = state.seqByMessageId.get(String(msg.id));
    if (!Number.isSafeInteger(seq)) continue;
    msgBySeq.set(seq!, msg);
    if (isPenroSummary(msg)) {
      summarySeqByReplacement.set(String(msg.source.replacementId), seq!);
    } else if (isDshCompactionCheckpoint(msg)) {
      const key = msg.source?.compactionId !== undefined ? String(msg.source.compactionId) : String(msg.id);
      const repl = state.core.replacementFor(key);
      if (repl) summarySeqByReplacement.set(repl, seq!);
    }
  }
  // IDs are local to an assistant batch. Use surface order, not log order: DSH's
  // result pruner can replace an earlier result with a much higher sequence.
  const ownerPosByResult = new Map<number, number>();
  const lastResultPosByOwner = new Map<number, number>();
  let ownerPos = -1;
  const calls = new Set<string>();
  for (const [pos, seq] of order.entries()) {
    const msg = msgBySeq.get(seq);
    if (msg?.role === 'assistant') {
      ownerPos = pos;
      calls.clear();
      for (const block of dshBlocks(msg)) {
        if (block.type === 'tool-call') calls.add(String(block.id));
      }
    } else if (msg?.role === 'user' && (!msg.source?.kind || msg.source.kind === 'user')) {
      calls.clear();
    } else if (msg?.role === 'tool' && calls.has(String(msg.toolCallId)) &&
        state.stepBySeq.get(order[ownerPos]) === state.stepBySeq.get(seq)) {
      ownerPosByResult.set(pos, ownerPos);
      lastResultPosByOwner.set(ownerPos, pos);
    }
  }
  return { order, posBySeq, ownerPosByResult, lastResultPosByOwner, msgBySeq, summarySeqByReplacement };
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

function callsPenro(msg: Host | undefined, callId: string): boolean {
  return msg?.role === 'assistant' && dshBlocks(msg).some(
    block => block.type === 'tool-call' && block.name === 'penro_context' && String(block.id) === callId,
  );
}

function validateToolClosure(index: SurfaceIndex, minPos: number, maxPos: number): void {
  for (let pos = minPos; pos <= maxPos; pos++) {
    const msg = index.msgBySeq.get(index.order[pos]);
    if (msg?.role === 'tool' && (index.ownerPosByResult.get(pos) ?? -1) < minPos) {
      throw Error(`Cannot replace partial tool pair: result ${msg.toolCallId} has its call outside the selected span.`);
    }
    const last = index.lastResultPosByOwner.get(pos);
    if (last !== undefined && last > maxPos) {
      const callId = index.msgBySeq.get(index.order[last])!.toolCallId;
      throw Error(`Cannot replace partial tool pair: call ${callId} has a surviving result outside the selected span.`);
    }
  }
}

function mapSurfaceSpanForSources(
  sources: readonly string[],
  beforeNodes: readonly Node[],
  state: SessionState,
  index: SurfaceIndex,
): { startSeq: number; endSeq: number } {
  const byId = new Map(beforeNodes.map((n) => [n.id, n]));

  let minPos = Infinity;
  let maxPos = -1;
  for (const sourceId of sources) {
    const node = byId.get(sourceId);
    if (!node) throw Error(`Cannot map Penro node ${sourceId} onto DSH session surface.`);
    const positions = nodeSurfacePositions(node, state, index);
    if (!positions.length) throw Error(`Missing DSH sequence mapping for Penro node ${sourceId}.`);
    for (const pos of positions) {
      if (pos < minPos) minPos = pos;
      if (pos > maxPos) maxPos = pos;
    }
  }
  if (maxPos < minPos || !Number.isFinite(minPos)) {
    throw Error('Selected replacement range resolved to an empty DSH surface span.');
  }

  validateToolClosure(index, minPos, maxPos);
  return { startSeq: index.order[minPos], endSeq: index.order[maxPos] };
}

function preflightRequestedChanges(
  changes: unknown,
  beforeNodes: readonly Node[],
  state: SessionState,
  index: SurfaceIndex,
): void {
  if (!Array.isArray(changes)) return;
  const ids = beforeNodes.map((n) => n.id);
  for (const change of changes) {
    if (!change || typeof change !== 'object' || Array.isArray(change)) continue;
    const record = change as Record<string, unknown>;
    const startId = Object.hasOwn(record, 'start_id') ? record.start_id : undefined;
    const rawEndId = Object.hasOwn(record, 'end_id') ? record.end_id : undefined;
    const endId = rawEndId === undefined || rawEndId === null ? startId : rawEndId;
    if (typeof startId !== 'string' || typeof endId !== 'string') continue;
    const sIdx = ids.indexOf(startId);
    const eIdx = ids.indexOf(endId);
    if (sIdx < 0 || eIdx < sIdx) continue; // Let core.replace report its canonical range error.
    const sources = ids.slice(sIdx, eIdx + 1);
    mapSurfaceSpanForSources(sources, beforeNodes, state, index);
  }
}

/** Hosted replacements (including corrections) consume exactly one standalone
 * assistant call. Its persisted startSeq, not the provider ID, identifies it
 * across reloads. Log-only tool/call events do not occupy surface positions. */
function pendingResultSeq(index: SurfaceIndex, pending: PendingSurfaceCommit): number | undefined {
  const self = pending.edits.filter(edit => !edit.insertAfter && edit.endSeq === -1);
  if (self.length !== 1 || !callsPenro(index.msgBySeq.get(self[0].startSeq), pending.callId)) return;
  const ownerPos = index.posBySeq.get(self[0].startSeq);
  if (ownerPos === undefined) return;

  // Only protected anchors can intervene: they stay on the surface when the
  // span is partitioned below. Never search past another prompt or batch.
  for (let pos = ownerPos + 1; pos < index.order.length; pos++) {
    const seq = index.order[pos];
    const msg = index.msgBySeq.get(seq);
    if (isProtectedHostContext(msg)) continue;
    if (index.ownerPosByResult.get(pos) === ownerPos && String(msg?.toolCallId) === pending.callId && msg?.isError !== true)
      return seq;
    return;
  }
  // Still at the live tail: keep the pending edits for the result or a retry.
  throw Error(`Cannot commit DSH surface replacement: missing tool/result seq for call ${pending.callId}.`);
}

function supportsAtomicBatchAppend(session: Host): boolean {
  const surface = session?.surface ?? {};
  return (
    typeof session?.append === 'function' &&
    (session.supportsBatchAppend === true ||
      (session.supportsBatchAppend !== false && 'replaceGeneration' in surface && 'contentGeneration' in surface))
  );
}

function isPreservableBootstrapPrompt(index: SurfaceIndex, segment: number[]): boolean {
  const prompt = segment.length === 1 ? index.msgBySeq.get(segment[0]) : undefined;
  if (prompt?.role !== 'user' || (prompt.source?.kind && prompt.source.kind !== 'user')) return false;
  const isTextOnly =
    typeof prompt.content === 'string' ||
    (Array.isArray(prompt.content) && prompt.content.every((block: Host) => block?.type === 'text'));
  return isTextOnly && textBlocks(prompt.content).length <= 2000;
}

function planSurfaceWrites(
  index: SurfaceIndex,
  state: SessionState,
  pending: PendingSurfaceCommit,
  resultSeq: number,
): SurfaceWrite[] {
  const writes: SurfaceWrite[] = [];
  // Preflight every edit before mutating DSH, including the resolved self span.
  for (const edit of pending.edits) {
    if (edit.insertAfter && edit.summaryNode) continue;
    const rawEndSeq = edit.endSeq === -1 ? resultSeq : edit.endSeq;
    const startSeq = resolveCurrentSeq(state, edit.startSeq, index.posBySeq);
    const endSeq = resolveCurrentSeq(state, rawEndSeq, index.posBySeq);
    const sIdx = startSeq !== undefined ? index.posBySeq.get(startSeq) : undefined;
    const eIdx = endSeq !== undefined ? index.posBySeq.get(endSeq) : undefined;
    if (sIdx === undefined || eIdx === undefined || eIdx < sIdx) {
      throw Error(`DSH surface range [${edit.startSeq}..${rawEndSeq}] is no longer contiguous on the live surface.`);
    }
    validateToolClosure(index, sIdx, eIdx);
  }

  let receiptEmitted = false;
  for (const edit of pending.edits) {
    if (edit.insertAfter && edit.summaryNode) {
      const msg = makeUserMessage(summaryMessage(edit.summaryNode), {
        kind: PLUGIN_SOURCE_KIND,
        replacementId: edit.summaryNode.id,
      });
      writes.push({ message: msg });
      continue;
    }

    const isSelfEnd = edit.endSeq === -1;
    const rawEndSeq = isSelfEnd ? resultSeq : edit.endSeq;
    const startSeq = resolveCurrentSeq(state, edit.startSeq, index.posBySeq);
    const endSeq = resolveCurrentSeq(state, rawEndSeq, index.posBySeq);
    let startIdx = startSeq !== undefined ? index.posBySeq.get(startSeq) ?? -1 : -1;
    const endIdx = endSeq !== undefined ? index.posBySeq.get(endSeq) ?? -1 : -1;
    if (startIdx < 0 || endIdx < 0 || endIdx < startIdx) {
      throw Error(`DSH surface range [${edit.startSeq}..${rawEndSeq}] is no longer contiguous on the live surface.`);
    }

    // Absorb immediately preceding stale Penro notices or tombstones into the self-consuming edit.
    if (isSelfEnd) {
      while (startIdx > 0) {
        const prevMsg = index.msgBySeq.get(index.order[startIdx - 1]);
        if (prevMsg && (isPenroNotice(prevMsg) || isPenroDeleted(prevMsg))) {
          startIdx -= 1;
        } else {
          break;
        }
      }
    }

    // Partition around protected host-managed anchors (system/developer updates, AGENTS.md,
    // runtime-context, skill-catalog) so DSH never re-injects them or loses their cached prefix.
    const spanNodes = index.order.slice(startIdx, endIdx + 1);
    const segments: number[][] = [];
    let currentSeg: number[] = [];
    for (const seq of spanNodes) {
      const msg = index.msgBySeq.get(seq);
      if (msg && isProtectedHostContext(msg)) {
        if (currentSeg.length) {
          segments.push(currentSeg);
          currentSeg = [];
        }
      } else {
        currentSeg.push(seq);
      }
    }
    if (currentSeg.length) segments.push(currentSeg);
    if (!segments.length) continue;

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const isLastSeg = i === segments.length - 1;
      // Preserve a tiny text-only user prompt sitting ahead of protected bootstrap anchors
      // so the entire downstream bootstrap KV prefix stays warm (never skip summaries or images).
      if (!isLastSeg && isPreservableBootstrapPrompt(index, seg)) continue;
      if (isLastSeg && edit.summaryNode) {
        const msg = makeUserMessage(summaryMessage(edit.summaryNode), {
          kind: PLUGIN_SOURCE_KIND,
          replacementId: edit.summaryNode.id,
        });
        writes.push({ message: msg, segment: seg });
      } else if (isLastSeg && isSelfEnd && pending.receipt) {
        // Replace the self-consuming penro_context call+result directly with the user/message receipt.
        // Using user/message (never developer/message) keeps agent/pre-step commits 100% valid in DSH v4 logs.
        const receiptMsg = makeUserMessage(receiptMessage(pending.receipt), {
          kind: PLUGIN_SOURCE_KIND,
          form: 'notice',
          summary: pending.receipt.slice(0, 120),
          isReceipt: true,
        });
        writes.push({ message: receiptMsg, segment: seg });
        receiptEmitted = true;
      } else {
        writes.push({ message: makeDeletedTombstone(), segment: seg });
      }
    }
  }

  if (pending.receipt && !receiptEmitted) {
    const receiptMsg = makeUserMessage(receiptMessage(pending.receipt), {
      kind: PLUGIN_SOURCE_KIND,
      form: 'notice',
      summary: pending.receipt.slice(0, 120),
      isReceipt: true,
    });
    writes.push({ message: receiptMsg });
  }
  return writes;
}

// @signpost dsh-atomic-surface-commit
// Validate every queued surface segment before mutating DSH and publish multi-operation
// replacements atomically via session.append(batch) when supported, falling back to resumable
// per-write appends on older hosts without batch support.
/** Flush queued DSH surfaceOp replacements safely at agent/pre-step (after tool/result settles). */
export function flushPendingSurfaceCommit(
  session: Host,
  state: SessionState,
  _position: { turn: number; step: number } = { turn: 0, step: 0 },
): boolean {
  const pending = state.pendingCommit;
  if (!pending) return false;

  refreshUnseenEvents(session, state);
  const index = buildSurfaceIndex(session, state);
  const stale = pending.adoption && !stagedReplacements.get(state.core)!.canAdopt(pending.adoption.commit);
  const resultSeq = !stale && !pending.writes ? pendingResultSeq(index, pending) : undefined;
  if (stale || (!pending.writes && resultSeq === undefined)) {
    // No result from this batch, or a newer host checkpoint superseded it.
    state.pendingCommit = undefined;
    persistStateBestEffort(state);
    return false;
  }
  if (!pending.writes) {
    // Persist the exact outgoing message IDs before the first append. On a
    // partial write even the owning call may have disappeared from the surface.
    const writes = planSurfaceWrites(index, state, pending, resultSeq!);
    writePersistedState(state.directory, { ...buildPersistedPayload(state), pendingCommit: { ...pending, writes } });
    pending.writes = writes;
  }
  const published = new Set([...index.msgBySeq.values()].map(m => m.id));
  const resolvedOps: { message: Host; segment?: number[] }[] = [];
  const claimedSeqs = new Set<number>();
  for (const { message, segment } of pending.writes) {
    if (published.has(message.id)) continue;
    if (!segment) {
      resolvedOps.push({ message });
      continue;
    }
    const resolvedSeg = segment.map((seq) => resolveCurrentSeq(state, seq, index.posBySeq));
    if (resolvedSeg.some((seq) => seq === undefined)) {
      throw Error('DSH surface changed while publishing a replacement.');
    }
    const liveSeg = resolvedSeg as number[];
    const start = index.posBySeq.get(liveSeg[0]);
    if (
      start === undefined ||
      liveSeg.some((seq, i) => index.order[start + i] !== seq || claimedSeqs.has(seq))
    ) {
      throw Error('DSH surface changed while publishing a replacement.');
    }
    for (const seq of liveSeg) claimedSeqs.add(seq);
    resolvedOps.push({ message, segment: liveSeg });
  }
  const toIntent = (segment?: number[]) =>
    segment
      ? { surfaceOp: { op: 'replace', startSeq: segment[0], endSeq: segment.at(-1)! }, sourceEventSeqs: segment }
      : { surfaceOp: 'append' };
  if (resolvedOps.length > 1 && supportsAtomicBatchAppend(session)) {
    const batch = resolvedOps.map(({ message, segment }) => ['user/message', message, toIntent(segment)]);
    const events = session.append(batch);
    if (Array.isArray(events)) {
      for (const ev of events) recordEventIndex(state, ev);
    }
  } else {
    for (const { message, segment } of resolvedOps) {
      recordEventIndex(state, session.append('user/message', message, toIntent(segment)));
    }
  }
  if (pending.adoption) {
    stagedReplacements.get(state.core)!.adopt(pending.adoption);
    updateNodeCounts(state, state.core.view());
  }
  state.noticeKind = '';
  state.lastAction = pending.receipt.replace(/\s+/g, ' ').slice(0, 48);
  state.pendingCommit = undefined;
  state.lastNoticeSeq = undefined;
  persistStateBestEffort(state);
  return true;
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

    function stateFor(session: Host, agent?: Host, selectedModel?: string, selectedProvider?: string): SessionState {
      const sessionId = String(session.id);
      if (agent) agentBySession.set(sessionId, agent);
      const resolvedAgent = agent ?? agentBySession.get(sessionId);
      const existing = sessions.get(sessionId);
      const settings = modelSettingsFor(session, resolvedAgent, baseOptions, selectedModel, selectedProvider);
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
      upgradePendingCommit(directory, session, persisted);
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
        stepBySeq: new Map(),
        toolCallBySeq: new Map(),
        prunedSourceSeqs: new Set(),
        prunedResultSeqs: new Set(),
        replacedBySeq: new Map(),
        maxSeenSeq: -1,
        pendingCommit: persisted.pendingCommit,
        lastObservedUsageSeq: -1,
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
      const localCompactions = base.localCompactions + live.local_compaction_count;
      const nativeCompactions = base.nativeCompactions + live.native_compaction_count;
      const savedTokens = base.savedTokens + live.savedTokens;
      const offloadCount = base.offloadCount + live.bash_ingress_offload_count;
      const offloadSavedTokens = base.offloadSavedTokens + live.bash_ingress_saved_tokens;
      return {
        ...live,
        local_compaction_count: localCompactions,
        native_compaction_count: nativeCompactions,
        compaction_count: localCompactions + nativeCompactions,
        append_count: base.appendCount + live.append_count,
        fold_count: base.foldCount + live.fold_count,
        delete_count: base.deleteCount + live.delete_count,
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
        return activeContextInstructions(state.core.archive, state.core.fidelityContract);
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
        const key = msg.source?.compactionId !== undefined ? String(msg.source.compactionId) : String(msg.id);
        const prefixIds = Array.isArray(event.sourceEventSeqs)
          ? event.sourceEventSeqs
              .map((seq: number) => state.messageIdBySeq.get(seq))
              .filter((id: string | undefined): id is string => Boolean(id))
          : [];
        state.core.nativeCompacted(
          prefixIds.length
            ? { key, summary: textBlocks(msg.content), prefixIds }
            : undefined,
        );
        state.noticeKind = '';
        state.lastAction = 'Native compaction';
        persistStateBestEffort(state);
      }
    });

    ctx.on?.('agent/pre-step', async function (this: Host, payload: Host, next: () => Promise<Host>) {
      const agent = payload?.agent ?? this?.agent ?? this;
      const session = payload?.session ?? agent?.session;
      if (!session) return next();
      const state = stateFor(session, agent, payload?.modelSelection?.model, payload?.modelSelection?.provider);
      await ensureHydrated(state, session);

      const turn = Number.isSafeInteger(payload?.turn) ? (payload.turn as number) : 0;
      const step = Number.isSafeInteger(payload?.step) ? (payload.step as number) : 0;

      // Flush any surface replacement committed during the immediately preceding penro_context call.
      let flushed = false;
      if (state.pendingCommit) {
        try {
          flushed = flushPendingSurfaceCommit(session, state, { turn, step });
        } catch {
          // Preserve pendingCommit if the surface was concurrently modified instead of crashing the turn.
          flushed = false;
        }
      }

      const decision = await next();
      if (!decision || decision.kind !== 'enter') return decision;

      const incoming: Host[] = Array.isArray(decision.messages) ? decision.messages : [];
      const hasUserPrompt = incoming.some((m) => m?.role === 'user' && m?.source?.kind === 'user');
      if (hasUserPrompt) state.newTurn = true;

      // Short-circuit frozen sessions before running full sync/archive I/O.
      if (state.frozen || state.pendingCommit?.writes) {
        // Never import a partially published summary as a new raw message.
        return decision;
      }

      syncSessionMessages(session, state);
      if (flushed) {
        // Keep state.newTurn intact if a user prompt arrived on the same step as a flush.
        return decision;
      }

      const transient = state.core.buildTransientNotice(state.newTurn);
      state.newTurn = false;
      const nextKind = classifyNoticeKind(transient);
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
    });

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
        const paper = state.core.preset === 'paper-v1';
        const saved = state.core.maybeOffloadToolOutput({
          toolName: String(exec.name ?? ''),
          path: filePath,
          command:
            typeof args.command === 'string'
              ? args.command
              : !paper && typeof args.cmd === 'string'
                ? args.cmd
                : undefined,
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
        const parsed = parsePenroContextArgs(args);
        const session = exec?.agent?.session;
        if (!session) throw Error('penro_context requires an active DSH session');
        const state = stateFor(session, exec.agent);
        await ensureHydrated(state, session);

        // Flush any unapplied surface edit before computing the current map.
        flushPendingSurfaceCommit(session, state);
        const before = syncSessionMessages(session, state);

        const callId = String(exec.callId);
        const surfaceIndex = buildSurfaceIndex(session, state);
        const tail = exec.parent === undefined ? findOpenCallNode(before, callId) : undefined;
        const ownerId = tail?.messages?.[0]?.id;
        const ownerSeq = ownerId === undefined ? undefined : state.seqByMessageId.get(ownerId);
        const activeSeq = ownerSeq !== undefined && callsPenro(surfaceIndex.msgBySeq.get(ownerSeq), callId)
          ? ownerSeq : undefined;

        if (parsed.action === 'find') {
          const self = activeSeq === undefined ? undefined : tail;
          const text = formatLookupText(self?.id, state.core.find(parsed.queries as string[]));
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

        if (!Array.isArray(parsed.changes) || !parsed.changes.length) throw Error('No selected changes');
        if (activeSeq === undefined) throw Error('Run replace alone as a direct penro_context call in the current DSH step.');
        const changes = parsed.changes as Replacement[];
        preflightRequestedChanges(changes, before, state, surfaceIndex);

        const result = stagedReplacements.get(state.core)!.prepare(changes, callId);
        const afterById = new Map(result.messages.map((n) => [n.id, n]));
        const mappedEdits: PendingEdit[] = result.changes.map((edit) => {
          const summaryNode = edit.replacement ? afterById.get(edit.replacement) : undefined;
          if (edit.insertAfter) {
            return { startSeq: -1, endSeq: -1, replacement: edit.replacement, insertAfter: true, summaryNode };
          }
          const span = mapSurfaceSpanForSources(edit.sources, before, state, surfaceIndex);
          return {
            startSeq: span.startSeq,
            endSeq: span.endSeq === activeSeq ? -1 : span.endSeq,
            replacement: edit.replacement,
            summaryNode,
          };
        });

        state.pendingCommit = {
          callId,
          edits: mappedEdits,
          receipt: result.receipt,
          adoption: { commit: result.commit, event: result.event },
        };
        try {
          writePersistedState(state.directory, buildPersistedPayload(state));
        } catch (error) {
          state.pendingCommit = undefined;
          throw error;
        }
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
