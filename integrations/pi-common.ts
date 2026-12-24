import { createHash } from 'node:crypto';
import { renderMessages, type ContentBlock, type Message, type MessageContent, type PenroLoop } from '../src/spi.ts';
import { summaryMessage } from '../src/prompts.ts';
import { formatHits } from '../src/lookup.ts';
import { tool } from '../src/tool.ts';
import type { PiSession } from './pi-session.ts';

// Only the host-owned event boundary is dynamic. No SDK resolution at load time.
export type Host = Record<string, any>;
type AgentMessage = Host;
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
export function blocks(m: AgentMessage): Host[] {
  return Array.isArray(m.content) ? m.content : [];
}
export function messageKey(message: AgentMessage): string {
  const value = JSON.stringify({
    role: message.role,
    content: 'content' in message ? message.content : message,
    toolCallId: 'toolCallId' in message ? message.toolCallId : undefined,
  });
  return createHash('sha256').update(value).digest('hex');
}

export function syncMessages(core: PiSession, records: Message[], prefix: AgentMessage[], originals?: Map<string, AgentMessage>) {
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

export function observe(core: PenroLoop, m: Host) {
  if (m?.role !== 'assistant' || !m.usage || ['error', 'aborted'].includes(m.stopReason)) return;
  const u = m.usage;
  const cached: number | undefined = u.cacheRead ?? u.input_tokens_details?.cached_tokens;
  const input = u.input_tokens ?? u.input + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
  if (!Number.isSafeInteger(input)) return;
  core.recordUsage({ input, cached, output: u.output ?? u.output_tokens ?? 0, cost: u.cost?.total });
  return true;
}

export function instructions(core: PiSession) {
  core.newTurn = true;
  return (
    `Penro Loop: use penro_context to condense obsolete work when worthwhile. Preserve the latest request, exact facts and unresolved work. Summaries, receipts and notices are context metadata. Read original evidence in ${core.archive}/history.txt using the indexed line numbers. Continue the task after a successful edit.` +
    (core.fidelityContract ? '\n' + core.fidelityContract : '')
  );
}

export function withNotice(core: PiSession, messages: AgentMessage[], enabled = true) {
  const transient = enabled && core.buildTransientNotice(core.newTurn);
  core.newTurn = false;
  core.noticeKind = !transient ? '' : /\burgent\b/i.test(transient) ? 'urgent' : 'notice';
  if (transient) messages.push({ role: 'user', content: transient, timestamp: 0 });
  return { messages };
}

function tokens(n: number) {
  return n < 1000 ? String(n) : Number((n / 1000).toFixed(1)) + 'K';
}

export function on(pi: Host, name: string, fn: (e: Host, ctx: Host) => unknown) {
  try {
    pi.on(name, fn);
  } catch (error) {
    if (!['agent_settled', 'message_end', 'turn_end', 'model_select', 'session_shutdown'].includes(name)) throw error;
  }
}

export function nativeCompaction(ctx: Host, core: PiSession) {
  core.noticeKind = '';
  core.action = 'Native compaction';
  ctx.ui?.notify?.(
    `Penro Loop: host native compaction ran (#${core.status().native_compaction_count}); worth checking /penro status.`,
    'info',
  );
}

export function registerPiTools(
  pi: Host,
  coreFor: (ctx: Host) => PiSession,
  toolOptions: Host,
  prepare: (ctx: Host, core: PiSession, callId: string, args: Host) => { callId: string; args: Host },
) {
  let panel = false;
  function refresh(ctx: Host, core: PiSession, window = ctx.model?.contextWindow ?? 128000) {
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
    ui.setStatus?.('penro-loop', `${title} · ${details}${core.noticeKind ? ' · ' + core.noticeKind : ''}`);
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
        (core.action ? ' · ' + core.action : ''),
    ]);
  }
  on(pi, 'session_shutdown', (_: Host, ctx: Host) => {
    panel = false;
    ctx.ui?.setStatus?.('penro-loop', undefined);
    ctx.ui?.setWidget?.('penro-loop', undefined);
  });
  pi.on('tool_result', (e: Host, ctx: Host) => {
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
    core.action = `Offloaded ${tokens(saved.savedTokens)} tokens`;
    refresh(ctx, core);
    return {
      content: [{ type: 'text', text: saved.preview }, ...parts.filter((b) => b.type !== 'text')],
    };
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
    ...toolOptions,
    async execute(callId: string, args: Host, _signal: unknown, _update: unknown, ctx: Host) {
      if (!args || Object.keys(args).some((key) => !['action', 'queries', 'changes'].includes(key)))
        throw Error('Invalid penro_context arguments');
      const core = coreFor(ctx);
      ({ callId, args } = prepare(ctx, core, callId, args));
      if (args.action === 'find') {
        if (args.changes !== undefined)
          throw Error('Invalid penro_context arguments: omit "changes" when action is "find" (pass only action and queries).');
        const self = core.view().find((n) => n.messages?.some((m) => m.calls?.includes(callId)));
        const text = `self_id: ${self?.id ?? 'unavailable'}\n${formatHits(core.find(args.queries)) || 'No matching current groups.'}`;
        return {
          content: [{ type: 'text', text }],
          details: { status: 'context_lookup', self_id: self?.id },
        };
      }
      if (args.action !== 'replace') throw Error('Invalid penro_context action: expected "find" or "replace".');
      if (args.queries !== undefined)
        throw Error('Invalid penro_context arguments: omit "queries" when action is "replace" (pass only action and changes).');
      const changes = args.changes;
      const result = core.replace(changes, callId);
      core.noticeKind = '';
      const isCorrection = core.preset === 'experimental' && Object.hasOwn(changes[0], 'correction') && changes[0].correction;
      core.action = isCorrection ? 'Correction' : result.receipt.replace(/\s+/g, ' ').slice(0, 40);
      refresh(ctx, core);
      return {
        content: [{ type: 'text', text: result.receipt }],
        details: { status: 'replaced', commit: result.commit },
      };
    },
  });
  return refresh;
}
