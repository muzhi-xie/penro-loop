import { join } from 'node:path';
import { estimateTextTokens } from '../src/measure.ts';
import type { Replacement } from '../src/spi.ts';
import { resolvePreset } from '../src/presets.ts';
import { agentDirectory, applyNotice, ompOutputPath, pendingNotice, sideReminder } from './omp-compat.ts';
import { blocks, isPenroTool, type Host } from './omp-messages.ts';
import { modelSettings, pending, preview, publishRestore, saveSession, stale, start, sync, type OmpSession } from './omp-session.ts';
import { overheadMargin, type PiOptions } from './pi.ts';
import { usesOpenAIResponsesInstructionsNotice } from './pi-openai-responses.ts';
import { defaults, loadPreferences, settings, starline } from './pi-settings.ts';
import { findResult, previewResult, replacementResult, toolOutput, toolText } from './pi-tools.ts';
import {
  nativeCompaction, noticeKind, offloadAction, refresh, replacementAction, runCommand, type PiDisplay,
} from './pi-ui.ts';

const literal = { type: 'string', minLength: 1 };
const groupId = { type: 'string', pattern: '^[rx][0-9]{6,}$' };
const range = { start_id: groupId, end_id: groupId, text: { anyOf: [literal, { type: 'null' }] } };
const mode = {
  type: 'string', enum: ['replace', 'correction', 'override'],
  description: 'Use replace normally. For one summary, correction appends a fact alone; override allows a non-shrinking rewrite.',
};
function fields(properties: Host) {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
}
const regularChange = fields(range), experimentalChange = fields({ ...range, mode });

function ompNotice(text: string, canFind: boolean) {
  return text.replace('Use listed IDs directly when clear;', 'Call penro_replace alone with listed IDs when clear;')
    .replaceAll('penro_context find', canFind ? 'penro_find' : 'only listed IDs');
}

// OMP can expand secret placeholders for execution. Store the recorded public text, not that expansion.
function publicChanges(changes: Host[], wire: Host, experimental: boolean): Replacement[] {
  const recorded = wire.changes;
  if (!Array.isArray(recorded) || recorded.length !== changes.length)
    throw Error('Replacement does not match the recorded call.');
  const { required } = experimental ? experimentalChange : regularChange;
  for (let i = 0; i < changes.length; i++) {
    const change = changes[i], raw = recorded[i];
    if (typeof change?.start_id !== 'string' || typeof change.end_id !== 'string' || !Object.hasOwn(change, 'text') ||
        Object.keys(change).length !== required.length || (experimental && !mode.enum.includes(change.mode)))
      throw Error(`Expected only ${required.join(', ')} for each penro_replace change.`);
    if (raw?.start_id !== change.start_id || raw.end_id !== change.end_id || raw.mode !== change.mode ||
        !(raw.text === null && change.text === null || typeof raw.text === 'string' && typeof change.text === 'string'))
      throw Error('Replacement does not match the recorded call.');
  }
  if (!experimental) return recorded;
  return recorded.map(({ start_id, end_id, text, mode }) => {
    const change: Replacement = { start_id, end_id, text };
    if (mode === 'correction') change.correction = true;
    if (mode === 'override') change.override = true;
    return change;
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

function promptCount(messages: Iterable<Host>) {
  let count = 0;
  for (const m of messages) {
    if (m.synthetic || m.excludeFromContext) continue;
    if (m.role === 'user' || m.role === 'custom' && m.attribution === 'user' && m.display !== false) count++;
  }
  return count;
}

export function createOmpExtension(options: PiOptions = {}) {
  return (pi: Host) => {
    const sdk = pi.pi;
    const display: PiDisplay = { prefs: defaults, panel: false, noticeKind: '', action: '', status: core => core.status() };
    const replies = new Map<string, number>();
    const sideReminders = new Set<string>();
    let active: OmpSession | undefined, owner: Host | undefined, unregister: (() => void) | undefined;
    let notice: string | undefined, prepared: string | undefined, instructions: ReturnType<typeof pendingNotice>;
    let response: string | undefined, advancing: Promise<void> | undefined;
    let advertised: OmpSession | undefined;
    let deferredTurn: boolean | undefined;
    let priorPrompts: number | undefined;
    const current = (ctx: Host) => !!active && ctx.agent === owner && active.session === ctx.sessionManager.getSessionId() &&
      active.file === ctx.sessionManager.getSessionFile();
    const enabled = (ctx: Host, name = 'penro_replace') =>
      ctx.model?.api !== 'cursor-agent' && pi.getActiveTools().includes(name);

    function liveSession(ctx: Host) {
      const session = sdk.AgentRegistry?.global().get(ctx.agent.id)?.session;
      return session?.sessionManager === ctx.sessionManager ? session : undefined;
    }
    function clearTurn() {
      notice = instructions = prepared = response = advancing = advertised = undefined;
      deferredTurn = undefined;
      priorPrompts = undefined;
      display.noticeKind = '';
      sideReminders.clear();
    }
    function dispose(ctx: Host) {
      try { unregister?.(); } catch { /* Starline is optional. */ }
      unregister = undefined;
      ctx.ui?.setStatus?.('penro-loop', undefined);
      ctx.ui?.setWidget?.('penro-loop', undefined);
    }
    async function openSettings(ctx: Host, anchor?: unknown) {
      if (!active || !current(ctx)) return;
      const state = active, path = join(state.root, 'penro-loop.json');
      try {
        let update: Promise<void> | undefined;
        const warning = await settings(ctx, path, state.core, prefs => {
          if (state !== active) return;
          display.prefs = prefs;
          saveSession(state);
          update = applyPreset(ctx)?.catch((error: Error) => ctx.ui?.notify?.(error.message, 'error')) ?? update;
          refresh(ctx, state.core, display);
        }, anchor);
        await update;
        if (warning) ctx.ui?.notify?.(warning, 'warning');
        return warning;
      } catch {
        ctx.ui?.notify?.('Could not read or save Penro settings: ' + path, 'error');
      }
    }
    async function open(event: Host, ctx: Host) {
      if (owner && owner !== ctx.agent) return;
      const sm = ctx.sessionManager, id = sm.getSessionId(), file = sm.getSessionFile(), previous = active;
      active = undefined;
      owner = ctx.agent;
      clearTurn();
      replies.clear();
      dispose(ctx);
      // OMP emits resume with the new journal but still the outgoing session's model.
      if (sm.isOwnedElsewhere?.() || event.type === 'session_switch' && event.reason === 'resume') return;
      const root = options.agentDir ?? await agentDirectory(sdk, ctx);
      if (owner !== ctx.agent || id !== sm.getSessionId() || file !== sm.getSessionFile() || active) return;
      active = start(sdk, ctx, options, root, event, previous);
      display.action = '';
      try { display.prefs = loadPreferences(join(root, 'penro-loop.json')); } catch { display.prefs = defaults; }
      refresh(ctx, active.core, display);
      try {
        unregister = starline(ctx)?.register?.('penro-loop', (event: Host) => openSettings(event.ctx, event.pill));
      } catch { /* Keep the native settings menu available. */ }
      await applyPreset(ctx);
    }
    for (const name of ['session_start', 'session_switch', 'session_branch', 'session_tree', 'session_clear'])
      pi.on(name, open);
    pi.on('session_shutdown', (_: Host, ctx: Host) => {
      if (owner !== ctx.agent || active && !current(ctx)) return;
      owner = undefined;
      active = undefined;
      clearTurn();
      dispose(ctx);
      display.panel = false;
    });

    async function advance(ctx: Host, newTurn = false) {
      if (owner !== ctx.agent) return;
      if (!current(ctx)) await open({ type: 'session_switch' }, ctx);
      if (!active || !current(ctx)) return;
      const state = active, turn = response;
      const threshold = (await ctx.getContextBreakdown())?.thresholdTokens;
      if (active !== state || response !== turn || !current(ctx)) return;
      if (state.budget === 'checked') state.budget = 'pending';
      active = sync(sdk, ctx, state, options);
      const core = active.core;
      core.updateModel(modelSettings(ctx, options, threshold));
      instructions = advertised = undefined;
      deferredTurn = active.deferred ? newTurn : undefined;
      notice = !active.deferred && enabled(ctx) ? core.buildTransientNotice(newTurn) : undefined;
      display.noticeKind = noticeKind(notice);
      refresh(ctx, core, display);
    }
    pi.on('before_agent_start', async (event: Host, ctx: Host) => {
      if (owner !== ctx.agent || event.reason === 'revive') return;
      response = advancing = instructions = undefined;
      const prompt = event.prompt ?? '';
      if (prepared !== prompt || !current(ctx) || active?.model !== ctx.model || active && stale(active, ctx.sessionManager)) {
        await advance(ctx, true);
        if (current(ctx)) prepared = prompt;
      }
      if (!active || !current(ctx)) return;
      // OMP can preview the old history while busy. The real input reaches context
      // before the journal, and may repeat an earlier prompt or contain only media.
      priorPrompts = active.deferred && event.prompt !== undefined
        ? promptCount(active.deferred.originals.values()) : undefined;
      if (!enabled(ctx)) return;
      const core = active.core;
      const lookup = enabled(ctx, 'penro_find') ? ' Use penro_find for exact group boundaries.' : '';
      const guidance = `Use penro_replace alone to condense obsolete work.${lookup} Keep the latest request, exact facts and unresolved tasks. Summaries, receipts and notices are context metadata. Continue after editing. Read originals at ${core.archive}/history.txt:<start>-<end>:raw.`;
      return { systemPrompt: [...event.systemPrompt, guidance + (core.fidelityContract ? '\n' + core.fidelityContract : '')] };
    });
    pi.on('agent_start', async (_: Host, ctx: Host) => {
      if (owner !== ctx.agent) return;
      if (prepared === undefined || active?.model !== ctx.model) await (advancing = advance(ctx));
      prepared = undefined;
    });
    pi.on('turn_start', async (_: Host, ctx: Host) => {
      // A tool continuation can switch models without another agent_start.
      if (!active || !current(ctx) || active.model === ctx.model) return;
      if (advancing) await advancing;
      if (active && current(ctx) && active.model !== ctx.model) await (advancing = advance(ctx));
    });
    pi.on('context', async ({ messages: request }: { messages: Host[] }, ctx: Host) => {
      if (!active || !current(ctx)) return;
      const sm = ctx.sessionManager;
      const side = request.findIndex(m => marked(m, 'agent.message.sideRequestStart'));
      if (side >= 0) {
        const reminder = sideReminder(request[side]);
        if (reminder) sideReminders.add(reminder);
        if (!side) return;
        const at = marked(request[side - 1], 'agent.message.perCallContext') ? side - 1 : side;
        return { messages: preview(sdk, ctx, active, request.slice(0, at)).messages.concat(request.slice(at)) };
      }
      if (steering(request, sm)) return;
      const session = liveSession(ctx), home = active.home;
      // During prompt preparation isIdle() is already false, but the agent loop hasn't started.
      const previewOnly = ctx.isIdle() || session?.isCompacting || session?.agent.state?.isStreaming === false;
      // A refused replay has no new assistant_message. Refresh its shortened history before classifying the request.
      if (!previewOnly && active.deferred && active.unpublished) active = sync(sdk, ctx, active, options);
      if (previewOnly || active.model === ctx.model && request.length < active.records.length)
        return { messages: preview(sdk, ctx, active, request).messages };
      // A queued turn_end may trail its request. Only advance a matching foreground reply.
      if (advancing) await advancing;
      else if (response && active.model === ctx.model && !stale(active, sm)) {
        const tail = request.at(-1);
        if (tail?.role === 'toolResult' || tail?.stopDetails?.type === 'pause_turn' ||
            tail?.attribution === 'agent' && (tail.role === 'custom' || tail.role === 'user')) {
          const reply = request.findLast(m => m.role === 'assistant');
          if (reply?.usage && keyFor(reply) === response) await (advancing = advance(ctx));
        }
      }
      if (!active || !current(ctx) || active.home !== home) return { messages: [] };
      const state = active, core = state.core, changed = state.model !== ctx.model;
      const projected = changed || stale(state, sm) || state.unpublished || state.length !== sm.getModelBranchView().length
        ? preview(sdk, ctx, state, request) : undefined;
      const messages = projected?.messages ?? state.render(request);
      if (state.budget || changed || projected?.verified === false) {
        const head = state.head, pending = state.unpublished, model = ctx.model, revision = sm.bodyRevision;
        const branch = sm.getBranchView?.() ?? sm.getModelBranchView();
        const length = branch.length, tail = branch.at(-1);
        const breakdown = await ctx.getContextBreakdown();
        // Returning undefined would let OMP send the original, unprojected request.
        if (!active || !current(ctx) || active.home !== home) return { messages: [] };
        const live = sm.getBranchView?.() ?? sm.getModelBranchView();
        if (active !== state || head !== state.head || pending !== state.unpublished || model !== ctx.model ||
            revision !== sm.bodyRevision || live.length !== length || live.at(-1) !== tail) {
          ctx.ui?.notify?.('Penro: session changed during the input budget check. Request stopped. Retry with the current history.', 'error');
          ctx.abort();
          return { messages: [] };
        }
        const { usableWindow } = modelSettings(ctx, options, breakdown?.thresholdTokens);
        const nonMessage = breakdown?.categories?.reduce((sum: number, { id, tokens }: Host) =>
          id === 'messages' ? sum : sum + tokens, 0) ?? overheadMargin(usableWindow);
        const tokenizer = session?.agent.tokenizer;
        const estimate = options.tokenEstimator ?? estimateTextTokens;
        const tokens = nonMessage + (!options.tokenEstimator && tokenizer?.countMessages
          ? tokenizer.countMessages(messages)
          : messages.reduce((n, m) => n + estimate(typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? m)), 0));
        if (tokens > usableWindow) {
          state.budget = 'pending';
          ctx.ui?.notify?.(`Penro: restored history exceeds the input budget (${tokens} > ${usableWindow}). Request stopped. Check the history or rewind further.`, 'error');
          ctx.abort();
          return { messages: [] };
        }
        if (!changed && !state.unpublished && projected?.verified !== false && !stale(state, sm)) {
          if (priorPrompts !== undefined && promptCount(request) <= priorPrompts) return { messages };
          priorPrompts = undefined;
          state.budget = 'checked';
          if (state.deferred) {
            publishRestore(state);
            if (deferredTurn !== undefined && enabled(ctx)) notice = core.buildTransientNotice(deferredTurn);
            deferredTurn = undefined;
            display.noticeKind = noticeKind(notice);
            refresh(ctx, core, display);
          }
        }
      }
      if (changed || state.unpublished || projected?.verified === false || !notice || !enabled(ctx)) return { messages };
      const canFind = enabled(ctx, 'penro_find');
      if (usesOpenAIResponsesInstructionsNotice(ctx.model)) {
        instructions = pendingNotice(sdk, ctx, core, messages, notice, core.status().requests);
        // The shared sanitizer recognizes the original map footer. Translate only after filtering.
        if (instructions) instructions.instructionsText = ompNotice(instructions.instructionsText, canFind);
        return { messages };
      }
      // An unsynced suffix may just be a preview. Wait for the foreground reply.
      if (projected) advertised = state;
      else saveSession(state, true);
      const content = ompNotice(notice, canFind);
      return { messages: messages.concat({ role: 'user', attribution: 'agent', synthetic: true, content, timestamp: 0 }) };
    });
    pi.on('before_provider_request', (event: Host, ctx: Host) => {
      if (!instructions || !active || !current(ctx) || active.unpublished || stale(active, ctx.sessionManager) || !enabled(ctx)) return;
      const payload = applyNotice(event.payload, ctx, instructions, active.core, sideReminders);
      if (payload) saveSession(active, true);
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
      if (active.model === ctx.model) {
        if (active.budget === 'checked') active.budget = undefined;
        if (advertised === active && !stale(active, ctx.sessionManager)) saveSession(active, true);
      }
      const measured = u.tokensMissing ? undefined : u.input_tokens ?? u.input + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
      const input = u.contextTokens ?? measured;
      if (Number.isSafeInteger(input)) active.core.recordUsage({ input, cost: u.cost?.total,
        cached: input === measured ? u.cacheRead ?? u.input_tokens_details?.cached_tokens : undefined,
        output: u.output ?? u.output_tokens ?? 0 });
      clearTurn();
      response = key;
      refresh(ctx, active.core, display);
    }
    pi.on('assistant_message', assistant);
    pi.on('message_end', assistant);
    pi.on('turn_end', async (event: Host, ctx: Host) => {
      const m = event.message;
      if (!current(ctx) || !m?.usage || response !== keyFor(m)) return;
      if (event.toolResults?.length || m.stopDetails?.type === 'pause_turn')
        await (advancing ??= advance(ctx));
    });
    pi.on('session_compact', (event: Host, ctx: Host) => {
      if (!active || !current(ctx)) return;
      if (active.deferred) {
        // OMP already applied the cut. Refresh the pending view without adopting the summary.
        active = sync(sdk, ctx, active, options);
        if (priorPrompts !== undefined && active.deferred) priorPrompts = promptCount(active.deferred.originals.values());
        return;
      }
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
      if (isPenroTool(event.toolName)) return;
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
        if (!active && owner === ctx.agent) await open({ type: 'session_switch' }, ctx);
        if (!active || !current(ctx)) throw Error('No writable Penro session.');
        const cmd = args.trim();
        if (cmd === 'settings') return openSettings(ctx);
        const result = runCommand(cmd, ctx, active.core, display,
          'Usage: /penro status | /penro settings | /penro panel on|off | /penro preset latest|paper-v1|experimental');
        saveSession(active);
        await applyPreset(ctx);
        return result;
      },
    });

    function begin(ctx: Host, id: string, name: 'penro_find' | 'penro_replace', args: Host) {
      if (!active || !current(ctx) || !enabled(ctx, name)) throw Error(`${name} is unavailable in this session.`);
      const field = name === 'penro_find' ? 'queries' : 'changes';
      if (!Array.isArray(args?.[field]) || Object.keys(args).length !== 1)
        throw Error(`Expected only ${field} for ${name}.`);
      const { key, wire, message } = pending(sdk, ctx, active, id, name);
      // A retried tool has no assistant_message event, but its result still needs projection.
      if (!response && message.usage) {
        response = keyFor(message);
        advancing = undefined;
      }
      return { state: active, key, wire };
    }
    pi.registerTool({
      name: 'penro_find', label: 'Penro Find', loadMode: 'essential', approval: 'read', strict: true,
      description: 'Find complete current groups by 1–8 literal phrases. Returns IDs and boundary excerpts, not edits.',
      parameters: fields({ queries: { type: 'array', minItems: 1, maxItems: 8, items: literal } }),
      async execute(id: string, args: Host, _signal: unknown, _update: unknown, ctx: Host) {
        const { state, key, wire } = begin(ctx, id, 'penro_find', args);
        return findResult(state.core, key, wire.queries);
      },
    });
    let registeredExperimental: boolean | undefined;
    function applyPreset(ctx: Host): Promise<void> | undefined {
      const changed = registerReplace();
      const session = liveSession(ctx);
      if (!session) return;
      // A warm head can outlive both a same-name registration and the process that sent it.
      const pinned = session.agent.wireTools?.tools.find((t: Host) => t.name === 'penro_replace');
      const item = pinned?.parameters.properties.changes?.items;
      if (changed || item && !!item.properties.mode !== registeredExperimental) return session.forceHeadFold();
    }
    function registerReplace() {
      const experimental = (active?.core.preset ?? resolvePreset(options.preset)) === 'experimental';
      if (registeredExperimental === experimental) return;
      pi.registerTool({
        name: 'penro_replace', label: 'Penro Replace', loadMode: 'essential', approval: 'write', strict: true,
        description: 'Call alone. Replace disjoint completed ranges with compact current-state text, or null to delete. Use the same start_id and end_id for one group. To fold non-adjacent summaries, delete the earlier one and put the merged text on the later span in the same call. Success leaves a receipt.',
        parameters: fields({ changes: { type: 'array', minItems: 1, items: experimental ? experimentalChange : regularChange } }),
        async execute(id: string, args: Host, _signal: unknown, _update: unknown, ctx: Host) {
          const { state, key, wire } = begin(ctx, id, 'penro_replace', args);
          if (state.head.idsFrom === null || state.records.length < state.head.idsFrom) throw Error(enabled(ctx, 'penro_find')
            ? 'History changed. Use a fresh context map or run penro_find before replacing.'
            : 'History changed. Wait for a fresh context map before replacing.');
          const core = state.core, changes = publicChanges(args.changes, wire, core.preset === 'experimental');
          if (changes.some(c => core.historicalNode(c.start_id)?.hostKey)) throw Error('OMP owns its native summary.');
          let result;
          try {
            result = core.replace(changes, key);
          } catch (error) {
            if (error instanceof Error) error.message = error.message.replace('penro_context replace', 'penro_replace')
              .replace('execute penro_context alone', 'execute penro_replace alone')
              .replace('correction: true', 'mode: "correction"').replace('override: true', 'mode: "override"');
            throw error;
          }
          notice = instructions = undefined;
          display.noticeKind = '';
          display.action = replacementAction(core.preset, changes, result.receipt);
          refresh(ctx, core, display);
          return replacementResult(result);
        },
      });
      registeredExperimental = experimental;
      return true;
    }
    registerReplace();
  };
}
export default createOmpExtension();
