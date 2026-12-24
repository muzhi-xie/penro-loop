import { randomUUID } from 'node:crypto';
import { existsSync, openSync, closeSync, readFileSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  PenroLoop,
  renderMessages,
  sessionDirectory,
  type HostOptions,
  type Message,
} from '../src/spi.ts';
import { receiptMessage, summaryMessage, withContextInstructions } from '../src/prompts.ts';
import {
  blocks, instructions, messageKey, nativeCompaction, publicMessage, registerPiTools, type Host,
} from './pi-common.ts';
import { PiSession } from './pi-session.ts';
import { estimateTextTokens } from '../src/measure.ts';

type AgentMessage = Host;
export type PiOptions = HostOptions & {
  agentDir?: string;
  storageRoot?: string;
  reserveTokens?: number;
  onCore?: (core: PenroLoop) => void;
};

export { publicMessage };

function on(pi: Host, name: string, fn: (e: Host, ctx: Host) => unknown) {
  try {
    pi.on(name, fn);
  } catch (error) {
    if (!['agent_settled', 'message_end', 'turn_end', 'model_select', 'session_shutdown'].includes(name)) throw error;
  }
}

function observe(core: PenroLoop, m: Host) {
  if (m?.role !== 'assistant' || !m.usage || ['error', 'aborted'].includes(m.stopReason)) return;
  const u = m.usage;
  const cached: number | undefined = u.cacheRead ?? u.input_tokens_details?.cached_tokens;
  const input = u.input_tokens ?? u.input + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
  if (!Number.isSafeInteger(input)) return;
  core.recordUsage({ input, cached, output: u.output ?? u.output_tokens ?? 0, cost: u.cost?.total });
  return true;
}

function withNotice(core: PiSession, messages: AgentMessage[]) {
  const transient = core.buildTransientNotice(core.newTurn);
  core.newTurn = false;
  core.noticeKind = !transient ? '' : /\burgent\b/i.test(transient) ? 'urgent' : 'notice';
  if (transient) messages.push({ role: 'user', content: transient, timestamp: 0 });
  return { messages };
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
function projection(ctx: Host): { messages: AgentMessage[]; entries?: Host[] } | undefined {
  const sm = ctx.sessionManager;
  const projected = sm?.buildSessionProjection?.();
  if (projected?.messages) return projected;
  const context = sm?.buildSessionContext?.();
  const messages = context?.messages ??
    sm?.getBranch?.()?.flatMap((e: Host) => (e.type === 'message' ? [e.message] : []));
  return messages && { messages, entries: projected?.entries ?? context?.entries };
}
// Match cloned context messages by content and occurrence, then use persisted
// entry IDs so equal messages stay distinct after host compaction or branching.
function identities(entries: Host[]) {
  const ids = new Map<string, string[]>();
  for (const entry of entries) {
    if (!entry.sourceEntry?.id) continue;
    entry.messages?.forEach((m: AgentMessage, i: number) => {
      const key = messageKey(m),
        values = ids.get(key) ?? [];
      values.push(entry.sourceEntry.id + ':' + i);
      ids.set(key, values);
    });
  }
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
function renderOriginal(original: AgentMessage, [record]: Message[]) {
  if (original.role !== 'toolResult' || !Array.isArray(record.content)) return original;
  const first = original.content?.[0];
  const retained = record.content[0];
  // A fork can relocate an offload preview without changing the host envelope.
  if (first?.type !== 'text' || retained?.type !== 'text' || typeof retained.text !== 'string' ||
      typeof first.text !== 'string' || first.text === retained.text) return original;
  const content = original.content.slice();
  content[0] = { ...first, text: retained.text };
  return { ...original, content };
}

function exchange(messages: AgentMessage[], core: PiSession, entries: Host[] = [], render = true) {
  const ids = identities(entries);
  const prefix: AgentMessage[] = [];
  const originals = render ? new Map<string, AgentMessage>() : undefined;
  const counts = new Map<string, number>();
  const receipts = core.receipts;
  const records: Message[] = [];
  for (const original of messages) {
    if (!records.length && original.role === 'system') {
      if (render) prefix.push(original);
      continue;
    }
    const key = messageKey(original);
    const count = counts.get(key) ?? 0;
    counts.set(key, count + 1);
    const id = ids.get(key)?.shift() ?? key + ':' + count;
    const result = original.role === 'toolResult' && original.toolCallId;
    const message =
      result && !original.isError && Object.hasOwn(receipts, result)
        ? {
            role: 'user',
            content: receiptMessage(receipts[result]),
            timestamp: original.timestamp,
          }
        : original;
    originals?.set(id, message);
    const record = publicMessage(message, id);
    if (original.role === 'compactionSummary') record.replacement = core.replacementFor(id);
    records.push(record);
  }
  const nodes = core.sync(records);
  if (!originals) return prefix;
  return [
    ...prefix,
    ...renderMessages(nodes, originals, (node) => ({
      role: 'user',
      content: summaryMessage(node),
      timestamp: 0,
    }), renderOriginal),
  ];
}

const DEFAULT_RESERVE_TOKENS = 16384;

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
  const defaultReserve = Math.min(DEFAULT_RESERVE_TOKENS, Math.floor(window / 2));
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

export function createPiExtension(options: PiOptions = {}) {
  return (pi: Host) => {
    const agentDir = options.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent');
    const fallback = randomUUID();
    let pendingPrefix: { core: PenroLoop; ids: string[]; kept: string } | undefined;
    let active: PiSession | undefined, identity = '', lastAssistant: string | undefined;
    function modelSettingsFor(ctx: Host, model = ctx.model) {
      const window = model?.contextWindow ?? 128000;
      const usableWindow = options.usableWindow ??
        Math.max(1, window - resolvePiReserveTokens(window, options, pi, ctx, agentDir, model));
      return {
        model: model?.id ?? options.model,
        cost: model?.cost ?? options.cost,
        usableWindow,
      };
    }
    function coreFor(ctx: Host, start?: Host) {
      const session =
        ctx.sessionManager?.getSessionId?.() ?? ctx.sessionManager?.getHeader?.()?.id ?? fallback;
      const settings = modelSettingsFor(ctx);
      const dirFor = (id: string) => sessionDirectory(agentDir, id, options.storageRoot);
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
        lastAssistant = undefined;
        options.onCore?.(active);
      } else active.updateModel(settings);
      return active;
    }
    function syncSession(ctx: Host, core: PiSession) {
      const view = projection(ctx);
      if (view) exchange(view.messages, core, view.entries, false);
    }
    const { refresh, shutdown, toolResult } = registerPiTools(pi, coreFor, { executionMode: 'sequential' }, (ctx, core, callId, args) => {
      syncSession(ctx, core);
      return { callId, args };
    });
    on(pi, 'session_shutdown', shutdown);
    on(pi, 'tool_result', toolResult);
    on(pi, 'session_start', (event, ctx) => refresh(ctx, coreFor(ctx, event)));
    on(pi, 'model_select', (event, ctx) => {
      // A model selection can precede session_start, which owns fork initialization.
      if (active) {
        const selected = event.model ?? ctx.model;
        if (selected) active.updateModel(modelSettingsFor(ctx, selected));
        refresh(ctx, active, selected?.contextWindow);
      }
    });
    on(pi, 'before_agent_start', (event, ctx) => {
      const core = coreFor(ctx);
      core.newTurn = true;
      return { systemPrompt: withContextInstructions(event.systemPrompt, instructions(core)) };
    });
    on(pi, 'context', (event, ctx) => {
      const core = coreFor(ctx);
      const entries = ctx.sessionManager?.buildSessionProjection?.()?.entries;
      const result = withNotice(core, exchange(event.messages, core, entries));
      refresh(ctx, core);
      return result;
    });
    on(pi, 'message_end', (e, ctx) => {
      if (e.message?.role !== 'assistant') return;
      const core = coreFor(ctx);
      if (!observe(core, e.message)) return;
      lastAssistant = messageKey(e.message);
      refresh(ctx, core);
    });
    on(pi, 'turn_end', (e, ctx) => {
      const core = coreFor(ctx);
      if (e.message && messageKey(e.message) !== lastAssistant) observe(core, e.message);
      lastAssistant = undefined;
      core.noticeKind = '';
      refresh(ctx, core);
    });
    on(pi, 'session_before_compact', (e, ctx) => {
      pendingPrefix = undefined;
      const raw = projection(ctx);
      if (!raw?.messages.length) return;
      const core = coreFor(ctx),
        messages = exchange(raw.messages, core, raw.entries),
        window = ctx.model?.contextWindow ?? 128000;
      const kept = e.preparation?.firstKeptEntryId;
      const entries = raw.entries ?? [];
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
    on(pi, 'session_compact', (event, ctx) => {
      const core = coreFor(ctx);
      const saved = event.compactionEntry;
      const prefix = pendingPrefix;
      pendingPrefix = undefined;
      core.nativeCompacted(
        prefix?.core === core && saved?.id && saved.summary && saved.firstKeptEntryId === prefix.kept
          ? { key: saved.id + ':0', summary: saved.summary, prefixIds: prefix.ids }
          : undefined,
      );
      syncSession(ctx, core);
      nativeCompaction(ctx, core);
      refresh(ctx, core);
    });
    on(pi, 'agent_settled', (event, ctx) => {
      if (event.willContinue) return;
      const core = coreFor(ctx);
      syncSession(ctx, core);
      core.noticeKind = '';
      refresh(ctx, core);
    });
  };
}
export default createPiExtension();
