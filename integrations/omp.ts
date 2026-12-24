import { sessionDirectory } from '../src/spi.ts';
import { ompToolArgs } from './omp-compat.ts';
import { detached, exchange, inherit } from './omp-context.ts';
import { instructions, nativeCompaction, registerPiTools, withNotice, type Host } from './pi-common.ts';
import { PiSession } from './pi-session.ts';

function budget(window: number) {
  const proportional = Math.max(1, Math.floor(window * 0.15));
  const reserve = 16384 >= window - proportional ? proportional : Math.max(16384, proportional);
  return Math.max(1, Math.min(690000, window - reserve));
}

export default function omp(pi: Host) {
  const sdk = pi.pi;
  const dirFor = (id: string) => sessionDirectory(sdk.getAgentDir(), id);
  let active: PiSession | undefined;
  let budgetModel: string | undefined;
  let suspended: string[] | undefined;
  const pending = new Map<string, number>();

  function coreFor(ctx: Host) {
    const session = ctx.sessionManager.getSessionId();
    const directory = dirFor(session);
    if (active?.archive !== directory) {
      const { id: model, cost, contextWindow = 128000 } = ctx.model ?? {};
      active = new PiSession({ session, directory, workspace: ctx.cwd, model, cost, usableWindow: budget(contextWindow) });
      budgetModel = undefined;
      suspended = undefined;
      pending.clear();
    }
    return active;
  }

  // Cursor Direct executes MCP calls during streaming, before a solo pending call can be verified.
  async function available(ctx: Host) {
    const tools: string[] = pi.getActiveTools();
    const enabled = tools.includes('penro_context');
    if (ctx.model?.api === 'cursor-agent') {
      if (enabled) {
        const rest = tools.filter(name => name !== 'penro_context');
        await pi.setActiveTools(rest);
        suspended = rest;
      }
      return false;
    }
    const previous = suspended;
    suspended = undefined;
    if (enabled || !previous || previous.length !== tools.length || !tools.every(name => previous.includes(name)))
      return enabled;
    await pi.setActiveTools([...tools, 'penro_context']);
    return pi.getActiveTools().includes('penro_context');
  }

  const refresh = registerPiTools(pi, coreFor, { loadMode: 'essential', approval: 'write', strict: true },
    (ctx, core, callId, args) => {
      if (ctx.model?.api === 'cursor-agent' || !pi.getActiveTools().includes('penro_context'))
        throw Error('penro_context is unavailable in this session');
      const view = exchange(sdk, ctx, core, undefined, callId);
      return { callId: view.callId!, args: ompToolArgs(args) };
    });

  async function open(event: Host, ctx: Host) {
    await inherit(sdk, event, ctx, dirFor);
    const core = coreFor(ctx);
    exchange(sdk, ctx, core);
    await available(ctx);
    refresh(ctx, core);
  }
  for (const name of ['session_start', 'session_switch', 'session_branch', 'session_tree', 'session_clear'])
    pi.on(name, open);

  pi.on('before_agent_start', async (event: Host, ctx: Host) => {
    budgetModel = undefined;
    if (await available(ctx)) return { systemPrompt: [...event.systemPrompt, instructions(coreFor(ctx))] };
  });
  pi.on('context', async (event: Host, ctx: Host) => {
    if (detached(event.messages)) return;
    const core = coreFor(ctx);
    const { provider, id, cost, contextWindow = 128000 } = ctx.model ?? {};
    const model = `${provider}/${id}/${contextWindow}`;
    if (model !== budgetModel) {
      const threshold = (await ctx.getContextBreakdown())?.thresholdTokens;
      core.updateModel({ model: id, cost, usableWindow: threshold ?? budget(contextWindow) });
      budgetModel = model;
    }
    const enabled = await available(ctx);
    const { messages } = exchange(sdk, ctx, core, event.messages);
    const result = withNotice(core, messages, enabled);
    refresh(ctx, core);
    return result;
  });

  // The synchronous hook precedes dispatch; queued message_end may lag behind another inference.
  // Harmony recovery emits only message_end. Replaying a pending tool emits only turn_end.
  function assistant(event: Host, ctx: Host) {
    const m = event.message;
    if (m?.role !== 'assistant' || !m.usage || m.stopReason === 'aborted' || m.stopReason === 'error') return;
    const core = coreFor(ctx);
    const u = m.usage;
    const key = `${m.timestamp}:${m.responseId ?? ''}:${u.input}:${u.output}`;
    const count = pending.get(key) ?? 0;
    if (event.type === 'message_end' && count) {
      if (count === 1) pending.delete(key);
      else pending.set(key, count - 1);
      return;
    }
    const billed = u.input + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
    const input = u.contextTokens ?? billed;
    if (!Number.isSafeInteger(input)) return;
    // Context occupancy can include tokens outside the provider's billed cache buckets.
    const cached = !u.tokensMissing && input === billed ? u.cacheRead : undefined;
    core.recordUsage({ input, cached, output: u.output ?? 0, cost: u.cost?.total });
    if (event.type === 'assistant_message') pending.set(key, count + 1);
    core.noticeKind = '';
    refresh(ctx, core);
  }
  pi.on('assistant_message', assistant);
  pi.on('message_end', assistant);
  pi.on('session_compact', (_: Host, ctx: Host) => {
    const core = coreFor(ctx);
    core.nativeCompacted();
    exchange(sdk, ctx, core);
    nativeCompaction(ctx, core);
    refresh(ctx, core);
  });
  pi.on('agent_end', (event: Host, ctx: Host) => {
    budgetModel = undefined;
    if (event.willContinue) return;
    pending.clear();
    const core = coreFor(ctx);
    exchange(sdk, ctx, core);
    core.noticeKind = '';
    refresh(ctx, core);
  });
}
