import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { hostInternals, type PendingPolicyCommit } from '../src/host-internals.ts';
import { canonicalJson, messageSemanticFingerprint } from '../src/runtime.ts';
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
import type { Preset } from '../src/presets.ts';
import { summaryMessage, receiptMessage } from '../src/prompts.ts';
import { formatHits } from '../src/lookup.ts';
import { parsePenroContextArgs, tool } from '../src/tool.ts';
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
  expectedFingerprints?: string[];
  preservedSeqs?: number[];
}

interface PendingSurfaceCommit {
  phase?: 'prepared' | 'adopted';
  callId: string;
  edits: PendingEdit[];
  receipt: string;
  txId?: string;
  commit?: string;
  replaceGeneration?: number;
  contentGeneration?: number;
  originTurn?: number;
  originStep?: number;
  originSeq?: number;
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
  stateRevision?: number;
  ownerId?: string;
  abandonedCalls?: string[];
  publishedSummaryTxByReplacement?: Record<string, string>;
  publishedSummaryMsgByReplacement?: Record<string, string>;
  canceledReplacements?: string[];
  preset?: Preset;
  pendingCommit?: PendingSurfaceCommit;
  telemetry?: PersistedTelemetry;
  lastNativeCheckpointSeq?: number;
}

interface PersistedReadResult {
  state: PersistedDshState;
  readError?: string;
}

interface SessionState {
  sessionId: string;
  instanceToken: symbol;
  ownerId: string;
  expectedDiskOwnerId?: string;
  diskRevision: number;
  disposed: boolean;
  isActive: () => boolean;
  stateReadError?: string;
  maxSeenSeq: number;
  contiguousIndexedSeq: number;
  publishedSummaryTxByReplacement: Map<string, string>;
  publishedSummaryMsgByReplacement: Map<string, string>;
  canceledReplacements: Set<string>;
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
  syncedContentByMessageId: Map<string, MessageContent>;
  imageOffloadedSeqs: Set<number>;
  imageOffloadedIndexesBySeq: Map<number, Set<number>>;
  imageOffloadedMessageIds: Set<string>;
  prunedResultSeqs: Set<number>;
  prunedResultDigestBySeq: Map<number, string>;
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
const ACTIVE_INSTANCE_REGISTRY_KEY = Symbol.for('penro-loop.dsh.activeInstanceByDirectory');

function activeInstanceRegistry(): Map<string, symbol> {
  const g = globalThis as Record<symbol, unknown>;
  let registry = g[ACTIVE_INSTANCE_REGISTRY_KEY] as Map<string, symbol> | undefined;
  if (!(registry instanceof Map)) {
    registry = new Map<string, symbol>();
    g[ACTIVE_INSTANCE_REGISTRY_KEY] = registry;
  }
  return registry;
}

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

function isValidImageOffloadTransition(
  expectedContent: unknown,
  liveContent: unknown,
  allowedIndexes?: ReadonlySet<number>,
): boolean {
  if (!Array.isArray(expectedContent) || !Array.isArray(liveContent)) return false;
  if (expectedContent.length !== liveContent.length) return false;
  let imageIndex = 0;
  let transitioned = false;
  for (let i = 0; i < expectedContent.length; i++) {
    const exp = expectedContent[i] as Host | undefined;
    const cur = liveContent[i] as Host | undefined;
    if (exp?.type === 'image' && cur?.type === 'image') {
      const idx = imageIndex++;
      if (canonicalJson(exp) === canonicalJson(cur)) continue;
      if (exp.offloaded === true || cur.offloaded !== true) return false;
      if (allowedIndexes !== undefined && !allowedIndexes.has(idx)) return false;
      transitioned = true;
      continue;
    }
    if (canonicalJson(exp) !== canonicalJson(cur)) return false;
  }
  return transitioned;
}

function hasOffloadedImage(message: Host): boolean {
  return dshBlocks(message).some((block) => block?.type === 'image' && block.offloaded === true);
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

const pendingByReplacement = new WeakMap<PendingSurfaceCommit, Map<string, PendingEdit>>();

function editsByReplacement(pending: PendingSurfaceCommit): Map<string, PendingEdit> {
  let edits = pendingByReplacement.get(pending);
  if (!edits) {
    edits = new Map();
    for (const edit of pending.edits) if (edit.replacement) edits.set(edit.replacement, edit);
    pendingByReplacement.set(pending, edits);
  }
  return edits;
}

function isOwnedPenroSummary(
  msg: Host, seq: number | undefined, session: Host, state: SessionState, seen?: Set<string>,
): boolean {
  if (!isPenroSummary(msg)) return false;
  const { sessionId, replacementId, txId } = msg.source;
  if (typeof sessionId === 'string' ? sessionId !== state.sessionId :
      seq === undefined || seq < inheritedEventCutoff(session)) return false;
  if (state.canceledReplacements.has(replacementId)) return false;
  const owner = state.publishedSummaryTxByReplacement.get(replacementId);
  const messageId = state.publishedSummaryMsgByReplacement.get(replacementId);
  if ((owner !== undefined && txId !== owner) || (messageId !== undefined && String(msg.id) !== messageId))
    return false;
  const pending = state.pendingCommit;
  const inPending = Boolean(pending && editsByReplacement(pending).has(replacementId));
  if (inPending) {
    if (pending!.txId && txId !== pending!.txId) return false;
  } else if (owner === undefined) {
    if (!hostInternals.get(state.core)?.isActiveReplacement(replacementId)) return false;
  }
  if (seen?.has(replacementId)) return false;
  seen?.add(replacementId);
  return true;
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

function readPersistedState(directory: string): PersistedReadResult {
  const path = join(directory, STATE_FILE);
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') return { state: { frozen: false } };
    return {
      state: { frozen: false },
      readError: err instanceof Error ? err.message : String(err),
    };
  }
  try {
    const parsed = JSON.parse(raw) as Host;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { state: { frozen: false }, readError: 'Invalid persisted DSH state payload' };
    }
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
        ? { phase: 'adopted', ...parsed.pendingCommit }
        : undefined;
    return {
      state: {
        frozen: Boolean(parsed?.frozen),
        stateRevision: Number.isSafeInteger(parsed?.stateRevision) && parsed.stateRevision >= 0
          ? parsed.stateRevision : undefined,
        ownerId: typeof parsed?.ownerId === 'string' ? parsed.ownerId : undefined,
        abandonedCalls: Array.isArray(parsed.abandonedCalls) ? parsed.abandonedCalls : undefined,
        publishedSummaryTxByReplacement: parsed.publishedSummaryTxByReplacement,
        publishedSummaryMsgByReplacement: parsed.publishedSummaryMsgByReplacement,
        canceledReplacements: Array.isArray(parsed.canceledReplacements) ? parsed.canceledReplacements : undefined,
        preset: normalizePreset(parsed?.preset),
        pendingCommit,
        telemetry,
        lastNativeCheckpointSeq: Number.isSafeInteger(parsed?.lastNativeCheckpointSeq)
          ? parsed.lastNativeCheckpointSeq : undefined,
      },
    };
  } catch (err) {
    return {
      state: { frozen: false },
      readError: err instanceof Error ? err.message : String(err),
    };
  }
}

function writePersistedState(directory: string, data: PersistedDshState): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const target = join(directory, STATE_FILE);
  const tmp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data) + '\n', { mode: 0o600 });
    renameSync(tmp, target);
  } catch (error) {
    safeRead(() => rmSync(tmp, { force: true }));
    throw error;
  }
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
    stateRevision: state.diskRevision + 1,
    ownerId: state.ownerId,
    publishedSummaryTxByReplacement: Object.fromEntries(state.publishedSummaryTxByReplacement),
    publishedSummaryMsgByReplacement: Object.fromEntries(state.publishedSummaryMsgByReplacement),
    ...(state.canceledReplacements.size ? { canceledReplacements: [...state.canceledReplacements] } : {}),
    ...(state.abandonedCalls.size ? { abandonedCalls: [...state.abandonedCalls] } : {}),
    ...(state.preset ? { preset: state.preset } : {}),
    ...(state.pendingCommit ? { pendingCommit: state.pendingCommit } : {}),
    telemetry,
    ...(state.hydrated || state.lastHydratedCheckpointSeq >= 0 || !state.legacyNativeCount
      ? { lastNativeCheckpointSeq: state.lastHydratedCheckpointSeq } : {}),
  };
}

function writeOwnedState(state: SessionState, overrides?: Partial<PersistedDshState>): void {
  const payload: PersistedDshState = { ...buildPersistedPayload(state), ...(overrides ?? {}) };
  payload.stateRevision = state.diskRevision + 1;
  payload.ownerId = state.ownerId;
  writePersistedState(state.directory, payload);
  state.diskRevision = payload.stateRevision;
  state.expectedDiskOwnerId = state.ownerId;
}

function persistStateBestEffort(state: SessionState): void {
  if (state.disposed || state.isActive?.() === false || state.stateReadError) return;
  try {
    const onDisk = readPersistedState(state.directory);
    if (onDisk.readError) return;
    const diskRev = onDisk.state.stateRevision ?? 0;
    if (diskRev > state.diskRevision ||
        (onDisk.state.ownerId && onDisk.state.ownerId !== state.expectedDiskOwnerId)) {
      state.disposed = true;
      return;
    }
    writeOwnedState(state);
  } catch {
    // Best-effort telemetry persistence must never crash an active agent turn.
  }
}

function seedSyncedContentFromPending(state: SessionState, pending: PendingSurfaceCommit | undefined): void {
  for (const edit of pending?.edits ?? []) {
    edit.expectedFingerprints?.forEach((fp, i) => {
      const id = edit.expectedMessageIds?.[i];
      const expectedMsg = parseExpectedMessage(fp);
      if (id && expectedMsg && !state.syncedContentByMessageId.has(id))
        state.syncedContentByMessageId.set(id, structuredClone(expectedMsg.content));
    });
  }
}

function drainHydratedCheckpoints(state: SessionState): void {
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
}

function recoverPersistedState(state: SessionState): boolean {
  if (!state.stateReadError) return true;
  const { state: persisted, readError } = readPersistedState(state.directory);
  if (readError) {
    state.stateReadError = readError;
    return false;
  }
  state.stateReadError = undefined;
  state.diskRevision = Math.max(state.diskRevision, persisted.stateRevision ?? 0);
  if (persisted.ownerId !== undefined) state.expectedDiskOwnerId = persisted.ownerId;
  state.frozen = persisted.frozen;
  if (persisted.preset) {
    state.preset = persisted.preset;
    state.core.setPreset(persisted.preset);
  }
  for (const call of persisted.abandonedCalls ?? []) state.abandonedCalls.add(call);
  for (const [k, v] of Object.entries(persisted.publishedSummaryTxByReplacement ?? {})) {
    if (!state.publishedSummaryTxByReplacement.has(k)) state.publishedSummaryTxByReplacement.set(k, v);
  }
  for (const [k, v] of Object.entries(persisted.publishedSummaryMsgByReplacement ?? {})) {
    if (!state.publishedSummaryMsgByReplacement.has(k)) state.publishedSummaryMsgByReplacement.set(k, v);
  }
  for (const id of persisted.canceledReplacements ?? []) state.canceledReplacements.add(id);
  if (!state.pendingCommit && persisted.pendingCommit) {
    state.pendingCommit = persisted.pendingCommit;
    seedSyncedContentFromPending(state, state.pendingCommit);
  }
  if (persisted.telemetry) {
    state.persistedTelemetry = { ...persisted.telemetry };
  }
  if (persisted.lastNativeCheckpointSeq !== undefined) {
    state.lastHydratedCheckpointSeq = Math.max(state.lastHydratedCheckpointSeq, persisted.lastNativeCheckpointSeq);
    state.legacyNativeCount = 0;
  } else if (persisted.telemetry?.nativeCompactions) {
    state.legacyNativeCount = Math.max(state.legacyNativeCount, persisted.telemetry.nativeCompactions);
  }
  if (state.hydrated) drainHydratedCheckpoints(state);
  return true;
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
  if (Number.isSafeInteger(event.seq)) state.maxSeenSeq = Math.max(state.maxSeenSeq, event.seq);
  if (event.type === 'compaction/prune' && Array.isArray(event.data?.shadowedSeqs)) {
    for (const seq of event.data.shadowedSeqs) if (Number.isSafeInteger(seq)) state.prunedSourceSeqs.add(seq);
  }
  if (event.type === 'image/offload' && Array.isArray(event.data?.targets)) {
    for (const target of event.data.targets) {
      if (!Number.isSafeInteger(target?.seq)) continue;
      state.imageOffloadedSeqs.add(target.seq);
      if (Array.isArray(target.imageIndexes)) {
        const indexes = state.imageOffloadedIndexesBySeq.get(target.seq) ?? new Set<number>();
        for (const idx of target.imageIndexes) {
          if (Number.isSafeInteger(idx) && idx >= 0) indexes.add(idx);
        }
        state.imageOffloadedIndexesBySeq.set(target.seq, indexes);
      }
      const id = state.messageIdBySeq.get(target.seq);
      if (id && state.seqByMessageId.get(id) === target.seq) state.imageOffloadedMessageIds.add(id);
    }
  }
  const msg = extractMessageFromEvent(event);
  if (event.surfaceOp?.op === 'replace' && Array.isArray(event.sourceEventSeqs) &&
      event.sourceEventSeqs.length === 1 && Number.isSafeInteger(event.sourceEventSeqs[0]) &&
      Number.isSafeInteger(event.seq)) {
    const source = event.sourceEventSeqs[0];
    state.replacedBySeq.set(source, event.seq);
    if (event.type === 'tool/result' && msg?.role === 'tool' && state.prunedSourceSeqs.has(source) &&
        state.messageIdBySeq.get(source) === String(msg.id) &&
        state.toolCallBySeq.get(source) === String(msg.toolCallId) && !state.prunedResultSeqs.has(event.seq)) {
      state.prunedResultSeqs.add(event.seq);
      state.prunedResultDigestBySeq.set(event.seq, canonicalJson(msg.content));
    }
  }
  if (msg?.id !== undefined && Number.isSafeInteger(event.seq)) {
    const id = String(msg.id);
    if (event.seq >= (state.seqByMessageId.get(id) ?? -1)) {
      state.seqByMessageId.set(id, event.seq);
      if (state.imageOffloadedSeqs.has(event.seq)) state.imageOffloadedMessageIds.add(id);
      else state.imageOffloadedMessageIds.delete(id);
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
    if (replacement === undefined || replacement <= seq || !state.prunedResultSeqs.has(replacement) ||
        !id || state.messageIdBySeq.get(replacement) !== id) return undefined;
    seq = replacement;
  }
  return undefined;
}

function inheritedEventCutoff(session: Host | undefined): number {
  const n = session?.inheritedEventCount;
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

function hydrateFromEvents(state: SessionState, events: Host[], session?: Host, complete = true, fullLog = true): void {
  if (!state.isActive()) return;
  recoverPersistedState(state);
  const inheritedCutoff = inheritedEventCutoff(session);
  for (const event of events) {
    recordEventIndex(state, event);
    const seq = Number.isSafeInteger(event?.seq) ? (event.seq as number) : -1;
    if (fullLog && seq === state.contiguousIndexedSeq + 1) state.contiguousIndexedSeq = seq;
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
    state.hydrated = true;
    if (!state.stateReadError) {
      drainHydratedCheckpoints(state);
      if (state.isActive()) persistStateBestEffort(state);
    }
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
    hydrateFromEvents(state, events, session, typeof session?.readEvents !== 'function', false);
  }
}

async function ensureHydrated(state: SessionState, session: Host): Promise<void> {
  if (state.hydrated) return;
  if (typeof session?.readEvents === 'function') {
    if (!state.hydrating) {
      state.hydrating = Promise.resolve(session.readEvents())
        .then((events: Host[]) => {
          if (!state.isActive()) return;
          hydrateFromEvents(state, Array.isArray(events) ? events : [], session, true);
        })
        .catch((err) => {
          if (!state.isActive()) return;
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
export function publicMessage(message: Host, core: PenroLoop, ownedSummary = true): Message {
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
          .map((b) => {
            const args = safeParseJson(b.arguments ?? {});
            const serialized = typeof args === 'string' ? b.arguments : canonicalJson(args);
            return [String(b.id), `${b.name} ${serialized}`];
          }),
      )
    : undefined;
  const bodyContent =
    isAssistant && calls.length && blocks.some((b) => b.type !== 'tool-call' && b.type !== 'reasoning')
      ? canonicalJson(blocks.filter((b) => b.type !== 'tool-call' && b.type !== 'reasoning'))
      : undefined;

  let replacement: string | undefined;
  if (isPenroSummary(message)) {
    const candidate = String(message.source.replacementId);
    // Guard forked/inherited summaries whose parent archive does not belong to this session.
    if (ownedSummary && core.historicalNode(candidate)?.text !== undefined) {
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
  const liveResults = new Set<string>();
  const open = new Set<string>();
  for (const msg of derived) {
    if (msg.role === 'assistant') {
      for (const block of dshBlocks(msg)) if (block.type === 'tool-call') open.add(String(block.id));
    } else if (msg.role === 'tool') {
      liveResults.add(String(msg.toolCallId));
      open.delete(String(msg.toolCallId));
    } else if (isDshCompactionCheckpoint(msg) && !publicMessage(msg, state.core).replacement) {
      // The checkpoint may have landed while this adapter was detached.
      for (const call of open) state.abandonedCalls.add(call);
      open.clear();
    }
  }
  const abandoned = new Set(state.abandonedCalls);
  for (const call of liveResults) abandoned.delete(call);
  const records: Message[] = [];
  const downgradeIds = new Set<string>();
  const contents = new Map<string, MessageContent>();
  const seenOwnedReplacements = new Set<string>();
  for (const msg of derived) {
    if (isPenroNotice(msg) || isPenroDeleted(msg) || isProtectedHostContext(msg)) continue;
    const seq = state.seqByMessageId.get(String(msg.id));
    const ownedSummary = isOwnedPenroSummary(msg, seq, session, state, seenOwnedReplacements);
    let projected = msg;
    if (abandoned.size && msg.role === 'assistant' &&
        dshBlocks(msg).some((b) => b.type === 'tool-call' && abandoned.has(String(b.id)))) {
      const content = dshBlocks(msg).filter((b) => b.type !== 'tool-call' || !abandoned.has(String(b.id)));
      if (!content.length) continue;
      projected = { ...msg, content };
    }
    const record = publicMessage(projected, state.core, ownedSummary);
    const previous = state.syncedContentByMessageId.get(record.id);
    const pruned = seq !== undefined && state.prunedResultSeqs.has(seq) && msg.role === 'tool' &&
      state.prunedResultDigestBySeq.get(seq) === canonicalJson(msg.content);
    const offloaded = (seq !== undefined ? state.imageOffloadedSeqs.has(seq) :
      state.imageOffloadedMessageIds.has(record.id)) || hasOffloadedImage(msg);
    const allowedIndexes = seq !== undefined ? state.imageOffloadedIndexesBySeq.get(seq) : undefined;
    if (offloaded && previous !== undefined &&
        isValidImageOffloadTransition(previous, record.content, allowedIndexes)) {
      if (seq !== undefined) state.imageOffloadedSeqs.add(seq);
      state.imageOffloadedMessageIds.add(record.id);
      downgradeIds.add(record.id);
    } else if (pruned) {
      downgradeIds.add(record.id);
    }
    contents.set(record.id, structuredClone(record.content));
    records.push(record);
  }
  const nodes = downgradeIds.size
    ? hostInternals.get(state.core)!.sync(records, downgradeIds)
    : state.core.sync(records);
  for (const [id, content] of contents) state.syncedContentByMessageId.set(id, content);
  updateNodeCounts(state, nodes);
  return nodes;
}

interface SummaryEntry {
  seq: number;
  txId?: string;
  callId?: string;
  sessionId?: string;
}

interface SurfaceIndex {
  order: number[];
  posBySeq: Map<number, number>;
  msgs: Host[];
  msgBySeq: Map<number, Host>;
  summarySeqByReplacement: Map<string, number>;
  summaryEntriesByReplacement: Map<string, SummaryEntry[]>;
  callsAtPos: Map<number, string[]>;
  resultCallAtPos: Map<number, string>;
  resultPositionsByCallId: Map<string, number[]>;
}

function buildSurfaceIndex(session: Host, state: SessionState): SurfaceIndex {
  const nodes = session.surface?.nodes;
  const order: number[] = Array.isArray(nodes) ? [...nodes] : [];
  const posBySeq = new Map<number, number>();
  const msgBySeq = new Map<number, Host>();
  const msgs: Host[] = typeof session?.deriveMessages === 'function' ? session.deriveMessages() : [];
  const derivedById = new Map(msgs.map((msg) => [String(msg.id), msg]));
  const seenOwnedReplacements = new Set<string>();
  const summarySeqByReplacement = new Map<string, number>();
  const summaryEntriesByReplacement = new Map<string, SummaryEntry[]>();
  const callsAtPos = new Map<number, string[]>();
  const resultCallAtPos = new Map<number, string>();
  const resultPositionsByCallId = new Map<string, number[]>();
  for (const [pos, seq] of order.entries()) {
    posBySeq.set(seq, pos);
    // Recover missed events on attach, preferring the live rendering of each message.
    const event = typeof session.eventAt === 'function' ? session.eventAt(seq) : undefined;
    if (event) recordEventIndex(state, event);
    const id = state.messageIdBySeq.get(seq);
    const msg = (id === undefined ? undefined : derivedById.get(id)) ?? (event && extractMessageFromEvent(event));
    if (!msg) continue;
    msgBySeq.set(seq, msg);
    if (msg.role === 'assistant') {
      const calls = dshBlocks(msg).filter((b) => b.type === 'tool-call' && b.id !== undefined)
        .map((b) => String(b.id));
      if (calls.length) callsAtPos.set(pos, calls);
    } else if (msg.role === 'tool' && msg.toolCallId !== undefined) {
      const callId = String(msg.toolCallId);
      resultCallAtPos.set(pos, callId);
      const positions = resultPositionsByCallId.get(callId) ?? [];
      positions.push(pos);
      resultPositionsByCallId.set(callId, positions);
    } else if (isOwnedPenroSummary(msg, seq, session, state, seenOwnedReplacements)) {
      const { replacementId, txId, callId, sessionId } = msg.source;
      summarySeqByReplacement.set(replacementId, seq);
      const entries = summaryEntriesByReplacement.get(replacementId) ?? [];
      entries.push({ seq, txId, callId, sessionId });
      summaryEntriesByReplacement.set(replacementId, entries);
    } else if (isDshCompactionCheckpoint(msg)) {
      const key = msg.source?.compactionId !== undefined ? String(msg.source.compactionId) : String(msg.id);
      const repl = state.core.replacementFor(key);
      if (repl) summarySeqByReplacement.set(repl, seq);
    }
  }
  return { order, posBySeq, msgs, msgBySeq, summarySeqByReplacement, summaryEntriesByReplacement,
    callsAtPos, resultCallAtPos, resultPositionsByCallId };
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
    for (const callId of index.callsAtPos.get(p) ?? []) callsInside.add(callId);
    const result = index.resultCallAtPos.get(p);
    if (result !== undefined) resultsInside.add(result);
  }
  // Ensure no tool/result inside the span loses its owning assistant call outside, and no call inside strands a result outside.
  for (const callId of resultsInside) {
    if (!callsInside.has(callId)) {
      throw Error(`Cannot replace partial tool pair: result ${callId} has its call outside the selected span.`);
    }
  }
  for (const callId of callsInside) {
    if (callId === activeCallId) continue;
    if (!resultsInside.has(callId)) {
      throw Error(`Cannot replace partial tool pair: call ${callId} has no result inside the selected span.`);
    }
    const positions = index.resultPositionsByCallId.get(callId) ?? [];
    if (positions.some((pos) => pos < minPos || pos > maxPos)) {
      throw Error(`Cannot replace partial tool pair: call ${callId} has a surviving result outside the selected span.`);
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

function isPreservableBootstrapPrompt(index: SurfaceIndex, segment: number[]): boolean {
  const prompt = segment.length === 1 ? index.msgBySeq.get(segment[0]) : undefined;
  if (prompt?.role !== 'user' || (prompt.source?.kind && prompt.source.kind !== 'user')) return false;
  const isTextOnly = typeof prompt.content === 'string' ||
    (Array.isArray(prompt.content) && prompt.content.every((block) => block?.type === 'text'));
  return isTextOnly && textBlocks(prompt.content).length <= 2000;
}

// Preflight and publication must agree on protected anchors, notices and receipts.
function planSurfaceOperations(index: SurfaceIndex, spans: SurfaceSpan[], receipt: boolean) {
  const parts: SurfacePart[] = [];
  const preservedSeqs = new Set<number>();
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
      if (isPreservableBootstrapPrompt(index, segment)) preservedSeqs.add(segment[0]);
      else if (segment.length) parts.push({ seqs: segment, kind: 'delete' });
      segment = [];
    }
    if (!segment.length) continue;
    const next = index.msgBySeq.get(index.order[span.end + 1]);
    if (!span.self && next && isProtectedHostContext(next) && isPreservableBootstrapPrompt(index, segment)) {
      preservedSeqs.add(segment[0]);
      if (span.summary) parts.push({ seqs: [], kind: 'summary', summaryNode: span.summaryNode });
      continue;
    }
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
  return { parts, preservedSeqs };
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
): { edits: Omit<PendingEdit, 'replacement'>[]; retainedNodeIds: Set<string> } {
  const retainedNodeIds = new Set<string>();
  const empty = { edits: [], retainedNodeIds };
  if (!Array.isArray(changes) || !changes.length) return empty;
  const tailIndex = beforeNodes.length - 1;
  const tail = beforeNodes.at(-1);
  if (!tail?.messages?.[0]?.calls?.includes(activeCallId)) return empty; // Core rejects a missing self call.

  // Hosted corrections only replace the executing call. Ordinary changes also
  // consume that call in a final deletion, with its result arriving after execute.
  const firstChange = changes[0];
  const correction =
    state.core.preset === 'experimental' &&
    Boolean(firstChange && typeof firstChange === 'object' && !Array.isArray(firstChange) &&
      Object.hasOwn(firstChange, 'correction') && (firstChange as Record<string, unknown>).correction === true);
  if (correction && changes.length !== 1) return empty;

  const positionsById = new Map(beforeNodes.map((n, i) => [n.id, i]));
  const normalizedRanges: { start: number; end: number; summary: boolean }[] = [];
  if (!correction) {
    const claimedNodes = new Set<number>([tailIndex]);
    for (const change of changes) {
      if (!change || typeof change !== 'object' || Array.isArray(change)) return empty;
      const record = change as Record<string, unknown>;
      const startId = Object.hasOwn(record, 'start_id') ? record.start_id : undefined;
      const rawEndId = Object.hasOwn(record, 'end_id') ? record.end_id : undefined;
      const endId = rawEndId === undefined || rawEndId === null ? startId : rawEndId;
      if (typeof startId !== 'string' || typeof endId !== 'string') return empty;
      const start = positionsById.get(startId);
      const end = positionsById.get(endId);
      if (start === undefined || end === undefined || end < start) return empty; // Core reports the range error.
      for (let i = start; i <= end; i++) {
        if (claimedNodes.has(i)) return empty; // Core reports overlapping or self-consuming ranges.
        claimedNodes.add(i);
      }
      const text = Object.hasOwn(record, 'text') ? record.text : undefined;
      normalizedRanges.push({ start, end, summary: text !== null });
    }
  }

  const index = buildSurfaceIndex(session, state);
  const spans: SurfaceSpan[] = [];
  const claimedSurfacePos = new Set<number>();
  function mapSpan(nodes: readonly Node[], self: boolean, summary: boolean): boolean {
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
    for (let pos = start; pos <= end; pos++) {
      if (claimedSurfacePos.has(pos)) return false;
      claimedSurfacePos.add(pos);
    }
    validateToolClosure(index, start, end, activeCallId);
    spans.push({ start, end, self, summary });
    return true;
  }

  for (const range of normalizedRanges) {
    if (!mapSpan(beforeNodes.slice(range.start, range.end + 1), false, range.summary)) return empty;
  }
  if (!mapSpan([tail], true, correction)) return empty;
  const { parts, preservedSeqs } = planSurfaceOperations(index, spans, true);
  requireAtomicAppend(session, parts.length);
  if (preservedSeqs.size) for (const node of beforeNodes) {
    const positions = nodeSurfacePositions(node, state, index);
    if (positions.length && positions.every((pos) => preservedSeqs.has(index.order[pos])))
      retainedNodeIds.add(node.id);
  }
  const edits = spans.map(({ start, end, self }) => {
    const expectedSeqs = spanMessageSeqs(index, start, end);
    return {
      startSeq: index.order[start],
      endSeq: self ? -1 : index.order[end],
      expectedSeqs,
      expectedMessageIds: expectedSeqs.map((seq) => String(index.msgBySeq.get(seq)!.id)),
      expectedFingerprints: expectedSeqs.map((seq) => {
        const msg = index.msgBySeq.get(seq)!;
        return messageSemanticFingerprint(publicMessage(msg, state.core, isOwnedPenroSummary(msg, seq, session, state)));
      }),
      preservedSeqs: expectedSeqs.filter((seq) => preservedSeqs.has(seq)),
    };
  });
  return { edits, retainedNodeIds };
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

function recordCanceled(
  state: SessionState, pending: PendingSurfaceCommit, published?: ReadonlySet<string>,
): void {
  for (const edit of pending.edits) {
    if (!edit.replacement) continue;
    if (published?.has(edit.replacement)) continue;
    // Never poison IDs that were never adopted into core (so nextId can reuse them safely).
    if (!state.core.historicalNode(edit.replacement)) continue;
    state.canceledReplacements.add(edit.replacement);
  }
}

function recordInactiveCanceled(state: SessionState, pending: PendingSurfaceCommit): void {
  const internal = hostInternals.get(state.core);
  for (const edit of pending.edits) {
    if (!edit.replacement) continue;
    if (state.publishedSummaryTxByReplacement.has(edit.replacement)) continue;
    if (internal?.isActiveReplacement(edit.replacement)) continue;
    if (!state.core.historicalNode(edit.replacement)) continue;
    state.canceledReplacements.add(edit.replacement);
  }
}

function reconcileStaleCommit(session: Host, state: SessionState, sync = true): false {
  const pending = state.pendingCommit;
  if (pending) {
    recordCanceled(state, pending);
    hostInternals.get(state.core)?.discardPending(pending.callId, pending.commit);
  }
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

function pendingSpanStillLive(pending: PendingSurfaceCommit, replacementId: string, index: SurfaceIndex, state: SessionState) {
  const edit = editsByReplacement(pending).get(replacementId);
  if (!edit || edit.insertAfter) return false;
  return resolveCurrentSeq(state, edit.startSeq, index.posBySeq) !== undefined &&
    (edit.endSeq === -1 || resolveCurrentSeq(state, edit.endSeq, index.posBySeq) !== undefined);
}

function isSummaryPublishedForPending(
  pending: PendingSurfaceCommit, replacementId: string, index: SurfaceIndex, session: Host, state: SessionState,
): boolean {
  const entries = index.summaryEntriesByReplacement.get(replacementId) ?? [];
  return entries.some((entry) => {
    if (pending.txId) return entry.txId === pending.txId;
    if (entry.seq < inheritedEventCutoff(session)) return false;
    return pending.originSeq === undefined ? !pendingSpanStillLive(pending, replacementId, index, state) :
      entry.seq > pending.originSeq;
  });
}

function hasPendingReceipt(pending: PendingSurfaceCommit, index: SurfaceIndex, session: Host, state: SessionState): boolean {
  return index.msgs.some((msg) => {
    if (msg.source?.kind !== PLUGIN_SOURCE_KIND || msg.source?.isReceipt !== true) return false;
    if (pending.txId) return msg.source.txId === pending.txId;
    const seq = state.seqByMessageId.get(String(msg.id));
    return seq !== undefined && seq >= inheritedEventCutoff(session) &&
      (msg.source.callId === pending.callId || textBlocks(msg.content) === receiptMessage(pending.receipt));
  });
}

function pendingApplied(pending: PendingSurfaceCommit, index: SurfaceIndex, session: Host, state: SessionState): boolean {
  const receipt = hasPendingReceipt(pending, index, session, state);
  const summaries = [...editsByReplacement(pending).keys()];
  const allSummariesPublished = summaries.every((id) =>
    isSummaryPublishedForPending(pending, id, index, session, state));
  if (!allSummariesPublished || index.msgs.some((msg) => callsTool(msg, pending.callId) ||
      (msg.role === 'tool' && String(msg.toolCallId) === pending.callId))) return false;
  if (pending.txId) {
    if (!receipt) return false;
    for (const edit of pending.edits) {
      if (edit.insertAfter) continue;
      const preserved = new Set(edit.preservedSeqs);
      if ((edit.expectedSeqs ?? [edit.startSeq, edit.endSeq]).some((seq) => seq >= 0 &&
          !preserved.has(seq) && resolveCurrentSeq(state, seq, index.posBySeq) !== undefined)) return false;
    }
  }
  return receipt || summaries.length > 0;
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

function parseExpectedMessage(raw: string): Message | undefined {
  const parsed = safeParseJson(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const candidate = parsed as Record<string, unknown>;
  if (typeof candidate.id !== 'string' || typeof candidate.role !== 'string' || !('content' in candidate))
    return undefined;
  return candidate as unknown as Message;
}

function hasValidExpectations(edit: PendingEdit): boolean {
  return Boolean(edit.insertAfter) || Boolean(
    edit.expectedMessageIds?.length &&
    edit.expectedFingerprints?.length === edit.expectedMessageIds.length &&
    edit.expectedFingerprints.every((fp) => parseExpectedMessage(fp) !== undefined),
  );
}

/** Never derive legacy expectations from a possibly edited live interior. */
function recoverPendingExpectations(state: SessionState, pending: PendingSurfaceCommit, index: SurfaceIndex): void {
  if (pending.edits.every(hasValidExpectations)) return;
  const archived = safeRead(() => hostInternals.get(state.core)?.pendingEditSources(pending.callId, pending.commit));
  const result = index.msgs.findLast((m) => m.role === 'tool' && String(m.toolCallId) === pending.callId);
  for (const [i, edit] of pending.edits.entries()) {
    if (hasValidExpectations(edit)) continue;
    let source = archived?.[i];
    const replacement = edit.replacement;
    if (!source && replacement) {
      const messages = safeRead(() => state.core.sources(replacement));
      if (messages) source = {
        ids: messages.map((m) => m.id), fingerprints: messages.map(messageSemanticFingerprint),
      };
    }
    if (!source) continue;
    const { ids, fingerprints } = source;
    if (edit.endSeq === -1 && result && ids.at(-1) === String(result.id)) {
      ids.pop();
      fingerprints.pop();
    }
    edit.expectedMessageIds = ids;
    edit.expectedFingerprints = fingerprints;
    for (const [j, id] of ids.entries()) {
      const expectedMsg = parseExpectedMessage(fingerprints[j]);
      if (expectedMsg && !state.syncedContentByMessageId.has(id))
        state.syncedContentByMessageId.set(id, structuredClone(expectedMsg.content));
    }
  }
}

function matchesSemanticEnvelope(live: Message, expected: Message): boolean {
  return messageSemanticFingerprint({ ...live, content: '' }) ===
    messageSemanticFingerprint({ ...expected, content: '' });
}

function matchesExpectedContent(
  msg: Host,
  seq: number,
  expected: string,
  stagedSeq: number | undefined,
  edit: PendingEdit,
  pending: PendingSurfaceCommit,
  state: SessionState,
  session: Host,
): boolean {
  const expectedMsg = parseExpectedMessage(expected);
  if (!expectedMsg) return false;
  const live = publicMessage(msg, state.core, isOwnedPenroSummary(msg, seq, session, state));
  if (messageSemanticFingerprint(live) === expected) return true;
  if (!matchesSemanticEnvelope(live, expectedMsg)) return false;
  const postStagingPrune =
    (stagedSeq === undefined || seq > stagedSeq) &&
    (pending.originSeq === undefined || seq > pending.originSeq) &&
    seq > edit.startSeq &&
    (edit.endSeq < 0 || seq > edit.endSeq);
  if (postStagingPrune && state.prunedResultSeqs.has(seq) && msg.role === 'tool' &&
      state.prunedResultDigestBySeq.get(seq) === canonicalJson(msg.content)) return true;
  if (!state.imageOffloadedSeqs.has(seq) && !hasOffloadedImage(msg)) return false;
  const allowedIndexes = state.imageOffloadedIndexesBySeq.get(seq);
  const syncedPrevious = state.syncedContentByMessageId.get(live.id);
  return isValidImageOffloadTransition(expectedMsg.content, live.content, allowedIndexes) &&
    (syncedPrevious === undefined ||
      canonicalJson(syncedPrevious) === canonicalJson(live.content) ||
      isValidImageOffloadTransition(syncedPrevious, live.content, allowedIndexes));
}

function resolvePendingSpans(
  session: Host,
  state: SessionState,
  pending: PendingSurfaceCommit,
  index: SurfaceIndex,
  position: FlushPosition,
): SurfaceSpan[] | undefined {
  const resultMsg = index.msgs.findLast((m) => m.role === 'tool' && String(m.toolCallId) === pending.callId);
  if (resultMsg?.isError === true) return undefined;
  const resultSeq = resultMsg ? state.seqByMessageId.get(String(resultMsg.id)) : undefined;
  if (pending.edits.some((edit) => !edit.insertAfter && edit.endSeq === -1) && resultSeq === undefined) {
    if (!isAbandonedCall(state, pending, index, position)) {
      throw new PendingResultError(`Cannot commit DSH surface replacement: missing tool/result seq for call ${pending.callId}.`);
    }
    state.abandonedCalls.add(pending.callId);
    return undefined;
  }

  // Surface order can differ from log order after pruning.
  recoverPendingExpectations(state, pending, index);
  const spans: SurfaceSpan[] = [];
  const claimed = new Set<number>();
  for (const edit of pending.edits) {
    if (edit.insertAfter) {
      if (!edit.summaryNode) return undefined;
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
    const fingerprints = edit.expectedFingerprints;
    if (!expected?.length || !fingerprints || fingerprints.length !== expected.length ||
        (edit.expectedSeqs && edit.expectedSeqs.length !== expected.length)) return undefined;
    const seqs = spanMessageSeqs(index, start, end);
    const wanted = self ? [...expected, String(resultMsg?.id)] : expected;
    if (seqs.length !== wanted.length ||
        seqs.some((seq, i) => String(index.msgBySeq.get(seq)!.id) !== wanted[i]) ||
        edit.expectedSeqs?.some((seq, i) => resolveCurrentSeq(state, seq, index.posBySeq) !== seqs[i])) return undefined;
    for (const [i, fingerprint] of fingerprints.entries()) {
      const seq = seqs[i];
      if (!matchesExpectedContent(index.msgBySeq.get(seq)!, seq, fingerprint, edit.expectedSeqs?.[i], edit, pending, state, session))
        return undefined;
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

function surfaceOp(part: SurfacePart, pending: PendingSurfaceCommit, sessionId: string): SurfaceOp {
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
      sessionId,
      callId: pending.callId,
      ...(pending.txId ? { txId: pending.txId } : {}),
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
  if (!Array.isArray(events)) return;
  for (const event of events) {
    const seq = event?.seq;
    if (state.contiguousIndexedSeq >= 0 && seq <= state.contiguousIndexedSeq) continue;
    recordEventIndex(state, event);
    if (seq === state.contiguousIndexedSeq + 1) state.contiguousIndexedSeq = seq;
  }
}

function recordPublished(
  state: SessionState, pending: PendingSurfaceCommit, index: SurfaceIndex, replacements: Iterable<string>,
) {
  if (!pending.txId) return;
  for (const id of replacements) {
    const seq = index.summarySeqByReplacement.get(id);
    const msg = seq === undefined ? undefined : index.msgBySeq.get(seq);
    if (!msg || msg.source?.txId !== pending.txId) continue;
    state.publishedSummaryTxByReplacement.set(id, pending.txId);
    state.publishedSummaryMsgByReplacement.set(id, String(msg.id));
  }
}

function finishPublished(state: SessionState, pending: PendingSurfaceCommit, index: SurfaceIndex): true {
  recordPublished(state, pending, index, editsByReplacement(pending).keys());
  confirmPendingCommit(state, pending);
  clearPending(state);
  return true;
}

// A partial batch must retain its published summaries without learning the
// savings of the entire plan. This also covers a restart before error handling.
function alignPartialPublication(state: SessionState, pending: PendingSurfaceCommit, index: SurfaceIndex, session: Host): boolean {
  const published = new Set([...editsByReplacement(pending).keys()].filter((id) =>
    isSummaryPublishedForPending(pending, id, index, session, state)));
  if (!published.size && !(pending.txId && hasPendingReceipt(pending, index, session, state))) return false;
  recordCanceled(state, pending, published);
  hostInternals.get(state.core)?.alignPublished(pending.callId, pending.commit, published);
  recordPublished(state, pending, index, published);
  clearPending(state);
  return true;
}

/** Flush queued DSH surface replacements after the tool result settles. */
export function flushPendingSurfaceCommit(
  session: Host,
  state: SessionState,
  position: FlushPosition = {},
): boolean {
  if (!recoverPersistedState(state)) return false;
  const pending = state.pendingCommit;
  if (!pending) return false;
  // Adoption and cancellation are durable in the archive even if the last
  // state file rename failed. Never publish an inactive transaction.
  if (!Object.hasOwn(state.core.receipts, pending.callId)) {
    recordInactiveCanceled(state, pending);
    clearPending(state);
    return false;
  }

  if ((pending.replaceGeneration !== undefined && pending.replaceGeneration !== session.surface?.replaceGeneration) ||
      (pending.contentGeneration !== undefined && pending.contentGeneration !== session.surface?.contentGeneration)) {
    refreshEventIndex(session, state);
    pending.replaceGeneration = session.surface?.replaceGeneration;
    pending.contentGeneration = session.surface?.contentGeneration;
  }
  const index = buildSurfaceIndex(session, state);
  if (pendingApplied(pending, index, session, state)) return finishPublished(state, pending, index);
  if (alignPartialPublication(state, pending, index, session)) {
    if (!state.frozen) syncSessionMessages(session, state);
    return false;
  }
  const spans = resolvePendingSpans(session, state, pending, index, position);
  if (!spans) return reconcileStaleCommit(session, state, !state.frozen);
  const { parts, preservedSeqs } = planSurfaceOperations(index, spans, !!pending.receipt);
  if (pending.edits.every((edit) => edit.insertAfter || edit.preservedSeqs !== undefined)) {
    const expectedPreserved = new Set<number>();
    for (const edit of pending.edits) {
      if (edit.insertAfter) continue;
      for (const seq of edit.preservedSeqs ?? []) {
        const resolved = resolveCurrentSeq(state, seq, index.posBySeq);
        if (resolved === undefined) return reconcileStaleCommit(session, state, !state.frozen);
        expectedPreserved.add(resolved);
      }
    }
    if (preservedSeqs.size !== expectedPreserved.size ||
        [...preservedSeqs].some((seq) => !expectedPreserved.has(seq))) {
      return reconcileStaleCommit(session, state, !state.frozen);
    }
  }
  const batchOps = parts.map((part) => surfaceOp(part, pending, state.sessionId));
  const replaceGenBefore = session.surface?.replaceGeneration;
  const contentGenBefore = session.surface?.contentGeneration;
  const orderLenBefore = index.order.length;
  const tailSeqBefore = index.order.at(-1);
  try {
    appendSurfaceBatch(session, state, batchOps);
  } catch (err) {
    // A listener may have thrown after the host durably published the batch.
    const surface = session.surface;
    const unchanged = replaceGenBefore !== undefined && contentGenBefore !== undefined &&
      surface?.replaceGeneration === replaceGenBefore && surface?.contentGeneration === contentGenBefore &&
      (surface?.nodes?.length ?? 0) === orderLenBefore && surface?.nodes?.at(-1) === tailSeqBefore;
    if (!unchanged) refreshEventIndex(session, state);
    const freshIndex = unchanged ? index : buildSurfaceIndex(session, state);
    if (pendingApplied(pending, freshIndex, session, state)) return finishPublished(state, pending, freshIndex);
    if (alignPartialPublication(state, pending, freshIndex, session)) {
      if (!state.frozen) syncSessionMessages(session, state);
      return false;
    }
    if (!isTransientHostError(err) || session.surface?.replaceGeneration !== replaceGenBefore ||
        !resolvePendingSpans(session, state, pending, freshIndex, position)) return reconcileStaleCommit(session, state, !state.frozen);
    throw err;
  }
  const published = buildSurfaceIndex(session, state);
  if (pendingApplied(pending, published, session, state)) return finishPublished(state, pending, published);
  if (alignPartialPublication(state, pending, published, session)) {
    if (!state.frozen) syncSessionMessages(session, state);
    return false;
  }
  return reconcileStaleCommit(session, state, !state.frozen);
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
    let pluginDisposed = false;

    const disposePlugin = () => {
      if (pluginDisposed) return;
      pluginDisposed = true;
      const registry = activeInstanceRegistry();
      for (const state of sessions.values()) {
        state.disposed = true;
        if (registry.get(state.directory) === state.instanceToken) {
          registry.delete(state.directory);
        }
      }
      sessions.clear();
      agentBySession.clear();
    };
    ctx.effect?.(() => disposePlugin);
    ctx.on?.('dispose', disposePlugin);

    function isActiveState(state: SessionState): boolean {
      return !pluginDisposed && !state.disposed && sessions.get(state.sessionId) === state &&
        activeInstanceRegistry().get(state.directory) === state.instanceToken;
    }

    function resolveDirForSession(sessionId: string): string {
      if (!isSafeSessionId(sessionId)) {
        throw Error('Invalid sessionId');
      }
      return sessionDirectory(resolveDshHome(baseOptions.dshHome), sessionId, baseOptions.storageRoot);
    }

    function stateFor(session: Host, agent?: Host, selectedModel?: string): SessionState {
      if (pluginDisposed) throw Error('Plugin disposed');
      const sessionId = String(session.id);
      if (agent) agentBySession.set(sessionId, agent);
      const resolvedAgent = agent ?? agentBySession.get(sessionId);
      const existing = sessions.get(sessionId);
      const settings = modelSettingsFor(session, resolvedAgent, baseOptions, selectedModel);
      if (existing) {
        if (!isActiveState(existing)) return existing;
        recoverPersistedState(existing);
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
      const { state: persisted, readError } = readPersistedState(directory);
      const effectivePreset = persisted.preset ?? baseOptions.preset;
      const core = new PenroLoop({
        ...baseOptions,
        ...(effectivePreset ? { preset: effectivePreset } : {}),
        ...settings,
        session: sessionId,
        directory,
        workspace,
      });
      const instanceToken = Symbol(`dsh-session:${sessionId}`);
      activeInstanceRegistry().set(directory, instanceToken);
      const state: SessionState = {
        sessionId,
        instanceToken,
        ownerId: randomUUID(),
        expectedDiskOwnerId: persisted.ownerId,
        diskRevision: persisted.stateRevision ?? 0,
        disposed: false,
        isActive: () => isActiveState(state),
        stateReadError: readError,
        maxSeenSeq: -1,
        contiguousIndexedSeq: -1,
        publishedSummaryTxByReplacement: new Map(Object.entries(persisted.publishedSummaryTxByReplacement ?? {})),
        publishedSummaryMsgByReplacement: new Map(Object.entries(persisted.publishedSummaryMsgByReplacement ?? {})),
        canceledReplacements: new Set(persisted.canceledReplacements),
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
        syncedContentByMessageId: new Map(),
        imageOffloadedSeqs: new Set(),
        imageOffloadedIndexesBySeq: new Map(),
        imageOffloadedMessageIds: new Set(),
        prunedResultSeqs: new Set(),
        prunedResultDigestBySeq: new Map(),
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
      sessions.set(sessionId, state);
      hydrateSyncFromSession(state, session);
      // Initialize cached node/summary counts once on attach without calling view() on every poll.
      const visible = core.view();
      updateNodeCounts(state, visible);
      for (const node of visible) for (const message of node.messages ?? [])
        state.syncedContentByMessageId.set(message.id, structuredClone(message.content));
      // Pending sources may already be hidden by the adopted archive.
      seedSyncedContentFromPending(state, state.pendingCommit);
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
      if (!state && liveSession && !pluginDisposed) {
        state = stateFor(liveSession, safeRead(() => ctx.agents?.get?.(sessionId)));
      }
      if (state && liveSession) {
        await ensureHydrated(state, liveSession);
        if (!isActiveState(state)) state = sessions.get(sessionId);
      }
      if (!state) {
        const dir = resolveDirForSession(sessionId);
        const { state: persisted, readError } = readPersistedState(dir);
        if (readError) throw Error(`Failed to read persisted DSH state: ${readError}`);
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
      recoverPersistedState(state);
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
        if (pluginDisposed) return '';
        const session = assembleCtx?.session;
        if (!session) {
          return 'Penro Loop: use penro_context to condense obsolete work when worthwhile. Preserve the latest request, exact facts and unresolved work.';
        }
        const state = stateFor(session);
        if (!isActiveState(state) || !recoverPersistedState(state) || state.frozen) return '';
        return (
          `Penro Loop: use penro_context to condense obsolete work when worthwhile. Preserve the latest request, exact facts and unresolved work. Summaries, receipts and notices are context metadata. Read original evidence in ${state.core.archive}/history.txt using the indexed line numbers. Continue the task after a successful edit.` +
          (state.core.fidelityContract ? '\n' + state.core.fidelityContract : '')
        );
      },
    });

    ctx.on?.('agent/created', async (payload: Host) => {
      if (pluginDisposed) return;
      const agent = payload?.agent;
      if (!agent?.session) return;
      const state = stateFor(agent.session, agent);
      if (!isActiveState(state)) return;
      await ensureHydrated(state, agent.session);
    });

    const evictSession = (id: unknown) => {
      if (id === undefined || id === null) return;
      const key = String(id);
      const state = sessions.get(key);
      if (state) {
        state.disposed = true;
        const registry = activeInstanceRegistry();
        if (registry.get(state.directory) === state.instanceToken) {
          registry.delete(state.directory);
        }
      }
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
      if (pluginDisposed || !session?.id || !event) return;
      const state = stateFor(session);
      if (!isActiveState(state)) return;
      recordEventIndex(state, event);
      const stateHealthy = recoverPersistedState(state);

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
        if (!stateHealthy) {
          if (seq >= inheritedEventCutoff(session)) state.unhydratedCheckpoints.add(seq);
          return;
        }
        const key = msg.source?.compactionId !== undefined ? String(msg.source.compactionId) : String(msg.id);
        const sourceSeqs: number[] = Array.isArray(event.sourceEventSeqs) ? event.sourceEventSeqs : [];
        const cutResults = new Set<string>();
        const prefixIds = sourceSeqs.flatMap((sourceSeq) => {
          const source = safeRead(() => session.eventAt?.(sourceSeq));
          const original = source && extractMessageFromEvent(source);
          if (original?.role === 'tool' && original.toolCallId !== undefined)
            cutResults.add(String(original.toolCallId));
          if (state.frozen) return [];
          const id = state.messageIdBySeq.get(sourceSeq) ?? original?.id;
          if (original && isOwnedPenroSummary(original, sourceSeq, session, state) &&
              state.core.historicalNode(original.source.replacementId)) {
            return [String(id), original.source.replacementId];
          }
          return id === undefined ? [] : [String(id)];
        });

        if (cutResults.size) {
          const visible: Host[] = session.deriveMessages?.() ?? [];
          for (const m of visible) if (m.role === 'tool') cutResults.delete(String(m.toolCallId));
          for (const m of visible) if (m.role === 'assistant') {
            for (const block of dshBlocks(m)) if (block.type === 'tool-call' && cutResults.has(String(block.id)))
              state.abandonedCalls.add(String(block.id));
          }
        }

        const pending = state.pendingCommit;
        let reconciled = false;
        if (pending && !Object.hasOwn(state.core.receipts, pending.callId)) {
          recordInactiveCanceled(state, pending);
          clearPending(state);
        } else if (pending) {
          const index = buildSurfaceIndex(session, state);
          if (pendingApplied(pending, index, session, state)) finishPublished(state, pending, index);
          else if (alignPartialPublication(state, pending, index, session)) reconciled = true;
          else {
            recoverPendingExpectations(state, pending, index);
            const shadowedSeqs = new Set(sourceSeqs);
            const shadowed = new Set([...prefixIds, ...sourceSeqs.map((sourceSeq) => state.messageIdBySeq.get(sourceSeq))]);
            const liveIds = new Set([...index.msgBySeq.values()].map((m) => String(m.id)));
            const touchesPending = pending.edits.some((edit) => {
              if (edit.insertAfter) return false;
              if (shadowedSeqs.has(edit.startSeq) || shadowedSeqs.has(edit.endSeq)) return true;
              if (!hasValidExpectations(edit) ||
                  (edit.expectedSeqs && (edit.expectedSeqs.length !== edit.expectedMessageIds!.length ||
                    edit.expectedSeqs.some((s) => resolveCurrentSeq(state, s, index.posBySeq) === undefined)))) return true;
              return edit.expectedMessageIds!.some((id) => shadowed.has(id) || !liveIds.has(id));
            });
            const shadowedResult = sourceSeqs.some((sourceSeq) => {
              const source = safeRead(() => session.eventAt?.(sourceSeq));
              const original = source && extractMessageFromEvent(source);
              return original?.role === 'tool' && String(original.toolCallId) === pending.callId;
            });
            if (state.frozen || touchesPending || shadowedResult) {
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
          if (!prefixIds.length) state.core.nativeCompacted();
          else {
            try {
              state.core.nativeCompacted({ key, summary: textBlocks(msg.content), prefixIds });
            } catch {
              // Host boundaries can cut a previously observed tool block.
              state.core.nativeCompacted();
            }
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
        if (!state.frozen) syncSessionMessages(session, state);
        state.noticeKind = '';
        if (!reconciled) state.lastAction = 'Native compaction';
        persistStateBestEffort(state);
      }
    });

    ctx.on?.('agent/pre-step', async function (this: Host, payload: Host, next: () => Promise<Host>) {
      if (pluginDisposed) return next();
      const agent = payload?.agent ?? this?.agent ?? this;
      const session = payload?.session ?? agent?.session;
      if (!session) return next();
      const state = stateFor(session, agent, payload?.modelSelection?.model);
      if (!isActiveState(state)) return next();
      await ensureHydrated(state, session);
      if (!isActiveState(state)) return next();
      const stateHealthy = recoverPersistedState(state);

      const turn = state.lastTurn = Number.isSafeInteger(payload?.turn) ? payload.turn : undefined;
      const step = state.lastStep = Number.isSafeInteger(payload?.step) ? payload.step : undefined;
      const hasUserPrompt = Array.isArray(payload?.messages) &&
        payload.messages.some((m: Host) => m?.role === 'user' && m.source?.kind === 'user');

      // Flush any surface replacement committed during the immediately preceding penro_context call.
      let flushed = false;
      if (stateHealthy && state.pendingCommit) {
        try {
          flushed = flushPendingSurfaceCommit(session, state, { turn, step, hasUserPrompt });
        } catch (err) {
          // Keep in-flight calls and retryable appends pending for the next step.
          flushed = false;
          if (!(err instanceof PendingResultError)) state.noticeKind = '';
        }
      }

      const decision = await next();
      if (!isActiveState(state) || !decision || decision.kind !== 'enter') return decision;

      const incoming: Host[] = Array.isArray(decision.messages) ? decision.messages : [];
      if (hasUserPrompt || incoming.some((m) => m?.role === 'user' && m?.source?.kind === 'user')) state.newTurn = true;

      // Never feed an unconfirmed projection into the policy on a retry or unreadable state.
      if (!recoverPersistedState(state) || state.frozen || state.pendingCommit) {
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
        if (!session || pluginDisposed) return decision;
        const state = stateFor(session, exec.agent);
        if (!isActiveState(state) || !recoverPersistedState(state) || state.frozen) return decision;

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
        const parsed = parsePenroContextArgs(args);
        if (pluginDisposed) throw Error('penro_context session was disposed');
        const session = exec?.agent?.session;
        if (!session) throw Error('penro_context requires an active DSH session');
        const state = stateFor(session, exec.agent);
        if (!isActiveState(state)) throw Error('penro_context session was disposed');
        await ensureHydrated(state, session);
        if (!isActiveState(state)) throw Error('penro_context session was disposed');
        const stateHealthy = recoverPersistedState(state);

        // Flush any unapplied surface edit before computing the current map.
        const callId = String(exec.callId);
        if (stateHealthy) {
          flushPendingSurfaceCommit(session, state, {
            turn: state.lastTurn, step: state.lastStep, incomingCallId: callId,
          });
        }
        const before = !stateHealthy || state.frozen ? state.core.view() : syncSessionMessages(session, state);

        if (parsed.action === 'find') {
          const self = before.find((n) => n.messages?.some((m) => m.calls?.includes(String(exec.callId))));
          const text = `self_id: ${self?.id ?? 'unavailable'}\n${formatHits(state.core.find(parsed.queries as string[])) || 'No matching current groups.'}`;
          return {
            status: 'context_lookup',
            text,
            ...(self?.id ? { self_id: self.id } : {}),
          };
        }

        if (!recoverPersistedState(state)) {
          throw Error(`Replacement not applied: failed to read persisted DSH state: ${state.stateReadError}`);
        }
        if (state.frozen) {
          throw Error(
            'Penro Loop is frozen for this session. Existing summaries remain active while new messages pass through untouched. Run /penro unfreeze to resume.',
          );
        }

        const changes = parsed.changes as Replacement[];
        // Preflight DSH surface spans & tool-pair closure BEFORE committing to Penro disk storage.
        const { edits, retainedNodeIds } = preflightRequestedChanges(changes, before, session, state, callId);
        let originSeq = Math.max(inheritedEventCutoff(session) - 1, state.maxSeenSeq);
        for (const seq of session.surface?.nodes ?? []) originSeq = Math.max(originSeq, seq);

        const internal = hostInternals.get(state.core)!;
        const { result, policyCommit, cleanup } = internal.prepareReplace(
          changes,
          callId,
          state.core.preset === 'paper-v1' ? undefined : { retainedNodeIds },
        );
        const afterById = new Map(result.messages.map((n) => [n.id, n]));
        const mappedEdits: PendingEdit[] = result.changes.map((edit, i) => {
          const summaryNode = edit.replacement ? afterById.get(edit.replacement) : undefined;
          return { ...edits[i], replacement: edit.replacement, summaryNode };
        });

        const prevAction = state.lastAction;
        const prevNoticeKind = state.noticeKind;
        state.pendingCommit = {
          callId,
          edits: mappedEdits,
          receipt: result.receipt,
          txId: randomUUID(),
          commit: result.commit,
          phase: 'prepared',
          replaceGeneration: session.surface?.replaceGeneration,
          contentGeneration: session.surface?.contentGeneration,
          originTurn: state.lastTurn,
          originStep: state.lastStep,
          originSeq,
          policyCommit,
        };
        state.noticeKind = '';
        state.lastAction = result.receipt.replace(/\s+/g, ' ').slice(0, 48);
        let persisted = false;
        try {
          if (!isActiveState(state)) throw Error('penro_context session was disposed');
          writeOwnedState(state);
          persisted = true;
          internal.adoptPrepared(result.commit);
        } catch (err) {
          if (Object.hasOwn(state.core.receipts, callId)) {
            recordCanceled(state, state.pendingCommit);
          }
          state.pendingCommit = undefined;
          state.noticeKind = prevNoticeKind;
          state.lastAction = prevAction;
          cleanup();
          if (persisted) {
            persistStateBestEffort(state);
            throw err;
          }
          const reason = err instanceof Error ? err.message : String(err);
          throw Error(`Replacement not applied: failed to persist pending DSH surface state: ${reason}`, { cause: err });
        }
        for (const edit of mappedEdits) {
          if (edit.replacement) state.canceledReplacements.delete(edit.replacement);
        }
        state.pendingCommit.phase = 'adopted';
        updateNodeCounts(state, state.core.view());
        persistStateBestEffort(state);
        return {
          status: 'replaced',
          commit: result.commit,
          text: result.receipt,
        };
      },
    });

    const setFrozenAtomic = (state: SessionState, nextFrozen: boolean) => {
      if (!isActiveState(state)) throw Error('Session was disposed.');
      if (!recoverPersistedState(state)) throw Error(`Failed to read persisted DSH state: ${state.stateReadError}`);
      writeOwnedState(state, { frozen: nextFrozen });
      state.frozen = nextFrozen;
    };

    const setPresetAtomic = (state: SessionState, nextPreset: Preset) => {
      if (!isActiveState(state)) throw Error('Session was disposed.');
      if (!recoverPersistedState(state)) throw Error(`Failed to read persisted DSH state: ${state.stateReadError}`);
      const presetChanged = nextPreset !== state.core.preset;
      const nextPending = presetChanged && state.pendingCommit?.policyCommit
        ? { ...state.pendingCommit, policyCommit: undefined }
        : state.pendingCommit;
      writeOwnedState(state, {
        preset: nextPreset,
        ...(nextPending ? { pendingCommit: nextPending } : {}),
      });
      if (presetChanged && state.pendingCommit?.policyCommit) {
        state.pendingCommit.policyCommit = undefined;
      }
      state.preset = nextPreset;
      state.core.setPreset(nextPreset);
    };

    const registerCommands = (targetCtx: Host) => {
      targetCtx.commands?.register?.({
        name: 'penro',
        description: 'Penro Loop status, preset (latest|paper-v1|experimental), or freeze|unfreeze',
        input: { hint: 'status | preset latest|paper-v1|experimental | freeze | unfreeze' },
        handler: async (invocation: Host) => {
          if (pluginDisposed) return { kind: 'error', text: 'Session was disposed.' };
          const agent = invocation?.agent;
          const session = agent?.session;
          if (!session) return { kind: 'error', text: 'No active session for /penro.' };
          const state = stateFor(session, agent);
          if (!isActiveState(state)) return { kind: 'error', text: 'Session was disposed.' };
          await ensureHydrated(state, session);
          if (!isActiveState(state)) return { kind: 'error', text: 'Session was disposed.' };
          recoverPersistedState(state);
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
          if (pluginDisposed) {
            sendJson(res, 503, { error: 'Plugin disposed' });
            return;
          }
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
          if (pluginDisposed) {
            sendJson(res, 503, { error: 'Plugin disposed' });
            return;
          }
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
          if (pluginDisposed) {
            sendJson(res, 503, { error: 'Plugin disposed' });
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
            if (pluginDisposed) {
              sendJson(res, 503, { error: 'Plugin disposed' });
              return;
            }
            state = stateFor(liveSession, safeRead(() => ctx.agents?.get?.(sessionId)));
          }
          if (state && !isActiveState(state)) {
            sendJson(res, 503, { error: 'Session was disposed' });
            return;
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
          if (!state && activeInstanceRegistry().has(dir)) {
            sendJson(res, 503, { error: 'Session owned by another plugin instance' });
            return;
          }

          if (action === 'freeze' || action === 'unfreeze') {
            const nextFrozen = action === 'freeze';
            try {
              if (state) {
                setFrozenAtomic(state, nextFrozen);
              } else {
                const { state: existing, readError } = readPersistedState(dir);
                if (readError) throw Error(`Failed to read persisted DSH state: ${readError}`);
                writePersistedState(dir, {
                  ...existing,
                  frozen: nextFrozen,
                  stateRevision: (existing.stateRevision ?? 0) + 1,
                });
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
                const { state: existing, readError } = readPersistedState(dir);
                if (readError) throw Error(`Failed to read persisted DSH state: ${readError}`);
                writePersistedState(dir, {
                  ...existing,
                  preset: nextPreset,
                  stateRevision: (existing.stateRevision ?? 0) + 1,
                });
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
