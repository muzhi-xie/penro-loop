import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs, { mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import vm from 'node:vm';
import { session as tmpSession } from './session.ts';
import { createDshPlugin, observeUsage, publicMessage } from '../integrations/dsh.ts';
import { messageSemanticFingerprint } from '../src/runtime.ts';
import type { PenroLoop } from '../src/spi.ts';
import { estimateNodeTokens } from '../src/measure.ts';
import { POLICY_PRIORS } from '../src/policy-estimators.ts';

type AnyObj = Record<string, any>;

/** Minimal faithful DSH v0.3 Session enforcing surfaceOp, sourceEventSeqs, and non-reentrant append. */
class FakeDshSession {
  readonly id: string;
  readonly header: { id: string; cwd: string };
  private readonly events: AnyObj[] = [];
  private surfaceNodes: number[] = [];
  private publishing = false;
  private replaceGeneration = 0;
  private contentGeneration = 0;
  private offloaded = new Map<number, Set<number>>();
  batchAppends = 0;
  rejectBatchAt?: number;
  batchError?: Error;
  private reqContext: AnyObj | undefined;
  private readonly onAppend: (session: FakeDshSession, event: AnyObj) => void;

  constructor(
    id: string,
    cwd: string,
    onAppend: (session: FakeDshSession, event: AnyObj) => void,
    contextWindow = 128000,
    model = 'gpt-6-astra',
  ) {
    this.id = id;
    this.header = { id, cwd };
    this.onAppend = onAppend;
    this.reqContext = { provider: 'mock', model, contextWindow };
  }

  get surface() {
    return { nodes: [...this.surfaceNodes], replaceGeneration: this.replaceGeneration, contentGeneration: this.contentGeneration };
  }

  requestContext() {
    return this.reqContext;
  }

  requestHeader() {
    return this.reqContext ? { config: { provider: this.reqContext.provider, model: this.reqContext.model } } : undefined;
  }

  async readEvents() {
    return [...this.events];
  }

  snapshotEvents() {
    return [...this.events];
  }

  eventAt(seq: number) {
    return this.events[seq];
  }

  append(inputs: [type: string, data: AnyObj, opts?: AnyObj][]): AnyObj[];
  append(type: string, data: AnyObj, opts?: AnyObj): AnyObj;
  append(type: string | [string, AnyObj, AnyObj?][], data?: AnyObj, opts?: AnyObj): AnyObj | AnyObj[] {
    if (this.publishing) throw new Error('Reentrant session.append() is prohibited during publication');
    const batch = Array.isArray(type);
    const inputs: [string, AnyObj, AnyObj?][] = typeof type === 'string' ? [[type, data!, opts]] : type;
    if (batch) this.batchAppends++;
    const nodes = [...this.surfaceNodes];
    let replaceGeneration = this.replaceGeneration;
    let contentGeneration = this.contentGeneration;
    const events = inputs.map(([kind, payload, options], i) => {
      if (batch && this.rejectBatchAt === i) throw this.batchError ?? new Error('Injected batch validation failure');
      if (kind === 'developer/message') {
        throw new Error('SessionFormatError: developer/message does not match an open turn and step');
      }
      const seq = this.events.length + i;
      const event: AnyObj = { seq, time: Date.now(), type: kind, data: payload, ...(options ?? {}) };
      if (options?.surfaceOp === 'append') {
        nodes.push(seq);
      } else if (options?.surfaceOp?.op === 'replace') {
        const { startSeq, endSeq } = options.surfaceOp;
        const sIdx = nodes.indexOf(startSeq);
        const eIdx = nodes.indexOf(endSeq);
        if (sIdx < 0 || eIdx < 0 || eIdx < sIdx) {
          throw new Error(`Invalid surfaceOp replace [${startSeq}..${endSeq}]`);
        }
        const shadowed = nodes.slice(sIdx, eIdx + 1);
        const sources: number[] = options.sourceEventSeqs ?? [];
        for (const s of shadowed) {
          if (!sources.includes(s)) throw new Error(`sourceEventSeqs missing shadowed seq ${s}`);
        }
        nodes.splice(sIdx, shadowed.length, seq);
        replaceGeneration++;
        contentGeneration++;
      }
      return event;
    });
    this.surfaceNodes = nodes;
    this.replaceGeneration = replaceGeneration;
    this.contentGeneration = contentGeneration;
    this.events.push(...events);
    this.publishing = true;
    try {
      for (const event of events) this.onAppend(this, event);
    } finally {
      this.publishing = false;
    }
    return batch ? events : events[0];
  }

  applyImageOffload(seq: number, imageIndexes: number[]) {
    assert.ok(!this.publishing);
    assert.ok(this.surfaceNodes.includes(seq));
    const event = this.eventAt(seq);
    assert.ok(event.type === 'user/message' || event.type === 'tool/result');
    const msg = event.type === 'user/message' ? event.data : event.data.message;
    const count = msg.content.filter((block: AnyObj) => block.type === 'image').length;
    const previous = this.offloaded.get(seq) ?? new Set<number>();
    assert.ok(imageIndexes.length && imageIndexes.every((index, i) =>
      Number.isSafeInteger(index) && index >= 0 && index < count && !previous.has(index) &&
      (i === 0 || index > imageIndexes[i - 1])));
    this.offloaded.set(seq, new Set([...previous, ...imageIndexes]));
    this.contentGeneration++;
    this.append('image/offload', { targets: [{ seq, imageIndexes }] });
  }

  deriveMessages(): AnyObj[] {
    const out: AnyObj[] = [];
    for (const seq of this.surfaceNodes) {
      const ev = this.events[seq];
      if (!ev) continue;
      let msg: AnyObj | undefined;
      if (ev.type === 'user/message') {
        msg = ev.data;
      } else if (ev.type === 'system/message' || ev.type === 'developer/message' || ev.type === 'assistant/message') {
        if (ev.data.message.content.length > 0) msg = ev.data.message;
      } else if (ev.type === 'tool/result') {
        msg = ev.data.message;
      }
      if (!msg) continue;
      const indexes = this.offloaded.get(seq);
      let imageIndex = 0;
      out.push(indexes ? { ...msg, content: msg.content.map((block: AnyObj) =>
        block.type === 'image' && indexes.has(imageIndex++) ? { ...block, offloaded: true } : block) } : msg);
    }
    return out;
  }

  get rawEventCount() {
    return this.events.length;
  }
}

function createFakeCordis() {
  const listeners = new Map<string, Array<(...args: any[]) => any>>();
  const sections: AnyObj[] = [];
  const tools = new Map<string, AnyObj>();
  const commands = new Map<string, AnyObj>();
  const routes = new Map<string, AnyObj>();
  const disposers: Array<() => void> = [];

  const ctx: AnyObj = {
    on(event: string, fn: (...args: any[]) => any, opts?: AnyObj) {
      const list = listeners.get(event) ?? [];
      if (opts?.prepend) list.unshift(fn);
      else list.push(fn);
      listeners.set(event, list);
      disposers.push(() => {
        const cur = listeners.get(event);
        if (!cur) return;
        const idx = cur.indexOf(fn);
        if (idx >= 0) cur.splice(idx, 1);
      });
    },
    inject(_deps: string[], fn: (c: AnyObj) => void) {
      fn(ctx);
    },
    effect(fn: () => (() => void) | void) {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
    },
    disposeAll() {
      while (disposers.length) disposers.pop()!();
    },
    systemPrompt: {
      section(def: AnyObj) {
        sections.push(def);
        return () => {};
      },
    },
    tools: {
      register(def: AnyObj) {
        tools.set(def.name, def);
        return () => tools.delete(def.name);
      },
    },
    commands: {
      register(def: AnyObj) {
        commands.set(def.name, def);
        return () => commands.delete(def.name);
      },
    },
    webServer: {
      register(def: AnyObj) {
        if (routes.has(def.path)) {
          throw new Error(`webserver: duplicate exact route "${def.path}"`);
        }
        routes.set(def.path, def);
        return () => routes.delete(def.path);
      },
    },
  };

  async function emit(event: string, ...args: any[]) {
    for (const fn of listeners.get(event) ?? []) await fn(...args);
  }

  function emitSync(event: string, ...args: any[]) {
    for (const fn of listeners.get(event) ?? []) fn(...args);
  }

  async function runPreStep(agent: AnyObj, messages: AnyObj[], turn = 1, step = 1) {
    const list = listeners.get('agent/pre-step') ?? [];
    let idx = 0;
    const next = async (): Promise<AnyObj> => {
      if (idx < list.length) {
        const fn = list[idx++];
        return fn({ agent, messages, turn, step, modelSelection: { provider: 'mock', model: 'gpt-6-astra' } }, next);
      }
      return { kind: 'enter', messages };
    };
    const decision = await next();
    if (decision.kind === 'enter') {
      for (const msg of decision.messages) {
        agent.session.append('user/message', msg, { surfaceOp: 'append' });
      }
    }
    return decision;
  }

  async function runPostExecute(exec: AnyObj, result: AnyObj) {
    const list = listeners.get('tools/post-execute') ?? [];
    let idx = 0;
    const next = async (): Promise<AnyObj> => {
      if (idx < list.length) {
        const fn = list[idx++];
        return fn(exec, result, next);
      }
      return { kind: 'accept' };
    };
    return next();
  }

  return { ctx, sections, tools, commands, routes, emit, emitSync, runPreStep, runPostExecute };
}

function userMsg(text: string): AnyObj {
  return { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } };
}

function assistantMsg(content: AnyObj[]): AnyObj {
  return { id: randomUUID(), role: 'assistant', content, source: { kind: 'model', provider: 'mock', model: 'gpt-6-astra' } };
}

function toolResultMsg(toolCallId: string, text: string, isError = false): AnyObj {
  return {
    id: randomUUID(),
    role: 'tool',
    toolCallId,
    isError,
    content: [{ type: 'text', text }],
    source: { kind: 'tool', callId: toolCallId },
  };
}

test('DSH lifecycle: surfaceOp replacement, deletion, usage accounting, and uninstall survival', async (t) => {
  const { workspace, directory } = tmpSession(t);
  const { ctx, sections, tools, emit, emitSync, runPreStep } = createFakeCordis();
  let capturedCore: PenroLoop | undefined;
  const plugin = createDshPlugin({
    dshHome: directory,
    onCore: (core) => {
      capturedCore = core;
    },
  });
  plugin.apply(ctx);

  const session = new FakeDshSession('dsh-sess-1', workspace, (s, ev) => emitSync('session/event', s, ev));
  const agent = { session, options: { provider: 'mock', model: 'gpt-6-astra' } };
  await emit('agent/created', { agent, source: 'startup' });
  assert.ok(capturedCore, 'core should be created on agent/created');

  // Seed system message + two completed turns
  session.append(
    'system/message',
    { turn: 0, step: 0, message: { id: randomUUID(), role: 'system', content: [{ type: 'text', text: 'You are DSH.' }], source: { kind: 'system-prompt' } } },
    { surfaceOp: 'append' },
  );
  await runPreStep(agent, [userMsg('Investigate the parser bug.')], 1, 1);
  session.append(
    'assistant/message',
    {
      turn: 1,
      step: 1,
      message: assistantMsg([{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"command":"cat log.txt"}' }]),
      usage: { inputTokens: 1000, cacheReadTokens: 9000, cacheWriteTokens: 500, outputTokens: 200 },
    },
    { surfaceOp: 'append' },
  );
  // Verify disjoint DSH TokenUsage maps to total input (1000 + 9000 + 500 = 10500, cached = 9000)
  assert.equal(capturedCore!.status().input, 10500);
  assert.equal(capturedCore!.status().lastCached, 9000);

  session.append(
    'tool/result',
    { turn: 1, step: 1, message: toolResultMsg('c1', 'Parser fails on empty CSV row 42.') },
    { surfaceOp: 'append' },
  );
  session.append(
    'assistant/message',
    { turn: 1, step: 2, message: assistantMsg([{ type: 'text', text: 'Found root cause on row 42.' }]) },
    { surfaceOp: 'append' },
  );
  await runPreStep(agent, [userMsg('Now fix it and add a test.')], 2, 1);

  // Check system prompt section includes Penro archive path
  const promptText = sections[0].text({ session });
  assert.match(promptText, /penro_context/);
  assert.match(promptText, /history\.txt/);

  // Model calls penro_context find
  const penroTool = tools.get('penro_context')!;
  assert.ok(penroTool);
  assert.equal(penroTool.isConcurrencySafe(), false);
  const findCallId = 'pc_find';
  session.append(
    'assistant/message',
    { turn: 2, step: 1, message: assistantMsg([{ type: 'tool-call', id: findCallId, name: 'penro_context', arguments: '{"action":"find","queries":["row 42"]}' }]) },
    { surfaceOp: 'append' },
  );
  const findOut = await penroTool.execute({ action: 'find', queries: ['row 42'] }, { callId: findCallId, agent });
  assert.equal(findOut.status, 'context_lookup');
  assert.match(findOut.text, /r00000/);
  session.append(
    'tool/result',
    { turn: 2, step: 1, message: toolResultMsg(findCallId, findOut.text) },
    { surfaceOp: 'append' },
  );

  // Model calls penro_context replace (folding Turn 1 and deleting the completed find call; self-call is auto-consumed into the receipt)
  // Also place a stale Penro compaction notice right before the replace call to verify it gets absorbed!
  session.append(
    'user/message',
    {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: 'STALE_NOTICE_BEFORE_REPLACE' }],
      source: { kind: 'penro-loop', form: 'notice', summary: 'Penro Loop compaction notice' },
    },
    { surfaceOp: 'append' },
  );
  const nodesBefore = capturedCore!.view();
  const firstId = nodesBefore[0].id;
  const secondId = nodesBefore[1].id;
  const findGroupId = nodesBefore.at(-1)!.id;
  const replaceCallId = 'pc_replace';
  const replaceChanges = [
    { start_id: firstId, end_id: secondId, text: 'Root cause identified: parser fails on empty CSV row 42.' },
    { start_id: findGroupId, text: null },
  ];
  session.append(
    'assistant/message',
    {
      turn: 2,
      step: 2,
      message: assistantMsg([
        {
          type: 'tool-call',
          id: replaceCallId,
          name: 'penro_context',
          arguments: JSON.stringify({
            action: 'replace',
            changes: replaceChanges,
          }),
        },
      ]),
    },
    { surfaceOp: 'append' },
  );
  const replaceOut = await penroTool.execute(
    {
      action: 'replace',
      changes: replaceChanges,
    },
    { callId: replaceCallId, agent },
  );
  assert.equal(replaceOut.status, 'replaced');
  // DSH logs tool/result after execute returns
  session.append(
    'tool/result',
    { turn: 2, step: 2, message: toolResultMsg(replaceCallId, replaceOut.text) },
    { surfaceOp: 'append' },
  );

  // Next step triggers agent/pre-step which commits surfaceOp replacements cleanly
  await runPreStep(agent, [], 2, 3);
  const derived = session.deriveMessages();

  // System prompt preserved at index 0, summary replaced [firstId..secondId], deletion replaced with compact tombstone, receipt replaced self-call at tail
  assert.equal(derived[0].role, 'system');
  assert.ok(derived.some((m) => m.role === 'user' && /<penro_summary/.test(m.content[0]?.text ?? '')));
  assert.ok(derived.some((m) => m.role === 'user' && /<penro_receipt>/.test(m.content[0]?.text ?? '')));
  // Self-consumed penro_context call, tool/result, and preceding stale notice must be shadowed off the live surface
  assert.ok(!derived.some((m) => m.role === 'tool' && m.toolCallId === replaceCallId));
  assert.ok(!derived.some((m) => m.role === 'assistant' && m.content.some((b: AnyObj) => b.id === replaceCallId)));
  assert.ok(!derived.some((m) => /STALE_NOTICE_BEFORE_REPLACE/.test(m.content[0]?.text ?? '')));
  // Original raw log remains append-only and intact
  assert.ok(session.rawEventCount > derived.length);
  // Plain-file archive on disk retains original evidence
  const archiveText = readFileSync(join(capturedCore!.archive, 'history.txt'), 'utf8');
  assert.match(archiveText, /empty CSV row 42/);

  // Simulate uninstalling Penro Loop: existing DSH surface keeps summaries intact and new turns continue natively
  await emit('agent/disposed', { agent });
  session.append('user/message', userMsg('Continuing natively after uninstall.'), { surfaceOp: 'append' });
  const afterUninstall = session.deriveMessages();
  assert.equal(afterUninstall.length, derived.length + 1);
  assert.ok(afterUninstall.some((m) => /<penro_summary/.test(m.content[0]?.text ?? '')));
  assert.equal(afterUninstall.at(-1)!.content[0].text, 'Continuing natively after uninstall.');
});

test('DSH /penro freeze keeps existing summaries, suppresses notices/offloads/replaces, and persists across reload', async (t) => {
  const { workspace, directory } = tmpSession(t);
  const { ctx, sections, tools, commands, emit, emitSync, runPreStep, runPostExecute } = createFakeCordis();
  const plugin = createDshPlugin({ dshHome: directory, usableWindow: 4000 });
  plugin.apply(ctx);

  const session = new FakeDshSession('dsh-freeze-1', workspace, (s, ev) => emitSync('session/event', s, ev), 8000);
  const agent = { session, options: { provider: 'mock', model: 'gpt-6-astra' } };
  await emit('agent/created', { agent, source: 'startup' });

  const penroCmd = commands.get('penro')!;
  assert.ok(penroCmd);
  const statusBefore = await penroCmd.handler({ agent, rawInput: 'status' });
  assert.equal(statusBefore.kind, 'success');
  assert.match(statusBefore.text, /\(active\)/);

  const presetRes = await penroCmd.handler({ agent, rawInput: 'preset paper-v1' });
  assert.equal(presetRes.kind, 'success');
  assert.match(presetRes.text, /paper-v1/);

  // Freeze session
  const freezeRes = await penroCmd.handler({ agent, rawInput: 'freeze' });
  assert.equal(freezeRes.kind, 'success');
  assert.equal(sections[0].text({ session }), '');

  // Pre-step passes new messages through untouched without injecting any Penro notice
  session.append('user/message', userMsg('Big prior context ' + 'x'.repeat(12000)), { surfaceOp: 'append' });
  session.append(
    'assistant/message',
    {
      turn: 1,
      step: 1,
      message: assistantMsg([{ type: 'text', text: 'done' }]),
      usage: { inputTokens: 3900, outputTokens: 100 },
    },
    { surfaceOp: 'append' },
  );
  const decision = await runPreStep(agent, [userMsg('Next turn while frozen')], 2, 1);
  assert.equal(decision.messages.length, 1);
  assert.equal(decision.messages[0].content[0].text, 'Next turn while frozen');

  // Tool post-execute skips offloading while frozen
  const hugeOut = 'line\n'.repeat(4000);
  const postFrozen = await runPostExecute(
    { name: 'bash', arguments: { command: 'cat big.log' }, agent },
    { isError: false, content: [{ type: 'text', text: hugeOut }] },
  );
  assert.equal(postFrozen.content, undefined);

  // penro_context replace rejects while frozen
  const penroTool = tools.get('penro_context')!;
  await assert.rejects(
    () => penroTool.execute({ action: 'replace', changes: [{ start_id: 'r000001', end_id: '@end', text: 'x' }] }, { callId: 'c2', agent }),
    /frozen/i,
  );

  // Unfreeze and verify post-execute skips already-spilled DSH output but offloads raw huge bash output
  const unfreezeRes = await penroCmd.handler({ agent, rawInput: 'unfreeze' });
  assert.equal(unfreezeRes.kind, 'success');
  const skippedSpill = await runPostExecute(
    { name: 'bash', arguments: { command: 'cat big.log' }, agent },
    { isError: false, content: [{ type: 'text', text: hugeOut + '\nFull output saved to: /tmp/spill.txt' }] },
  );
  assert.equal(skippedSpill.content, undefined);

  const offloaded = await runPostExecute(
    { name: 'bash', arguments: { command: 'cat big.log' }, agent },
    { isError: false, content: [{ type: 'text', text: hugeOut }] },
  );
  assert.ok(offloaded.content?.[0]?.text, 'large bash output should be offloaded once unfrozen');
  assert.ok(offloaded.content[0].text.length < hugeOut.length);
});

test('DSH native compaction checkpoint and publicMessage translation', async (t) => {
  const { workspace, directory } = tmpSession(t);
  const { ctx, emit, emitSync } = createFakeCordis();
  let capturedCore: PenroLoop | undefined;
  createDshPlugin({ dshHome: directory, onCore: (c) => { capturedCore = c; } }).apply(ctx);

  const session = new FakeDshSession('dsh-native-1', workspace, (s, ev) => emitSync('session/event', s, ev));
  const agent = { session, options: { provider: 'mock', model: 'gpt-6-astra' } };
  await emit('agent/created', { agent, source: 'startup' });

  const u1 = session.append('user/message', userMsg('Early prompt'), { surfaceOp: 'append' });
  const a1 = session.append(
    'assistant/message',
    { turn: 1, step: 1, message: assistantMsg([{ type: 'reasoning', text: 'hmm' }, { type: 'text', text: 'Early answer' }]) },
    { surfaceOp: 'append' },
  );
  const translated = publicMessage(a1.data.message, capturedCore!);
  assert.ok(Array.isArray(translated.content));
  assert.equal((translated.content as AnyObj[])[0].type, 'thinking');

  // Native dsh-compaction-basic commits a surfaceOp replacement checkpoint (DSH 0.3.0-rc.4 compact-checkpoint)
  session.append(
    'user/message',
    {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: 'Native compaction summary' }],
      source: { kind: 'compact-checkpoint', compactionId: 'cmp_1' },
    },
    {
      surfaceOp: { op: 'replace', startSeq: u1.seq, endSeq: a1.seq },
      sourceEventSeqs: [u1.seq, a1.seq],
    },
  );
  assert.equal(capturedCore!.status().native_compaction_count, 1);

  // observeUsage ignores malformed/negative payloads safely and normalizes missing cacheReadTokens to 0
  assert.equal(observeUsage(capturedCore!, undefined), false);
  assert.equal(observeUsage(capturedCore!, { inputTokens: -1, outputTokens: 10 }), false);
  assert.equal(observeUsage(capturedCore!, { inputTokens: 100, cacheReadTokens: 900, outputTokens: 10 }), true);
  assert.equal(observeUsage(capturedCore!, { inputTokens: 9000, outputTokens: 10 }), true);
  assert.equal(capturedCore!.status().cacheHitRate, 900 / 10000);
});

test('DSH protected host bootstrap anchors stay untouched on surface replacement and skip host-truncated reads', async (t) => {
  const { workspace, directory } = tmpSession(t);
  const { ctx, tools, emit, emitSync, runPreStep, runPostExecute } = createFakeCordis();
  let capturedCore: PenroLoop | undefined;
  createDshPlugin({ dshHome: directory, onCore: (c) => { capturedCore = c; } }).apply(ctx);

  const session = new FakeDshSession('dsh-anchors-1', workspace, (s, ev) => emitSync('session/event', s, ev));
  const agent = { session, options: { provider: 'mock', model: 'gpt-6-astra' } };
  await emit('agent/created', { agent, source: 'startup' });

  session.append(
    'system/message',
    { turn: 0, step: 0, message: { id: randomUUID(), role: 'system', content: [{ type: 'text', text: 'DSH system' }], source: { kind: 'system-prompt' } } },
    { surfaceOp: 'append' },
  );
  // Turn 1 user prompt followed immediately by DSH bootstrap anchors (AGENTS.md, runtime-context, skill-catalog)
  const u1 = session.append('user/message', userMsg('Inspect service.log'), { surfaceOp: 'append' });
  const aInst = session.append(
    'user/message',
    { id: randomUUID(), role: 'user', content: [{ type: 'text', text: '<system-reminder>AGENTS.md</system-reminder>' }], source: { kind: 'agent-instructions', form: 'instructions' } },
    { surfaceOp: 'append' },
  );
  const rCtx = session.append(
    'user/message',
    { id: randomUUID(), role: 'user', content: [{ type: 'text', text: '<system-reminder>runtime</system-reminder>' }], source: { kind: 'runtime-context', form: 'snapshot', sections: [] } },
    { surfaceOp: 'append' },
  );
  const sCat = session.append(
    'user/message',
    { id: randomUUID(), role: 'user', content: [{ type: 'text', text: '<system-reminder>skills</system-reminder>' }], source: { kind: 'skill-catalog', form: 'catalog' } },
    { surfaceOp: 'append' },
  );
  session.append(
    'assistant/message',
    { turn: 1, step: 1, message: assistantMsg([{ type: 'tool-call', id: 'b1', name: 'bash', arguments: '{"command":"cat service.log"}' }]) },
    { surfaceOp: 'append' },
  );
  session.append(
    'tool/result',
    { turn: 1, step: 1, message: toolResultMsg('b1', 'ERROR SKU-7741') },
    { surfaceOp: 'append' },
  );
  session.append(
    'assistant/message',
    { turn: 1, step: 2, message: assistantMsg([{ type: 'text', text: 'Found SKU-7741.' }]) },
    { surfaceOp: 'append' },
  );
  await runPreStep(agent, [userMsg('Now condense Turn 1.')], 2, 1);

  // Protected host anchors must NOT appear as PenroLoop groups
  const penroTool = tools.get('penro_context')!;
  const before = capturedCore!.view();
  assert.ok(!before.some((n) => JSON.stringify(n.messages ?? '').includes('AGENTS.md')));
  assert.ok(!before.some((n) => JSON.stringify(n.messages ?? '').includes('skills')));

  const callId = 'pc_rep_anchor';
  const replaceChanges = [{ start_id: before[0].id, end_id: before[2].id, text: 'Turn 1: found SKU-7741.' }];
  session.append(
    'assistant/message',
    { turn: 2, step: 1, message: assistantMsg([{ type: 'tool-call', id: callId, name: 'penro_context', arguments: JSON.stringify({ action: 'replace', changes: replaceChanges }) }]) },
    { surfaceOp: 'append' },
  );
  const res = await penroTool.execute({ action: 'replace', changes: replaceChanges }, { callId, agent });
  session.append('tool/result', { turn: 2, step: 1, message: toolResultMsg(callId, res.text) }, { surfaceOp: 'append' });

  await runPreStep(agent, [], 2, 2);

  // All 3 DSH bootstrap anchors AND tiny u1 ahead of them stay untouched on the surface
  const surface = session.surface.nodes;
  assert.ok(surface.includes(u1.seq));
  assert.ok(surface.includes(aInst.seq));
  assert.ok(surface.includes(rCtx.seq));
  assert.ok(surface.includes(sCat.seq));
  assert.ok(session.deriveMessages().some((m) => /<penro_summary/.test(m.content[0]?.text ?? '')));

  // Next sync must NOT resurrect u1 as a duplicate unreplaced group (covered by summary!)
  await runPreStep(agent, [userMsg('Follow up')], 3, 1);
  const after = capturedCore!.view();
  assert.ok(!after.some((n) => n.id === before[0].id));
  assert.ok(after.some((n) => n.text?.includes('Turn 1: found SKU-7741.')));

  // Host-truncated read/bash outputs with <path> or omitted-lines hints are skipped by Penro offload
  const hugeHostTruncated = '<path>/tmp/service.log</path>\n' + 'x'.repeat(25000) + '\n[read this file directly for omitted lines.]';
  const post = await runPostExecute(
    { name: 'read', arguments: { file_path: 'service.log' }, agent },
    { isError: false, content: [{ type: 'text', text: hugeHostTruncated }] },
  );
  assert.equal(post.content, undefined);
});

async function callRoute(route: AnyObj, method: string, url: string, body?: unknown, peer?: AnyObj) {
  const headers: Record<string, string> = {};
  let statusCode = 200;
  let rawBody = '';
  const res = {
    set statusCode(code: number) {
      statusCode = code;
    },
    get statusCode() {
      return statusCode;
    },
    setHeader(k: string, v: string) {
      headers[k.toLowerCase()] = v;
    },
    end(data = '') {
      rawBody = String(data);
    },
  };
  const payload = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))];
  const req = {
    method,
    url,
    async *[Symbol.asyncIterator]() {
      for (const chunk of payload) yield chunk;
    },
  };
  await route.handler(req, res, peer);
  return { statusCode, headers, json: JSON.parse(rawBody) };
}

test('DSH Web UI routes serve status snapshots, hydrate historical usage, handle freeze/preset actions, and client bundle registers composer.dock pill', async (t) => {
  const { workspace, directory } = tmpSession(t);
  const { ctx, routes, emit, emitSync } = createFakeCordis();
  createDshPlugin({ dshHome: directory, usableWindow: 4000 }).apply(ctx);

  const statusRoute = routes.get('/api/penro-loop/status');
  const actionRoute = routes.get('/api/penro-loop/action');
  assert.ok(statusRoute, 'status route should register on webServer');
  assert.ok(actionRoute, 'action route should register on webServer');

  // Missing sessionId returns 400
  const bad = await callRoute(statusRoute, 'GET', '/api/penro-loop/status');
  assert.equal(bad.statusCode, 400);

  // Ready snapshot before session starts
  const ready = await callRoute(statusRoute, 'GET', '/api/penro-loop/status?sessionId=dsh-web-1');
  assert.equal(ready.statusCode, 200);
  assert.equal(ready.json.ready, true);
  assert.equal(ready.json.preset, 'latest');
  assert.equal(ready.json.frozen, false);

  // Active session with usage updates live snapshot
  const session = new FakeDshSession('dsh-web-1', workspace, (s, ev) => emitSync('session/event', s, ev), 128000);
  const agent = { session, options: { provider: 'mock', model: 'gpt-6-astra' } };
  await emit('agent/created', { agent, source: 'startup' });
  session.append(
    'assistant/message',
    {
      turn: 1,
      step: 1,
      message: assistantMsg([{ type: 'text', text: 'hello' }]),
      usage: { inputTokens: 1200, cacheReadTokens: 8800, cacheWriteTokens: 0, outputTokens: 200 },
    },
    { surfaceOp: 'append' },
  );

  const live = await callRoute(statusRoute, 'GET', '/api/penro-loop/status?sessionId=dsh-web-1');
  assert.equal(live.statusCode, 200);
  assert.equal(live.json.ready, false);
  assert.equal(live.json.status.input, 10000);
  assert.equal(live.json.status.requests, 1);

  // One-click preset switch and freeze/unfreeze via POST /api/penro-loop/action
  const switched = await callRoute(actionRoute, 'POST', '/api/penro-loop/action', {
    sessionId: 'dsh-web-1',
    action: 'preset',
    preset: 'paper-v1',
  });
  assert.equal(switched.statusCode, 200);
  assert.equal(switched.json.preset, 'paper-v1');

  const frozen = await callRoute(actionRoute, 'POST', '/api/penro-loop/action', {
    sessionId: 'dsh-web-1',
    action: 'freeze',
  });
  assert.equal(frozen.statusCode, 200);
  assert.equal(frozen.json.frozen, true);

  const resumed = await callRoute(actionRoute, 'POST', '/api/penro-loop/action', {
    sessionId: 'dsh-web-1',
    action: 'unfreeze',
  });
  assert.equal(resumed.statusCode, 200);
  assert.equal(resumed.json.frozen, false);

  const unsupported = await callRoute(actionRoute, 'POST', '/api/penro-loop/action', {
    sessionId: 'dsh-web-1',
    action: 'noop',
  });
  assert.equal(unsupported.statusCode, 400);

  // Load integrations/dsh-client.js in a minimal browser ModuleLoader sandbox
  const bundleSrc = readFileSync(new URL('../integrations/dsh-client.js', import.meta.url), 'utf8');
  let registeredDef: AnyObj | undefined;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(def: AnyObj) {
          registeredDef = def;
        },
      },
    },
  };
  vm.runInNewContext(bundleSrc, sandbox);
  assert.equal(registeredDef?.id, 'penro-loop');
  assert.equal(typeof registeredDef?.factory, 'function');

  const fakeReact = {
    createElement: (...args: unknown[]) => args,
    useState: (v: unknown) => [v, () => {}],
    useEffect: () => {},
    useCallback: (fn: unknown) => fn,
    useRef: (v: unknown) => ({ current: v }),
  };
  const mod = registeredDef!.factory((id: string) => {
    if (id === 'react') return fakeReact;
    if (id === 'react-dom') return { createPortal: (node: unknown) => node };
    throw new Error(`Unexpected require: ${id}`);
  });
  assert.equal(mod.name, 'penro-loop-ui');
  assert.deepEqual(Array.from(mod.inject), ['slots']);

  const slotRegistrations: AnyObj[] = [];
  mod.apply({
    slots: {
      inject(slotName: string, fn: () => unknown) {
        assert.equal(slotName, 'conversation.composer.dock');
        return fn();
      },
      register(meta: AnyObj, component: unknown) {
        slotRegistrations.push({ meta, component });
        return () => {};
      },
    },
  });
  assert.equal(slotRegistrations.length, 1);
  assert.equal(slotRegistrations[0].meta.name, 'conversation.composer.dock');
  assert.equal(slotRegistrations[0].meta.id, 'penro-loop-status');
  assert.equal(typeof slotRegistrations[0].component, 'function');

  // Re-attaching a fresh plugin instance to an existing persisted session hydrates historical usage and persisted preset
  const fresh = createFakeCordis();
  fresh.ctx.sessions = new Map([[session.id, session]]);
  createDshPlugin({ dshHome: directory, usableWindow: 4000 }).apply(fresh.ctx);
  const rehydrated = await callRoute(fresh.routes.get('/api/penro-loop/status')!, 'GET', '/api/penro-loop/status?sessionId=dsh-web-1');
  assert.equal(rehydrated.statusCode, 200);
  assert.equal(rehydrated.json.status.input, 10000);
  assert.equal(rehydrated.json.status.requests, 1);
  assert.equal(rehydrated.json.preset, 'paper-v1');
});

test('DSH surface-order parallel tool pruning, host reminders, mid-surface system protection, and fork resilience', async (t) => {
  const { workspace, directory } = tmpSession(t);
  const { ctx, tools, emit, emitSync, runPreStep, runPostExecute } = createFakeCordis();
  let capturedCore: PenroLoop | undefined;
  createDshPlugin({ dshHome: directory, onCore: (c) => { capturedCore = c; } }).apply(ctx);

  const session = new FakeDshSession('dsh-integrity-1', workspace, (s, ev) => emitSync('session/event', s, ev));
  const agent = { session, options: { provider: 'mock', model: 'gpt-6-astra' } };
  await emit('agent/created', { agent, source: 'startup' });

  // Parallel tool call A+B where DSH native pruner rewrites result A to a higher seq while keeping surface position before B
  session.append('user/message', userMsg('Inspect both files'), { surfaceOp: 'append' });
  session.append(
    'assistant/message',
    {
      turn: 1,
      step: 1,
      message: assistantMsg([
        { type: 'tool-call', id: 'call_a', name: 'bash', arguments: '{"command":"cat a.txt"}' },
        { type: 'tool-call', id: 'call_b', name: 'bash', arguments: '{"command":"cat b.txt"}' },
      ]),
    },
    { surfaceOp: 'append' },
  );
  const resA = session.append(
    'tool/result',
    { turn: 1, step: 1, message: toolResultMsg('call_a', 'raw A output') },
    { surfaceOp: 'append' },
  );
  session.append(
    'tool/result',
    { turn: 1, step: 1, message: toolResultMsg('call_b', 'raw B output') },
    { surfaceOp: 'append' },
  );
  // Native tool-result pruner replaces resA in-place with a newer seq > resB.seq
  session.append(
    'tool/result',
    { turn: 1, step: 1, message: toolResultMsg('call_a', '[pruned A]') },
    { surfaceOp: { op: 'replace', startSeq: resA.seq, endSeq: resA.seq }, sourceEventSeqs: [resA.seq] },
  );
  // Mid-conversation system update + latest genuine human request + DSH repeat-tool-reminder
  const midSys = session.append(
    'system/message',
    { turn: 2, step: 0, message: { id: randomUUID(), role: 'system', content: [{ type: 'text', text: 'Updated host system rule' }], source: { kind: 'system-prompt' } } },
    { surfaceOp: 'append' },
  );
  session.append('user/message', userMsg('Keep this latest human instruction!'), { surfaceOp: 'append' });
  session.append(
    'user/message',
    {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: 'Avoid repeating the same tool call.' }],
      source: { kind: 'repeat-tool-reminder', form: 'notice', summary: 'bash × 3' },
    },
    { surfaceOp: 'append' },
  );
  await runPreStep(agent, [], 2, 1);

  const penroTool = tools.get('penro_context')!;
  const before = capturedCore!.view();
  // Mid-conversation system message must NOT appear as a selectable Penro node
  assert.ok(!before.some((n) => JSON.stringify(n.messages ?? '').includes('Updated host system rule')));

  // Attempting to delete the latest human instruction MUST fail even though repeat-tool-reminder sits after it
  const humanNode = before.find((n) => JSON.stringify(n.messages ?? '').includes('Keep this latest human instruction!'))!;
  assert.ok(humanNode);
  const badDelCallId = 'pc_del_human';
  session.append(
    'assistant/message',
    { turn: 2, step: 1, message: assistantMsg([{ type: 'tool-call', id: badDelCallId, name: 'penro_context', arguments: '{}' }]) },
    { surfaceOp: 'append' },
  );
  await assert.rejects(
    () => penroTool.execute({ action: 'replace', changes: [{ start_id: humanNode.id, text: null }] }, { callId: badDelCallId, agent }),
    /Latest user request is protected/,
  );
  session.append('tool/result', { turn: 2, step: 1, message: toolResultMsg(badDelCallId, 'error', true) }, { surfaceOp: 'append' });

  // Compressing the parallel tool group must replace BOTH pruned result A AND result B (no orphaned tool result!)
  const parallelGroup = before.find((n) => JSON.stringify(n.messages ?? '').includes('cat a.txt'))!;
  const okCallId = 'pc_fold_parallel';
  const okChanges = [{ start_id: parallelGroup.id, text: 'Checked a.txt and b.txt.' }];
  session.append(
    'assistant/message',
    { turn: 2, step: 2, message: assistantMsg([{ type: 'tool-call', id: okCallId, name: 'penro_context', arguments: '{}' }]) },
    { surfaceOp: 'append' },
  );
  const out = await penroTool.execute({ action: 'replace', changes: okChanges }, { callId: okCallId, agent });
  session.append('tool/result', { turn: 2, step: 2, message: toolResultMsg(okCallId, out.text) }, { surfaceOp: 'append' });

  // Simulate process restart BEFORE next agent/pre-step flushes pendingCommit: persisted pendingCommit must recover & flush cleanly!
  const restarted = createFakeCordis();
  createDshPlugin({ dshHome: directory }).apply(restarted.ctx);
  await restarted.runPreStep({ session, options: { provider: 'mock', model: 'gpt-6-astra' } }, [], 2, 3);
  const derived = session.deriveMessages();
  assert.ok(!derived.some((m) => m.role === 'tool' && (m.toolCallId === 'call_a' || m.toolCallId === 'call_b')), 'neither parallel result may be orphaned');
  assert.ok(session.surface.nodes.includes(midSys.seq), 'mid-conversation system message stays intact');
  assert.ok(derived.some((m) => /<penro_summary/.test(m.content[0]?.text ?? '')));

  // Real DSH 0.3.0-rc.4 spill footers are skipped without double-offloading
  const hugeSpill = 'x'.repeat(25000) + '\n\n(25000 bytes omitted. Full formatted result stored at: /tmp/spill.txt. Use read.)';
  const postSpill = await runPostExecute(
    { name: 'bash', arguments: { command: 'cat big.log' }, agent },
    { isError: false, content: [{ type: 'text', text: hugeSpill }] },
  );
  assert.equal(postSpill.content, undefined);

  const hugeBashTrunc = 'x'.repeat(25000) + '\n[output truncated; full output: /tmp/bash.log]';
  const postBashTrunc = await runPostExecute(
    { name: 'bash', arguments: { command: 'cat big.log' }, agent },
    { isError: false, content: [{ type: 'text', text: hugeBashTrunc }] },
  );
  assert.equal(postBashTrunc.content, undefined);

  // Forked child session inheriting a parent's <penro_summary> (unknown replacementId) must NOT throw on sync
  const forkSession = new FakeDshSession('dsh-fork-child', workspace, (s, ev) => emitSync('session/event', s, ev));
  (forkSession as AnyObj).inheritedEventCount = 2;
  forkSession.append(
    'user/message',
    {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: '<penro_summary id="x000099">Inherited summary from parent</penro_summary>' }],
      source: { kind: 'penro-loop', replacementId: 'x000099' },
    },
    { surfaceOp: 'append' },
  );
  // Inherited assistant event (seq 1 < inheritedEventCount 2) must not be replayed as child usage
  forkSession.append(
    'assistant/message',
    { turn: 1, step: 1, message: assistantMsg([{ type: 'text', text: 'parent reply' }]), usage: { inputTokens: 50000, outputTokens: 100 } },
    { surfaceOp: 'append' },
  );
  const forkCordis = createFakeCordis();
  let forkCore: PenroLoop | undefined;
  createDshPlugin({ dshHome: directory, onCore: (c) => { forkCore = c; } }).apply(forkCordis.ctx);
  await forkCordis.runPreStep({ session: forkSession, options: { provider: 'mock', model: 'gpt-6-astra' } }, [userMsg('Child prompt')], 2, 1);
  assert.equal(forkCore!.status().requests, 0);
});

test('DSH isolation, reload disposers, owner auth, watermarked hydration, and urgent/throttle notices', async (t) => {
  const { workspace, directory } = tmpSession(t);
  const { ctx, routes, emitSync, runPreStep } = createFakeCordis();
  const plugin = createDshPlugin({ dshHome: directory, reserveTokens: 8000 });
  plugin.apply(ctx);

  // Reloading plugin after Cordis effect disposal must NOT throw duplicate route error
  ctx.disposeAll();
  plugin.apply(ctx);
  const statusRoute = routes.get('/api/penro-loop/status')!;
  const actionRoute = routes.get('/api/penro-loop/action')!;

  // Non-owner peer is rejected with 403
  const forbidden = await callRoute(statusRoute, 'GET', '/api/penro-loop/status?sessionId=s1', undefined, {
    principal: { kind: 'guest' },
  });
  assert.equal(forbidden.statusCode, 403);

  // Invalid sessionId returns 400 and unknown sessionId on POST returns 404 (no directory created)
  const badId = await callRoute(statusRoute, 'GET', '/api/penro-loop/status?sessionId=../escape');
  assert.equal(badId.statusCode, 400);
  const missingSession = await callRoute(actionRoute, 'POST', '/api/penro-loop/action', {
    sessionId: 'nonexistent-session',
    action: 'preset',
    preset: 'paper-v1',
  });
  assert.equal(missingSession.statusCode, 404);

  // Cross-session preset isolation: changing preset on session A never mutates session B
  const sessA = new FakeDshSession('iso-a', workspace, (s, ev) => emitSync('session/event', s, ev), 8000);
  const sessB = new FakeDshSession('iso-b', workspace, (s, ev) => emitSync('session/event', s, ev), 8000);
  ctx.sessions = new Map([
    [sessA.id, sessA],
    [sessB.id, sessB],
  ]);
  // Verify reserveTokens === rawWindow (8000 === 8000) does NOT fall back to 112000
  const actA = await callRoute(actionRoute, 'POST', '/api/penro-loop/action', {
    sessionId: 'iso-a',
    action: 'preset',
    preset: 'experimental',
  });
  assert.equal(actA.statusCode, 200);
  assert.equal(actA.json.preset, 'experimental');
  const snapB = await callRoute(statusRoute, 'GET', '/api/penro-loop/status?sessionId=iso-b');
  assert.equal(snapB.json.preset, 'latest', 'session B must keep default preset');

  // First event initializing state via session/event must NOT double-count requests (watermark check)
  const sessC = new FakeDshSession('iso-c', workspace, (s, ev) => emitSync('session/event', s, ev), 8000);
  ctx.sessions.set(sessC.id, sessC);
  sessC.append(
    'assistant/message',
    { turn: 1, step: 1, message: assistantMsg([{ type: 'text', text: 'first' }]), usage: { inputTokens: 7800, outputTokens: 100 } },
    { surfaceOp: 'append' },
  );
  const snapC = await callRoute(statusRoute, 'GET', '/api/penro-loop/status?sessionId=iso-c');
  assert.equal(snapC.json.status.requests, 1, 'must count initial assistant event once, not twice');

  // Durable notices are throttled per turn and urgent ("Context space is low") is classified as urgent
  const urgentSess = new FakeDshSession('iso-urgent', workspace, (s, ev) => emitSync('session/event', s, ev), 10000);
  ctx.sessions.set(urgentSess.id, urgentSess);
  const urgentAgent = { session: urgentSess, options: { provider: 'mock', model: 'gpt-6-astra' } };
  urgentSess.append('user/message', userMsg('Big obsolete turn ' + 'word '.repeat(2500)), { surfaceOp: 'append' });
  urgentSess.append(
    'assistant/message',
    { turn: 1, step: 1, message: assistantMsg([{ type: 'text', text: 'turn 1 complete' }]), usage: { inputTokens: 6000, outputTokens: 100 } },
    { surfaceOp: 'append' },
  );
  urgentSess.append('user/message', userMsg('Current active request'), { surfaceOp: 'append' });
  urgentSess.append(
    'assistant/message',
    { turn: 2, step: 1, message: assistantMsg([{ type: 'text', text: 'working' }]), usage: { inputTokens: 9600, outputTokens: 100 } },
    { surfaceOp: 'append' },
  );
  const dec1 = await runPreStep(urgentAgent, [userMsg('Continue')], 3, 1);
  assert.equal(dec1.messages.length, 2, 'first step of turn 3 appends one urgent notice');
  const snapUrgent = await callRoute(statusRoute, 'GET', '/api/penro-loop/status?sessionId=iso-urgent');
  assert.equal(snapUrgent.json.noticeKind, 'urgent');
  // Back-to-back pre-step with no intervening work must not stack a duplicate tail notice
  const dec2 = await runPreStep(urgentAgent, [], 3, 2);
  assert.equal(dec2.messages.length, 0, 'back-to-back tail notice must not stack');
});

test('DSH client script resets busy and guards stale actions across session switches', () => {
  const source = readFileSync(join(process.cwd(), 'integrations', 'dsh-client.js'), 'utf8');
  assert.match(source, /const actionGenRef = useRef\(0\)/);
  assert.match(source, /actionGenRef\.current \+= 1;[\s\S]*setBusy\(false\);/);
  assert.match(source, /sessionRef\.current === targetSession && actionGenRef\.current === actionGen\) setBusy\(false\)/);
});

test('DSH penro_context handles empty placeholders and reports actionable errors on conflicting args', async (t) => {
  const { workspace, directory } = tmpSession(t);
  const { ctx, tools, emitSync } = createFakeCordis();
  let capturedCore: any;
  createDshPlugin({ dshHome: directory, onCore: (core) => (capturedCore = core) }).apply(ctx);
  const penroTool = tools.get('penro_context')!;
  const session = new FakeDshSession('dsh-arg-check', workspace, (s, ev) => emitSync('session/event', s, ev));
  const agent = { session, options: { provider: 'mock', model: 'gpt-6-astra' } };
  for (const [args, pattern] of [
    [{ action: 'replace', queries: ['old'], changes: [] }, /action="replace" requires "changes", not "queries"/],
    [{ action: 'find', changes: [{ start_id: 'r000001', text: 'x' }] }, /action="find" requires "queries", not "changes"/],
    [{ action: 'find', queries: ['old'], changes: [{ start_id: 'r000001', text: 'x' }] }, /omit "changes" when action is "find"/],
    [{ action: 'find', queries: ['old'], extra: true }, /unexpected field\(s\) "extra" \(allowed: action, queries, changes\)/],
  ] as const) await assert.rejects(penroTool.execute(args, { callId: 'c-bad', agent }), pattern);

  for (const changes of [null, []] as const) {
    const findArgs = Object.freeze({ action: 'find', queries: ['old'], changes });
    assert.equal((await penroTool.execute(findArgs, { callId: 'c-find', agent })).status, 'context_lookup');
    assert.equal(findArgs.changes, changes);
  }

  session.append('user/message', userMsg('Analyze logs'), { surfaceOp: 'append' });
  session.append('assistant/message', { turn: 1, step: 1, message: assistantMsg([{ type: 'text', text: 'Verbose log output' }]) }, { surfaceOp: 'append' });
  session.append('tool/result', { turn: 1, step: 2, message: toolResultMsg('orphan_call', 'orphan output') }, { surfaceOp: 'append' });
  session.append('user/message', userMsg('Continue'), { surfaceOp: 'append' });

  const lookup = await penroTool.execute({ action: 'find', queries: ['Verbose log output'], changes: [] }, { callId: 'dsh-find', agent });
  const targetId = lookup.text.match(/\b(r\d{6,})\b/)?.[1];
  const orphanId = capturedCore.view().find((n: any) => n.messages?.some((m: any) => m.resultFor === 'orphan_call'))?.id;
  assert.ok(targetId && orphanId);

  // Inherited prototype queries/changes must be ignored by DSH execute().
  await assert.rejects(
    penroTool.execute(Object.assign(Object.create({ queries: ['Verbose log output'] }), { action: 'find' }), { callId: 'inh-find', agent }),
    /Supply 1–8 nonempty literal search phrases/,
  );
  await assert.rejects(
    penroTool.execute(Object.assign(Object.create({ changes: [{ start_id: targetId, text: 'leaked' }] }), { action: 'replace' }), { callId: 'inh-replace', agent }),
    /No selected changes/,
  );

  // Inherited end_id must be ignored by DSH preflightRequestedChanges (spanning into orphanId fails tool-pair closure).
  const callId = 'dsh-strict-replace';
  const change = Object.freeze(
    Object.assign(Object.create({ end_id: orphanId }), {
      start_id: targetId,
      text: 'Logs summarized.',
      correction: false,
      override: false,
    }),
  );
  const replaceArgs = Object.freeze({ action: 'replace', queries: null, changes: Object.freeze([change]) });
  session.append(
    'assistant/message',
    { turn: 2, step: 1, message: assistantMsg([{ type: 'tool-call', id: callId, name: 'penro_context', arguments: JSON.stringify(replaceArgs) }]) },
    { surfaceOp: 'append' },
  );
  const firstRes = await penroTool.execute(replaceArgs, { callId, agent });
  assert.equal(firstRes.status, 'replaced');
  assert.equal(replaceArgs.queries, null);
  session.append('tool/result', { turn: 2, step: 1, message: toolResultMsg(callId, firstRes.text) }, { surfaceOp: 'append' });

  // Getter TOCTOU guard: end_id is snapshotted once so DSH preflight and archive normalization cannot diverge.
  session.append('assistant/message', { turn: 2, step: 2, message: assistantMsg([{ type: 'text', text: 'More logs' }]) }, { surfaceOp: 'append' });
  session.append('user/message', userMsg('Next step'), { surfaceOp: 'append' });
  const lookup2 = await penroTool.execute({ action: 'find', queries: ['More logs'] }, { callId: 'dsh-find-2', agent });
  const targetId2 = lookup2.text.match(/\b(r\d{6,})\b/)?.[1];
  assert.ok(targetId2);
  let endIdReads = 0;
  const getterChange: Record<string, unknown> = { start_id: targetId2, text: 'Condensed more logs.' };
  Object.defineProperty(getterChange, 'end_id', {
    enumerable: true,
    get() {
      endIdReads++;
      return endIdReads === 1 ? targetId2 : orphanId;
    },
  });
  const callId2 = 'dsh-getter-replace';
  const getterArgs = { action: 'replace', changes: [getterChange] };
  session.append(
    'assistant/message',
    { turn: 3, step: 1, message: assistantMsg([{ type: 'tool-call', id: callId2, name: 'penro_context', arguments: JSON.stringify({ action: 'replace', changes: [{ start_id: targetId2, end_id: targetId2, text: 'Condensed more logs.' }] }) }]) },
    { surfaceOp: 'append' },
  );
  assert.equal((await penroTool.execute(getterArgs, { callId: callId2, agent })).status, 'replaced');
  assert.equal(endIdReads, 1);
});

function pruneResult(session: FakeDshSession, seq: number, text: string): AnyObj {
  const original = session.eventAt(seq);
  assert.equal(original.type, 'tool/result');
  session.append('compaction/prune', { shadowedRange: { start: seq, end: seq }, shadowedSeqs: [seq] });
  return session.append('tool/result', {
    ...original.data,
    message: { ...original.data.message, content: [{ type: 'text', text }] },
  }, { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] });
}

function checkpoint(session: FakeDshSession, startSeq: number, endSeq: number): AnyObj {
  const nodes = session.surface.nodes;
  const sourceEventSeqs = nodes.slice(nodes.indexOf(startSeq), nodes.indexOf(endSeq) + 1);
  return session.append('user/message', {
    ...userMsg('Native checkpoint'), source: { kind: 'compact-checkpoint' },
  }, { surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs });
}

function rewriteFixture(t: Parameters<typeof tmpSession>[0], attach = true) {
  const { workspace, directory } = tmpSession(t);
  let cordis = createFakeCordis();
  let core: PenroLoop;
  const session = new FakeDshSession('dsh-rewrite', workspace, (s, ev) => cordis.emitSync('session/event', s, ev));
  const agent = { session };
  const install = () => {
    createDshPlugin({ dshHome: directory, onCore: (c) => { core = c; } }).apply(cordis.ctx);
    cordis.ctx.sessions = new Map([[session.id, session]]);
  };
  if (attach) install();
  const appendAssistant = (content: AnyObj[]) => session.append('assistant/message', {
    turn: 1, step: 1, message: assistantMsg(content),
  }, { surfaceOp: 'append' });
  const appendResult = (callId: string, text: string) => session.append('tool/result', {
    turn: 1, step: 1, message: toolResultMsg(callId, text),
  }, { surfaceOp: 'append' });
  const preStep = () => cordis.runPreStep(agent, []);
  const replace = async (callId: string, changes: AnyObj[], landResult = true) => {
    appendAssistant([{ type: 'tool-call', id: callId, name: 'penro_context', arguments: '{}' }]);
    const out = await cordis.tools.get('penro_context')!.execute({ action: 'replace', changes }, { callId, agent });
    assert.equal(out.status, 'replaced');
    if (landResult) appendResult(callId, out.text);
    return out;
  };
  const stateFile = () => join(core.archive, 'dsh-state.json');
  return {
    session, agent, install, appendAssistant, appendResult, preStep, replace, stateFile,
    pending: () => JSON.parse(readFileSync(stateFile(), 'utf8')).pendingCommit,
    get cordis() { return cordis; },
    get core() { return core; },
    restart() {
      cordis.ctx.disposeAll();
      cordis = createFakeCordis();
      install();
    },
    async status() {
      const route = cordis.routes.get('/api/penro-loop/status')!;
      return (await callRoute(route, 'GET', `/api/penro-loop/status?sessionId=${session.id}`)).json.status;
    },
    async learning() {
      const status = await this.status();
      return {
        ratio: status.ewma_summary_ratio,
        localCompactions: status.local_compaction_count,
        savedTokens: status.savedTokens,
        appendCount: status.append_count,
        foldCount: status.fold_count,
        deleteCount: status.delete_count,
      };
    },
  };
}

test('DSH same-ID parallel prunes after sync keep one raw group and readable evidence', async (t) => {
  const f = rewriteFixture(t);
  f.appendAssistant([
    { type: 'tool-call', id: 'call_a', name: 'bash', arguments: '{}' },
    { type: 'tool-call', id: 'call_b', name: 'bash', arguments: '{}' },
  ]);
  const a = f.appendResult('call_a', 'Unpruned A evidence');
  const b = f.appendResult('call_b', 'Unpruned B evidence');
  await f.preStep();
  const [original] = f.core.view();
  const history = join(f.core.archive, 'history.txt');
  const text = readFileSync(history, 'utf8');
  const a2 = pruneResult(f.session, a.seq, 'Pruned A');
  await f.preStep();
  const a3 = pruneResult(f.session, a2.seq, 'Pruned A again');
  pruneResult(f.session, b.seq, 'Pruned B');
  await f.preStep();
  assert.equal(f.core.view().length, 1);
  assert.equal(f.core.view()[0].id, original.id);
  assert.equal(f.core.view()[0].messages?.length, 3);
  assert.equal(Object.hasOwn(f.core.view()[0].messages![1], 'representationDowngrade'), false);
  assert.deepEqual(f.core.sources(original.id), original.messages);
  assert.equal(a3.data.message.id, a.data.message.id);
  assert.ok(f.core.find(['Pruned A again']).some(n => n.id === original.id));
  assert.equal(readFileSync(history, 'utf8'), text);
  const facts = readFileSync(join(f.core.archive, 'history.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual([...new Set(facts.filter(e => e.kind === 'original').map(e => e.id))], [original.id]);
  await f.replace('pc_pruned', [{ start_id: original.id, text: 'Inspected both files' }]);
  await f.preStep();
  assert.ok(f.session.deriveMessages().some(m => m.source?.replacementId));
  assert.ok(!f.session.deriveMessages().some(m => m.role === 'tool'));
});

test('DSH image/offload revises the same seq and raw group without duplicating readable facts', async (t) => {
  const f = rewriteFixture(t);
  const message = userMsg('Image evidence');
  message.content.push({ type: 'image', mimeType: 'image/png', data: 'small-image' });
  message.content.push({ type: 'image', mimeType: 'image/png', data: 'second-image' });
  const event = f.session.append('user/message', message, { surfaceOp: 'append' });
  await f.preStep();
  const [before] = f.core.view();
  const path = join(f.core.archive, 'history.txt');
  const history = readFileSync(path, 'utf8');
  const generation = f.session.surface;
  f.session.applyImageOffload(event.seq, [0]);
  assert.deepEqual(f.session.surface.nodes, generation.nodes);
  assert.equal(f.session.surface.replaceGeneration, generation.replaceGeneration);
  assert.equal(f.session.surface.contentGeneration, generation.contentGeneration + 1);
  await f.preStep();
  const [after] = f.core.view();
  assert.equal(after.id, before.id);
  assert.equal(after.messages?.[0].id, message.id);
  assert.match(JSON.stringify(after.messages), /"offloaded":true/);
  assert.equal(Object.hasOwn(after.messages![0], 'representationDowngrade'), false);
  assert.equal(readFileSync(path, 'utf8'), history);
  f.restart();
  await f.preStep();
  assert.deepEqual(f.core.view(), [after]);
  f.session.append('user/message', userMsg('Next request'), { surfaceOp: 'append' });
  await f.preStep();
  await f.replace('pc_image', [{ start_id: before.id, text: 'Inspected images' }]);
  f.session.applyImageOffload(event.seq, [1]);
  await f.preStep();
  assert.ok(f.session.deriveMessages().some(m => m.source?.replacementId));
  assert.equal(JSON.parse(readFileSync(f.stateFile(), 'utf8')).pendingCommit, undefined);
});

test('DSH pending endpoints follow consecutive host prunes across restart and commit idempotently', async (t) => {
  const f = rewriteFixture(t);
  f.appendAssistant([{ type: 'tool-call', id: 'call_a', name: 'bash', arguments: '{}' }]);
  const result = f.appendResult('call_a', 'Original result');
  await f.preStep();
  await f.replace('pc_pending', [{ start_id: f.core.view()[0].id, text: 'Retain result' }]);
  const pendingFile = f.stateFile();
  const persisted = readFileSync(pendingFile, 'utf8');
  const pending = JSON.parse(persisted).pendingCommit;
  assert.ok(pending.txId);
  assert.ok(pending.policyCommit);
  assert.equal((await f.status()).local_compaction_count, 0);
  assert.equal(pending.edits[0].endSeq, result.seq);
  assert.equal(pending.edits[0].expectedMessageIds.at(-1), result.data.message.id);
  assert.equal(typeof pending.replaceGeneration, 'number');
  assert.equal(typeof pending.contentGeneration, 'number');
  const revised = pruneResult(f.session, result.seq, 'Pruned once');
  const last = pruneResult(f.session, revised.seq, 'Pruned twice');
  f.restart();
  await f.preStep();
  assert.ok(!f.session.surface.nodes.includes(last.seq));
  assert.equal(JSON.parse(readFileSync(pendingFile, 'utf8')).pendingCommit, undefined);
  assert.equal(f.session.batchAppends, 1);
  assert.equal((await f.status()).local_compaction_count, 1);

  // Crash after the DSH batch committed but before clearing the persisted intent.
  const eventCount = f.session.rawEventCount;
  writeFileSync(pendingFile, persisted);
  f.restart();
  await f.preStep();
  assert.equal(f.session.rawEventCount, eventCount);
  assert.equal(f.session.batchAppends, 1);
  assert.equal((await f.status()).local_compaction_count, 1);
  assert.equal(JSON.parse(readFileSync(pendingFile, 'utf8')).pendingCommit, undefined);
});

test('DSH native checkpoint reconciles a shadowed pending member and restores unaffected raw ranges', async (t) => {
  const f = rewriteFixture(t);
  const first = f.appendAssistant([{ type: 'text', text: 'First evidence ' + 'word '.repeat(1200) }]);
  f.appendAssistant([{ type: 'text', text: 'Second evidence' }]);
  f.appendAssistant([{ type: 'text', text: 'Third evidence' }]);
  await f.preStep();
  const [a, b, c] = f.core.view();
  const before = await f.learning();
  await f.replace('pc_stale', [
    { start_id: a.id, end_id: b.id, text: 'First planned summary' },
    { start_id: c.id, text: 'Second planned summary' },
  ]);
  assert.ok(f.pending().policyCommit.savedTokens > 0);
  assert.deepEqual(await f.learning(), before);
  checkpoint(f.session, first.seq, first.seq);
  assert.deepEqual(await f.learning(), before);
  assert.equal(JSON.parse(readFileSync(f.stateFile(), 'utf8')).pendingCommit, undefined);
  assert.equal(f.core.status().native_compaction_count, 1);
  assert.equal((await f.status()).local_compaction_count, 0);
  assert.equal((await f.status()).savedTokens, 0);
  await f.preStep();
  assert.ok(f.core.view().some(n => n.id === b.id));
  assert.ok(f.core.view().some(n => n.id === c.id));
  assert.ok(!f.core.view().some(n => n.text?.includes('planned summary')));
  f.restart();
  await f.preStep();
  assert.equal((await f.status()).local_compaction_count, 0);
  assert.equal((await f.status()).savedTokens, 0);
  await f.replace('pc_recovered', [{ start_id: b.id, end_id: c.id, text: 'Recovered evidence' }]);
  await f.preStep();
  assert.ok(f.session.deriveMessages().some(m => m.content[0].text.includes('Recovered evidence')));
  assert.equal((await f.status()).native_compaction_count, 1);
});

test('DSH pending call waits for its result, but a shadowed call cannot wedge the next step', async (t) => {
  const f = rewriteFixture(t);
  f.appendAssistant([{ type: 'text', text: 'Old evidence' }]);
  await f.preStep();
  await f.replace('pc_wait', [{ start_id: f.core.view()[0].id, text: 'Planned' }], false);
  const before = f.session.rawEventCount;
  await f.preStep();
  assert.equal(f.session.rawEventCount, before);
  assert.ok(JSON.parse(readFileSync(f.stateFile(), 'utf8')).pendingCommit);
  const self = f.session.surface.nodes.at(-1)!;
  checkpoint(f.session, self, self);
  assert.equal(JSON.parse(readFileSync(f.stateFile(), 'utf8')).pendingCommit, undefined);
  await f.preStep();
  const old = f.core.find(['Old evidence'])[0];
  assert.ok(old);
  await f.replace('pc_after_wait', [{ start_id: old.id, text: 'Recovered' }]);
  await f.preStep();
  assert.ok(f.session.deriveMessages().some(m => m.source?.replacementId));
});

test('DSH pending multi-segment commits atomically before earlier compaction-basic middleware', async (t) => {
  const f = rewriteFixture(t, false);
  const seen: boolean[] = [];
  f.cordis.ctx.on('agent/pre-step', (_payload: AnyObj, next: () => Promise<AnyObj>) => {
    seen.push(f.session.deriveMessages().some(m => m.source?.isReceipt));
    return next();
  });
  f.install();
  f.appendAssistant([{ type: 'text', text: 'Before anchor' }]);
  const anchor = f.session.append('user/message', {
    ...userMsg('Protected anchor'), source: { kind: 'runtime-context', form: 'snapshot' },
  }, { surfaceOp: 'append' });
  f.appendAssistant([{ type: 'text', text: 'After anchor' }]);
  await f.preStep();
  const [a, b] = f.core.view();
  await f.replace('pc_batch', [{ start_id: a.id, end_id: b.id, text: 'Both sides' }]);
  const original = f.session.surface;
  const count = f.session.rawEventCount;
  f.session.rejectBatchAt = 1;
  f.session.batchError = Object.assign(new Error('Busy'), { retryable: true });
  await f.preStep();
  assert.deepEqual(f.session.surface, original);
  assert.equal(f.session.rawEventCount, count);
  assert.equal(f.session.batchAppends, 1);
  assert.equal(seen.at(-1), false);
  assert.ok(JSON.parse(readFileSync(f.stateFile(), 'utf8')).pendingCommit);

  f.session.rejectBatchAt = undefined;
  await f.preStep();
  assert.equal(f.session.batchAppends, 2);
  assert.equal(f.session.surface.replaceGeneration, original.replaceGeneration + 3);
  assert.ok(f.session.surface.nodes.includes(anchor.seq));
  assert.equal(seen.at(-1), true);
  assert.equal(JSON.parse(readFileSync(f.stateFile(), 'utf8')).pendingCommit, undefined);
});

test('DSH hydration counts historical native checkpoints once, including legacy telemetry migration', async (t) => {
  const f = rewriteFixture(t, false);
  const start = f.appendAssistant([{ type: 'tool-call', id: 'call_a', name: 'bash', arguments: '{}' }]);
  const raw = f.appendResult('call_a', 'Original');
  const pruned = pruneResult(f.session, raw.seq, 'Pruned');
  const first = checkpoint(f.session, start.seq, pruned.seq);
  f.appendAssistant([{ type: 'text', text: 'More evidence' }]);
  checkpoint(f.session, first.seq, f.session.surface.nodes.at(-1)!);
  f.install();
  assert.equal((await f.status()).native_compaction_count, 2);
  f.restart();
  assert.equal((await f.status()).native_compaction_count, 2);
  const state = JSON.parse(readFileSync(f.stateFile(), 'utf8'));
  delete state.lastNativeCheckpointSeq;
  writeFileSync(f.stateFile(), JSON.stringify(state));
  f.restart();
  assert.equal((await f.status()).native_compaction_count, 2);
  const old = f.session.surface.nodes[0];
  checkpoint(f.session, old, old);
  assert.equal((await f.status()).native_compaction_count, 3);
  f.restart();
  assert.equal((await f.status()).native_compaction_count, 3);
});

test('DSH preflight rejects changed interior membership even when both endpoints survive', async (t) => {
  const f = rewriteFixture(t);
  f.appendAssistant([{ type: 'text', text: 'Start evidence' }]);
  const middle = f.appendAssistant([{ type: 'text', text: 'Middle evidence' }]);
  f.appendAssistant([{ type: 'text', text: 'End evidence' }]);
  await f.preStep();
  const [a, , c] = f.core.view();
  await f.replace('pc_members', [{ start_id: a.id, end_id: c.id, text: 'Stale plan' }]);
  f.session.append('assistant/message', {
    turn: 1, step: 1, message: assistantMsg([{ type: 'text', text: 'Changed member' }]),
  }, { surfaceOp: { op: 'replace', startSeq: middle.seq, endSeq: middle.seq }, sourceEventSeqs: [middle.seq] });
  const surface = f.session.surface;
  await f.preStep();
  assert.deepEqual(f.session.surface, surface);
  assert.equal(f.session.batchAppends, 0);
  assert.equal(JSON.parse(readFileSync(f.stateFile(), 'utf8')).pendingCommit, undefined);
  assert.ok(f.core.find(['Changed member']).length);
  assert.ok(f.core.view().some(n => n.id === a.id));
  assert.ok(f.core.view().some(n => n.id === c.id));
});

test('DSH legacy pending intent can replay on a batch-capable host', async (t) => {
  const f = rewriteFixture(t);
  f.appendAssistant([{ type: 'text', text: 'Legacy evidence' }]);
  await f.preStep();
  await f.replace('pc_legacy', [{ start_id: f.core.view()[0].id, text: 'Legacy summary' }]);
  const state = JSON.parse(readFileSync(f.stateFile(), 'utf8'));
  for (const key of ['txId', 'commit', 'replaceGeneration', 'contentGeneration', 'policyCommit', 'originTurn', 'originStep'])
    delete state.pendingCommit[key];
  for (const edit of state.pendingCommit.edits) {
    delete edit.expectedMessageIds;
    delete edit.expectedSeqs;
  }
  writeFileSync(f.stateFile(), JSON.stringify(state));
  f.restart();
  await f.preStep();
  assert.equal(f.session.batchAppends, 1);
  assert.ok(f.session.deriveMessages().some(m => m.source?.isReceipt));
  assert.ok(f.session.deriveMessages().some(m => m.source?.replacementId));
  assert.equal(JSON.parse(readFileSync(f.stateFile(), 'utf8')).pendingCommit, undefined);
});

test('DSH hydration includes checkpoints arriving during async historical replay', async (t) => {
  const f = rewriteFixture(t, false);
  const start = f.appendAssistant([{ type: 'text', text: 'Original' }]);
  const first = checkpoint(f.session, start.seq, start.seq);
  const historical = f.session.snapshotEvents();
  let completeReplay!: (events: AnyObj[]) => void;
  (f.session as AnyObj).snapshotEvents = undefined;
  f.session.readEvents = () => new Promise<AnyObj[]>((resolve) => { completeReplay = resolve; });
  f.install();
  const snapshot = f.status();
  checkpoint(f.session, first.seq, first.seq);
  completeReplay(historical);
  assert.equal((await snapshot).native_compaction_count, 2);
  f.session.readEvents = async () => [...historical, f.session.eventAt(f.session.rawEventCount - 1)];
  f.restart();
  assert.equal((await f.status()).native_compaction_count, 2);
});

test('DSH native checkpoint cutting an observed tool block still records telemetry', async (t) => {
  const f = rewriteFixture(t);
  f.appendAssistant([{ type: 'tool-call', id: 'call_a', name: 'bash', arguments: '{}' }]);
  const result = f.appendResult('call_a', 'Completed result');
  await f.preStep();
  assert.ok(f.core.view()[0].complete);
  checkpoint(f.session, result.seq, result.seq);
  assert.equal(f.core.status().native_compaction_count, 1);
  await f.preStep();
  f.restart();
  assert.equal((await f.status()).native_compaction_count, 1);
});

test('DSH rejects a legacy multi-operation plan before adoption or any host append', async (t) => {
  const f = rewriteFixture(t);
  (f.session as AnyObj).supportsBatchAppend = false;
  f.appendAssistant([{ type: 'text', text: 'Before' }]);
  f.session.append('user/message', {
    ...userMsg('Protected anchor'), source: { kind: 'runtime-context', form: 'snapshot' },
  }, { surfaceOp: 'append' });
  f.appendAssistant([{ type: 'text', text: 'After' }]);
  const callId = 'pc_legacy';
  f.appendAssistant([{ type: 'tool-call', id: callId, name: 'penro_context', arguments: '{}' }]);
  await f.preStep();
  const before = f.core.view();
  const surface = f.session.surface;
  const count = f.session.rawEventCount;
  const tool = f.cordis.tools.get('penro_context')!;
  for (const change of [
    { start_id: before[0].id, end_id: before[1].id, text: null },
    { start_id: before[1].id, text: 'Requires a receipt too' },
  ]) {
    await assert.rejects(tool.execute({ action: 'replace', changes: [change] }, { callId, agent: f.agent }),
      /does not support atomic multi-operation surface commits/);
    assert.deepEqual(f.core.history(), []);
    assert.deepEqual(f.core.view(), before);
    assert.equal(f.pending(), undefined);
    assert.deepEqual(f.session.surface, surface);
    assert.equal(f.session.rawEventCount, count);
  }
});

test('DSH legacy host can delete a contiguous tail and consume the call in one receipt', async (t) => {
  const f = rewriteFixture(t);
  (f.session as AnyObj).supportsBatchAppend = false;
  f.appendAssistant([{ type: 'text', text: 'Obsolete tail' }]);
  await f.preStep();
  await f.replace('pc_single', [{ start_id: f.core.view()[0].id, text: null }]);
  const count = f.session.rawEventCount;
  await f.preStep();
  assert.equal(f.session.rawEventCount, count + 1);
  assert.equal(f.session.batchAppends, 0);
  assert.deepEqual(f.session.deriveMessages().map((m) => m.source.isReceipt), [true]);
  assert.equal(f.pending(), undefined);
  assert.equal((await f.status()).delete_count, 1);
});

test('DSH fails closed when a persisted batch loses host support', async (t) => {
  const f = rewriteFixture(t);
  f.appendAssistant([{ type: 'text', text: 'Before restart' }]);
  await f.preStep();
  await f.replace('pc_lost_batch', [{ start_id: f.core.view()[0].id, text: 'Summary' }]);
  const surface = f.session.surface;
  const count = f.session.rawEventCount;
  (f.session as AnyObj).supportsBatchAppend = false;
  f.restart();
  await f.preStep();
  assert.deepEqual(f.session.surface, surface);
  assert.equal(f.session.rawEventCount, count);
  assert.equal(f.pending(), undefined);
  assert.equal((await f.status()).local_compaction_count, 0);
  assert.ok(f.core.find(['Before restart']).length);
});

for (const scenario of ['listener', 'busy', 'rejected'] as const) {
  test('DSH checks durable publication before learning or rolling back: ' + scenario, async (t) => {
    const f = rewriteFixture(t);
    f.appendAssistant([{ type: 'text', text: 'Evidence ' + 'word '.repeat(4000) }]);
    f.core.recordUsage({ input: 5000, output: 100 });
    await f.preStep();
    const [original] = f.core.view();
    const before = await f.learning();
    assert.equal(typeof before.ratio, 'number');
    const engine = f.core['engine'];
    const baseline = engine.baseline;
    const band = engine.band;
    await f.replace('pc_publish', [{ start_id: original.id, text: 'Condensed' }]);
    const pending = f.pending();
    assert.ok(pending.policyCommit.savedTokens > 0);
    assert.deepEqual(await f.learning(), before);
    assert.equal(engine.baseline, baseline);
    assert.equal(engine.band, band);
    const surface = f.session.surface;
    if (scenario === 'listener') {
      f.cordis.ctx.on('session/event', (_session: FakeDshSession, event: AnyObj) => {
        if (event.data?.source?.replacementId) throw Error('Post-append listener failed');
      });
    } else {
      f.session.rejectBatchAt = 1;
      if (scenario === 'busy') {
        f.session.batchError = Object.assign(Error('Busy'), { code: 'EBUSY' });
        for (let attempt = 1; attempt <= 2; attempt++) {
          await f.preStep();
          assert.equal(f.session.batchAppends, attempt);
          assert.deepEqual(f.session.surface, surface);
          assert.deepEqual(f.pending(), pending);
          assert.deepEqual(await f.learning(), before);
        }
        f.session.rejectBatchAt = undefined;
      }
    }
    await f.preStep();
    assert.equal(f.pending(), undefined);
    assert.equal(f.session.batchAppends, scenario === 'busy' ? 3 : 1);
    if (scenario === 'rejected') {
      assert.deepEqual(f.session.surface, surface);
      assert.deepEqual(await f.learning(), before);
      assert.equal(engine.baseline, baseline);
      assert.equal(engine.band, band);
      assert.equal(f.core.view()[0].id, original.id);
      assert.equal(f.core.receipts.pc_publish, undefined);
      f.restart();
      assert.deepEqual(await f.learning(), before);
      return;
    }
    const confirmed = await f.learning();
    assert.equal(confirmed.localCompactions, 1);
    assert.equal(confirmed.appendCount, 1);
    assert.equal(confirmed.savedTokens, pending.policyCommit.savedTokens);
    assert.notEqual(confirmed.ratio, before.ratio);
    assert.equal(engine.baseline, undefined);
    assert.ok(f.session.deriveMessages().some(m => m.source?.txId === pending.txId));
    assert.equal(f.core.view()[0].id, pending.edits[0].replacement);
    await f.preStep();
    assert.deepEqual(await f.learning(), confirmed);
  });
}

test('DSH stops retrying a transient append when the host generation changed during publication', async (t) => {
  const f = rewriteFixture(t);
  const unrelated = f.appendAssistant([{ type: 'text', text: 'Unrelated' }]);
  f.appendAssistant([{ type: 'text', text: 'Selected' }]);
  await f.preStep();
  const selected = f.core.view()[1];
  const before = await f.learning();
  await f.replace('pc_diverged', [{ start_id: selected.id, text: 'Planned' }]);
  const append = f.session.append.bind(f.session);
  (f.session as AnyObj).append = () => {
    append('assistant/message', { message: assistantMsg([{ type: 'text', text: 'Rewritten' }]) }, {
      surfaceOp: { op: 'replace', startSeq: unrelated.seq, endSeq: unrelated.seq },
      sourceEventSeqs: [unrelated.seq],
    });
    throw Object.assign(Error('Busy'), { code: 'EBUSY' });
  };
  await f.preStep();
  assert.equal(f.pending(), undefined);
  assert.deepEqual(await f.learning(), before);
  assert.ok(f.core.find(['Rewritten']).length);
  assert.equal(f.core.view()[1].id, selected.id);
});

test('DSH aligns a partially published batch without learning or hiding unapplied ranges', async (t) => {
  const f = rewriteFixture(t);
  f.appendAssistant([{ type: 'text', text: 'First' }]);
  f.appendAssistant([{ type: 'text', text: 'Second' }]);
  await f.preStep();
  const [a, b] = f.core.view();
  const before = await f.learning();
  await f.replace('pc_partial', [{ start_id: a.id, text: 'Landed' }, { start_id: b.id, text: 'Unpublished' }]);
  const pending = f.pending();
  const append = f.session.append.bind(f.session);
  (f.session as AnyObj).append = (ops: [string, AnyObj, AnyObj][]) => {
    append(ops.slice(0, 1));
    throw Error('Host stopped after the first event');
  };
  await f.preStep();
  assert.equal(f.pending(), undefined);
  assert.deepEqual(await f.learning(), before);
  assert.equal(f.core.view()[0].id, pending.edits[0].replacement);
  assert.equal(f.core.view()[1].id, b.id);
  assert.equal(f.core.receipts.pc_partial, undefined);
  assert.ok(f.core.view().at(-1)?.complete);
});

test('DSH semantic rewrite after a prune invalidates a pending interior result', async (t) => {
  const f = rewriteFixture(t);
  f.appendAssistant([{ type: 'tool-call', id: 'lookup', name: 'read', arguments: '{}' }]);
  const original = f.appendResult('lookup', 'Original result');
  f.appendAssistant([{ type: 'text', text: 'End' }]);
  await f.preStep();
  const [a, end] = f.core.view();
  const pruned = pruneResult(f.session, original.seq, 'Pruned result');
  await f.preStep();
  assert.equal(f.core.view()[0].id, a.id);
  await f.replace('pc_semantic', [{ start_id: a.id, end_id: end.id, text: 'Stale' }]);
  f.session.append('tool/result', {
    ...pruned.data, message: { ...pruned.data.message, content: [{ type: 'text', text: 'Corrected result' }] },
  }, { surfaceOp: { op: 'replace', startSeq: pruned.seq, endSeq: pruned.seq }, sourceEventSeqs: [pruned.seq] });
  await f.preStep();
  assert.equal(f.pending(), undefined);
  assert.equal(f.session.batchAppends, 0);
  assert.notEqual(f.core.view()[0].id, a.id);
  assert.ok(f.core.find(['Corrected result']).length);
  assert.equal(Object.hasOwn(f.core.view()[0].messages![1], 'representationDowngrade'), false);
  assert.deepEqual(f.core.sources(a.id), a.messages);
});

for (const evidence of ['turn', 'prompt', 'human', 'assistant', 'other result', 'incoming call', 'lost result']) {
  test('DSH releases an abandoned call on durable evidence: ' + evidence, async (t) => {
    const f = rewriteFixture(t);
    f.appendAssistant([{ type: 'text', text: 'Old evidence ' + 'data '.repeat(1000) }]);
    await f.preStep();
    const [old] = f.core.view();
    const before = await f.learning();
    await f.replace('pc_missing', [{ start_id: old.id, text: 'Abandoned' }], false);
    assert.equal(f.pending().originTurn, 1);
    assert.equal(f.pending().originStep, 1);
    f.session.append('user/message', {
      ...userMsg('Host snapshot'), source: { kind: 'runtime-context', form: 'snapshot' },
    }, { surfaceOp: 'append' });
    await f.cordis.runPreStep(f.agent, [], 1, 2);
    assert.equal(f.pending().callId, 'pc_missing');
    if (evidence === 'turn') {
      f.restart();
      await f.cordis.runPreStep(f.agent, [], 2, 1);
    } else if (evidence === 'prompt') {
      await f.cordis.runPreStep(f.agent, [userMsg('New prompt')], 1, 3);
    } else if (evidence === 'incoming call') {
      const out = await f.cordis.tools.get('penro_context')!.execute(
        { action: 'find', queries: ['Old evidence'] }, { callId: 'pc_next', agent: f.agent });
      assert.match(out.text, /r000001/);
    } else {
      if (evidence === 'human') f.session.append('user/message', userMsg('New prompt'), { surfaceOp: 'append' });
      if (evidence === 'assistant') f.appendAssistant([{ type: 'text', text: 'Later response' }]);
      if (evidence === 'other result') f.appendResult('other', 'Unrelated');
      if (evidence === 'lost result') {
        const result = f.appendResult('pc_missing', 'Arrived');
        f.session.append('user/message', {
          ...userMsg('Host snapshot'), source: { kind: 'runtime-context', form: 'snapshot' },
        }, { surfaceOp: { op: 'replace', startSeq: result.seq, endSeq: result.seq }, sourceEventSeqs: [result.seq] });
      }
      await f.preStep();
    }
    assert.equal(f.pending(), undefined);
    assert.equal(f.core.receipts.pc_missing, undefined);
    assert.equal(f.core.view()[0].id, old.id);
    assert.deepEqual(await f.learning(), before);
    assert.equal(f.session.batchAppends, 0);
    await f.replace('pc_resume', [{ start_id: old.id, text: 'Recovered' }]);
    await f.preStep();
    assert.equal((await f.learning()).localCompactions, 1);
    assert.equal(f.pending(), undefined);
  });
}

test('DSH unmapped compact-checkpoint cannot steal latest human request protection', async (t) => {
  const f = rewriteFixture(t, false);
  const human = f.session.append('user/message', userMsg('Real latest human request'), { surfaceOp: 'append' });
  const work = f.appendAssistant([{ type: 'text', text: 'Old work' }]);
  checkpoint(f.session, work.seq, work.seq);
  f.install();
  await f.preStep();
  const [humanNode, checkpointNode] = f.core.view();
  assert.equal(humanNode.messages?.[0].id, human.data.id);
  assert.equal(checkpointNode.messages?.[0].role, 'hostNotice');
  await f.replace('pc_fold_unmapped_cp', [{ start_id: checkpointNode.id, text: 'Folded checkpoint' }]);
  await f.preStep();
  assert.ok(f.session.deriveMessages().some(m => m.id === human.data.id));
  assert.ok(f.session.deriveMessages().some(m => m.source?.replacementId));
});

for (const legacy of [false, true]) {
  test('DSH child publishes its own colliding summary with ' + (legacy ? 'legacy' : 'tagged') + ' ancestry', async (t) => {
    const f = rewriteFixture(t, false);
    (f.session as AnyObj).inheritedEventCount = 1;
    const parent = f.session.append('user/message', {
      ...userMsg('Parent summary'),
      source: { kind: 'penro-loop', replacementId: 'x000004', ...(legacy ? {} : { sessionId: 'parent' }) },
    }, { surfaceOp: 'append' });
    const evidence = f.appendAssistant([{ type: 'text', text: 'Child evidence' }]);
    f.install();
    await f.preStep();
    const [inherited, child] = f.core.view();
    await f.replace('pc_child', [{ start_id: child.id, text: 'Child summary' }]);
    const pending = f.pending();
    assert.equal(pending.edits[0].replacement, 'x000004');
    assert.equal(pending.originSeq, pending.edits[1].startSeq);
    f.restart();
    await f.preStep();
    assert.equal(f.pending(), undefined);
    assert.equal(f.session.batchAppends, 1);
    const summaries = f.session.deriveMessages().filter((m) => m.source?.replacementId === 'x000004');
    assert.equal(summaries.length, 2);
    assert.equal(summaries[0].id, parent.data.id);
    assert.equal(summaries[1].source.sessionId, f.session.id);
    assert.equal(summaries[1].source.callId, pending.callId);
    assert.equal(summaries[1].source.txId, pending.txId);
    assert.deepEqual(f.core.view()[0], inherited);
    assert.equal(f.core.view()[1].id, 'x000004');
    assert.deepEqual(f.core.sources('x000004').map((m) => m.id), [evidence.data.message.id]);
    checkpoint(f.session, parent.seq, parent.seq);
    assert.ok(f.core.view().some((n) => n.id === 'x000004'));
    assert.deepEqual(f.core.sources('x000004').map((m) => m.id), [evidence.data.message.id]);
  });
}

test('DSH legacy publication requires the original span to be gone when origin is unknown', async (t) => {
  const f = rewriteFixture(t);
  f.session.append('user/message', {
    ...userMsg('Earlier summary'), source: { kind: 'penro-loop', replacementId: 'x000004' },
  }, { surfaceOp: 'append' });
  f.appendAssistant([{ type: 'text', text: 'Live evidence' }]);
  await f.preStep();
  await f.replace('pc_old', [{ start_id: f.core.view()[1].id, text: 'New summary' }]);
  const stored = JSON.parse(readFileSync(f.stateFile(), 'utf8'));
  delete stored.pendingCommit.txId;
  delete stored.pendingCommit.originSeq;
  writeFileSync(f.stateFile(), JSON.stringify(stored));
  f.restart();
  await f.preStep();
  assert.equal(f.session.batchAppends, 1);
  assert.ok(f.session.deriveMessages().some((m) => m.source?.callId === 'pc_old' && m.source.replacementId));
});

for (const mode of ['sequences', 'summary', 'deletion', 'unknown']) {
  test('DSH legacy pending span protects a new interior human request via ' + mode, async (t) => {
    const f = rewriteFixture(t);
    f.appendAssistant([{ type: 'text', text: 'A' }]);
    const middle = f.appendAssistant([{ type: 'text', text: 'B' }]);
    f.appendAssistant([{ type: 'text', text: 'C' }]);
    await f.preStep();
    const [a, , c] = f.core.view();
    await f.replace('pc_legacy_span', [{
      start_id: a.id, end_id: c.id, text: mode === 'deletion' || mode === 'unknown' ? null : 'Old evidence',
    }]);
    const stored = JSON.parse(readFileSync(f.stateFile(), 'utf8'));
    const pending = stored.pendingCommit;
    delete pending.txId;
    delete pending.originSeq;
    delete pending.commit;
    for (const edit of pending.edits) {
      delete edit.expectedMessageIds;
      if (mode !== 'sequences') delete edit.expectedSeqs;
    }
    if (mode === 'unknown') pending.edits[0].expectedSeqs = [middle.seq, -1];
    writeFileSync(f.stateFile(), JSON.stringify(stored));
    const human = f.session.append('user/message', userMsg('New human request'), {
      surfaceOp: { op: 'replace', startSeq: middle.seq, endSeq: middle.seq }, sourceEventSeqs: [middle.seq],
    });
    const surface = f.session.surface;
    f.restart();
    await f.preStep();
    assert.equal(f.pending(), undefined);
    assert.equal(f.session.batchAppends, 0);
    assert.deepEqual(f.session.surface, surface);
    assert.ok(f.session.surface.nodes.includes(human.seq));
    assert.ok(f.core.find(['New human request']).length);
    assert.equal(f.core.receipts.pc_legacy_span, undefined);
    assert.equal(f.core.status().local_compaction_count, 0);
  });
}

test('DSH checkpoint reconciles an unprovable legacy span even when its endpoints survive', async (t) => {
  const f = rewriteFixture(t);
  const earlier = f.appendAssistant([{ type: 'text', text: 'Earlier' }]);
  f.appendAssistant([{ type: 'text', text: 'Selected' }]);
  await f.preStep();
  await f.replace('pc_unknown', [{ start_id: f.core.view()[1].id, text: null }]);
  const stored = JSON.parse(readFileSync(f.stateFile(), 'utf8'));
  const edit = stored.pendingCommit.edits[0];
  delete edit.expectedMessageIds;
  edit.expectedSeqs = [-1];
  writeFileSync(f.stateFile(), JSON.stringify(stored));
  f.restart();
  await f.status();
  checkpoint(f.session, earlier.seq, earlier.seq);
  assert.equal(f.pending(), undefined);
  assert.equal(f.core.receipts.pc_unknown, undefined);
  assert.ok(f.core.find(['Selected']).length);
});

test('DSH fails closed and restores the archive if the pending intent cannot be renamed', async (t) => {
  const f = rewriteFixture(t);
  f.appendAssistant([{ type: 'text', text: 'Durable evidence' }]);
  await f.preStep();
  const [first] = f.core.view();
  const path = f.stateFile();
  const backup = path + '.previous';
  renameSync(path, backup);
  mkdirSync(path);
  try {
    await assert.rejects(f.replace('pc_write', [{ start_id: first.id, text: 'Unpublished' }]),
      /Replacement not applied: failed to persist pending DSH surface state/);
  } finally {
    rmdirSync(path);
    renameSync(backup, path);
  }
  assert.equal(f.pending(), undefined);
  assert.equal(f.core.receipts.pc_write, undefined);
  assert.deepEqual(f.core.view()[0], first);
  assert.ok(f.core.view().every((n) => n.text === undefined));
  f.appendResult('pc_write', 'Failed');
  await f.preStep();
  assert.equal(f.session.batchAppends, 0);
  assert.ok(!f.session.deriveMessages().some((m) => m.source?.replacementId || m.source?.isReceipt));
  f.restart();
  await f.preStep();
  assert.equal(f.core.receipts.pc_write, undefined);
  assert.deepEqual(f.core.view()[0], first);
  assert.equal(f.core.status().local_compaction_count, 0);
});

test('DSH offloaded images cannot mask same-ID edits to non-image content', async (t) => {
  const f = rewriteFixture(t);
  const message = userMsg('Before');
  message.content.push({ type: 'image', data: 'image' });
  const event = f.session.append('user/message', message, { surfaceOp: 'append' });
  await f.preStep();
  const [original] = f.core.view();
  f.session.applyImageOffload(event.seq, [0]);
  await f.preStep();
  assert.equal(f.core.view()[0].id, original.id);
  assert.equal(Object.hasOwn(f.core.view()[0].messages![0], 'representationDowngrade'), false);
  message.content[0].text = 'After';
  await f.preStep();
  const [edited] = f.core.view();
  assert.notEqual(edited.id, original.id);
  assert.equal(Object.hasOwn(edited.messages![0], 'representationDowngrade'), false);
  assert.deepEqual(f.core.sources(original.id), original.messages);
  assert.ok(f.core.find(['After']).length);
  const rewritten = f.session.deriveMessages()[0];
  rewritten.content = [{ type: 'text', text: 'Revised again' }, rewritten.content[1]];
  f.session.append('user/message', rewritten, {
    surfaceOp: { op: 'replace', startSeq: event.seq, endSeq: event.seq }, sourceEventSeqs: [event.seq],
  });
  await f.preStep();
  assert.notEqual(f.core.view()[0].id, edited.id);
  assert.equal(Object.hasOwn(f.core.view()[0].messages![0], 'representationDowngrade'), false);
});

test('DSH verifies the pruned result content on subsequent syncs of the same sequence', async (t) => {
  const f = rewriteFixture(t);
  f.appendAssistant([{ type: 'tool-call', id: 'lookup', name: 'read', arguments: '{}' }]);
  const result = f.appendResult('lookup', 'Original evidence');
  await f.preStep();
  const [original] = f.core.view();
  const pruned = pruneResult(f.session, result.seq, 'Pruned');
  await f.preStep();
  assert.equal(f.core.view()[0].id, original.id);
  pruned.data.message.content[0].text = 'Changed meaning';
  await f.preStep();
  const [edited] = f.core.view();
  assert.notEqual(edited.id, original.id);
  assert.equal(Object.hasOwn(edited.messages![1], 'representationDowngrade'), false);
});

for (const restart of [false, true]) {
  test('DSH confirms the staged output size after busy retries' + (restart ? ' and restart' : ''), async (t) => {
    const f = rewriteFixture(t);
    f.appendAssistant([{ type: 'text', text: 'Earlier work' }]);
    await f.preStep();
    f.core.recordUsage({ input: 5000, output: 600 });
    const prior = f.core.status().ewma_compact_out;
    await f.replace('pc_output', [{ start_id: f.core.view()[0].id, text: 'Short summary' }]);
    assert.equal(f.pending().policyCommit.observedOutput, 600);
    assert.equal(f.pending().policyCommit.event.compactionOutputTokens, undefined);
    f.session.rejectBatchAt = 1;
    f.session.batchError = Object.assign(Error('Busy'), { code: 'EBUSY' });
    await f.preStep();
    if (restart) {
      f.restart();
      await f.status();
    }
    f.core.recordUsage({ input: 9000, output: 4000 });
    await f.preStep();
    assert.equal(f.core.status().ewma_compact_out, prior);
    f.session.rejectBatchAt = undefined;
    await f.preStep();
    const alpha = POLICY_PRIORS.EWMA_RATIO_ALPHA;
    assert.equal(f.core.status().ewma_compact_out, alpha * 600 + (1 - alpha) * prior);
    assert.equal(f.core.status().local_compaction_count, 1);
    assert.equal(f.core['engine'].observedOutputTokens(), 4000);
  });
}

test('DSH disjoint deletions use linear message lookups in preflight and flush', async (t) => {
  const samples: number[] = [];
  for (const count of [50, 100, 200]) {
    const f = rewriteFixture(t);
    let lookups = 0;
    for (let i = 0; i < count; i++) {
      const event = f.appendAssistant([{ type: 'text', text: 'Evidence ' + i }]);
      Object.defineProperty(event.data.message, 'role', {
        enumerable: true,
        get() {
          lookups++;
          return 'assistant';
        },
      });
    }
    await f.preStep();
    const changes = f.core.view().map((node) => ({ start_id: node.id, text: null }));
    assert.equal(changes.length, count);
    lookups = 0;
    await f.replace('pc_batch', changes);
    await f.preStep();
    assert.equal(f.pending(), undefined);
    assert.equal(f.session.batchAppends, 1);
    assert.ok(lookups >= count);
    samples.push(lookups);
  }
  // Each additional message incurs the same work, independent of span count.
  assert.equal(samples[2] - samples[1], 2 * (samples[1] - samples[0]));
});

test('DSH unchanged busy retries skip full event snapshots', async (t) => {
  const f = rewriteFixture(t);
  f.appendAssistant([{ type: 'text', text: 'Retry evidence' }]);
  await f.preStep();
  await f.replace('pc_busy', [{ start_id: f.core.view()[0].id, text: 'Condensed' }]);
  const snapshot = f.session.snapshotEvents.bind(f.session);
  let reads = 0;
  f.session.snapshotEvents = () => {
    reads++;
    return snapshot();
  };
  f.session.rejectBatchAt = 1;
  f.session.batchError = Object.assign(Error('Busy'), { code: 'EBUSY' });
  for (let attempt = 0; attempt < 3; attempt++) await f.preStep();
  assert.equal(f.session.batchAppends, 3);
  assert.equal(reads, 0);
  assert.equal(f.pending().callId, 'pc_busy');
  f.session.rejectBatchAt = undefined;
  await f.preStep();
  assert.equal(f.pending(), undefined);
  assert.equal(reads, 0);
});

test('DSH bootstrap prompt stays covered but only physically removed tokens earn savings', async (t) => {
  const f = rewriteFixture(t);
  const prompt = f.session.append('user/message', userMsg('Look here '.repeat(200)), { surfaceOp: 'append' });
  f.session.append('user/message', {
    ...userMsg('Instructions'), source: { kind: 'agent-instructions', form: 'instructions' },
  }, { surfaceOp: 'append' });
  f.appendAssistant([{ type: 'text', text: 'Evidence line\n'.repeat(500) }]);
  f.session.append('user/message', userMsg('Continue'), { surfaceOp: 'append' });
  await f.preStep();
  const [retained, removed] = f.core.view();
  await f.replace('pc_anchor', [{ start_id: retained.id, end_id: removed.id, text: 'Found evidence' }]);
  const { event, savedTokens } = f.pending().policyCommit;
  assert.equal(event.removedNodeCount, 1);
  assert.equal(event.removedTokens, estimateNodeTokens(removed));
  assert.equal(event.removedSummaryTokens, 0);
  assert.equal(event.removedSummaryCount, 0);
  assert.equal(event.pool, 'done');
  assert.ok(savedTokens > 0);
  assert.equal(savedTokens, estimateNodeTokens(removed) - event.newSummaryTokens[0]);
  await f.preStep();
  await f.preStep();
  assert.ok(f.session.surface.nodes.includes(prompt.seq));
  assert.ok(!f.core.view().some((n) => n.id === retained.id));
  assert.equal(f.core.sources(f.core.view()[0].id)[0].id, prompt.data.id);
  assert.equal(f.core.status().compactionSavedTokens, savedTokens);
});

test('DSH stale hydration cannot overwrite the next session freeze after disposal', async (t) => {
  const f = rewriteFixture(t, false);
  (f.session as AnyObj).snapshotEvents = undefined;
  let finish!: (events: AnyObj[]) => void;
  f.session.readEvents = () => new Promise<AnyObj[]>((resolve) => { finish = resolve; });
  f.install();
  const created = f.cordis.emit('agent/created', { agent: f.agent });
  const old = f.core;
  const staleCommand = f.cordis.commands.get('penro')!.handler({ agent: f.agent, rawInput: 'unfreeze' });
  const staleStep = f.preStep();
  const staleLookup = f.cordis.tools.get('penro_context')!.execute(
    { action: 'find', queries: ['anything'] }, { agent: f.agent, callId: 'lookup' });
  const rejection = assert.rejects(staleLookup, /disposed/);
  await f.cordis.emit('agent/disposed', { agent: f.agent });
  f.session.readEvents = async () => [];
  const frozen = await f.cordis.commands.get('penro')!.handler({ agent: f.agent, rawInput: 'freeze' });
  assert.equal(frozen.kind, 'success');
  assert.notEqual(f.core, old);
  const persisted = readFileSync(f.stateFile(), 'utf8');
  assert.equal(JSON.parse(persisted).frozen, true);
  finish([{ seq: 0, type: 'assistant/message', data: { usage: { inputTokens: 100, outputTokens: 10 } } }]);
  await Promise.all([created, staleStep, rejection]);
  assert.equal((await staleCommand).kind, 'error');
  assert.equal(old.status().requests, 0);
  assert.equal(readFileSync(f.stateFile(), 'utf8'), persisted);
});

test('DSH frozen native checkpoint counts once without syncing frozen prompts', async (t) => {
  const f = rewriteFixture(t);
  const work = f.appendAssistant([{ type: 'text', text: 'Prior evidence' }]);
  await f.preStep();
  const [original] = f.core.view();
  await f.replace('pc_frozen', [{ start_id: original.id, text: 'Pending' }]);
  const frozen = await f.cordis.commands.get('penro')!.handler({ agent: f.agent, rawInput: 'freeze' });
  assert.equal(frozen.kind, 'success');
  f.core.sync = () => assert.fail('Frozen session synced new prompts');
  f.session.append('user/message', userMsg('Frozen prompt'), { surfaceOp: 'append' });
  const native = checkpoint(f.session, work.seq, work.seq);
  assert.equal(f.pending(), undefined);
  assert.equal(f.core.receipts.pc_frozen, undefined);
  assert.equal(f.core.status().native_compaction_count, 1);
  assert.equal(f.core.replacementFor(native.data.id), undefined);
  assert.equal(JSON.parse(readFileSync(f.stateFile(), 'utf8')).lastNativeCheckpointSeq, native.seq);
  assert.doesNotMatch(readFileSync(join(f.core.archive, 'history.jsonl'), 'utf8'), /Frozen prompt/);
  f.restart();
  assert.equal((await f.status()).native_compaction_count, 1);
});

for (const collision of ['older untagged', 'other transaction']) {
  test('DSH ignores a colliding summary from an ' + collision + ' publication', async (t) => {
    const f = rewriteFixture(t);
    const older = collision === 'older untagged';
    const replacementId = older ? 'x000004' : 'x000003';
    const unrelated = {
      ...userMsg('Unrelated summary'),
      source: { kind: 'penro-loop', replacementId, sessionId: f.session.id, ...(older ? {} : { txId: 'other' }) },
    };
    if (older) f.session.append('user/message', unrelated, { surfaceOp: 'append' });
    f.appendAssistant([{ type: 'text', text: 'Current evidence' }]);
    await f.preStep();
    await f.replace('pc_current', [{ start_id: f.core.view().at(-1)!.id, text: 'Current summary' }]);
    const pending = f.pending();
    assert.equal(pending.edits[0].replacement, replacementId);
    if (!older) f.session.append('user/message', unrelated, { surfaceOp: 'append' });
    f.session.rejectBatchAt = 1;
    f.session.batchError = Object.assign(Error('Busy'), { code: 'EBUSY' });
    await f.preStep();
    assert.equal(f.session.batchAppends, 1);
    assert.equal(f.pending()?.txId, pending.txId);
    assert.equal(f.core.status().local_compaction_count, 0);
  });
}

for (const mode of ['legacy summary', 'legacy deletion', 'modern in place', 'legacy sequences only']) {
  test('B1 pending semantic fingerprint rejects ' + mode, async (t) => {
    const f = rewriteFixture(t);
    f.appendAssistant([{ type: 'text', text: 'A' }]);
    const middle = f.appendAssistant([{ type: 'text', text: 'B' }]);
    f.appendAssistant([{ type: 'text', text: 'C' }]);
    await f.preStep();
    const [a, , c] = f.core.view();
    await f.replace('pc_edit', [{ start_id: a.id, end_id: c.id, text: mode === 'legacy deletion' ? null : 'Saved' }]);
    const stored = JSON.parse(readFileSync(f.stateFile(), 'utf8'));
    const pending = stored.pendingCommit;
    assert.equal(
      pending.edits[0].expectedFingerprints[1],
      messageSemanticFingerprint(publicMessage(middle.data.message, f.core)),
    );
    if (mode.startsWith('legacy')) {
      delete pending.txId;
      delete pending.phase;
      for (const edit of pending.edits) {
        delete edit.expectedMessageIds;
        delete edit.expectedFingerprints;
        if (mode !== 'legacy sequences only') delete edit.expectedSeqs;
      }
      writeFileSync(f.stateFile(), JSON.stringify(stored));
    }
    if (mode === 'legacy summary' || mode === 'legacy deletion') {
      f.session.append('assistant/message', {
        message: { ...middle.data.message, content: [{ type: 'text', text: 'B_corrected' }] },
      }, { surfaceOp: { op: 'replace', startSeq: middle.seq, endSeq: middle.seq }, sourceEventSeqs: [middle.seq] });
    } else middle.data.message.content[0].text = 'B_corrected';
    if (mode.startsWith('legacy')) f.restart();
    await f.preStep();
    assert.equal(f.session.batchAppends, 0);
    assert.equal(f.pending(), undefined);
    assert.equal(f.core.receipts.pc_edit, undefined);
    assert.ok(f.core.find(['B_corrected']).length);
    assert.equal(f.core.status().local_compaction_count, 0);
  });
}

test('B1 pending offload cannot hide a text edit on the same image message', async (t) => {
  const f = rewriteFixture(t);
  const msg = userMsg('Before');
  msg.content.push({ type: 'image', data: 'picture' });
  const first = f.session.append('user/message', msg, { surfaceOp: 'append' });
  f.session.append('user/message', userMsg('Continue'), { surfaceOp: 'append' });
  await f.preStep();
  await f.replace('pc_image_edit', [{ start_id: f.core.view()[0].id, text: 'Image' }]);
  msg.content[0].text = 'After';
  f.session.applyImageOffload(first.seq, [0]);
  await f.preStep();
  assert.equal(f.session.batchAppends, 0);
  assert.equal(f.core.receipts.pc_image_edit, undefined);
  assert.ok(f.core.find(['After']).length);
});

for (const failure of ['intent', 'readable archive', 'adopted phase']) {
  test('B2 durable intent precedes adoption on disk failure at ' + failure, async (t) => {
    const f = rewriteFixture(t);
    f.appendAssistant([{ type: 'text', text: 'Earlier evidence' }]);
    await f.preStep();
    const first = f.core.view()[0];
    const state = f.stateFile();
    const readable = join(f.core.archive, 'history.txt');
    const history = join(f.core.archive, 'history.jsonl');
    const rename = fs.renameSync;
    const append = fs.appendFileSync;
    const full = () => Object.assign(Error('Disk full'), { code: 'ENOSPC' });
    let failed = false;
    let writesAfterFailure = 0;
    try {
      fs.renameSync = (from, to) => {
        if (String(to) === state && (failure === 'intent' || failed ||
            (failure === 'adopted phase' && JSON.parse(readFileSync(from, 'utf8')).pendingCommit?.phase === 'adopted'))) {
          failed = true;
          throw full();
        }
        rename(from, to);
      };
      fs.appendFileSync = (path, data, options) => {
        if (String(path) === readable && failure === 'readable archive') {
          assert.equal(f.pending()?.phase, 'prepared');
          failed = true;
          throw full();
        }
        if (failed && String(path) === history) {
          writesAfterFailure++;
          throw full();
        }
        append(path, data, options);
      };
      syncBuiltinESMExports();
      const run = f.replace('pc_disk', [{ start_id: first.id, text: 'Prepared summary' }], false);
      if (failure === 'adopted phase') await run;
      else await assert.rejects(run, /Disk full/);
    } finally {
      fs.renameSync = rename;
      fs.appendFileSync = append;
      syncBuiltinESMExports();
    }
    assert.ok(failed);
    assert.equal(writesAfterFailure, 0);
    assert.equal(f.pending()?.phase, failure === 'intent' ? undefined : 'prepared');
    const adopted = failure === 'adopted phase';
    assert.equal(Object.hasOwn(f.core.receipts, 'pc_disk'), adopted);
    assert.equal(f.core.history().length, adopted ? 1 : 0);
    if (!adopted) assert.deepEqual(f.core.view()[0], first);
    f.appendResult('pc_disk', 'Settled');
    f.restart();
    await f.preStep();
    assert.equal(f.pending(), undefined);
    assert.equal(f.session.batchAppends, adopted ? 1 : 0);
    assert.equal(Object.hasOwn(f.core.receipts, 'pc_disk'), adopted);
    if (!adopted) assert.deepEqual(f.core.view()[0], first);
  });
}

test('B3 failed clear after rejected batch cannot resurrect the transaction on restart', async (t) => {
  const f = rewriteFixture(t);
  f.appendAssistant([{ type: 'text', text: 'Keep evidence' }]);
  await f.preStep();
  const first = f.core.view()[0];
  await f.replace('pc_cancel', [{ start_id: first.id, text: 'Canceled' }]);
  const path = f.stateFile();
  const stale = readFileSync(path, 'utf8');
  const rename = fs.renameSync;
  f.session.rejectBatchAt = 1;
  try {
    fs.renameSync = (from, to) => {
      if (String(to) === path) throw Object.assign(Error('Disk full'), { code: 'ENOSPC' });
      rename(from, to);
    };
    syncBuiltinESMExports();
    await f.preStep();
  } finally {
    fs.renameSync = rename;
    syncBuiltinESMExports();
  }
  assert.equal(readFileSync(path, 'utf8'), stale);
  assert.equal(f.core.receipts.pc_cancel, undefined);
  f.session.rejectBatchAt = undefined;
  f.restart();
  await f.preStep();
  assert.equal(f.session.batchAppends, 1);
  assert.equal(f.pending(), undefined);
  assert.equal(f.core.receipts.pc_cancel, undefined);
  assert.deepEqual(f.core.view()[0], first);
  assert.equal(f.core.status().local_compaction_count, 0);
});

for (const tag of ['untagged', 'other']) {
  test('B6 only the published transaction owns a summary after restart: ' + tag, async (t) => {
    const f = rewriteFixture(t);
    f.appendAssistant([{ type: 'text', text: 'Current evidence' }]);
    await f.preStep();
    await f.replace('pc_owned', [{ start_id: f.core.view()[0].id, text: 'Child summary' }]);
    const pending = f.pending();
    const replacementId = pending.edits[0].replacement;
    const source = { kind: 'penro-loop', replacementId, sessionId: f.session.id };
    const rogue: AnyObj = { ...userMsg('Rogue'), source: { ...source, ...(tag === 'other' ? { txId: tag } : {}) } };
    f.session.append('user/message', rogue, { surfaceOp: 'append' });
    await f.preStep();
    assert.equal(f.session.batchAppends, 1);
    assert.equal(f.core.status().local_compaction_count, 1);
    const published = f.session.deriveMessages().find((m) => m.source?.replacementId && m.source.txId === pending.txId);
    assert.ok(published);
    const stored = JSON.parse(readFileSync(f.stateFile(), 'utf8'));
    assert.equal(stored.publishedSummaryTxByReplacement[replacementId], pending.txId);
    assert.equal(stored.publishedSummaryMsgByReplacement[replacementId], published.id);
    const duplicate: AnyObj = { ...userMsg('Duplicate'), source: published.source };
    f.session.append('user/message', duplicate, { surfaceOp: 'append' });
    f.restart();
    await f.preStep();
    const view = f.core.view();
    assert.equal(view.filter((n) => n.id === replacementId).length, 1);
    for (const msg of [rogue, duplicate]) {
      const raw = view.flatMap((n) => n.messages ?? []).find((m) => m.id === msg.id);
      assert.equal(raw?.role, 'hostNotice');
      assert.equal(raw?.replacement, undefined);
    }
  });
}

test('B7 foreign summary in a fork preserves latest human protection', async (t) => {
  const f = rewriteFixture(t, false);
  f.session.append('user/message', userMsg('Human request'), { surfaceOp: 'append' });
  f.session.append('user/message', {
    ...userMsg('Inherited summary'), source: { kind: 'penro-loop', replacementId: 'x000012', sessionId: 'parent' },
  }, { surfaceOp: 'append' });
  (f.session as AnyObj).inheritedEventCount = 2;
  f.install();
  await f.preStep();
  const [human, inherited] = f.core.view();
  assert.equal(inherited.messages?.[0].role, 'hostNotice');
  await assert.rejects(f.replace('pc_protect', [{ start_id: human.id, text: null }]), /Latest user request/);
  assert.equal(f.session.batchAppends, 0);
});

test('M3 DSH serialized tool arguments and body key order preserve pending and archived identity', async (t) => {
  const f = rewriteFixture(t);
  const call = f.appendAssistant([
    { type: 'text', text: 'Read' },
    { type: 'tool-call', name: 'read', id: 'read', arguments: '{"path":"file","offset":2}' },
  ]);
  f.appendResult('read', 'Evidence');
  await f.preStep();
  const [pair] = f.core.view();
  const message = call.data.message;
  message.content = [
    { text: 'Read', type: 'text' },
    { type: 'tool-call', id: 'read', name: 'read', arguments: '{ "offset":2, "path":"file" }' },
  ];
  await f.preStep();
  assert.deepEqual(f.core.view(), [pair]);
  assert.equal(pair.messages?.[0].callContents?.read, 'read {"offset":2,"path":"file"}');
  assert.equal(pair.messages?.[0].bodyContent, '[{"text":"Read","type":"text"}]');
  await f.replace('pc_order', [{ start_id: pair.id, text: 'Read file' }]);
  message.content[1].arguments = { path: 'file', offset: 2 };
  await f.preStep();
  assert.equal(f.session.batchAppends, 1);
  assert.deepEqual(f.core.sources(f.core.view()[0].id), pair.messages);
});

test('M4 edit and immediate offload compare with the last synced message', async (t) => {
  const f = rewriteFixture(t);
  const msg = userMsg('Before');
  msg.content.push({ type: 'image', data: 'first' });
  const first = f.session.append('user/message', msg, { surfaceOp: 'append' });
  await f.preStep();
  const [original] = f.core.view();
  const revised = { ...msg, content: [
    { type: 'text', text: 'After' }, { type: 'image', data: 'second' }, { type: 'image', data: 'third' },
  ] };
  const next = f.session.append('user/message', revised, {
    surfaceOp: { op: 'replace', startSeq: first.seq, endSeq: first.seq }, sourceEventSeqs: [first.seq],
  });
  f.session.applyImageOffload(next.seq, [0]);
  await f.preStep();
  const [edited] = f.core.view();
  assert.notEqual(edited.id, original.id);
  assert.equal(Object.hasOwn(edited.messages![0], 'representationDowngrade'), false);
  assert.ok(f.core.find(['After']).length);
  f.session.applyImageOffload(next.seq, [1]);
  await f.preStep();
  assert.equal(f.core.view()[0].id, edited.id);
  assert.equal(Object.hasOwn(f.core.view()[0].messages![0], 'representationDowngrade'), false);
  assert.deepEqual(f.core.sources(original.id), original.messages);
});

test('M5 frozen checkpoint retires an orphaned business call before unfreeze', async (t) => {
  const f = rewriteFixture(t);
  f.appendAssistant([{ type: 'tool-call', id: 'read', name: 'read', arguments: '{}' }]);
  const result = f.appendResult('read', 'Evidence');
  await f.preStep();
  const command = (rawInput: string) => f.cordis.commands.get('penro')!.handler({ agent: f.agent, rawInput });
  assert.equal((await command('freeze')).kind, 'success');
  checkpoint(f.session, result.seq, result.seq);
  assert.ok(JSON.parse(readFileSync(f.stateFile(), 'utf8')).abandonedCalls.includes('read'));
  f.restart();
  assert.equal((await command('unfreeze')).kind, 'success');
  f.appendAssistant([{ type: 'text', text: 'Later work' }]);
  f.session.append('user/message', userMsg('Continue'), { surfaceOp: 'append' });
  await f.preStep();
  assert.ok(f.core.view().every((node) => node.complete));
  const later = f.core.find(['Later work'])[0];
  assert.ok(later);
  await f.replace('pc_later', [{ start_id: later.id, text: 'Saved later work' }]);
  await f.preStep();
  assert.equal(f.pending(), undefined);
  assert.equal(f.core.status().local_compaction_count, 1);
});

for (const output of [undefined, 0]) {
  test('M6 staged output uses the summary estimate after busy retry: ' + String(output), async (t) => {
    const f = rewriteFixture(t);
    f.appendAssistant([{ type: 'text', text: 'Earlier evidence' }]);
    await f.preStep();
    if (output !== undefined) f.core.recordUsage({ input: 5000, output });
    const prior = f.core.status().ewma_compact_out;
    await f.replace('pc_estimate', [{ start_id: f.core.view()[0].id, text: 'Short summary' }]);
    const event = f.pending().policyCommit.event;
    assert.equal(f.pending().policyCommit.observedOutput, null);
    assert.equal(event.compactionOutputTokens, undefined);
    f.session.rejectBatchAt = 1;
    f.session.batchError = Object.assign(Error('Busy'), { code: 'EBUSY' });
    await f.preStep();
    assert.equal(f.pending().callId, 'pc_estimate');
    f.core.recordUsage({ input: 9000, output: 4000 });
    f.session.rejectBatchAt = undefined;
    await f.preStep();
    const alpha = POLICY_PRIORS.EWMA_RATIO_ALPHA;
    const estimate = Math.max(POLICY_PRIORS.COMPACT_OUT_MIN, event.newSummaryTokens[0]);
    assert.equal(f.core.status().ewma_compact_out, alpha * estimate + (1 - alpha) * prior);
    assert.equal(f.core.status().local_compaction_count, 1);
  });
}

test('M8 generation refresh fills a missed prune at seq 10 after indexing seq 11', async (t) => {
  const f = rewriteFixture(t);
  f.appendAssistant([{ type: 'tool-call', name: 'read', id: 'read', arguments: '{}' }]);
  const result = f.appendResult('read', 'Original');
  await f.preStep();
  await f.replace('pc_gap', [{ start_id: f.core.view()[0].id, text: 'Read evidence' }]);
  while (f.session.rawEventCount < 10) f.session.append('step/end', {});
  const notify = (f.session as AnyObj).onAppend;
  (f.session as AnyObj).onAppend = (session: FakeDshSession, event: AnyObj) => {
    if (event.seq !== 10) notify(session, event);
  };
  const pruned = pruneResult(f.session, result.seq, 'Shortened');
  assert.equal(pruned.seq, 11);
  assert.equal(f.session.eventAt(10).type, 'compaction/prune');
  await f.preStep();
  assert.equal(f.session.batchAppends, 1);
  assert.equal(f.pending(), undefined);
  assert.equal(f.core.status().local_compaction_count, 1);
  assert.ok(!f.session.surface.nodes.includes(pruned.seq));
});

for (const text of [null, 'Summary']) {
  test('M9 protected anchor preserves a singleton bootstrap prompt for ' + (text ?? 'deletion'), async (t) => {
    const f = rewriteFixture(t);
    const prompt = f.session.append('user/message', userMsg('a'.repeat(2000)), { surfaceOp: 'append' });
    const anchor = f.session.append('user/message', {
      ...userMsg('Instructions'), source: { kind: 'agent-instructions', form: 'instructions' },
    }, { surfaceOp: 'append' });
    f.session.append('user/message', userMsg('Continue'), { surfaceOp: 'append' });
    await f.preStep();
    const first = f.core.view()[0];
    await f.replace('pc_boot', [{ start_id: first.id, text }]);
    const { event, savedTokens } = f.pending().policyCommit;
    assert.equal(event.pool, 'done');
    assert.equal(event.removedNodeCount, 0);
    assert.equal(event.removedTokens, 0);
    assert.equal(savedTokens, 0);
    await f.preStep();
    assert.equal(f.pending(), undefined);
    assert.deepEqual(f.session.surface.nodes.slice(0, 2), [prompt.seq, anchor.seq]);
    assert.equal(f.core.status().compactionSavedTokens, 0);
    assert.equal(f.core.status().local_compaction_count, 1);
    assert.ok(!f.core.view().some((node) => node.id === first.id));
    if (text) assert.ok(f.core.view().some((node) => node.text?.includes(text)));
  });
}

for (const mode of ['throws', 'returns', 'deletion']) {
  test('M10 receipt alone cannot confirm partial publication when host ' + mode, async (t) => {
    const f = rewriteFixture(t);
    f.appendAssistant([{ type: 'text', text: 'Unpublished evidence' }]);
    f.appendAssistant([{ type: 'text', text: 'Other work' }]);
    await f.preStep();
    const first = f.core.view()[0];
    const before = await f.learning();
    await f.replace('pc_receipt', [{ start_id: first.id, text: mode === 'deletion' ? null : 'Missing summary' }]);
    const append = f.session.append.bind(f.session);
    (f.session as AnyObj).append = (ops: [string, AnyObj, AnyObj][]) => {
      const landed = append(ops.filter(([, msg]) => msg.source?.isReceipt));
      if (mode === 'throws') throw Error('Only receipt landed');
      return landed;
    };
    await f.preStep();
    assert.ok(f.session.deriveMessages().some((msg) => msg.source?.isReceipt));
    assert.ok(!f.session.deriveMessages().some((msg) => msg.source?.replacementId));
    assert.equal(f.pending(), undefined);
    assert.equal(f.core.receipts.pc_receipt, undefined);
    assert.deepEqual(f.core.view()[0], first);
    assert.deepEqual(await f.learning(), before);
  });
}

test('B1 sequence-only deletion fails closed without archived expectations', async (t) => {
  const f = rewriteFixture(t);
  f.appendAssistant([{ type: 'text', text: 'Keep this' }]);
  await f.preStep();
  const first = f.core.view()[0];
  await f.replace('pc_no_source', [{ start_id: first.id, text: null }]);
  const stored = JSON.parse(readFileSync(f.stateFile(), 'utf8'));
  delete stored.pendingCommit.edits[0].expectedFingerprints;
  delete stored.pendingCommit.edits[0].expectedMessageIds;
  writeFileSync(f.stateFile(), JSON.stringify(stored));
  f.restart();
  await f.status();
  f.core['runtime'].storage.versionEditSources = () => undefined;
  const count = f.session.rawEventCount;
  await f.preStep();
  assert.equal(f.session.rawEventCount, count);
  assert.equal(f.pending(), undefined);
  assert.equal(f.core.receipts.pc_no_source, undefined);
  assert.deepEqual(f.core.view()[0], first);
});

test('M10 restart with a receipt appended beside a live call never republishes', async (t) => {
  const f = rewriteFixture(t);
  f.appendAssistant([{ type: 'text', text: 'Keep original' }]);
  await f.preStep();
  const first = f.core.view()[0];
  await f.replace('pc_stray', [{ start_id: first.id, text: 'Missing summary' }]);
  const pending = f.pending();
  f.session.append('user/message', {
    ...userMsg(pending.receipt),
    source: { kind: 'penro-loop', form: 'notice', isReceipt: true, txId: pending.txId, callId: pending.callId },
  }, { surfaceOp: 'append' });
  const count = f.session.rawEventCount;
  f.restart();
  await f.preStep();
  assert.equal(f.session.rawEventCount, count);
  assert.equal(f.pending(), undefined);
  assert.equal(f.core.receipts.pc_stray, undefined);
  assert.equal(f.core.status().local_compaction_count, 0);
  assert.deepEqual(f.core.view()[0], first);
});

test('S1 DSH native checkpoint over a shadowed local summary scales linearly', async (t) => {
  const samples: number[] = [];
  for (const count of [50, 100, 200]) {
    const f = rewriteFixture(t);
    for (let i = 0; i < count; i++) f.appendAssistant([{ type: 'text', text: `Evidence ${i}` }]);
    await f.preStep();
    const before = f.core.view();
    await f.replace('pc_sum', [{ start_id: before[0].id, end_id: before.at(-1)!.id, text: 'Large local summary' }]);
    await f.preStep();
    const summarySeq = f.session.surface.nodes.find((seq) => f.session.eventAt(seq)?.data?.source?.replacementId)!;
    const values = Object.values;
    let scanned = 0;
    try {
      Object.values = function (obj: object) {
        const list = values(obj);
        scanned += list.length;
        return list;
      } as typeof Object.values;
      checkpoint(f.session, summarySeq, summarySeq);
    } finally {
      Object.values = values;
    }
    assert.equal(f.core.status().native_compaction_count, 1);
    samples.push(scanned);
  }
  assert.ok(samples[2] - samples[1] <= 2.5 * (samples[1] - samples[0]) + 50);
});

test('S2 DSH preflight rejects overlapping invalid ranges in linear work', async (t) => {
  const samples: number[] = [];
  for (const count of [50, 100, 200]) {
    const f = rewriteFixture(t);
    let lookups = 0;
    for (let i = 0; i < count; i++) {
      const event = f.appendAssistant([{ type: 'text', text: `Item ${i}` }]);
      Object.defineProperty(event.data.message, 'role', {
        enumerable: true,
        get() {
          lookups++;
          return 'assistant';
        },
      });
    }
    await f.preStep();
    const view = f.core.view();
    const callId = 'pc_overlap';
    f.appendAssistant([{ type: 'tool-call', id: callId, name: 'penro_context', arguments: '{}' }]);
    const changes = Array.from({ length: count }, () => ({
      start_id: view[0].id, end_id: view.at(-1)!.id, text: 'Overlapping',
    }));
    lookups = 0;
    await assert.rejects(
      f.cordis.tools.get('penro_context')!.execute({ action: 'replace', changes }, { callId, agent: f.agent }),
      /earlier change|overlapping/i,
    );
    samples.push(lookups);
  }
  assert.equal(samples[2] - samples[1], 2 * (samples[1] - samples[0]));
});

for (const mutation of ['role flip', 'legacy role flip', 'isError flip', 'pruned isError flip', 'toolCallId flip']) {
  test('B1 DSH pending semantic fingerprint rejects ' + mutation, async (t) => {
    const f = rewriteFixture(t);
    let targetSeq: number;
    if (mutation.includes('role flip')) {
      const ev = f.appendAssistant([{ type: 'text', text: 'Same text' }]);
      targetSeq = ev.seq;
    } else {
      f.appendAssistant([{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }]);
      const res = f.appendResult('c1', 'Tool output');
      targetSeq = res.seq;
    }
    await f.preStep();
    const first = f.core.view()[0];
    await f.replace('pc_b1', [{ start_id: first.id, text: 'Stale summary' }]);
    if (mutation === 'legacy role flip') {
      const stored = JSON.parse(readFileSync(f.stateFile(), 'utf8'));
      delete stored.pendingCommit.edits[0].expectedFingerprints;
      writeFileSync(f.stateFile(), JSON.stringify(stored));
    }
    if (mutation.includes('role flip')) {
      const ev = f.session.eventAt(targetSeq);
      ev.data.message.role = 'user';
    } else if (mutation === 'isError flip') {
      const ev = f.session.eventAt(targetSeq);
      ev.data.message.isError = true;
    } else if (mutation === 'pruned isError flip') {
      const pruned = pruneResult(f.session, targetSeq, 'Pruned output');
      pruned.data.message.isError = true;
    } else {
      const ev = f.session.eventAt(targetSeq);
      ev.data.message.toolCallId = 'other_call';
    }
    if (mutation === 'legacy role flip') f.restart();
    await f.preStep();
    assert.equal(f.session.batchAppends, 0);
    assert.equal(f.pending(), undefined);
    assert.equal(f.core.receipts.pc_b1, undefined);
    assert.equal(f.core.status().local_compaction_count, 0);
  });
}

test('B2 DSH transient EIO reading dsh-state.json preserves pending intent and recovers on retry', async (t) => {
  const f = rewriteFixture(t);
  f.appendAssistant([{ type: 'text', text: 'Durable evidence' }]);
  await f.preStep();
  await f.replace('pc_eio', [{ start_id: f.core.view()[0].id, text: 'Recovered summary' }]);
  const path = f.stateFile();
  const savedOnDisk = readFileSync(path, 'utf8');
  const readOrig = fs.readFileSync;
  try {
    fs.readFileSync = ((target: any, ...rest: any[]) => {
      if (String(target) === path) throw Object.assign(Error('EIO: input/output error'), { code: 'EIO' });
      return (readOrig as any)(target, ...rest);
    }) as typeof fs.readFileSync;
    syncBuiltinESMExports();
    f.restart();
    await f.preStep();
    assert.equal(f.session.batchAppends, 0);
    await assert.rejects(
      f.replace('pc_blocked', [{ start_id: f.core.view()[0].id, text: 'Blocked' }], false),
      /failed to read persisted DSH state/,
    );
  } finally {
    fs.readFileSync = readOrig;
    syncBuiltinESMExports();
  }
  assert.equal(readFileSync(path, 'utf8'), savedOnDisk);
  await f.preStep();
  assert.equal(f.session.batchAppends, 1);
  assert.equal(f.pending(), undefined);
  assert.equal(f.core.status().local_compaction_count, 1);
  assert.ok(f.session.deriveMessages().some((m) => m.source?.replacementId && m.content[0].text.includes('Recovered summary')));
});

for (const disposed of [true, false]) {
  test('B3 DSH plugin reload invalidates stale async readEvents ' + (disposed ? 'with disposal' : 'without disposal'), async (t) => {
    const { workspace, directory } = tmpSession(t);
    const cordisA = createFakeCordis();
    const cordisB = createFakeCordis();
    let activeCordis = cordisA;
    const session = new FakeDshSession('dsh-reload', workspace, (s, ev) => activeCordis.emitSync('session/event', s, ev));
    const agent = { session };
    let resolveStale!: (events: AnyObj[]) => void;
    (session as AnyObj).snapshotEvents = undefined;
    session.readEvents = () => new Promise<AnyObj[]>((resolve) => { resolveStale = resolve; });
    session.append('assistant/message', { turn: 1, step: 1, message: assistantMsg([{ type: 'text', text: 'Evidence' }]) }, { surfaceOp: 'append' });

    let coreA!: PenroLoop;
    createDshPlugin({ dshHome: directory, onCore: (c) => { coreA = c; } }).apply(cordisA.ctx);
    cordisA.ctx.sessions = new Map([[session.id, session]]);
    const staleHydration = cordisA.emit('agent/created', { agent });
    assert.ok(coreA);

    if (disposed) cordisA.ctx.disposeAll();
    activeCordis = cordisB;
    session.readEvents = async () => [session.eventAt(0)];
    let coreB!: PenroLoop;
    createDshPlugin({ dshHome: directory, onCore: (c) => { coreB = c; } }).apply(cordisB.ctx);
    cordisB.ctx.sessions = new Map([[session.id, session]]);
    await cordisB.runPreStep(agent, []);
    session.append('assistant/message', {
      turn: 1, step: 1, message: assistantMsg([{ type: 'tool-call', id: 'pc_new', name: 'penro_context', arguments: '{}' }]),
    }, { surfaceOp: 'append' });
    const out = await cordisB.tools.get('penro_context')!.execute(
      { action: 'replace', changes: [{ start_id: coreB.view()[0].id, text: 'Fresh summary' }] },
      { callId: 'pc_new', agent },
    );
    session.append('tool/result', { turn: 1, step: 1, message: toolResultMsg('pc_new', out.text) }, { surfaceOp: 'append' });

    const statePath = join(coreB.archive, 'dsh-state.json');
    const beforeStale = readFileSync(statePath, 'utf8');
    resolveStale([session.eventAt(0)]);
    await staleHydration;
    assert.equal(readFileSync(statePath, 'utf8'), beforeStale);
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).pendingCommit?.callId, 'pc_new');

    await cordisB.runPreStep(agent, []);
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).pendingCommit, undefined);
    assert.equal(coreB.status().local_compaction_count, 1);
  });
}

test('B4 DSH permanent batch rejection blocks later rogue summary resurrection', async (t) => {
  const f = rewriteFixture(t);
  f.appendAssistant([{ type: 'text', text: 'Original evidence' }]);
  await f.preStep();
  const [original] = f.core.view();
  await f.replace('pc_reject', [{ start_id: original.id, text: 'Rejected summary' }]);
  const canceledId = f.pending().edits[0].replacement as string;
  f.session.rejectBatchAt = 1;
  await f.preStep();
  assert.equal(f.pending(), undefined);
  assert.equal(f.core.status().local_compaction_count, 0);

  f.session.append('user/message', {
    ...userMsg('Rogue summary body'),
    source: { kind: 'penro-loop', sessionId: f.session.id, replacementId: canceledId, txId: 'forged-tx' },
  }, { surfaceOp: 'append' });
  await f.preStep();
  assert.ok(f.core.view().every((n) => n.id !== canceledId && n.text === undefined));
  assert.ok(f.core.view().some((n) => n.id === original.id));
  assert.ok(f.core.view().some((n) => n.messages?.[0].role === 'hostNotice'));

  // Even without dsh-state.json, history.jsonl alone must keep the canceled summary inactive.
  fs.rmSync(f.stateFile(), { force: true });
  f.restart();
  await f.preStep();
  assert.ok(f.core.view().every((n) => n.id !== canceledId && n.text === undefined));
  assert.ok(f.core.view().some((n) => n.id === original.id));
});

test('C3 DSH host error tool result cancels pending replacement without publishing or learning', async (t) => {
  const f = rewriteFixture(t);
  f.appendAssistant([{ type: 'text', text: 'Keep evidence' }]);
  await f.preStep();
  const [first] = f.core.view();
  await f.replace('pc_host_err', [{ start_id: first.id, text: 'Unapplied' }], false);
  f.session.append('tool/result', {
    turn: 1, step: 1, message: toolResultMsg('pc_host_err', 'Cancelled by host', true),
  }, { surfaceOp: 'append' });
  await f.preStep();
  assert.equal(f.session.batchAppends, 0);
  assert.equal(f.pending(), undefined);
  assert.equal(f.core.receipts.pc_host_err, undefined);
  assert.equal(f.core.status().local_compaction_count, 0);
  assert.ok(!f.session.deriveMessages().some((m) => m.source?.replacementId || m.source?.isReceipt));
  assert.deepEqual(f.core.view()[0], first);
});

test('C4 DSH image-bearing short prompt is not preserved as a text-only bootstrap prompt', async (t) => {
  const f = rewriteFixture(t);
  const imgPrompt = userMsg('Short image prompt');
  imgPrompt.content.push({ type: 'image', mimeType: 'image/png', data: 'img-payload' });
  const promptEv = f.session.append('user/message', imgPrompt, { surfaceOp: 'append' });
  const anchorEv = f.session.append('user/message', {
    ...userMsg('Instructions'), source: { kind: 'agent-instructions', form: 'instructions' },
  }, { surfaceOp: 'append' });
  f.session.append('user/message', userMsg('Next turn'), { surfaceOp: 'append' });
  await f.preStep();
  const [first] = f.core.view();
  await f.replace('pc_img_boot', [{ start_id: first.id, text: 'Image prompt summary' }]);
  assert.equal(f.pending().policyCommit.event.removedNodeCount, 1);
  assert.ok(f.pending().policyCommit.event.removedTokens > 0);
  await f.preStep();
  assert.equal(f.pending(), undefined);
  assert.ok(!f.session.surface.nodes.includes(promptEv.seq));
  assert.ok(f.session.surface.nodes.includes(anchorEv.seq));
  assert.equal(f.core.status().local_compaction_count, 1);
});

for (const drift of ['anchor removed', 'anchor inserted']) {
  test('C4 DSH detects bootstrap preservation drift between stage and flush: ' + drift, async (t) => {
    const f = rewriteFixture(t);
    const promptEv = f.session.append('user/message', userMsg('Short prompt'), { surfaceOp: 'append' });
    const neighborEv = drift === 'anchor removed'
      ? f.session.append('user/message', {
          ...userMsg('Instructions'), source: { kind: 'agent-instructions', form: 'instructions' },
        }, { surfaceOp: 'append' })
      : f.appendAssistant([{ type: 'text', text: 'Regular neighbor' }]);
    f.session.append('user/message', userMsg('Continue'), { surfaceOp: 'append' });
    await f.preStep();
    const [first] = f.core.view();
    await f.replace('pc_drift', [{ start_id: first.id, text: 'Condensed prompt' }]);
    if (drift === 'anchor removed') {
      f.session.append('assistant/message', {
        turn: 1, step: 1, message: assistantMsg([{ type: 'text', text: 'No longer protected' }]),
      }, { surfaceOp: { op: 'replace', startSeq: neighborEv.seq, endSeq: neighborEv.seq }, sourceEventSeqs: [neighborEv.seq] });
    } else {
      f.session.append('user/message', {
        ...userMsg('Inserted instructions'), source: { kind: 'agent-instructions', form: 'instructions' },
      }, { surfaceOp: { op: 'replace', startSeq: neighborEv.seq, endSeq: neighborEv.seq }, sourceEventSeqs: [neighborEv.seq] });
    }
    await f.preStep();
    assert.equal(f.session.batchAppends, 0);
    assert.equal(f.pending(), undefined);
    assert.equal(f.core.receipts.pc_drift, undefined);
    assert.equal(f.core.status().local_compaction_count, 0);
    assert.ok(f.session.surface.nodes.includes(promptEv.seq));
  });
}

test('R4-B1a mutated already-pruned tool result before restart is rejected on flush', async (t) => {
  const f = rewriteFixture(t);
  f.appendAssistant([{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }]);
  const raw = f.appendResult('c1', 'Original output');
  await f.preStep();
  const pruned = pruneResult(f.session, raw.seq, 'Pruned output');
  await f.preStep();
  const [first] = f.core.view();
  await f.replace('pc_r4_prune', [{ start_id: first.id, text: 'Stale summary' }]);
  pruned.data.message.content[0].text = 'Mutated before restart';
  f.restart();
  await f.preStep();
  assert.equal(f.session.batchAppends, 0);
  assert.equal(f.pending(), undefined);
  assert.equal(f.core.receipts.pc_r4_prune, undefined);
  assert.equal(f.core.status().local_compaction_count, 0);
  assert.ok(f.core.find(['Mutated before restart']).length);
});

test('R4-B1b offloading one image cannot mask mutation of a second image in the same message', async (t) => {
  const f = rewriteFixture(t);
  const msg = userMsg('Two images');
  msg.content.push({ type: 'image', mimeType: 'image/png', data: 'img-a' });
  msg.content.push({ type: 'image', mimeType: 'image/png', data: 'img-b' });
  const ev = f.session.append('user/message', msg, { surfaceOp: 'append' });
  f.session.append('user/message', userMsg('Continue'), { surfaceOp: 'append' });
  await f.preStep();
  const [original] = f.core.view();
  await f.replace('pc_r4_img', [{ start_id: original.id, text: 'Image summary' }]);
  f.session.applyImageOffload(ev.seq, [0]);
  msg.content[2].data = 'img-b-mutated';
  await f.preStep();
  assert.equal(f.session.batchAppends, 0);
  assert.equal(f.pending(), undefined);
  assert.equal(f.core.receipts.pc_r4_img, undefined);
  assert.equal(f.core.status().local_compaction_count, 0);
  assert.notEqual(f.core.view()[0].id, original.id);
  assert.equal(Object.hasOwn(f.core.view()[0].messages![0], 'representationDowngrade'), false);
});

test('R4-B2 ENOSPC on two-summary state persist never poisons reused summary IDs', async (t) => {
  const f = rewriteFixture(t);
  f.appendAssistant([{ type: 'text', text: 'First work' }]);
  f.appendAssistant([{ type: 'text', text: 'Second work' }]);
  await f.preStep();
  const [first, second] = f.core.view();
  const path = f.stateFile();
  const renameOrig = fs.renameSync;
  try {
    fs.renameSync = (from, to) => {
      if (String(to) === path) throw Object.assign(Error('Disk full'), { code: 'ENOSPC' });
      renameOrig(from, to);
    };
    syncBuiltinESMExports();
    await assert.rejects(
      f.replace('pc_enospc', [
        { start_id: first.id, text: 'First summary' },
        { start_id: second.id, text: 'Second summary' },
      ], false),
      /failed to persist pending DSH surface state/,
    );
  } finally {
    fs.renameSync = renameOrig;
    syncBuiltinESMExports();
  }
  f.appendResult('pc_enospc', 'Failed');
  await f.preStep();
  const live = f.core.view();
  await f.replace('pc_ok', [
    { start_id: live[0].id, text: 'Recovered first summary' },
    { start_id: live[1].id, text: 'Recovered second summary' },
  ]);
  const plannedIds = f.pending().edits.map((e: AnyObj) => e.replacement).filter(Boolean) as string[];
  assert.equal(plannedIds.length, 2);
  await f.preStep();
  assert.equal(f.pending(), undefined);
  assert.equal(f.core.status().local_compaction_count, 1);
  assert.ok(f.core.receipts.pc_ok);
  for (const id of plannedIds) {
    assert.ok(f.core.view().some((n) => n.id === id && n.text !== undefined));
    assert.ok(f.core.sources(id).length > 0);
  }
  f.restart();
  await f.preStep();
  for (const id of plannedIds) {
    assert.ok(f.core.view().some((n) => n.id === id && n.text !== undefined));
  }
});

test('R4-B3 stale async readEvents across module re-evaluation cannot erase new pending commit', async (t) => {
  const { workspace, directory } = tmpSession(t);
  const reloadedUrl = new URL('../integrations/dsh.ts?r4-reload-test', import.meta.url).href;
  const reloaded = (await import(reloadedUrl)) as AnyObj;
  const cordisA = createFakeCordis();
  const cordisB = createFakeCordis();
  let activeCordis = cordisA;
  const session = new FakeDshSession('dsh-mod-reload', workspace, (s, ev) => activeCordis.emitSync('session/event', s, ev));
  const agent = { session };
  let resolveStale!: (events: AnyObj[]) => void;
  (session as AnyObj).snapshotEvents = undefined;
  session.readEvents = () => new Promise<AnyObj[]>((resolve) => { resolveStale = resolve; });
  session.append('assistant/message', { turn: 1, step: 1, message: assistantMsg([{ type: 'text', text: 'Evidence' }]) }, { surfaceOp: 'append' });

  createDshPlugin({ dshHome: directory }).apply(cordisA.ctx);
  cordisA.ctx.sessions = new Map([[session.id, session]]);
  const staleHydration = cordisA.emit('agent/created', { agent });

  // Reload in a brand-new module evaluation WITHOUT disposing cordisA.
  activeCordis = cordisB;
  session.readEvents = async () => [session.eventAt(0)];
  let coreB!: PenroLoop;
  reloaded.createDshPlugin({ dshHome: directory, onCore: (c: PenroLoop) => { coreB = c; } }).apply(cordisB.ctx);
  cordisB.ctx.sessions = new Map([[session.id, session]]);
  await cordisB.runPreStep(agent, []);
  session.append('assistant/message', {
    turn: 1, step: 1, message: assistantMsg([{ type: 'tool-call', id: 'pc_mod_new', name: 'penro_context', arguments: '{}' }]),
  }, { surfaceOp: 'append' });
  const out = await cordisB.tools.get('penro_context')!.execute(
    { action: 'replace', changes: [{ start_id: coreB.view()[0].id, text: 'Reloaded summary' }] },
    { callId: 'pc_mod_new', agent },
  );
  session.append('tool/result', { turn: 1, step: 1, message: toolResultMsg('pc_mod_new', out.text) }, { surfaceOp: 'append' });

  const statePath = join(coreB.archive, 'dsh-state.json');
  const beforeStale = readFileSync(statePath, 'utf8');
  resolveStale([session.eventAt(0)]);
  await staleHydration;
  assert.equal(readFileSync(statePath, 'utf8'), beforeStale);
  assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).pendingCommit?.callId, 'pc_mod_new');
  await cordisB.runPreStep(agent, []);
  assert.equal(coreB.status().local_compaction_count, 1);
  cordisB.ctx.disposeAll();
});

test('R4-B4 DSH checkpoint over edited preserved bootstrap prompt retains live human request', async (t) => {
  const f = rewriteFixture(t);
  const bootMsg = userMsg('Short bootstrap');
  const bootEv = f.session.append('user/message', bootMsg, { surfaceOp: 'append' });
  f.session.append('user/message', {
    ...userMsg('Instructions'), source: { kind: 'agent-instructions', form: 'instructions' },
  }, { surfaceOp: 'append' });
  f.session.append('user/message', userMsg('Latest human request'), { surfaceOp: 'append' });
  await f.preStep();
  const [bootNode] = f.core.view();
  await f.replace('pc_boot_sum', [{ start_id: bootNode.id, text: 'Bootstrap summary' }]);
  await f.preStep();
  const editedBoot = f.session.append('user/message', {
    ...bootMsg, content: [{ type: 'text', text: 'Edited bootstrap same ID' }],
  }, { surfaceOp: { op: 'replace', startSeq: bootEv.seq, endSeq: bootEv.seq }, sourceEventSeqs: [bootEv.seq] });
  await f.preStep();
  checkpoint(f.session, editedBoot.seq, editedBoot.seq);
  await f.preStep();
  assert.ok(f.session.deriveMessages().some((m) => m.content[0].text === 'Latest human request'));
  assert.ok(f.core.find(['Latest human request']).length > 0);
  const nativeSummaries = f.core.view().filter((n) => n.text === 'Native checkpoint');
  assert.equal(nativeSummaries.length, 1);
});

test('R4-M3 switching preset between stage and confirmation does not feed old measurement to reset policy', async (t) => {
  const f = rewriteFixture(t);
  const command = (rawInput: string) => f.cordis.commands.get('penro')!.handler({ rawInput, agent: f.agent });
  assert.equal((await command('preset paper-v1')).kind, 'success');
  f.appendAssistant([{ type: 'text', text: 'Evidence ' + 'word '.repeat(200) }]);
  await f.preStep();
  f.core.recordUsage({ input: 5000, output: 3000 });
  await f.replace('pc_preset_switch', [{ start_id: f.core.view()[0].id, text: 'Paper summary' }]);
  assert.equal(f.pending().policyCommit.preset, 'paper-v1');
  assert.equal((await command('preset experimental')).kind, 'success');
  assert.equal(f.core.preset, 'experimental');
  await f.preStep();
  assert.equal(f.pending(), undefined);
  assert.ok(f.session.deriveMessages().some((m) => m.source?.replacementId));
  assert.equal(f.core.status().ewma_compact_out, POLICY_PRIORS.INIT_COMPACT_OUT);
  assert.equal(f.core.status().local_compaction_count, 0);
});

test('R4-M4 disposed web POST resuming after disposal cannot claim replacement session ownership', async (t) => {
  const { workspace, directory } = tmpSession(t);
  const cordisA = createFakeCordis();
  const cordisB = createFakeCordis();
  let activeCordis = cordisA;
  const session = new FakeDshSession('dsh-web-dispose', workspace, (s, ev) => activeCordis.emitSync('session/event', s, ev));
  const agent = { session };
  session.append('assistant/message', { turn: 1, step: 1, message: assistantMsg([{ type: 'text', text: 'Evidence' }]) }, { surfaceOp: 'append' });

  createDshPlugin({ dshHome: directory }).apply(cordisA.ctx);
  cordisA.ctx.sessions = new Map([[session.id, session]]);
  const staleActionRoute = cordisA.routes.get('/api/penro-loop/action')!;

  let releaseBody!: () => void;
  const pausedReq: AnyObj = {
    method: 'POST',
    url: '/api/penro-loop/action',
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify({ sessionId: session.id, action: 'freeze' }));
      await new Promise<void>((resolve) => { releaseBody = resolve; });
    },
  };
  let staleStatus = 0;
  let staleBody = '';
  const staleRes: AnyObj = {
    statusCode: 200,
    setHeader() {},
    end(chunk: string) {
      staleStatus = this.statusCode;
      staleBody = chunk;
    },
  };
  const inflightPost = staleActionRoute.handler(pausedReq, staleRes);
  await Promise.resolve();

  cordisA.ctx.disposeAll();
  activeCordis = cordisB;
  let coreB!: PenroLoop;
  createDshPlugin({ dshHome: directory, onCore: (c) => { coreB = c; } }).apply(cordisB.ctx);
  cordisB.ctx.sessions = new Map([[session.id, session]]);
  await cordisB.runPreStep(agent, []);
  session.append('assistant/message', {
    turn: 1, step: 1, message: assistantMsg([{ type: 'tool-call', id: 'pc_web', name: 'penro_context', arguments: '{}' }]),
  }, { surfaceOp: 'append' });
  const out = await cordisB.tools.get('penro_context')!.execute(
    { action: 'replace', changes: [{ start_id: coreB.view()[0].id, text: 'Live summary' }] },
    { callId: 'pc_web', agent },
  );
  session.append('tool/result', { turn: 1, step: 1, message: toolResultMsg('pc_web', out.text) }, { surfaceOp: 'append' });

  releaseBody();
  await inflightPost;
  assert.equal(staleStatus, 503);
  assert.match(staleBody, /disposed/i);
  const persisted = JSON.parse(readFileSync(join(coreB.archive, 'dsh-state.json'), 'utf8'));
  assert.equal(persisted.frozen, false);
  assert.equal(persisted.pendingCommit?.callId, 'pc_web');
  await cordisB.runPreStep(agent, []);
  assert.equal(coreB.status().local_compaction_count, 1);
  cordisB.ctx.disposeAll();
});

test('R4-M6 DSH legacy summary ownership and nested-fold checkpoint scale linearly', async (t) => {
  const legacySamples: number[] = [];
  for (const count of [50, 100, 200]) {
    const f = rewriteFixture(t);
    for (let i = 0; i < count; i++) f.appendAssistant([{ type: 'text', text: `Work ${i}` }]);
    await f.preStep();
    const changes = f.core.view().map((node, i) => ({ start_id: node.id, text: `Sum ${i}` }));
    await f.replace('pc_legacy_own', changes);
    await f.preStep();
    const stored = JSON.parse(readFileSync(f.stateFile(), 'utf8'));
    stored.publishedSummaryTxByReplacement = {};
    stored.publishedSummaryMsgByReplacement = {};
    writeFileSync(f.stateFile(), JSON.stringify(stored));
    f.restart();
    const some = Array.prototype.some;
    let scans = 0;
    try {
      Array.prototype.some = function (this: unknown[], fn: any, thisArg?: any) {
        scans += this.length;
        return some.call(this, fn, thisArg);
      };
      await f.preStep();
    } finally {
      Array.prototype.some = some;
    }
    assert.equal(f.core.view().filter((n) => n.text !== undefined).length, count);
    legacySamples.push(scans);
  }
  assert.ok(legacySamples[2] - legacySamples[1] <= 2.5 * (legacySamples[1] - legacySamples[0]) + 100);

  const nestedSamples: number[] = [];
  for (const count of [25, 50, 100]) {
    const f = rewriteFixture(t);
    f.appendAssistant([{ type: 'text', text: 'Seed 0' }]);
    await f.preStep();
    await f.replace('pc_f0', [{ start_id: f.core.view()[0].id, text: 'Fold 0' }]);
    await f.preStep();
    for (let i = 1; i < count; i++) {
      f.appendAssistant([{ type: 'text', text: `Seed ${i}` }]);
      await f.preStep();
      const view = f.core.view();
      await f.replace(`pc_f${i}`, [{ start_id: view[0].id, end_id: view.at(-1)!.id, text: `Fold ${i}` }]);
      await f.preStep();
    }
    const topSeq = f.session.surface.nodes.find((seq) => f.session.eventAt(seq)?.data?.source?.replacementId)!;
    const flatMap = Array.prototype.flatMap;
    let work = 0;
    try {
      Array.prototype.flatMap = (function (this: unknown[], fn: any, thisArg?: any) {
        work += this.length;
        return flatMap.call(this, fn, thisArg);
      }) as typeof Array.prototype.flatMap;
      checkpoint(f.session, topSeq, topSeq);
    } finally {
      Array.prototype.flatMap = flatMap;
    }
    assert.equal(f.core.status().native_compaction_count, 1);
    nestedSamples.push(work);
  }
  assert.ok(nestedSamples[2] - nestedSamples[1] <= 2.5 * (nestedSamples[1] - nestedSamples[0]) + 100);
});

test('R5-M3 DSH paper-v1 preserves upstream policy accounting when bootstrap prompt is retained', async (t) => {
  const f = rewriteFixture(t);
  const command = (rawInput: string) => f.cordis.commands.get('penro')!.handler({ rawInput, agent: f.agent });
  assert.equal((await command('preset paper-v1')).kind, 'success');
  const prompt = f.session.append('user/message', userMsg('Look here '.repeat(200)), { surfaceOp: 'append' });
  f.session.append('user/message', {
    ...userMsg('Instructions'), source: { kind: 'agent-instructions', form: 'instructions' },
  }, { surfaceOp: 'append' });
  f.appendAssistant([{ type: 'text', text: 'Evidence line\n'.repeat(500) }]);
  f.session.append('user/message', userMsg('Continue'), { surfaceOp: 'append' });
  await f.preStep();
  const [retained, removed] = f.core.view();
  await f.replace('pc_paper_anchor', [{ start_id: retained.id, end_id: removed.id, text: 'Found evidence' }]);
  const { event, savedTokens } = f.pending().policyCommit;
  const expectedRemoved = estimateNodeTokens(retained) + estimateNodeTokens(removed);
  assert.equal(event.removedNodeCount, 2);
  assert.equal(event.removedTokens, expectedRemoved);
  assert.equal(savedTokens, expectedRemoved - event.newSummaryTokens[0]);
  await f.preStep();
  await f.preStep();
  assert.ok(f.session.surface.nodes.includes(prompt.seq));
  assert.equal(f.core.status().compactionSavedTokens, savedTokens);
});
