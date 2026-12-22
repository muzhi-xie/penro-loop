import { atomicWritePrivate } from '../src/journal-io.ts';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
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
} from '../src/spi.ts';
import { summaryMessage, receiptMessage } from '../src/prompts.ts';
import { formatHits } from '../src/lookup.ts';
import { tool } from '../src/tool.ts';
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
}

interface PendingSurfaceCommit {
  callId: string;
  commit: string;
  edits: PendingEdit[];
  receipt: string;
}

interface SessionState {
  core: PenroLoop;
  directory: string;
  frozen: boolean;
  newTurn: boolean;
  seqByMessageId: Map<string, number>;
  messageIdBySeq: Map<number, string>;
  outbox?: Outbox;
  observedEvents: Set<number>;
  lastNoticeSeq?: number;
  hydrated: boolean;
  hydrating?: Promise<void>;
}

type SurfaceOp = { message: Host; intent: Host };
type Outbox =
  | { phase: 'preparing'; callId: string; prior?: string }
  | { phase: 'queued'; pending: PendingSurfaceCommit }
  | { phase: 'sending'; callId: string; operations: SurfaceOp[] };
const OUTBOX_FILE = 'dsh-outbox-v1.json';
function readOutbox(directory: string): Outbox | undefined {
  const file = join(directory, OUTBOX_FILE);
  if (!existsSync(file)) return;
  const data = JSON.parse(readFileSync(file,'utf8'));
  if (data?.schema !== 1 ||
      !(data.phase === 'preparing' && typeof data.callId === 'string' ||
        data.phase === 'queued' && typeof data.pending?.callId === 'string' && Array.isArray(data.pending.edits) ||
        data.phase === 'sending' && typeof data.callId === 'string' && Array.isArray(data.operations)))
    throw Error('Invalid DSH outbox: preserve the archive and inspect it before retrying.');
  return data;
}
function setOutbox(state: SessionState, value?: Outbox): void {
  const path = join(state.directory, OUTBOX_FILE);
  if (value) atomicWritePrivate(path, JSON.stringify({ ...value, schema: 1 }) + '\n');
  else if (existsSync(path)) unlinkSync(path);
  state.outbox = value;
}

const PLUGIN_SOURCE_KIND = 'penro-loop';
const FREEZE_FILE = 'dsh-state.json';

function resolveDshHome(override?: string): string {
  return override ?? process.env.DSH_HOME ?? join(homedir(), '.dsh');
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

/** Host-managed durable context messages (AGENTS.md, runtime-context, skill catalog) that DSH re-injects if shadowed. */
function isProtectedHostContext(message: Host): boolean {
  if (message?.role !== 'user') return false;
  const kind = message?.source?.kind;
  const form = message?.source?.form;
  if (kind === PLUGIN_SOURCE_KIND || kind === 'user' || kind === 'compaction') return false;
  return PROTECTED_HOST_SOURCE_KINDS.has(kind) || PROTECTED_HOST_FORMS.has(form);
}

function isPenroSummary(message: Host): boolean {
  return message?.source?.kind === PLUGIN_SOURCE_KIND && typeof message?.source?.replacementId === 'string';
}

function isDshCompactionCheckpoint(message: Host): boolean {
  return message?.role === 'user' && message?.source?.kind === 'compaction';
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

function readFrozenFlag(directory: string): boolean {
  const path = join(directory, FREEZE_FILE);
  if (!existsSync(path)) return false;
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return !(value && typeof value === 'object' && 'frozen' in value && value.frozen === false);
  } catch {
    // A damaged switch never silently resumes automatic edits. /penro unfreeze repairs it.
    return true;
  }
}

function writeFrozenFlag(directory: string, frozen: boolean): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  atomicWritePrivate(join(directory, FREEZE_FILE), JSON.stringify({ frozen }) + '\n');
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
  const msg = extractMessageFromEvent(event);
  if (msg?.id !== undefined && Number.isSafeInteger(event.seq)) {
    const id = String(msg.id);
    state.seqByMessageId.set(id, event.seq);
    state.messageIdBySeq.set(event.seq, id);
  }
}

function hydrateSyncFromSession(state: SessionState, session: Host): void {
  if (state.hydrated) return;
  if (typeof session?.snapshotEvents === 'function') {
    const events = session.snapshotEvents();
    if (Array.isArray(events)) {
      for (const event of events) recordEventIndex(state, event);
      state.hydrated = true;
      return;
    }
  }
  if (typeof session?.eventAt === 'function' && Array.isArray(session?.surface?.nodes)) {
    for (const seq of session.surface.nodes) {
      const event = session.eventAt(seq);
      if (event) recordEventIndex(state, event);
    }
    state.hydrated = true;
  }
}

async function ensureHydrated(state: SessionState, session: Host): Promise<void> {
  if (state.hydrated) return;
  if (typeof session?.readEvents === 'function') {
    if (!state.hydrating) {
      state.hydrating = Promise.resolve(session.readEvents()).then((events: Host[]) => {
        if (!Array.isArray(events)) throw Error('Invalid DSH event snapshot; retry hydration.');
        for (const event of events) recordEventIndex(state, event);
        state.hydrated = true;
      }).finally(() => { state.hydrating = undefined; });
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
    replacement = String(message.source.replacementId);
  } else if (isDshCompactionCheckpoint(message)) {
    const key = message.source?.compactionId !== undefined ? String(message.source.compactionId) : id;
    replacement = core.replacementFor(key);
  }

  return {
    id,
    role: message.role === 'tool' ? 'toolResult' : String(message.role),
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
 * PenroLoop expects total `input` including cached tokens.
 */
export function observeUsage(core: PenroLoop, usage: Host | undefined): boolean {
  if (!usage || typeof usage !== 'object') return false;
  const uncached = usage.inputTokens;
  const output = usage.outputTokens;
  if (!Number.isSafeInteger(uncached) || uncached < 0 || !Number.isSafeInteger(output) || output < 0) return false;
  const cacheRead = Number.isSafeInteger(usage.cacheReadTokens) && usage.cacheReadTokens >= 0 ? usage.cacheReadTokens : undefined;
  const cacheWrite = Number.isSafeInteger(usage.cacheWriteTokens) && usage.cacheWriteTokens >= 0 ? usage.cacheWriteTokens : 0;
  const input = uncached + (cacheRead ?? 0) + cacheWrite;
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
  const rawWindow = reqCtx?.contextWindow;
  const reserve = options.reserveTokens ?? (rawWindow ? Math.min(16000, Math.floor(rawWindow / 2)) : 16000);
  const usableWindow =
    options.usableWindow ??
    (Number.isSafeInteger(rawWindow) && rawWindow > reserve ? rawWindow - reserve : undefined);
  return { model, cost: options.cost, usableWindow };
}

function syncSessionMessages(session: Host, state: SessionState): Node[] {
  hydrateSyncFromSession(state, session);
  const derived: Host[] = typeof session?.deriveMessages === 'function' ? session.deriveMessages() : [];
  const records: Message[] = [];
  for (const msg of derived) {
    if (msg.role === 'system' && !records.length) continue;
    if (isPenroNotice(msg) || isPenroDeleted(msg) || isProtectedHostContext(msg)) continue;
    records.push(publicMessage(msg, state.core));
  }
  return state.core.sync(records);
}

function nodeSeqSpan(node: Node, state: SessionState): { startSeq: number; endSeq: number } | undefined {
  if (node.messages?.length) {
    const seqs = node.messages
      .map((m) => state.seqByMessageId.get(m.id))
      .filter((s): s is number => Number.isSafeInteger(s));
    if (!seqs.length) return undefined;
    return { startSeq: Math.min(...seqs), endSeq: Math.max(...seqs) };
  }
  for (const [msgId, seq] of state.seqByMessageId.entries()) {
    // Summary nodes written by Penro or host compaction match via replacementId on surface messages.
    if (msgId === node.id || msgId === node.hostKey) return { startSeq: seq, endSeq: seq };
  }
  return undefined;
}

function mapSurfaceSpanForSources(
  sources: readonly string[],
  beforeNodes: readonly Node[],
  session: Host,
  state: SessionState,
  activeCallId?: string,
): { startSeq: number; endSeq: number } {
  const byId = new Map(beforeNodes.map((n) => [n.id, n]));
  const surfaceMsgs: Host[] = typeof session?.deriveMessages === 'function' ? session.deriveMessages() : [];
  const summarySeqByReplacement = new Map<string, number>();
  for (const msg of surfaceMsgs) {
    const seq = state.seqByMessageId.get(String(msg.id));
    if (!Number.isSafeInteger(seq)) continue;
    if (isPenroSummary(msg)) summarySeqByReplacement.set(String(msg.source.replacementId), seq!);
    else if (isDshCompactionCheckpoint(msg)) {
      const key = msg.source?.compactionId !== undefined ? String(msg.source.compactionId) : String(msg.id);
      const repl = state.core.replacementFor(key);
      if (repl) summarySeqByReplacement.set(repl, seq!);
    }
  }

  const surfaceOrder: number[] = Array.isArray(session?.surface?.nodes) ? [...session.surface.nodes] : [];
  const positions: number[] = [];
  for (const sourceId of sources) {
    const node = byId.get(sourceId);
    if (!node) throw Error(`Cannot map Penro node ${sourceId} onto DSH session surface.`);
    const span =
      node.text !== undefined
        ? (() => {
            const seq = summarySeqByReplacement.get(node.id);
            return seq !== undefined ? { startSeq: seq, endSeq: seq } : undefined;
          })()
        : nodeSeqSpan(node, state);
    if (!span) throw Error(`Missing DSH sequence mapping for Penro node ${sourceId}.`);
    const sIdx = surfaceOrder.indexOf(span.startSeq);
    const eIdx = surfaceOrder.indexOf(span.endSeq);
    if (sIdx < 0 || eIdx < 0) throw Error(`Penro node ${sourceId} is no longer on the live DSH surface.`);
    positions.push(sIdx, eIdx);
  }
  if (!positions.length) throw Error('Selected replacement range resolved to an empty DSH surface span.');
  const minIdx = Math.min(...positions);
  let maxIdx = Math.max(...positions);
  // If the range includes the executing penro_context call, its tool/result will land immediately after.
  if (activeCallId) {
    const tailSeq = surfaceOrder[maxIdx];
    const tailMsgId = state.messageIdBySeq.get(tailSeq);
    const tailMsg = surfaceMsgs.find((m) => String(m.id) === tailMsgId);
    const callsSelf = dshBlocks(tailMsg).some((b) => b.type === 'tool-call' && String(b.id) === activeCallId);
    if (callsSelf) {
      return { startSeq: surfaceOrder[minIdx], endSeq: -1 };
    }
  }
  return { startSeq: surfaceOrder[minIdx], endSeq: surfaceOrder[maxIdx] };
}

/** Flush queued DSH surfaceOp replacements safely at agent/pre-step (after tool/result settles). */
export function flushPendingSurfaceCommit(
  session: Host,
  state: SessionState,
  _position: { turn: number; step: number } = { turn: 0, step: 0 },
): boolean {
  let outbox = state.outbox;
  if (!outbox) return false;
  if (outbox.phase === 'preparing') {
    const accepted = state.core.completedHostCall(outbox.callId, outbox.prior);
    if (!accepted) { setOutbox(state); return false; } // core commit never happened
    const pending = pendingFromAccepted(outbox.callId, accepted, accepted.sourceNodes, session, state);
    outbox = { phase: 'queued', pending }; setOutbox(state,outbox);
  }
  if (outbox.phase === 'sending') return deliverSurfaceOps(session, state, outbox.operations);
  const pending = outbox.pending;
  const operations: SurfaceOp[] = [];
  function stage(message: Host, intent: Host) { operations.push({message, intent}); }


  const surfaceNodes = (): number[] => (Array.isArray(session?.surface?.nodes) ? [...session.surface.nodes] : []);
  const derivedMessages = (): Host[] => (typeof session?.deriveMessages === 'function' ? session.deriveMessages() : []);
  const findToolResultSeq = (): number | undefined => {
    const match = derivedMessages().findLast((m) => m.role === 'tool' && String(m.toolCallId) === pending.callId);
    return match ? state.seqByMessageId.get(String(match.id)) : undefined;
  };
  const noticeSeqSet = (): Set<number> => {
    const seqs = new Set<number>();
    for (const msg of derivedMessages()) {
      if (!isPenroNotice(msg)) continue;
      const seq = state.seqByMessageId.get(String(msg.id));
      if (Number.isSafeInteger(seq)) seqs.add(seq!);
    }
    return seqs;
  };

  const protectedSeqSet = (): Set<number> => {
    const seqs = new Set<number>();
    for (const msg of derivedMessages()) {
      if (!isProtectedHostContext(msg)) continue;
      const seq = state.seqByMessageId.get(String(msg.id));
      if (Number.isSafeInteger(seq)) seqs.add(seq!);
    }
    return seqs;
  };
  const messageCharsBySeq = (): Map<number, number> => {
    const sizes = new Map<number, number>();
    for (const msg of derivedMessages()) {
      const seq = state.seqByMessageId.get(String(msg.id));
      if (Number.isSafeInteger(seq)) sizes.set(seq!, textBlocks(msg.content).length);
    }
    return sizes;
  };

  const resultSeq = findToolResultSeq();
  let receiptEmitted = false;
  for (const edit of pending.edits) {
    if (edit.insertAfter && edit.summaryNode) {
      const msg = makeUserMessage(summaryMessage(edit.summaryNode), {
        kind: PLUGIN_SOURCE_KIND,
        replacementId: edit.summaryNode.id,
      });
      stage(msg, { surfaceOp: 'append' });
      continue;
    }

    const isSelfEnd = edit.endSeq === -1;
    const endSeq = isSelfEnd ? resultSeq : edit.endSeq;
    if (!Number.isSafeInteger(endSeq)) {
      throw Error(`Cannot commit DSH surface replacement: missing tool/result seq for call ${pending.callId}.`);
    }
    const nodes = surfaceNodes();
    let startIdx = nodes.indexOf(edit.startSeq);
    const endIdx = nodes.indexOf(endSeq!);
    if (startIdx < 0 || endIdx < 0 || endIdx < startIdx) {
      throw Error(`DSH surface range [${edit.startSeq}..${endSeq}] is no longer contiguous on the live surface.`);
    }
    // Absorb any immediately preceding stale Penro compaction notices into the self-consuming edit.
    if (isSelfEnd) {
      const notices = noticeSeqSet();
      while (startIdx > 0 && notices.has(nodes[startIdx - 1])) startIdx -= 1;
    }

    // Partition around protected host-managed context anchors (AGENTS.md, runtime-context, skill-catalog)
    // so DSH never re-injects them at the tail or loses their cached prefix.
    const protectedSeqs = protectedSeqSet();
    const spanNodes = nodes.slice(startIdx, endIdx + 1);
    const segments: number[][] = [];
    let currentSeg: number[] = [];
    for (const seq of spanNodes) {
      if (protectedSeqs.has(seq)) {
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

    const sizes = segments.length > 1 ? messageCharsBySeq() : undefined;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const isLastSeg = i === segments.length - 1;
      // Preserve a tiny single-message prompt sitting ahead of protected bootstrap anchors
      // so the entire downstream bootstrap KV prefix stays warm (PenroLoop still treats it as covered).
      if (!isLastSeg && seg.length === 1 && (sizes?.get(seg[0]) ?? 0) <= 2000) {
        continue;
      }
      const surfaceIntent = {
        surfaceOp: { op: 'replace' as const, startSeq: seg[0], endSeq: seg.at(-1)! },
        sourceEventSeqs: seg,
      };
      if (isLastSeg && edit.summaryNode) {
        const msg = makeUserMessage(summaryMessage(edit.summaryNode), {
          kind: PLUGIN_SOURCE_KIND,
          replacementId: edit.summaryNode.id,
        });
        stage(msg, surfaceIntent);
      } else if (isLastSeg && isSelfEnd && pending.receipt) {
        // Replace the self-consuming penro_context call+result directly with the user/message receipt.
        // Using user/message (never developer/message) keeps agent/pre-step commits 100% valid in DSH v4 logs.
        const receiptMsg = makeUserMessage(receiptMessage(pending.receipt), {
          kind: PLUGIN_SOURCE_KIND,
          form: 'notice',
          summary: pending.receipt.slice(0, 120),
          isReceipt: true,
        });
        stage(receiptMsg, surfaceIntent);
        receiptEmitted = true;
      } else {
        stage(makeDeletedTombstone(), surfaceIntent);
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
    stage(receiptMsg, { surfaceOp: 'append' });
  }
  // Persist every concrete host operation and its stable message ID BEFORE the first append.
  setOutbox(state, { phase: 'sending', callId: pending.callId, operations });
  return deliverSurfaceOps(session, state, operations);
}

function deliverSurfaceOps(session: Host, state: SessionState, operations: SurfaceOp[]): boolean {
  for (const {message, intent} of operations) {
    if (!message?.id || message?.source?.kind !== PLUGIN_SOURCE_KIND || message.role !== 'user')
      throw Error('Invalid staged Penro surface message.');
    if (state.seqByMessageId.has(String(message.id)) ||
        session.deriveMessages().some((m: Host) => m.id === message.id)) continue;
    if (intent.surfaceOp !== 'append') {
      const op = intent.surfaceOp;
      const nodes: number[] = session.surface.nodes;
      const start = nodes.indexOf(op?.startSeq), end = nodes.indexOf(op?.endSeq);
      if (op?.op !== 'replace' || start < 0 || end < start ||
          JSON.stringify(nodes.slice(start, end+1)) !== JSON.stringify(intent.sourceEventSeqs))
        throw Error('DSH surface changed since planning; pending edit retained, not reapplied.');
    }
    const event = session.append('user/message', message, intent);
    recordEventIndex(state, event);
  }
  setOutbox(state);
  state.lastNoticeSeq = undefined;
  return true;
}

function pendingFromAccepted(callId: string, result: {commit: string; receipt: string;
  messages: Node[]; changes: {sources: string[]; replacement: string | null; insertAfter?: boolean}[]},
  before: Node[], session: Host, state: SessionState): PendingSurfaceCommit {
  const afterById = new Map(result.messages.map(n => [n.id,n]));
  const edits = result.changes.map(edit => {
    const summaryNode = edit.replacement ? afterById.get(edit.replacement) : undefined;
    const span = edit.insertAfter ? {startSeq:-1, endSeq:-1, insertAfter:true} :
      mapSurfaceSpanForSources(edit.sources, before, session, state, callId);
    return {...span, replacement: edit.replacement, summaryNode};
  });
  return { callId, commit: result.commit, edits, receipt: result.receipt };
}

function alreadySpilledByHost(text: string): boolean {
  return /\[.*omitted.*spill|Full output saved to:|read this file directly for omitted lines\.|^\s*<path>[^<]+<\/path>/i.test(
    text,
  );
}

/** Create a DeepSeek Harness (v0.3+) Cordis plugin for Penro Loop. */
export function createDshPlugin(defaults: DshOptions = {}) {
  const apply = (ctx: Host, runtimeConfig: DshOptions = {}) => {
    const options: DshOptions = { ...defaults, ...runtimeConfig };
    const sessions = new Map<string, SessionState>();
    const agentBySession = new Map<string, Host>();

    function stateFor(session: Host, agent?: Host, selectedModel?: string): SessionState {
      const sessionId = String(session.id);
      if (agent) agentBySession.set(sessionId, agent);
      const resolvedAgent = agent ?? agentBySession.get(sessionId);
      const existing = sessions.get(sessionId);
      const settings = modelSettingsFor(session, resolvedAgent, options, selectedModel);
      if (existing) {
        existing.core.updateModel(settings);
        return existing;
      }
      const workspace = session?.header?.cwd ?? process.cwd();
      const directory = sessionDirectory(resolveDshHome(options.dshHome), sessionId, options.storageRoot);
      const core = new PenroLoop({
        ...options,
        ...settings,
        session: sessionId,
        directory,
        workspace,
      });
      const state: SessionState = {
        core,
        directory,
        frozen: readFrozenFlag(directory),
        outbox: readOutbox(directory),
        observedEvents: new Set(),
        newTurn: false,
        seqByMessageId: new Map(),
        messageIdBySeq: new Map(),
        hydrated: false,
      };
      hydrateSyncFromSession(state, session);
      sessions.set(sessionId, state);
      options.onCore?.(core, sessionId);
      return state;
    }

    ctx.systemPrompt.section({
      name: 'penro-loop',
      order: options.promptOrder ?? 200,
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

    ctx.on?.('agent/disposed', (payload: Host) => {
      const id = payload?.agent?.session?.id;
      if (id !== undefined) {
        const key = String(id);
        sessions.delete(key);
        agentBySession.delete(key);
      }
    });

    ctx.on?.('session/event', (session: Host, event: Host) => {
      if (!session?.id || !event) return;
      const state = stateFor(session);
      recordEventIndex(state, event);

      if (event.type === 'assistant/message') {
        if (Number.isSafeInteger(event.seq) && state.observedEvents.has(event.seq)) return;
        if (observeUsage(state.core, event.data?.usage) && Number.isSafeInteger(event.seq))
          state.observedEvents.add(event.seq);
        return;
      }

      if (event.type === 'user/message' && isPenroNotice(event.data) && Number.isSafeInteger(event.seq)) {
        state.lastNoticeSeq = event.seq;
        return;
      }

      if (event.type === 'user/message' && isDshCompactionCheckpoint(event.data)) {
        if (Number.isSafeInteger(event.seq) && state.observedEvents.has(event.seq)) return;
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
        if (Number.isSafeInteger(event.seq)) state.observedEvents.add(event.seq);
      }
    });

    ctx.on?.('agent/pre-step', async function (this: Host, payload: Host, next: () => Promise<Host>) {
      const agent = payload?.agent ?? this?.agent ?? this;
      const session = payload?.session ?? agent?.session;
      if (!session) return next();
      const state = stateFor(session, agent, payload?.modelSelection?.model);
      await ensureHydrated(state, session);

      const position = {
        turn: Number.isSafeInteger(payload?.turn) ? payload.turn : 0,
        step: Number.isSafeInteger(payload?.step) ? payload.step : 0,
      };
      // Flush any surface replacement committed during the immediately preceding penro_context call.
      const flushed = flushPendingSurfaceCommit(session, state, position);

      const decision = await next();
      if (!decision || decision.kind !== 'enter') return decision;

      const incoming: Host[] = Array.isArray(decision.messages) ? decision.messages : [];
      const hasUserPrompt = incoming.some((m) => m?.role === 'user' && m?.source?.kind === 'user');
      if (hasUserPrompt) state.newTurn = true;

      syncSessionMessages(session, state);
      if (state.frozen || flushed) {
        if (hasUserPrompt) state.newTurn = false;
        return decision;
      }

      const transient = state.core.buildTransientNotice(state.newTurn);
      state.newTurn = false;
      if (!transient) return decision;

      // Avoid stacking back-to-back identical tail notices when the prior notice is already at the tail.
      const tailSeq = Array.isArray(session?.surface?.nodes) ? session.surface.nodes.at(-1) : undefined;
      if (state.lastNoticeSeq !== undefined && tailSeq === state.lastNoticeSeq && !hasUserPrompt) {
        return decision;
      }

      const isUrgent = /\burgent\b/i.test(transient);
      const noticeMsg = makeUserMessage(transient, {
        kind: PLUGIN_SOURCE_KIND,
        form: 'notice',
        summary: isUrgent ? 'Penro Loop urgent context notice' : 'Penro Loop compaction notice',
      });
      return {
        ...decision,
        messages: [...incoming, noticeMsg],
      };
    });

    if (options.offload !== false) {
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
        const saved = state.core.maybeOffloadToolOutput({
          toolName: String(exec.name ?? ''),
          path: typeof args.path === 'string' ? args.path : undefined,
          command: typeof args.command === 'string' ? args.command : undefined,
          isError: Boolean(result?.isError),
          text,
        });
        if (!saved) return decision;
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
        const input = args as Host;
        if (!input || typeof input !== 'object' || Object.keys(input).some((k) => !['action', 'queries', 'changes'].includes(k))) {
          throw Error('Invalid penro_context arguments');
        }
        const session = exec?.agent?.session;
        if (!session) throw Error('penro_context requires an active DSH session');
        const state = stateFor(session, exec.agent);
        await ensureHydrated(state, session);

        // A duplicate immutable tool-call ID returns the original result, even after restart.
        if (input.action === 'replace' && typeof exec.callId === 'string') {
          const accepted = state.core.completedHostCall(exec.callId);
          if (accepted) return { status: 'replaced', commit: accepted.commit, text: accepted.receipt };
        }
        // Flush any unapplied surface edit before computing the current map.
        flushPendingSurfaceCommit(session, state);
        const before = syncSessionMessages(session, state);

        if (input.action === 'find' && !('changes' in input)) {
          const self = state.core.view().find((n) => n.messages?.some((m) => m.calls?.includes(String(exec.callId))));
          const text = `self_id: ${self?.id ?? 'unavailable'}\n${formatHits(state.core.find(input.queries)) || 'No matching current groups.'}`;
          return {
            status: 'context_lookup',
            text,
            ...(self?.id ? { self_id: self.id } : {}),
          };
        }

        if (input.action !== 'replace' || 'queries' in input) {
          throw Error('Invalid penro_context action');
        }
        if (state.frozen) {
          throw Error(
            'Penro Loop is frozen for this session. Existing summaries remain active while new messages pass through untouched. Run /penro unfreeze to resume.',
          );
        }

        const callId = String(exec.callId);
        setOutbox(state, { phase: 'preparing', callId, prior: state.core.history().at(-1) });
        const result = state.core.replace(input.changes, callId);
        const pending = pendingFromAccepted(callId, result, before, session, state);
        setOutbox(state, { phase: 'queued', pending });
        return {
          status: 'replaced',
          commit: result.commit,
          text: result.receipt,
        };
      },
    });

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
              text: `Penro Loop (${state.frozen ? 'frozen' : 'active'}) ${JSON.stringify(state.core.status())}`,
            };
          }
          if (verb === 'freeze') {
            writeFrozenFlag(state.directory, true);
            state.frozen = true;
            return {
              kind: 'success',
              text: 'Penro Loop frozen: existing summaries remain active and all new messages will pass through untouched.',
            };
          }
          if (verb === 'unfreeze') {
            writeFrozenFlag(state.directory, false);
            state.frozen = false;
            return { kind: 'success', text: 'Penro Loop resumed for this session.' };
          }
          if (
            verb === 'preset' &&
            (value === 'latest' || value === 'paper-v1' || value === 'vnext' || value === 'experimental')
          ) {
            state.core.setPreset(value);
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
