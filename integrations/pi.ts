import { createHash, randomUUID } from 'node:crypto';
import { existsSync, openSync, closeSync, readFileSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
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
import { PiSession } from './pi-session.ts';
import { Runtime } from '../src/runtime.ts';
import { tool } from '../src/tool.ts';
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
  const calls: string[] = [];
  const assistant = message.role === 'assistant';
  const callContents: Record<string, string> | undefined = assistant ? Object.create(null) : undefined;
  const body: Host[] = [];
  const content: MessageContent =
    typeof message.content === 'string'
      ? message.content
      : blocks(message).map((block): ContentBlock => {
          if (block.type === 'toolCall') {
            if (callContents) {
              calls.push(block.id);
              callContents[block.id] = `${block.name} ${JSON.stringify(block.arguments)}`;
            }
            return { type: 'tool_call', name: String(block.name ?? ''), arguments: block.arguments };
          }
          if (assistant && block.type !== 'thinking') body.push(block);
          if (block.type === 'text') return { type: 'text', text: String(block.text ?? '') };
          if (block.type === 'thinking') return { type: 'thinking', text: String(block.thinking ?? '') };
          return block as ContentBlock;
        });
  return {
    id,
    role: message.role,
    content,
    calls,
    bodyContent: body.length ? JSON.stringify(body) : undefined,
    callContents,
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
// Rewind can change the branch without a session_tree event. Native compaction hides, but does not undo, edits.
function* ompHistory(branch: Host[]) {
  let hasResult = false;
  for (let i = branch.length - 1; i >= 0; i--) {
    const row = branch[i];
    if (row.type === 'reset_boundary') break;
    if (row.type !== 'message') continue;
    if (hasResult) yield row.id + ':0';
    hasResult = row.message.role === 'toolResult';
  }
}
function ompProjection(ctx: Host, core: PiSession, callId?: string) {
  const sm = ctx.sessionManager;
  const branch: Host[] = sm.getModelBranchView();
  core.selectBranch(ompHistory(branch));
  // OMP strips unpaired calls on replay. Keep the whole pending batch, not just our own call.
  let inFlightToolCallIds: Set<string> | undefined;
  if (callId) {
    const pending = branch.findLast((e) => e.type === 'message' && e.message.role === 'assistant');
    if (pending) {
      const calls = blocks(pending.message).filter((b) => b.type === 'toolCall');
      if (calls.some((b) => b.id === callId)) {
        inFlightToolCallIds = new Set(calls.map((b) => b.id));
        callId = core.callKey(pending.id + ':0', callId);
      }
    }
  }
  const { messages }: { messages: AgentMessage[] } = sm.buildSessionContext({ model: ctx.model, inFlightToolCallIds });
  // Join by reference before OMP clones the context. Never hash compacted, disk-backed messages.
  const visible = new Set(messages);
  const entries = [];
  for (const entry of branch) {
    if (entry.type === 'message' && visible.has(entry.message))
      entries.push({ sourceEntry: entry, messages: [entry.message] });
  }
  return { messages, entries, callId };
}
function projection(ctx: Host): { messages: AgentMessage[]; entries?: Host[]; callId?: string } | undefined {
  const sm = ctx.sessionManager;
  const projected = sm?.buildSessionProjection?.() ?? sm?.buildSessionContext?.();
  if (projected) return projected;
  const messages = sm?.getBranch?.()?.flatMap((e: Host) => (e.type === 'message' ? [e.message] : []));
  return messages && { messages };
}
// Match cloned context messages by content and occurrence, then use persisted
// entry IDs so equal messages stay distinct after host compaction or branching.
function identities(entries: Host[], direct: boolean) {
  const ids = new Map<AgentMessage | string, string[]>();
  for (const entry of entries) {
    if (!entry.sourceEntry?.id) continue;
    entry.messages?.forEach((m: AgentMessage, i: number) => {
      const key = direct ? m : messageKey(m),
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
function exchange(messages: AgentMessage[], core: PiSession, entries: Host[] = [], omp = false, render = true) {
  const direct = omp && !render;
  const ids = identities(entries, direct);
  const prefix: AgentMessage[] = [];
  const originals = render ? new Map<string, AgentMessage>() : undefined;
  const counts = new Map<string, number>();
  const calls = omp ? new Map<string, string>() : undefined;
  const receipts = core.receipts;
  const records: Message[] = [];
  for (const original of messages) {
    // OMP native summaries can carry provider replay items or snapcompact frames.
    if (!records.length && (original.role === 'system' || (omp && original.role === 'compactionSummary'))) {
      if (render) prefix.push(original);
      continue;
    }
    const identity = direct ? original : messageKey(original);
    let id = ids.get(identity)?.shift();
    if (!id) {
      const key = (omp ? original.timestamp + ':' : '') + (typeof identity === 'string' ? identity : messageKey(original));
      const count = counts.get(key) ?? 0;
      counts.set(key, count + 1);
      id = key + ':' + count;
    }
    const result = original.role === 'toolResult' && (calls ? calls.get(original.toolCallId) : original.toolCallId);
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
    // Providers can reuse a wire ID in the next run. Scope only Penro's records, never the provider envelope.
    if (calls && record.calls?.length) {
      const contents = record.callContents!;
      for (const [i, wire] of record.calls.entries()) {
        const key = core.callKey(id, wire);
        calls.set(wire, key);
        if (key === wire) continue;
        record.calls[i] = key;
        contents[key] = contents[wire];
        delete contents[wire];
      }
    } else if (result && record.resultFor) record.resultFor = result;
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
  return true;
}
function tokens(n: number) {
  return n < 1000 ? String(n) : Number((n / 1000).toFixed(1)) + 'K';
}
const DEFAULT_RESERVE_TOKENS = 16384;

function ompBudget(window: number) {
  const proportional = Math.max(1, Math.floor(window * 0.15));
  const reserve = DEFAULT_RESERVE_TOKENS >= window - proportional
    ? proportional : Math.max(DEFAULT_RESERVE_TOKENS, proportional);
  return Math.min(690000, window - reserve);
}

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
  agentDir: string | undefined,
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
  if (!compaction && agentDir !== undefined) {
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

function ompChange(change: Replacement): Replacement {
  if (change.correction !== false && change.override !== false) return change;
  const result = { ...change };
  if (result.correction === false) delete result.correction;
  if (result.override === false) delete result.override;
  return result;
}
export function createPiExtension(options: PiOptions = {}, host: 'pi' | 'omp' = 'pi') {
  return (pi: Host) => {
    const omp = host === 'omp';
    const agentDir = options.agentDir ??
      (omp ? pi.pi.getAgentDir() : process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent'));
    const fallback = randomUUID();
    let pendingPrefix: { core: PenroLoop; ids: string[]; kept: string } | undefined;
    let active: PiSession | undefined,
      identity = '',
      newTurn = false,
      lastAssistant: string | true | undefined;
    let enabled = true;
    let threshold: { model: Host; tokens: number | undefined } | undefined;
    let panel = false;
    let noticeKind: '' | 'notice' | 'urgent' = '';
    let action = '';
    function refresh(ctx: Host, core: PenroLoop, window = ctx.model?.contextWindow ?? 128000) {
      const ui = ctx.ui;
      if (!ui?.setStatus && !(panel && ui?.setWidget)) return;
      const stats = core.status();
      const title = `Penro[${core.preset}]`;
      const input = `${tokens(stats.input ?? 0)}/${tokens(window)}`;
      const peak = stats.peakInput !== undefined ? ` (peak ${tokens(stats.peakInput)})` : '';
      const cachePct = stats.cacheHitRate !== undefined ? ` · cache ${Math.round(stats.cacheHitRate * 100)}%` : '';
      const offload = stats.bash_ingress_offload_count
        ? `offload ${stats.bash_ingress_offload_count} (-${tokens(stats.bash_ingress_saved_tokens)})`
        : 'offload 0';
      const nativeLabel = stats.native_compaction_count > 0
        ? `⚠ native ${stats.native_compaction_count}`
        : 'native 0';
      const tau = stats.policy_tau.toFixed(1);
      const details =
        stats.input === undefined && !stats.compaction_count && !stats.bash_ingress_offload_count
          ? `ready · ${input}`
          : `${input}${peak} · saved ${tokens(stats.savedTokens)}${cachePct} · compact ${stats.local_compaction_count} · ${nativeLabel} · offload ${stats.bash_ingress_offload_count}`;
      ui.setStatus?.('penro-loop', `${title} · ${details}${noticeKind ? ' · ' + noticeKind : ''}`);
      if (!panel || !ui.setWidget) return;
      const nodes = core.view();
      const summaries = nodes.filter((node) => node.text !== undefined).length;
      const logical =
        stats.logicalInput !== undefined
          ? ` · logical ~${tokens(stats.logicalInput)} (saved ${tokens(stats.savedTokens)})`
          : ` · saved ${tokens(stats.savedTokens)}`;
      const peakPart = stats.peakInput !== undefined ? ` · peak ${tokens(stats.peakInput)}` : '';
      ui.setWidget('penro-loop', [
        `${title} · active ${input}${peakPart}${logical}${cachePct}`,
        `compact ${stats.local_compaction_count} (append ${stats.append_count} · fold ${stats.fold_count} · del ${stats.delete_count}) · ${nativeLabel} · summaries ${summaries} · nodes ${nodes.length} · ${offload}`,
        `τ=${tau} · offload_q=${stats.offload_q} · miss=${stats.archive_miss_count} · reread=${stats.offload_reread_count} · reqs ${stats.requests}` +
          (action ? ' · ' + action : ''),
      ]);
    }
    function modelSettingsFor(ctx: Host, model = ctx.model) {
      const window = model?.contextWindow ?? 128000;
      const usableWindow = options.usableWindow ?? (omp && options.reserveTokens === undefined
        ? (threshold?.model === model ? threshold?.tokens : undefined) ?? ompBudget(window)
        : window - resolvePiReserveTokens(window, options, pi, ctx, agentDir, model));
      return {
        model: model?.id ?? options.model,
        cost: model?.cost ?? options.cost,
        usableWindow: Math.max(1, usableWindow),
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
        if (omp && start && !existsSync(join(directory, 'history.jsonl'))) {
          const header = ctx.sessionManager.getHeader?.();
          const parent = header?.parentSession;
          if (start.type === 'session_branch' || start.reason === 'fork' || header?.forkTrigger === 'fork') {
            const file = start.previousSessionFile;
            const id = file && (!parent || file === parent) && existsSync(file) ? previousSession(file) : parent;
            if (typeof id === 'string' && id !== session && /^[\w-][\w.-]*$/.test(id) && existsSync(join(dirFor(id), 'history.jsonl'))) {
              const source = new Runtime(id, dirFor(id), workspace);
              const commit = source.storage.hostedVersion(ompHistory(ctx.sessionManager.getModelBranchView()));
              if (commit) source.fork({ session, directory, point: { commit } });
            }
          }
        } else if (
          !omp &&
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
    function openSession(event: Host, ctx: Host) {
      const core = coreFor(ctx, event);
      if (omp) syncSession(ctx, core);
      refresh(ctx, core);
    }
    function syncSession(ctx: Host, core: PiSession, callId = '') {
      const view = omp ? ompProjection(ctx, core, callId) : projection(ctx);
      if (view) exchange(view.messages, core, view.entries, omp, false);
      return view?.callId ?? callId;
    }
    on('session_start', openSession);
    if (omp) {
      on('session_switch', openSession);
      on('session_branch', openSession);
      on('session_tree', openSession);
      on('session_clear', openSession);
    } else on('model_select', (event, ctx) => {
      // A model selection can precede session_start, which owns fork initialization.
      if (active) {
        const selected = event.model ?? ctx.model;
        if (selected) active.updateModel(modelSettingsFor(ctx, selected));
        refresh(ctx, active, selected?.contextWindow);
      }
    });
    on('session_shutdown', (_, ctx) => {
      panel = false;
      ctx.ui?.setStatus?.('penro-loop', undefined);
      ctx.ui?.setWidget?.('penro-loop', undefined);
    });
    function beforeStart(event: Host, ctx: Host) {
      const core = coreFor(ctx);
      newTurn = true;
      const instructions =
        `Penro Loop: use penro_context to condense obsolete work when worthwhile. Preserve the latest request, exact facts and unresolved work. Summaries, receipts and notices are context metadata. Read original evidence in ${core.archive}/history.txt using the indexed line numbers. Continue the task after a successful edit.` +
        (core.fidelityContract ? '\n' + core.fidelityContract : '');
      return {
        systemPrompt: omp ? [...event.systemPrompt, instructions] : withContextInstructions(event.systemPrompt, instructions),
      };
    }
    on('before_agent_start', omp ? async (event, ctx) => {
      enabled = pi.getActiveTools().includes('penro_context');
      if (!enabled) return;
      if (ctx.model && options.usableWindow === undefined && options.reserveTokens === undefined)
        threshold = { model: ctx.model, tokens: (await ctx.getContextBreakdown())?.thresholdTokens };
      return beforeStart(event, ctx);
    } : beforeStart);
    on('context', (event, ctx) => {
      // The live steering path sends a detached batch, not a complete host projection.
      if (omp && event.messages.every((m: Host) =>
        m.role === 'custom' || m.role === 'system' || (m.role === 'user' && m.steering))) return;
      const core = coreFor(ctx);
      const entries = omp ? ompProjection(ctx, core).entries : ctx.sessionManager?.buildSessionProjection?.()?.entries;
      const messages = exchange(event.messages, core, entries, omp);
      const transient = enabled && core.buildTransientNotice(newTurn);
      newTurn = false;
      noticeKind = !transient ? '' : /\burgent\b/i.test(transient) ? 'urgent' : 'notice';
      if (transient) messages.push({ role: 'user', content: transient, timestamp: 0 });
      refresh(ctx, core);
      return { messages };
    });
    function assistant(e: Host, ctx: Host) {
      // Harmony recovery skips assistant_message. A replayed tool turn has no new message_end.
      if (e.message?.role !== 'assistant' || (e.type === 'message_end' && lastAssistant === true)) return;
      const core = coreFor(ctx);
      if (!observe(core, e.message)) return;
      lastAssistant = omp ? true : messageKey(e.message);
      refresh(ctx, core);
    }
    if (omp) on('assistant_message', assistant);
    on('message_end', assistant);
    on('turn_end', (e, ctx) => {
      const core = coreFor(ctx);
      if (!omp && e.message && messageKey(e.message) !== lastAssistant) observe(core, e.message);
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
    if (!omp) on('session_before_compact', (e, ctx) => {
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
      syncSession(ctx, core);
      noticeKind = '';
      action = 'Native compaction';
      ctx.ui?.notify?.(
        `Penro Loop: host native compaction ran (#${core.status().native_compaction_count}); worth checking /penro status.`,
        'info',
      );
      refresh(ctx, core);
    });
    on(omp ? 'agent_end' : 'agent_settled', (event, ctx) => {
      if (event.willContinue) return;
      const core = coreFor(ctx);
      syncSession(ctx, core);
      noticeKind = '';
      refresh(ctx, core);
    });
    pi.registerCommand?.('penro', {
      description: 'Penro Loop status, panel on|off or preset latest|paper-v1|experimental',
      handler: async (args: string, ctx: Host) => {
        const cmd = args.trim();
        const core = coreFor(ctx);
        let message = 'Usage: /penro status | /penro panel on|off | /penro preset latest|paper-v1|experimental';
        const value = cmd.split(/\s+/)[1];
        if (!cmd || cmd === 'status') message = 'Penro Loop ' + JSON.stringify(core.status());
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
      ...(omp
        ? { loadMode: 'essential', approval: 'write', strict: true }
        : { executionMode: 'sequential' }),
      async execute(callId: string, args: Host, _signal: unknown, _update: unknown, ctx: Host) {
        if (!args || Object.keys(args).some((key) => !['action', 'queries', 'changes'].includes(key)))
          throw Error('Invalid penro_context arguments');
        const core = coreFor(ctx);
        callId = syncSession(ctx, core, callId);
        // Codex can populate both arrays and disabled flags even for optional fields. Only action selects the operation.
        if (args.action === 'find') {
          if (!omp && args.changes !== undefined)
            throw Error('Invalid penro_context arguments: omit "changes" when action is "find" (pass only action and queries).');
          const self = core.view().find((n) => n.messages?.some((m) => m.calls?.includes(callId)));
          const text = `self_id: ${self?.id ?? 'unavailable'}\n${formatHits(core.find(args.queries)) || 'No matching current groups.'}`;
          return {
            content: [{ type: 'text', text }],
            details: { status: 'context_lookup', self_id: self?.id },
          };
        }
        if (args.action !== 'replace') throw Error('Invalid penro_context action: expected "find" or "replace".');
        if (!omp && args.queries !== undefined)
          throw Error('Invalid penro_context arguments: omit "queries" when action is "replace" (pass only action and changes).');
        const changes = omp && Array.isArray(args.changes) ? args.changes.map(ompChange) : args.changes;
        const result = core.replace(changes, callId);
        noticeKind = '';
        const isCorrection = core.preset === 'experimental' && Object.hasOwn(changes[0], 'correction') && changes[0].correction;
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
