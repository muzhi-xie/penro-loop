import { formatHits } from '../src/lookup.ts';
import { tool, validatePenroContextArgs } from '../src/tool.ts';
import { blocks, type Host } from './omp-messages.ts';
import { rememberOffload } from './omp-offload.ts';
import type { PiSession } from './pi-session.ts';

export function instructions(core: PiSession) {
  return (
    `Penro Loop: use penro_context to condense obsolete work when worthwhile. Preserve the latest request, exact facts and unresolved work. Summaries, receipts and notices are context metadata. Read original evidence in ${core.archive}/history.txt using the indexed line numbers. Continue the task after a successful edit.` +
    (core.fidelityContract ? '\n' + core.fidelityContract : '')
  );
}

function tokens(n: number) {
  return n < 1000 ? String(n) : Number((n / 1000).toFixed(1)) + 'K';
}

export function registerOmpTools(
  pi: Host,
  coreFor: (ctx: Host) => PiSession,
  prepare: (ctx: Host, callId: string) => { core: PiSession; callId: string },
  afterReplace: (core: PiSession, callId: string, commit: string) => void,
  status = (core: PiSession) => core.status(),
) {
  let panel = false;
  let notice = '';
  const actions = new WeakMap<PiSession, string>();

  function setNotice(value: string | undefined) {
    notice = !value ? '' : /\burgent\b/i.test(value) ? 'urgent' : 'notice';
  }

  function nativeCompaction(ctx: Host, core: PiSession) {
    notice = '';
    actions.set(core, 'Native compaction');
    ctx.ui?.notify?.(
      `Penro Loop: host native compaction ran (#${status(core).native_compaction_count}); worth checking /penro status.`,
      'info',
    );
  }

  function refresh(ctx: Host, core: PiSession, window = ctx.model?.contextWindow ?? 128000) {
    const ui = ctx.ui;
    if (!ui?.setStatus && !(panel && ui?.setWidget)) return;
    const stats = status(core);
    const title = `Penro[${core.preset}]`;
    const input = `${tokens(stats.input ?? 0)}/${tokens(window)}`;
    const peak = stats.peakInput !== undefined ? ` · peak ${tokens(stats.peakInput)}` : '';
    const cache = stats.cacheHitRate !== undefined ? ` · cache ${Math.round(stats.cacheHitRate * 100)}%` : '';
    const saved = `saved ${tokens(stats.savedTokens)}`;
    const native = stats.native_compaction_count ? `⚠ native ${stats.native_compaction_count}` : 'native 0';
    const offload = `offload ${stats.bash_ingress_offload_count}`;
    const details = stats.input === undefined && !stats.compaction_count && !stats.bash_ingress_offload_count
      ? `ready · ${input}`
      : `${input}${peak} · ${saved}${cache} · compact ${stats.local_compaction_count} · ${native} · ${offload}`;
    ui.setStatus?.('penro-loop', `${title} · ${details}${notice ? ' · ' + notice : ''}`);
    if (!panel || !ui.setWidget) return;
    const nodes = core.view();
    let summaries = 0;
    for (const node of nodes) if (node.text !== undefined) summaries++;
    const logical = stats.logicalInput !== undefined ? `logical ~${tokens(stats.logicalInput)} (${saved})` : saved;
    const reduction = stats.bash_ingress_offload_count ? ` (-${tokens(stats.bash_ingress_saved_tokens)})` : '';
    const action = actions.get(core);
    ui.setWidget('penro-loop', [
      `${title} · active ${input}${peak} · ${logical}${cache}`,
      `compact ${stats.local_compaction_count} (append ${stats.append_count} · fold ${stats.fold_count} · del ${stats.delete_count}) · ${native} · summaries ${summaries} · nodes ${nodes.length} · ${offload}${reduction}`,
      `τ=${stats.policy_tau.toFixed(1)} · offload_q=${stats.offload_q} · miss=${stats.archive_miss_count} · reread=${stats.offload_reread_count} · reqs ${stats.requests}` +
        (action ? ' · ' + action : ''),
    ]);
  }

  function shutdown(_: Host, ctx: Host) {
    panel = false;
    notice = '';
    ctx.ui?.setStatus?.('penro-loop', undefined);
    ctx.ui?.setWidget?.('penro-loop', undefined);
  }

  function toolResult(event: Host, ctx: Host) {
    const parts = blocks(event);
    const text = parts.length === 1 && parts[0].type === 'text'
      ? parts[0].text
      : parts.filter(b => b.type === 'text').map(b => b.text).join('\n');
    if (!text) return;
    const core = coreFor(ctx);
    const saved = core.maybeOffloadToolOutput({
      toolName: event.toolName,
      path: event.input?.path,
      command: event.input?.command,
      isError: event.isError,
      text,
    });
    if (!saved) return;
    rememberOffload(core, saved, text);
    actions.set(core, `Offloaded ${tokens(saved.savedTokens)} tokens`);
    refresh(ctx, core);
    return { content: [{ type: 'text', text: saved.preview }, ...parts.filter(b => b.type !== 'text')] };
  }

  pi.registerCommand?.('penro', {
    description: 'Penro Loop status, panel on|off or preset latest|paper-v1|experimental',
    async handler(args: string, ctx: Host) {
      const [cmd, value, extra] = args.trim().split(/\s+/);
      const core = coreFor(ctx);
      let message = 'Usage: /penro status | /penro panel on|off | /penro preset latest|paper-v1|experimental';
      if (!cmd || (cmd === 'status' && !value)) message = 'Penro Loop ' + JSON.stringify(status(core));
      else if (!extra && (cmd === 'panel' || cmd === 'widget') && (value === 'on' || value === 'off')) {
        panel = value === 'on';
        if (!panel) ctx.ui?.setWidget?.('penro-loop', undefined);
        refresh(ctx, core);
        message = 'Penro Loop panel ' + value;
      } else if (!extra && cmd === 'preset' &&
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
    loadMode: 'essential',
    approval: 'write',
    strict: true,
    async execute(id: string, args: Host, _signal: unknown, _update: unknown, ctx: Host) {
      const action = validatePenroContextArgs(args);
      const { core, callId } = prepare(ctx, id);
      if (action === 'find') {
        const self = core.view().find(n => n.messages?.some(m => m.calls?.includes(callId)));
        const text = `self_id: ${self?.id ?? 'unavailable'}\n${formatHits(core.find(args.queries)) || 'No matching current groups.'}`;
        return {
          content: [{ type: 'text', text }],
          details: { status: 'context_lookup', self_id: self?.id },
        };
      }
      const { receipt, commit } = core.replace(args.changes, callId);
      afterReplace(core, callId, commit);
      notice = '';
      const first = args.changes[0];
      const correction = core.preset === 'experimental' && Object.hasOwn(first, 'correction') && first.correction;
      actions.set(core, correction ? 'Correction' : receipt.replace(/\s+/g, ' ').slice(0, 40));
      refresh(ctx, core);
      return { content: [{ type: 'text', text: receipt }], details: { status: 'replaced', commit } };
    },
  });
  return { refresh, shutdown, toolResult, setNotice, nativeCompaction };
}
