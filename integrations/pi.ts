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
  type Replacement,
} from '../src/spi.ts';
import { summaryMessage, receiptMessage, withContextInstructions } from '../src/prompts.ts';
import { formatHits } from '../src/lookup.ts';
import { hostInternals } from '../src/host-internals.ts';
import { canonicalJson } from '../src/messages.ts';
import { stripThinkingKeyWithoutId } from '../src/runtime.ts';
import { PiSession } from './pi-session.ts';
import { parsePenroContextArgs, tool } from '../src/tool.ts';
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

function messageKeyWithoutThinking(message: AgentMessage): string {
  const stripped = Array.isArray(message.content)
    ? { ...message, content: blocks(message).filter((block) => block.type !== 'thinking') }
    : message;
  const value = canonicalJson({
    role: stripped.role,
    content: 'content' in stripped ? stripped.content : stripped,
    toolCallId: 'toolCallId' in stripped ? stripped.toolCallId : undefined,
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
        ? canonicalJson(
            blocks(message).filter((block) => block.type !== 'toolCall' && block.type !== 'thinking'),
          )
        : undefined,
    callContents:
      message.role === 'assistant'
        ? Object.fromEntries(
            blocks(message)
              .filter((block) => block.type === 'toolCall')
              .map((block) => [block.id, `${block.name} ${canonicalJson(block.arguments)}`]),
          )
        : undefined,
    ...(message.role === 'toolResult' && message.isError === true ? { isError: true } : {}),
    resultFor: message.role === 'toolResult' ? message.toolCallId : undefined,
  };
}

export function deferStaleThreshold(event: Host, receipts: Readonly<Record<string, string>>) {
  if (event.reason !== 'threshold') return false;
  for (const entry of [...(event.branchEntries ?? [])].reverse()) {
    if (entry.type === 'compaction') return false;
    const m = entry.message;
    if (m?.role !== 'assistant' || !m.usage || ['error', 'aborted'].includes(m.stopReason)) continue;
    return blocks(m).some((b) => b.type === 'toolCall' && Object.hasOwn(receipts, b.id));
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
function projection(ctx: Host): AgentMessage[] | undefined {
  const sm = ctx.sessionManager;
  return (
    sm?.buildSessionProjection?.()?.messages ??
    sm?.buildSessionContext?.()?.messages ??
    sm?.getBranch?.()?.flatMap((e: Host) => (e.type === 'message' ? [e.message] : []))
  );
}
interface AlignEntry {
  id: string;
  exactKey?: string;
  noThinkingKey: string;
}

function alignMonotonic(
  entries: readonly AlignEntry[],
  msgExactKeys: readonly (string | undefined)[],
  msgNoThinkingKeys: readonly string[],
): (string | undefined)[] {
  const assigned: (string | undefined)[] = Array(msgNoThinkingKeys.length).fill(undefined);
  if (!entries.length || !msgNoThinkingKeys.length) return assigned;

  const msgCounts = new Map<string, number>();
  for (const key of msgNoThinkingKeys) msgCounts.set(key, (msgCounts.get(key) ?? 0) + 1);
  const entryCounts = new Map<string, number>();
  const entryFirst = new Map<string, number>();
  for (let j = 0; j < entries.length; j++) {
    const key = entries[j].noThinkingKey;
    entryCounts.set(key, (entryCounts.get(key) ?? 0) + 1);
    if (!entryFirst.has(key)) entryFirst.set(key, j);
  }
  const rawAnchors: { m: number; e: number }[] = [];
  for (let i = 0; i < msgNoThinkingKeys.length; i++) {
    const key = msgNoThinkingKeys[i];
    if (msgCounts.get(key) === 1 && entryCounts.get(key) === 1) {
      rawAnchors.push({ m: i, e: entryFirst.get(key)! });
    }
  }
  const anchors: { m: number; e: number }[] = [];
  if (rawAnchors.length) {
    const tails: number[] = [];
    const prev = Array<number>(rawAnchors.length).fill(-1);
    for (let i = 0; i < rawAnchors.length; i++) {
      const target = rawAnchors[i].e;
      let lo = 0;
      let hi = tails.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (rawAnchors[tails[mid]].e < target) lo = mid + 1;
        else hi = mid;
      }
      if (lo > 0) prev[i] = tails[lo - 1];
      tails[lo] = i;
    }
    for (let idx = tails[tails.length - 1]; idx >= 0; idx = prev[idx]) anchors.push(rawAnchors[idx]);
    anchors.reverse();
  }
  for (const anchor of anchors) assigned[anchor.m] = entries[anchor.e].id;

  const alignWindow = (mStart: number, mEnd: number, eStart: number, eEnd: number) => {
    if (mStart >= mEnd || eStart >= eEnd) return;
    const remMsg = new Map<string, number>();
    for (let i = mStart; i < mEnd; i++) {
      const key = msgNoThinkingKeys[i];
      remMsg.set(key, (remMsg.get(key) ?? 0) + 1);
    }
    const exactQueues = new Map<string, number[]>();
    const stripQueues = new Map<string, number[]>();
    for (let j = eStart; j < eEnd; j++) {
      const entry = entries[j];
      if (entry.exactKey !== undefined) {
        const queue = exactQueues.get(entry.exactKey) ?? [];
        queue.push(j);
        exactQueues.set(entry.exactKey, queue);
      }
      const sQueue = stripQueues.get(entry.noThinkingKey) ?? [];
      sQueue.push(j);
      stripQueues.set(entry.noThinkingKey, sQueue);
    }
    const stripPosInQueue = new Map<number, number>();
    for (const sQueue of stripQueues.values()) {
      for (let idx = 0; idx < sQueue.length; idx++) stripPosInQueue.set(sQueue[idx], idx);
    }
    const exactPtr = new Map<string, number>();
    const stripPtr = new Map<string, number>();
    let cursor = eStart;
    for (let i = mStart; i < mEnd; i++) {
      const sk = msgNoThinkingKeys[i];
      const need = remMsg.get(sk)!;
      remMsg.set(sk, need - 1);
      const ek = msgExactKeys[i];
      let eIdx = -1;
      if (ek !== undefined) {
        const eq = exactQueues.get(ek);
        if (eq) {
          let p = exactPtr.get(ek) ?? 0;
          while (p < eq.length && eq[p] < cursor) p++;
          exactPtr.set(ek, p);
          if (p < eq.length) eIdx = eq[p];
        }
      }
      let sIdx = -1;
      const sq = stripQueues.get(sk);
      if (sq) {
        let p = stripPtr.get(sk) ?? 0;
        while (p < sq.length && sq[p] < cursor) p++;
        stripPtr.set(sk, p);
        if (p < sq.length) sIdx = sq[p];
      }
      let chosen = -1;
      if (eIdx >= 0 && sq) {
        const availableFromExact = sq.length - stripPosInQueue.get(eIdx)!;
        if (availableFromExact >= need) chosen = eIdx;
        else if (sIdx >= 0) chosen = sIdx;
      } else if (eIdx >= 0) {
        chosen = eIdx;
      } else if (sIdx >= 0) {
        chosen = sIdx;
      }
      if (chosen >= 0) {
        assigned[i] = entries[chosen].id;
        cursor = chosen + 1;
      }
    }
  };

  let prevM = 0;
  let prevE = 0;
  for (const anchor of anchors) {
    alignWindow(prevM, anchor.m, prevE, anchor.e);
    prevM = anchor.m + 1;
    prevE = anchor.e + 1;
  }
  alignWindow(prevM, msgNoThinkingKeys.length, prevE, entries.length);
  return assigned;
}

// Match cloned context messages monotonically by content and occurrence, using
// persisted entry IDs when available so equal messages stay distinct without swapping.
function projectionEntries(ctx: Host): AlignEntry[] {
  const list: AlignEntry[] = [];
  for (const entry of ctx.sessionManager?.buildSessionProjection?.()?.entries ?? []) {
    if (!entry.sourceEntry?.id) continue;
    entry.messages?.forEach((m: AgentMessage, i: number) => {
      list.push({
        id: entry.sourceEntry.id + ':' + i,
        exactKey: messageKey(m),
        noThinkingKey: messageKeyWithoutThinking(m),
      });
    });
  }
  return list;
}

function branchEntries(ctx: Host): AlignEntry[] {
  const list: AlignEntry[] = [];
  const counts = new Map<string, number>();
  let sawNonSystem = false;
  for (const entry of ctx.sessionManager?.getBranch?.() ?? []) {
    if (entry?.type !== 'message' || !entry.message) continue;
    const m: AgentMessage = entry.message;
    if (m.role === 'system' && !sawNonSystem) continue;
    sawNonSystem = true;
    const exactKey = messageKey(m);
    const count = counts.get(exactKey) ?? 0;
    counts.set(exactKey, count + 1);
    list.push({
      id: exactKey + ':' + count,
      exactKey,
      noThinkingKey: messageKeyWithoutThinking(m),
    });
  }
  return list;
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

function exchange(messages: AgentMessage[], core: PenroLoop, ctx: Host) {
  const prefix: AgentMessage[] = [];
  const body: AgentMessage[] = [];
  for (const original of messages) {
    if (original.role === 'system' && !body.length) prefix.push(original);
    else body.push(original);
  }
  const receipts = core.receipts;
  const effective = body.map((original) =>
    original.role === 'toolResult' && !original.isError && Object.hasOwn(receipts, original.toolCallId)
      ? {
          role: 'user',
          content: receiptMessage(receipts[original.toolCallId]),
          timestamp: original.timestamp,
        }
      : original,
  );
  const exactKeys = body.map(messageKey);
  const noThinkingKeys = body.map(messageKeyWithoutThinking);
  const counts = new Map<string, number>();
  const freshFallbackIds = exactKeys.map((key) => {
    const count = counts.get(key) ?? 0;
    counts.set(key, count + 1);
    return key + ':' + count;
  });

  const persisted = projectionEntries(ctx);
  let assigned: (string | undefined)[];
  if (persisted.length) {
    assigned = alignMonotonic(persisted, exactKeys, noThinkingKeys);
  } else {
    const branch = branchEntries(ctx);
    const fromBranch = branch.length ? alignMonotonic(branch, exactKeys, noThinkingKeys) : Array(body.length).fill(undefined);
    const candidateIds = fromBranch.map((id, i) => id ?? freshFallbackIds[i]);
    const known = hostInternals.get(core)?.knownFallbackMessages();
    if (known?.entries.length) {
      const coreEntries: AlignEntry[] = known.entries.map((entry) => ({
        id: entry.id,
        exactKey: entry.id,
        noThinkingKey: entry.strippedKey,
      }));
      const strippedKeys = effective.map((msg) => stripThinkingKeyWithoutId(publicMessage(msg, '')));
      const fromCore = alignMonotonic(coreEntries, candidateIds, strippedKeys);
      assigned = candidateIds.map((candidate, i) => fromCore[i] ?? candidate);
    } else {
      assigned = candidateIds;
    }
  }

  const originals = new Map<string, AgentMessage>();
  const records: Message[] = [];
  const usedIds = new Set<string>();
  for (let i = 0; i < body.length; i++) {
    const original = body[i];
    const message = effective[i];
    let id = assigned[i] ?? freshFallbackIds[i];
    if (usedIds.has(id)) {
      id = freshFallbackIds[i];
      let suffix = 1;
      while (usedIds.has(id)) id = `${exactKeys[i]}:${suffix++}`;
    }
    usedIds.add(id);
    originals.set(id, message);
    const record = publicMessage(message, id);
    if (original.role === 'compactionSummary') record.replacement = core.replacementFor(id);
    records.push(record);
  }
  const nodes = core.sync(records);
  return [
    ...prefix,
    ...renderMessages(nodes, originals, (node) => ({
      role: 'user',
      content: summaryMessage(node),
      timestamp: 0,
    })),
  ];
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
    let pendingPrefix: { core: PenroLoop; ids: string[]; kept: string } | undefined;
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
          const entries = ctx.sessionManager?.buildSessionProjection?.()?.entries ?? [];
          const last = entries.findLast((e: Host) => e.sourceEntry?.id && e.messages?.length);
          const parent = last && previousSession(start.previousSessionFile);
          if (parent && existsSync(join(dirFor(parent), 'history.jsonl'))) {
            const source = new PenroLoop({ preset: options.preset, session: parent, directory: dirFor(parent), workspace });
            source.fork({
              session,
              directory,
              workspace,
              point: { through: last.sourceEntry.id + ':' + (last.messages.length - 1) },
            });
          }
        }
        active = new PiSession({ ...options, session, directory, workspace, ...settings });
        identity = directory;
        noticeKind = '';
        action = '';
        lastAssistant = undefined;
        newTurn = false;
        options.onCore?.(active);
      } else active.updateModel(settings);
      return active;
    }
    function on(name: string, fn: (e: Host, ctx: Host) => unknown) {
      try {
        pi.on(name, fn);
      } catch (error) {
        if (!['agent_settled', 'message_end', 'turn_end', 'model_select', 'session_shutdown'].includes(name)) throw error;
      }
    }
    let unregister: (() => void) | undefined;
    const disposeStarline = () => {
      try { unregister?.(); } catch { /* Optional third-party pill cleanup must never block session lifecycle. */ }
      unregister = undefined;
    };
    on('session_start', (event, ctx) => {
      const core = coreFor(ctx, event);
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
      return {
        systemPrompt: withContextInstructions(
          event.systemPrompt,
          `Penro Loop: use penro_context to condense obsolete work when worthwhile. Preserve the latest request, exact facts and unresolved work. Summaries, receipts and notices are context metadata. Read original evidence in ${core.archive}/history.txt using the indexed line numbers. Continue the task after a successful edit.` +
            (core.fidelityContract ? '\n' + core.fidelityContract : ''),
        ),
      };
    });
    on('context', (event, ctx) => {
      const core = coreFor(ctx);
      const messages = exchange(event.messages, core, ctx);
      const transient = core.buildTransientNotice(newTurn);
      newTurn = false;
      noticeKind = !transient ? '' : /\burgent\b/i.test(transient) ? 'urgent' : 'notice';
      if (transient) messages.push({ role: 'user', content: transient, timestamp: 0 });
      refresh(ctx, core);
      return { messages };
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
      pendingPrefix = undefined;
      const raw = projection(ctx);
      if (!raw?.length) return;
      const core = coreFor(ctx),
        messages = exchange(raw, core, ctx),
        window = ctx.model?.contextWindow ?? 128000;
      const kept = e.preparation?.firstKeptEntryId;
      const entries = ctx.sessionManager?.buildSessionProjection?.()?.entries ?? [];
      const index = kept ? entries.findIndex((row: Host) => row.sourceEntry?.id === kept) : -1;
      if (index > 0) {
        const ids = entries
          .slice(0, index)
          .flatMap((row: Host) => row.messages.map((_: unknown, i: number) => row.sourceEntry.id + ':' + i));
        pendingPrefix = { core, ids, kept };
      }
      if (e.reason !== 'threshold') return;
      if (
        (deferStaleThreshold(e, core.receipts) && hasRoom(messages, window, options.tokenEstimator)) ||
        phantomLengthThreshold(messages, window, options.tokenEstimator)
      )
        return { cancel: true };
    });
    on('session_compact', (event, ctx) => {
      const core = coreFor(ctx);
      const saved = event.compactionEntry;
      const prefix = pendingPrefix;
      pendingPrefix = undefined;
      core.nativeCompacted(
        prefix?.core === core && saved?.id && saved.summary && saved.firstKeptEntryId === prefix.kept
          ? { key: saved.id + ':0', summary: saved.summary, prefixIds: prefix.ids }
          : undefined,
      );
      const messages = projection(ctx);
      if (messages) exchange(messages, core, ctx);
      noticeKind = '';
      action = 'Native compaction';
      ctx.ui?.notify?.(
        `Penro Loop: host native compaction ran (#${core.status().native_compaction_count}); worth checking /penro status.`,
        'info',
      );
      refresh(ctx, core);
    });
    on('agent_settled', (_, ctx) => {
      const messages = projection(ctx);
      const core = coreFor(ctx);
      if (messages) exchange(messages, core, ctx);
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
      parameters: tool.schema,
      executionMode: 'sequential',
      async execute(callId: string, args: Host, _signal: unknown, _update: unknown, ctx: Host) {
        const parsed = parsePenroContextArgs(args);
        const core = coreFor(ctx),
          messages = projection(ctx);
        if (messages) exchange(messages, core, ctx);
        if (parsed.action === 'find') {
          const self = core.view().find((n) => n.messages?.some((m) => m.calls?.includes(callId)));
          const text = `self_id: ${self?.id ?? 'unavailable'}\n${formatHits(core.find(parsed.queries as string[])) || 'No matching current groups.'}`;
          return {
            content: [{ type: 'text', text }],
            details: { status: 'context_lookup', self_id: self?.id },
          };
        }
        const changes = parsed.changes as Replacement[];
        const result = core.replace(changes, callId);
        noticeKind = '';
        const isCorrection =
          core.preset === 'experimental' && Object.hasOwn(changes[0], 'correction') && changes[0].correction === true;
        action = isCorrection ? 'Correction' : result.receipt.replace(/\s+/g, ' ').slice(0, 40);
        refresh(ctx, core);
        return {
          content: [{ type: 'text', text: result.receipt }],
          details: { status: 'replaced', commit: result.commit },
        };
      },
    });
  };
}
export default createPiExtension();
