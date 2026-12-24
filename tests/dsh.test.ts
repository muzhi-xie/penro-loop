import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { session as tmpSession } from './session.ts';
import { createDshPlugin, observeUsage, publicMessage } from '../integrations/dsh.ts';
import type { PenroLoop } from '../src/spi.ts';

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

test('DSH penro_context reports actionable errors when queries and changes are mixed', async (t) => {
  const { workspace, directory } = tmpSession(t);
  const { ctx, tools, emitSync } = createFakeCordis();
  createDshPlugin({ dshHome: directory }).apply(ctx);
  const penroTool = tools.get('penro_context')!;
  const session = new FakeDshSession('dsh-arg-check', workspace, (s, ev) => emitSync('session/event', s, ev));
  const agent = { session, options: { provider: 'mock', model: 'gpt-6-astra' } };
  await assert.rejects(
    penroTool.execute({ action: 'replace', queries: ['old'], changes: [] }, { callId: 'c1', agent }),
    /omit "queries" when action is "replace"/,
  );
  await assert.rejects(
    penroTool.execute({ action: 'find', queries: ['old'], changes: [] }, { callId: 'c2', agent }),
    /omit "changes" when action is "find"/,
  );
  await assert.rejects(
    penroTool.execute({ action: 'find', queries: ['old'], extra: true }, { callId: 'c3', agent }),
    /unexpected field\(s\) "extra" \(allowed: action, queries, changes\)/,
  );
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
  assert.equal(f.core.view()[0].messages?.[1].representationDowngrade, true);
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
  assert.equal(after.messages?.[0].representationDowngrade, true);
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
  assert.equal(f.core.view()[0].messages?.[1].representationDowngrade, undefined);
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
