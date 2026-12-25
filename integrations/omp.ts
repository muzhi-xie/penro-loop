import { sessionDirectory } from '../src/spi.ts';
import { ompTools } from './omp-compat.ts';
import { detached, project, remember, selectBranch, sync } from './omp-context.ts';
import { inherit } from './omp-fork.ts';
import type { Host } from './omp-messages.ts';
import { instructions, registerOmpTools } from './omp-tools.ts';
import { PiSession } from './pi-session.ts';

// Match OMP v19.8.12 packages/agent/src/compaction/compaction.ts defaults when no host threshold is available.
function budget(window: number) {
  const proportional = Math.max(1, Math.floor(window * 0.15));
  const reserve = 16384 >= window - proportional ? proportional : Math.max(16384, proportional);
  return Math.max(1, Math.min(690000, window - reserve));
}

export default function omp(pi: Host) {
  const sdk = pi.pi;
  const dirFor = (id: string) => sessionDirectory(sdk.getAgentDir(), id);
  let active: PiSession | undefined, owner: Host, memoryParent: string | undefined;
  let budgetModel: string | undefined;
  let notice: string | undefined, prepared = false, response: string | undefined;
  const pending = new Map<string, number>();
  const versions = new Map<string, string>();
  let requests = 0, reportedCost = 0, peakInput: number | undefined;

  function status(core: PiSession) {
    return { ...core.status(), requests, reportedCost, peakInput };
  }

  function coreFor(ctx: Host, rewind = false) {
    const session = ctx.sessionManager.getSessionId(), directory = dirFor(session);
    const changed = active?.archive !== directory;
    if (changed) {
      versions.clear();
      requests = reportedCost = 0;
      peakInput = undefined;
    }
    if (!active || changed || rewind) {
      const { id: model, cost, contextWindow = 128000 } = ctx.model ?? {};
      const preset = changed ? undefined : active?.preset;
      active = new PiSession({ session, directory, workspace: ctx.cwd, model, cost, preset, usableWindow: budget(contextWindow) });
      budgetModel = undefined;
      pending.clear();
    }
    return active;
  }

  function selectedCore(ctx: Host, rewind = false) {
    const core = coreFor(ctx);
    return selectBranch(ctx, core, versions) || rewind ? coreFor(ctx, true) : core;
  }

  const { unavailable, reconcile } = ompTools(pi);
  const { refresh, shutdown, toolResult, setNotice, nativeCompaction } = registerOmpTools(pi, coreFor,
    (ctx, id) => {
      const reason = unavailable(ctx);
      if (reason) throw Error(reason);
      const core = selectedCore(ctx);
      return { core, callId: sync(sdk, ctx, core, id)! };
    }, (core, key, commit) => remember(core, key, commit, versions), status);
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
    const core = selectedCore(ctx, event.type === 'session_tree' || event.type === 'session_clear');
    sync(sdk, ctx, core);
    setNotice(undefined);
    await reconcile(ctx, event.type);
    refresh(ctx, core);
  }
  for (const name of ['session_start', 'session_switch', 'session_branch', 'session_tree', 'session_clear'])
    pi.on(name, open);

  async function advance(ctx: Host, newTurn = false) {
    const core = selectedCore(ctx);
    const { provider, id, cost, contextWindow = 128000 } = ctx.model ?? {};
    const model = `${provider}/${id}/${contextWindow}`;
    if (newTurn || model !== budgetModel) {
      const threshold = (await ctx.getContextBreakdown())?.thresholdTokens;
      core.updateModel({ model: id, cost, usableWindow: threshold ?? budget(contextWindow) });
      budgetModel = model;
    }
    await reconcile(ctx);
    sync(sdk, ctx, core);
    notice = core.buildTransientNotice(newTurn);
    if (unavailable(ctx)) notice = undefined;
    setNotice(notice);
    refresh(ctx, core);
  }
  pi.on('before_agent_start', async (event: Host, ctx: Host) => {
    if (event.reason === 'revive') return;
    await advance(ctx, true);
    prepared = true;
    if (!unavailable(ctx)) return { systemPrompt: [...event.systemPrompt, instructions(coreFor(ctx))] };
  });
  pi.on('agent_start', async (_: Host, ctx: Host) => {
    if (!prepared) await advance(ctx);
    prepared = false;
  });
  pi.on('context', (event: Host, ctx: Host) => {
    if (!active || detached(event.messages)) return;
    const messages = project(sdk, ctx, active, event.messages, versions);
    if (!notice || ctx.isIdle() || unavailable(ctx)) return { messages };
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
    requests++;
    reportedCost += u.cost?.total ?? 0;
    peakInput = Math.max(peakInput ?? 0, input);
    if (event.type === 'assistant_message') pending.set(key, count + 1);
    response = key;
    notice = undefined;
    setNotice(undefined);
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
    const core = selectedCore(ctx);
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
    const core = selectedCore(ctx);
    sync(sdk, ctx, core);
    setNotice(undefined);
    refresh(ctx, core);
  });
}
