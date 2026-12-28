import { join } from 'node:path';
import { estimateTextTokens } from '../src/measure.ts';
import type { Replacement } from '../src/spi.ts';
import { tool, validatePenroContextArgs } from '../src/tool.ts';
import { agentDirectory, applyNotice, ompOutputPath, pendingNotice, sideReminder } from './omp-compat.ts';
import { blocks, type Host } from './omp-messages.ts';
import { modelSettings, pending, stale, start, sync, type LinearSession } from './omp-session.ts';
import { overheadMargin, type PiOptions } from './pi.ts';
import { usesOpenAIResponsesInstructionsNotice } from './pi-openai-responses.ts';
import { defaults, loadPreferences, settings, starline } from './pi-settings.ts';
import { findResult, previewResult, replacementResult, toolOutput, toolText } from './pi-tools.ts';
import {
  nativeCompaction, noticeKind, offloadAction, refresh, replacementAction, runCommand, type PiDisplay,
} from './pi-ui.ts';

// OMP can expand secret placeholders for execution. Store the recorded public text, not that expansion.
function publicChanges(changes: Replacement[], wire: Host) {
  if (wire.action !== 'replace' || !Array.isArray(wire.changes) || wire.changes.length !== changes.length)
    throw Error('Run replace alone with a recorded penro_context call.');
  return changes.map((change, i) => {
    const raw = wire.changes[i];
    if (raw?.start_id !== change.start_id || (raw.end_id ?? undefined) !== change.end_id ||
        !(raw.text === null && change.text === null || typeof raw.text === 'string' && typeof change.text === 'string'))
      throw Error('Replacement does not match the recorded call.');
    if (raw.text === change.text && change.correction !== false && change.override !== false) return change;
    // Strict OMP calls can fill disabled flags that non-experimental presets require to be absent.
    const result = { ...change, text: raw.text };
    if (result.correction === false) delete result.correction;
    if (result.override === false) delete result.override;
    return result;
  });
}

function marked(m: Host, name: string) {
  return Object.getOwnPropertySymbols(m).some(key => key.description === name && Reflect.get(m, key) === true);
}

function steering(messages: Host[], sm: Host) {
  if (!messages.every(m => m.role === 'custom' || m.role === 'system' || (m.role === 'user' && m.steering))) return false;
  if (messages.some(m => m.steering)) return true;
  const first = messages.find(m => m.role === 'custom');
  return !first || !sm.getModelBranchView().some((row: Host) => row.type === 'custom_message'
    ? row.customType === first.customType && Date.parse(row.timestamp) === first.timestamp
    : row.message?.role === 'custom' && row.message.customType === first.customType && row.message.timestamp === first.timestamp);
}

export function createOmpExtension(options: PiOptions = {}) {
  return (pi: Host) => {
    const sdk = pi.pi;
    const display: PiDisplay = { prefs: defaults, panel: false, noticeKind: '', action: '', status: core => core.status() };
    const replies = new Map<string, number>();
    const sideReminders = new Set<string>();
    let active: LinearSession | undefined, owner: Host, unregister: (() => void) | undefined;
    let notice: string | undefined, prepared: string | undefined, instructions: ReturnType<typeof pendingNotice>;
    let response: { key: string; advancing?: Promise<void> } | undefined;
    const current = (ctx: Host) => !!active && ctx.agent === owner && active.session === ctx.sessionManager.getSessionId() &&
      active.file === ctx.sessionManager.getSessionFile();
    const enabled = (ctx: Host) => ctx.model?.api !== 'cursor-agent' && pi.getActiveTools().includes('penro_context');

    function clearTurn() {
      notice = instructions = prepared = response = undefined;
      display.noticeKind = '';
      sideReminders.clear();
    }
    function dispose() {
      try { unregister?.(); } catch { /* Starline is optional. */ }
      unregister = undefined;
    }
    async function openSettings(ctx: Host, anchor?: unknown) {
      if (!active || !current(ctx)) return;
      const state = active, path = join(state.root, 'penro-loop.json');
      try {
        const warning = await settings(ctx, path, state.core, prefs => {
          if (state !== active) return;
          display.prefs = prefs;
          refresh(ctx, state.core, display);
        }, anchor);
        if (warning) ctx.ui?.notify?.(warning, 'warning');
        return warning;
      } catch {
        ctx.ui?.notify?.('Could not read or save Penro settings: ' + path, 'error');
      }
    }
    async function open(event: Host, ctx: Host) {
      const sm = ctx.sessionManager, id = sm.getSessionId(), previous = active;
      active = undefined;
      owner = ctx.agent;
      clearTurn();
      replies.clear();
      dispose();
      if (sm.isOwnedElsewhere?.()) return;
      const root = options.agentDir ?? await agentDirectory(sdk, ctx);
      if (id !== sm.getSessionId() || active) return;
      active = start(sdk, ctx, options, root, event, previous);
      display.action = '';
      try { display.prefs = loadPreferences(join(root, 'penro-loop.json')); } catch { display.prefs = defaults; }
      refresh(ctx, active.core, display);
      try {
        unregister = starline(ctx)?.register?.('penro-loop', (event: Host) => openSettings(event.ctx, event.pill));
      } catch { /* Keep the native settings menu available. */ }
    }
    for (const name of ['session_start', 'session_switch', 'session_branch', 'session_tree', 'session_clear'])
      pi.on(name, open);
    pi.on('session_shutdown', (_: Host, ctx: Host) => {
      active = undefined;
      clearTurn();
      dispose();
      display.panel = false;
      ctx.ui?.setStatus?.('penro-loop', undefined);
      ctx.ui?.setWidget?.('penro-loop', undefined);
    });

    async function advance(ctx: Host, newTurn = false) {
      if (active && owner !== ctx.agent) return;
      if (!current(ctx)) await open({ type: 'session_switch' }, ctx);
      if (!active || !current(ctx)) return;
      const state = active, turn = response;
      const threshold = (await ctx.getContextBreakdown())?.thresholdTokens;
      if (active !== state || response !== turn || !current(ctx)) return;
      active = sync(sdk, ctx, state, options);
      const core = active.core;
      core.updateModel(modelSettings(ctx, options, threshold));
      instructions = undefined;
      notice = enabled(ctx) ? core.buildTransientNotice(newTurn) : undefined;
      display.noticeKind = noticeKind(notice);
      refresh(ctx, core, display);
    }
    pi.on('before_agent_start', async (event: Host, ctx: Host) => {
      if (event.reason === 'revive') return;
      response = instructions = undefined;
      const prompt = event.prompt ?? '';
      if (prepared !== prompt || !current(ctx)) {
        await advance(ctx, true);
        if (current(ctx)) prepared = prompt;
      }
      if (!active || !current(ctx) || !enabled(ctx)) return;
      const core = active.core;
      const guidance = `Use penro_context to condense obsolete work. Keep the latest request, exact facts and unresolved tasks. Summaries, receipts and notices are context metadata. Continue after editing. Read originals at ${core.archive}/history.txt:<start>-<end>:raw.`;
      return { systemPrompt: [...event.systemPrompt, guidance + (core.fidelityContract ? '\n' + core.fidelityContract : '')] };
    });
    pi.on('agent_start', async (_: Host, ctx: Host) => {
      if (prepared === undefined) await advance(ctx);
      prepared = undefined;
    });
    pi.on('context', async ({ messages: request }: { messages: Host[] }, ctx: Host) => {
      if (!active || !current(ctx)) return;
      const sm = ctx.sessionManager;
      const side = request.findIndex(m => marked(m, 'agent.message.sideRequestStart'));
      if (side >= 0) {
        const reminder = sideReminder(request[side]);
        if (reminder) sideReminders.add(reminder);
        if (!side || stale(active, sm)) return;
        const at = marked(request[side - 1], 'agent.message.perCallContext') ? side - 1 : side;
        return { messages: active.render(request.slice(0, at)).concat(request.slice(at)) };
      }
      if (steering(request, sm)) return;
      if (ctx.isIdle()) return stale(active, sm) ? undefined : { messages: active.render(request) };
      // Queued turn_end can run either side of the next foreground projection.
      const tail = request.at(-1);
      if (response && (response.advancing || tail?.role === 'toolResult' || tail?.stopDetails?.type === 'pause_turn' ||
          tail?.attribution === 'agent' && (tail.role === 'custom' || tail.role === 'user')))
        await (response.advancing ??= advance(ctx));
      // A settled turn's promise can predate a host rewrite or model switch.
      if (active && current(ctx) && (stale(active, sm) || active.model !== ctx.model)) await advance(ctx);
      if (!active || !current(ctx)) return;
      const state = active, core = state.core, messages = state.render(request);
      if (state.checkBudget) {
        const breakdown = await ctx.getContextBreakdown();
        if (active !== state || !current(ctx)) return;
        const { usableWindow } = modelSettings(ctx, options, breakdown?.thresholdTokens);
        const estimate = options.tokenEstimator ?? estimateTextTokens;
        const tokens = breakdown?.usedTokens ?? messages.reduce((n, m) => n + estimate(JSON.stringify(m.content ?? m)),
          overheadMargin(usableWindow));
        if (tokens > usableWindow) {
          ctx.ui?.notify?.('Penro: the restored history exceeds the input budget. Run /compact before retrying.', 'error');
          ctx.abort();
          return { messages: [] };
        }
        state.checkBudget = false;
      }
      if (!notice || !enabled(ctx)) return { messages };
      if (usesOpenAIResponsesInstructionsNotice(ctx.model)) {
        instructions = pendingNotice(sdk, ctx, core, messages, notice, core.status().requests);
        return { messages };
      }
      // A fresh foreground map advertises current IDs just like an explicit find.
      state.needFind = false;
      return { messages: messages.concat({ role: 'user', attribution: 'agent', synthetic: true, content: notice, timestamp: 0 }) };
    });
    pi.on('before_provider_request', (event: Host, ctx: Host) => {
      if (!instructions || !active || !current(ctx) || !enabled(ctx)) return;
      const payload = applyNotice(event.payload, ctx, instructions, active.core, sideReminders);
      if (payload) active.needFind = false;
      return payload;
    });

    // assistant_message precedes dispatch; Harmony recovery can emit only message_end.
    const keyFor = (m: Host) => `${m.timestamp}:${m.responseId ?? ''}:${m.usage.input}:${m.usage.output}`;
    function assistant(event: Host, ctx: Host) {
      if (!active || !current(ctx)) return;
      const m = event.message, u = m?.usage;
      if (m?.role !== 'assistant' || !u || ['aborted', 'error'].includes(m.stopReason)) return;
      const key = keyFor(m), count = replies.get(key) ?? 0;
      if (event.type === 'message_end' && count) {
        if (count === 1) replies.delete(key);
        else replies.set(key, count - 1);
        return;
      }
      if (event.type === 'assistant_message') replies.set(key, count + 1);
      const measured = u.tokensMissing ? undefined : u.input_tokens ?? u.input + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
      const input = u.contextTokens ?? measured;
      if (Number.isSafeInteger(input)) active.core.recordUsage({ input, cost: u.cost?.total,
        cached: input === measured ? u.cacheRead ?? u.input_tokens_details?.cached_tokens : undefined,
        output: u.output ?? u.output_tokens ?? 0 });
      clearTurn();
      response = { key };
      refresh(ctx, active.core, display);
    }
    pi.on('assistant_message', assistant);
    pi.on('message_end', assistant);
    pi.on('turn_end', async (event: Host, ctx: Host) => {
      const m = event.message;
      if (!current(ctx) || !m?.usage || response?.key !== keyFor(m)) return;
      if (event.toolResults?.length || m.stopDetails?.type === 'pause_turn')
        await (response.advancing ??= advance(ctx));
    });
    pi.on('session_compact', (event: Host, ctx: Host) => {
      if (!active || !current(ctx)) return;
      clearTurn();
      active = sync(sdk, ctx, active, options, event.compactionEntry);
      nativeCompaction(ctx, active.core, display);
      refresh(ctx, active.core, display);
    });
    pi.on('agent_end', (event: Host, ctx: Host) => {
      if (!active || !current(ctx)) return;
      clearTurn();
      if (event.willContinue) return;
      replies.clear();
      active = sync(sdk, ctx, active, options);
      refresh(ctx, active.core, display);
    });
    pi.on('tool_result', (event: Host, ctx: Host) => {
      if (!active || !current(ctx) || event.parentToolCallId !== undefined) return;
      const parts = blocks(event), text = toolText(parts);
      if (!text) return;
      const core = active.core, output = toolOutput(event, text);
      if (event.toolName === 'read') output.path = ompOutputPath(event, core.archive);
      const saved = core.maybeOffloadToolOutput(output);
      if (!saved) return;
      display.action = offloadAction(saved.savedTokens);
      refresh(ctx, core, display);
      const preview = previewResult(parts, saved.preview);
      if (event.toolName !== 'read') return preview;
      // A preview is not a complete read and must not supersede older range reads.
      const truncation = { ...event.details?.truncation, truncated: true };
      return { ...preview, details: { ...event.details, truncation } };
    });
    pi.registerCommand('penro', {
      description: 'Penro Loop status, settings, panel on|off or preset latest|paper-v1|experimental',
      handler: async (args: string, ctx: Host) => {
        if (!active || !current(ctx)) throw Error('No writable Penro session.');
        const cmd = args.trim();
        if (cmd === 'settings') return openSettings(ctx);
        return runCommand(cmd, ctx, active.core, display,
          'Usage: /penro status | /penro settings | /penro panel on|off | /penro preset latest|paper-v1|experimental');
      },
    });
    pi.registerTool({
      name: 'penro_context', label: 'Penro Loop', description: tool.description, parameters: tool.schema,
      loadMode: 'essential', approval: 'write', strict: true,
      async execute(id: string, args: Host, _signal: unknown, _update: unknown, ctx: Host) {
        // Some OMP models fill both arrays. Honor only the requested action without changing the recorded call.
        if (Array.isArray(args?.queries) && Array.isArray(args.changes)) {
          args = { ...args };
          delete args[args.action === 'replace' ? 'queries' : 'changes'];
        }
        const action = validatePenroContextArgs(args);
        if (!active || !current(ctx) || !enabled(ctx)) throw Error('penro_context is unavailable in this session.');
        const { core } = active;
        const { key, wire, message } = pending(sdk, ctx, active, id);
        // A retried tool has no assistant_message event, but its result still needs projection.
        if (!response && message.usage) response = { key: keyFor(message) };
        if (action === 'find') {
          const hits = findResult(core, key, wire.queries ?? args.queries);
          active.needFind = false;
          return hits;
        }
        if (active.needFind) throw Error('History changed. Run penro_context find again before replacing.');
        const changes = publicChanges(args.changes, wire);
        if (changes.some(c => core.historicalNode(c.start_id)?.hostKey)) throw Error('OMP owns its native summary.');
        const result = core.replace(changes, key);
        notice = instructions = undefined;
        display.noticeKind = '';
        display.action = replacementAction(core.preset, changes, result.receipt);
        refresh(ctx, core, display);
        return replacementResult(result);
      },
    });
  };
}
export default createOmpExtension();
