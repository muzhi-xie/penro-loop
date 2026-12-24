import { sessionDirectory } from '../src/spi.ts';
import { ompToolArgs } from './omp-compat.ts';
import { detached, inherit, project, sync } from './omp-context.ts';
import { instructions, nativeCompaction, registerPiTools, type Host } from './pi-common.ts';
import { PiSession } from './pi-session.ts';

function budget(window: number) {
  const proportional = Math.max(1, Math.floor(window * 0.15));
  const reserve = 16384 >= window - proportional ? proportional : Math.max(16384, proportional);
  return Math.max(1, Math.min(690000, window - reserve));
}

// OMP reconciles these two tools when the model changes, independently of user grants.
const grants = (tools: string[]) => tools.filter(name => name !== 'think' && name !== 'video_read');

export default function omp(pi: Host) {
  const sdk = pi.pi;
  const dirFor = (id: string) => sessionDirectory(sdk.getAgentDir(), id);
  let active: PiSession | undefined, owner: Host, memoryParent: string | undefined;
  let budgetModel: string | undefined, suspended: string[] | undefined;
  let notice: string | undefined, prepared = false, response: string | undefined;
  const pending = new Map<string, number>();

  function coreFor(ctx: Host) {
    const session = ctx.sessionManager.getSessionId();
    const directory = dirFor(session);
    if (active?.archive !== directory) {
      const { id: model, cost, contextWindow = 128000 } = ctx.model ?? {};
      active = new PiSession({ session, directory, workspace: ctx.cwd, model, cost, usableWindow: budget(contextWindow) });
      budgetModel = undefined;
      pending.clear();
    }
    return active;
  }

  const enabled = (ctx: Host) => ctx.model?.api !== 'cursor-agent' && pi.getActiveTools().includes('penro_context');

  // Cursor Direct executes MCP calls during streaming, before a solo pending call can be verified.
  async function reconcile(ctx: Host) {
    const tools: string[] = pi.getActiveTools();
    if (ctx.model?.api === 'cursor-agent') {
      if (tools.includes('penro_context')) {
        const rest = tools.filter(name => name !== 'penro_context');
        await pi.setActiveTools(rest);
        suspended = grants(rest);
      }
    } else if (suspended) {
      const previous = suspended, current = grants(tools);
      suspended = undefined;
      if (!tools.includes('penro_context') && current.length === previous.length && current.every(t => previous.includes(t)))
        await pi.setActiveTools([...tools, 'penro_context']);
    }
  }

  const { refresh, shutdown, toolResult } = registerPiTools(pi, coreFor,
    { loadMode: 'essential', approval: 'write', strict: true }, (ctx, core, callId, args) => {
      if (!enabled(ctx)) throw Error('penro_context is unavailable in this session');
      return { callId: sync(sdk, ctx, core, callId)!, args: ompToolArgs(args) };
    });
  pi.on('session_shutdown', shutdown);
  pi.on('tool_result', (event: Host, ctx: Host) => {
    // Advisors and side turns share the runner but override its agent. Nested calls return bytes to a program.
    if (event.parentToolCallId !== undefined || ctx.agent !== owner) return;
    return toolResult(event, ctx);
  });
  pi.on('session_before_branch', (_: Host, ctx: Host) => { memoryParent = ctx.sessionManager.getSessionId(); });

  async function open(event: Host, ctx: Host) {
    const parent = memoryParent;
    memoryParent = notice = response = budgetModel = undefined;
    prepared = false;
    owner = ctx.agent;
    pending.clear();
    await inherit(sdk, event, ctx, dirFor, parent);
    const core = coreFor(ctx);
    const rewind = event.type === 'session_tree' || event.type === 'session_clear';
    sync(sdk, ctx, core, undefined, rewind);
    core.noticeKind = '';
    await reconcile(ctx);
    refresh(ctx, core);
  }
  for (const name of ['session_start', 'session_switch', 'session_branch', 'session_tree', 'session_clear'])
    pi.on(name, open);

  async function advance(ctx: Host, newTurn = false) {
    const core = coreFor(ctx);
    const { provider, id, cost, contextWindow = 128000 } = ctx.model ?? {};
    const model = `${provider}/${id}/${contextWindow}`;
    if (newTurn || model !== budgetModel) {
      const threshold = (await ctx.getContextBreakdown())?.thresholdTokens;
      core.updateModel({ model: id, cost, usableWindow: threshold ?? budget(contextWindow) });
      budgetModel = model;
    }
    await reconcile(ctx);
    sync(sdk, ctx, core);
    notice = core.buildTransientNotice(newTurn, enabled(ctx));
    core.noticeKind = !notice ? '' : /\burgent\b/i.test(notice) ? 'urgent' : 'notice';
    refresh(ctx, core);
  }
  pi.on('before_agent_start', async (event: Host, ctx: Host) => {
    if (event.reason === 'revive') return;
    await advance(ctx, true);
    prepared = true;
    if (enabled(ctx)) return { systemPrompt: [...event.systemPrompt, instructions(coreFor(ctx))] };
  });
  pi.on('agent_start', async (_: Host, ctx: Host) => {
    if (!prepared) await advance(ctx);
    prepared = false;
  });
  pi.on('context', (event: Host, ctx: Host) => {
    if (!active || detached(event.messages)) return;
    const messages = project(sdk, ctx, active, event.messages);
    if (!notice || ctx.isIdle() || !enabled(ctx)) return { messages };
    const reminder = { role: 'user', attribution: 'agent', synthetic: true, content: notice, timestamp: 0 };
    return { messages: messages.concat(reminder) };
  });

  // The synchronous hook precedes dispatch; queued message_end may lag behind another inference.
  // Harmony recovery emits only message_end. Replaying a pending tool emits only turn_end.
  const keyFor = (m: Host) => `${m.timestamp}:${m.responseId ?? ''}:${m.usage.input}:${m.usage.output}`;
  function assistant(event: Host, ctx: Host) {
    const m = event.message;
    if (m?.role !== 'assistant' || !m.usage || m.stopReason === 'aborted' || m.stopReason === 'error') return;
    const core = coreFor(ctx);
    const u = m.usage, key = keyFor(m);
    const count = pending.get(key) ?? 0;
    if (event.type === 'message_end' && count) {
      if (count === 1) pending.delete(key);
      else pending.set(key, count - 1);
      return;
    }
    const billed = u.input + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
    const input = u.contextTokens ?? billed;
    if (!Number.isSafeInteger(input)) return;
    const cached = !u.tokensMissing && input === billed ? u.cacheRead : undefined;
    core.recordUsage({ input, cached, output: u.output ?? 0, cost: u.cost?.total });
    if (event.type === 'assistant_message') pending.set(key, count + 1);
    response = key;
    notice = undefined;
    core.noticeKind = '';
    refresh(ctx, core);
  }
  pi.on('assistant_message', assistant);
  pi.on('message_end', assistant);
  pi.on('turn_end', (event: Host, ctx: Host) => {
    const m = event.message;
    if (!m?.usage || response !== keyFor(m)) return;
    response = undefined;
    if (event.toolResults?.length || m.stopDetails?.type === 'pause_turn') return advance(ctx);
  });
  pi.on('session_compact', (_: Host, ctx: Host) => {
    const core = coreFor(ctx);
    core.nativeCompacted();
    notice = undefined;
    sync(sdk, ctx, core);
    nativeCompaction(ctx, core);
    refresh(ctx, core);
  });
  pi.on('agent_end', (event: Host, ctx: Host) => {
    budgetModel = notice = response = undefined;
    prepared = false;
    if (event.willContinue) return;
    pending.clear();
    const core = coreFor(ctx);
    sync(sdk, ctx, core);
    core.noticeKind = '';
    refresh(ctx, core);
  });
}
