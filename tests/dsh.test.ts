import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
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
    return { nodes: [...this.surfaceNodes] };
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

  append(type: string, data: AnyObj, opts?: AnyObj) {
    if (this.publishing) throw new Error('Reentrant session.append() is prohibited during publication');
    if (type === 'developer/message') {
      throw new Error('SessionFormatError: developer/message does not match an open turn and step');
    }
    const seq = this.events.length;
    const event: AnyObj = { seq, time: Date.now(), type, data, ...(opts ?? {}) };
    if (opts?.surfaceOp === 'append') {
      this.surfaceNodes.push(seq);
    } else if (opts?.surfaceOp?.op === 'replace') {
      const { startSeq, endSeq } = opts.surfaceOp;
      const sIdx = this.surfaceNodes.indexOf(startSeq);
      const eIdx = this.surfaceNodes.indexOf(endSeq);
      if (sIdx < 0 || eIdx < 0 || eIdx < sIdx) {
        throw new Error(`Invalid surfaceOp replace [${startSeq}..${endSeq}]`);
      }
      const shadowed = this.surfaceNodes.slice(sIdx, eIdx + 1);
      const sources: number[] = opts.sourceEventSeqs ?? [];
      for (const s of shadowed) {
        if (!sources.includes(s)) throw new Error(`sourceEventSeqs missing shadowed seq ${s}`);
      }
      this.surfaceNodes.splice(sIdx, shadowed.length, seq);
    }
    this.events.push(event);
    this.publishing = true;
    try {
      this.onAppend(this, event);
    } finally {
      this.publishing = false;
    }
    return event;
  }

  deriveMessages(): AnyObj[] {
    const out: AnyObj[] = [];
    for (const seq of this.surfaceNodes) {
      const ev = this.events[seq];
      if (!ev) continue;
      if (ev.type === 'user/message') {
        out.push(ev.data);
      } else if (ev.type === 'system/message' || ev.type === 'developer/message' || ev.type === 'assistant/message') {
        if (ev.data.message.content.length > 0) out.push(ev.data.message);
      } else if (ev.type === 'tool/result') {
        out.push(ev.data.message);
      }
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
    on(event: string, fn: (...args: any[]) => any) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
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

  async function runPreStep(
    agent: AnyObj,
    messages: AnyObj[],
    turn = 1,
    step = 1,
    modelSelection: AnyObj = { provider: 'mock', model: 'gpt-6-astra' },
  ) {
    const list = listeners.get('agent/pre-step') ?? [];
    let idx = 0;
    const next = async (): Promise<AnyObj> => {
      if (idx < list.length) {
        const fn = list[idx++];
        return fn({ agent, messages, turn, step, modelSelection }, next);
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

test('DSH: a reused ID belongs to the new step after an interrupted batch', async t => {
  const { workspace, directory } = tmpSession(t);
  const { ctx, tools, emit, emitSync, runPreStep } = createFakeCordis();
  let core!: PenroLoop;
  createDshPlugin({ dshHome: directory, onCore: c => core = c }).apply(ctx);
  const session = new FakeDshSession('interrupted', workspace, (s, ev) => emitSync('session/event', s, ev));
  const agent = { session, options: { provider: 'mock', model: 'test' } };
  await emit('agent/created', { agent, source: 'startup' });
  const append = (step: number, blocks: AnyObj[]) => session.append('assistant/message',
    { turn: 1, step, message: assistantMsg(blocks) }, { surfaceOp: 'append' });
  append(1, [{ type: 'text', text: 'old facts' }]);
  append(2, [{ type: 'tool-call', id: 'same', name: 'bash', arguments: '{}' }]);
  append(3, [{ type: 'tool-call', id: 'same', name: 'bash', arguments: '{}' }]);
  session.append('tool/result', { turn: 1, step: 3, message: toolResultMsg('same', 'done') }, { surfaceOp: 'append' });
  await runPreStep(agent, [], 1, 4);
  const args = { action: 'replace', changes: [{ start_id: core.view()[0].id, text: null }] };
  append(4, [{ type: 'tool-call', id: 'edit', name: 'penro_context', arguments: JSON.stringify(args) }]);
  const res = await tools.get('penro_context')!.execute(args, { callId: 'edit', agent });
  assert.match(res.text, /Deleted/);
  assert.deepEqual(core.view().map(node => node.complete), [true, false, true, false]);
  session.append('tool/result', { turn: 1, step: 4, message: toolResultMsg('edit', res.text) }, { surfaceOp: 'append' });
  await runPreStep(agent, [], 1, 5);
  assert.deepEqual(core.view().map(node => node.complete), [false, true, true]);
  assert.match(JSON.stringify(core.view()[2].messages), /penro_receipt/);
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

test('DSH preserves provider identity when resolving GPT-6.2+ active-work hysteresis defaults', async (t) => {
  const { workspace, directory } = tmpSession(t);
  const { ctx, runPreStep, emitSync } = createFakeCordis();
  let capturedCore: any;
  createDshPlugin({ dshHome: directory, onCore: (core) => (capturedCore = core) }).apply(ctx);
  const session = new FakeDshSession('dsh-provider-hyst', workspace, (s, ev) => emitSync('session/event', s, ev), 200000, 'gpt-6.2-sol');
  const agent = { session, options: { provider: 'openrouter', model: 'openai/gpt-6.2-sol' } };
  await runPreStep(agent, [userMsg('hi')], 1, 1, { provider: 'openrouter', model: 'openai/gpt-6.2-sol' });
  assert.equal(capturedCore.engine.settings.activeWorkHysteresis, 2, 'non-OpenAI provider must stay at 2x');

  // Switching session modelSelection to official openai activates 3x default on latest
  await runPreStep(agent, [], 1, 2, { provider: 'openai', model: 'gpt-6.2-sol' });
  assert.equal(capturedCore.engine.settings.activeWorkHysteresis, 3, 'OpenAI GPT-6.2+ must use 3x');

  // Switching to github-copilot drops back to 2x
  await runPreStep(agent, [], 1, 3, { provider: 'github-copilot', model: 'gpt-6.2-astra' });
  assert.equal(capturedCore.engine.settings.activeWorkHysteresis, 2, 'github-copilot must stay at 2x');

  // When requestContext supplies only model without provider, retain matching header/agent provider (non-OpenAI stays 2x)
  const copilotSession = new FakeDshSession('dsh-provider-fallback', workspace, (s, ev) => emitSync('session/event', s, ev), 200000, 'gpt-6.2-sol');
  (copilotSession as any).requestContext = () => ({ model: 'gpt-6.2-sol', contextWindow: 200000 });
  (copilotSession as any).requestHeader = () => ({ config: { provider: 'github-copilot', model: 'gpt-6.2-sol' } });
  const copilotAgent = { session: copilotSession, options: { provider: 'github-copilot', model: 'gpt-6.2-sol' } };
  await runPreStep(copilotAgent, [userMsg('hi')], 1, 1);
  assert.equal(capturedCore.engine.settings.activeWorkHysteresis, 2, 'requestContext model without provider must retain matching github-copilot provider');
});

test('DSH shares core notice classification and open-tail lookup self_id semantics with Pi', async (t) => {
  const { workspace, directory } = tmpSession(t);
  const { ctx, tools, runPreStep, emitSync, routes } = createFakeCordis();
  let capturedCore: any;
  createDshPlugin({ dshHome: directory, tokenEstimator: (s) => s.length, onCore: (core) => (capturedCore = core) }).apply(ctx);
  const penroTool = tools.get('penro_context')!;
  const session = new FakeDshSession('dsh-shared-semantics', workspace, (s, ev) => emitSync('session/event', s, ev), 128000, 'gpt-5.4');
  ctx.sessions = new Map([[session.id, session]]);
  const agent = { session, options: { provider: 'openai', model: 'gpt-5.4' } };

  // Ordinary cleanup notice whose user snippet contains "urgent" must classify as ordinary "notice", not "urgent".
  session.append('user/message', userMsg('urgent fix checklist'), { surfaceOp: 'append' });
  session.append('assistant/message', { turn: 1, step: 1, message: assistantMsg([{ type: 'text', text: 'w'.repeat(24000) }]) }, { surfaceOp: 'append' });
  session.append('user/message', userMsg('next task'), { surfaceOp: 'append' });
  await runPreStep(agent, [userMsg('next task')], 2, 1);
  capturedCore.recordUsage({ input: 28000, output: 100 });
  let emittedNotice = '';
  for (let step = 2; step <= 40; step++) {
    const decision = await runPreStep(agent, [], 2, step);
    const tail = decision?.messages?.at(-1);
    const text = typeof tail?.content === 'string'
      ? tail.content
      : Array.isArray(tail?.content)
        ? tail.content.map((b: any) => b?.text ?? '').join('\n')
        : '';
    if (text.includes('<penro_notice>')) {
      emittedNotice = text;
      break;
    }
  }
  assert.match(emittedNotice, /Context cleanup is worthwhile now/);
  assert.match(emittedNotice, /urgent fix checklist/i);
  const statusRoute = routes.get('/api/penro-loop/status')!;
  const snap = await callRoute(statusRoute, 'GET', `/api/penro-loop/status?sessionId=${session.id}`);
  assert.equal(snap.json.noticeKind, 'notice');

  // Reused call ID resolves only the active open tail group, not an earlier completed group.
  session.append('assistant/message', { turn: 2, step: 1, message: assistantMsg([{ type: 'tool-call', id: 'reused-find', name: 'bash', arguments: '{}' }]) }, { surfaceOp: 'append' });
  session.append('tool/result', { turn: 2, step: 2, message: toolResultMsg('reused-find', 'old done output') }, { surfaceOp: 'append' });
  session.append('user/message', userMsg('follow up'), { surfaceOp: 'append' });
  session.append(
    'assistant/message',
    { turn: 3, step: 1, message: assistantMsg([{ type: 'tool-call', id: 'reused-find', name: 'penro_context', arguments: JSON.stringify({ action: 'find', queries: ['urgent fix'] }) }]) },
    { surfaceOp: 'append' },
  );
  const lookup = await penroTool.execute({ action: 'find', queries: ['urgent fix'] }, { callId: 'reused-find', agent });
  const tailId = capturedCore.view().at(-1).id;
  assert.equal(lookup.self_id, tailId);
  assert.match(lookup.text, new RegExp(`^self_id: ${tailId}\\n`));
});

test('DSH forwards cmd for non-frozen archive reads while keeping paper-v1 frozen', async (t) => {
  const medium = 'line\n'.repeat(1200); // 6,000t: above bash threshold, below 12K read hard cap
  for (const preset of ['latest', 'paper-v1'] as const) {
    const { workspace, directory } = tmpSession(t);
    const { ctx, runPostExecute, emit, emitSync } = createFakeCordis();
    createDshPlugin({ dshHome: directory, preset, tokenEstimator: (s) => s.length }).apply(ctx);
    const session = new FakeDshSession(`dsh-cmd-${preset}`, workspace, (s, ev) => emitSync('session/event', s, ev));
    const agent = { session, options: { provider: 'mock', model: 'gpt-6-astra' } };
    await emit('agent/created', { agent, source: 'startup' });
    const post = await runPostExecute(
      { name: 'bash', arguments: { cmd: 'cat .penro/history.txt' }, agent },
      { isError: false, content: [{ type: 'text', text: medium }] },
    );
    if (preset === 'latest') {
      assert.equal(post.content, undefined, 'latest must forward cmd so archive reads keep the 12K cap');
    } else {
      assert.match(post.content?.[0]?.text ?? '', /tool-out[\\/]/, 'paper-v1 must keep legacy command-only extraction');
    }
  }
});

test('DSH publishes multi-operation replacements atomically via session.append(batch) with rollback safety and zero hot-path snapshot copies', async (t) => {
  const { workspace, directory } = tmpSession(t);
  const { ctx, tools, emit, emitSync, runPreStep } = createFakeCordis();
  let capturedCore: PenroLoop | undefined;
  createDshPlugin({ dshHome: directory, onCore: (c) => (capturedCore = c) }).apply(ctx);

  const baseSession = new FakeDshSession('dsh-atomic-batch', workspace, (s, ev) => emitSync('session/event', s, ev));
  let batchCalls = 0;
  let batchSizes: number[] = [];
  const batchIds: string[][] = [];
  let replaceGeneration = 0;
  let contentGeneration = 0;
  let snapshotCalls = 0;
  let failBatchOnce = true;
  const session: AnyObj = {
    id: baseSession.id,
    header: baseSession.header,
    get seq() {
      return baseSession.rawEventCount;
    },
    get surface() {
      return { nodes: baseSession.surface.nodes, replaceGeneration, contentGeneration };
    },
    requestContext: () => baseSession.requestContext(),
    requestHeader: () => baseSession.requestHeader(),
    eventAt: (seq: number) => baseSession.snapshotEvents()[seq],
    append(typeOrBatch: string | Array<[string, AnyObj, AnyObj]>, data?: AnyObj, opts?: AnyObj) {
      if (Array.isArray(typeOrBatch)) {
        batchCalls += 1;
        batchSizes.push(typeOrBatch.length);
        batchIds.push(typeOrBatch.map(([, msg]) => msg.id));
        // True atomic batch simulation: reject before mutating surface or events.
        if (failBatchOnce) {
          failBatchOnce = false;
          throw new Error('Transient atomic batch storage lock');
        }
        const events = typeOrBatch.map(([type, d, o]) => baseSession.append(type, d, o));
        replaceGeneration += 1;
        contentGeneration += 1;
        return events;
      }
      const ev = baseSession.append(typeOrBatch, data!, opts);
      contentGeneration += 1;
      if (opts?.surfaceOp?.op === 'replace') replaceGeneration += 1;
      return ev;
    },
    deriveMessages: () => baseSession.deriveMessages(),
    readEvents: () => baseSession.readEvents(),
    snapshotEvents: () => {
      snapshotCalls += 1;
      return baseSession.snapshotEvents();
    },
  };
  const agent = { session, options: { provider: 'mock', model: 'gpt-6-astra' } };
  await emit('agent/created', { agent, source: 'startup' });
  const baselineSnapshots = snapshotCalls;

  session.append('user/message', userMsg('Turn 1 question'), { surfaceOp: 'append' });
  session.append('assistant/message', { turn: 1, step: 1, message: assistantMsg([{ type: 'text', text: 'Turn 1 answer' }]) }, { surfaceOp: 'append' });
  session.append('user/message', userMsg('Turn 2 question'), { surfaceOp: 'append' });
  await runPreStep(agent, [], 2, 1);
  assert.equal(snapshotCalls, baselineSnapshots, 'ordinary pre-step must not copy full snapshotEvents when seq watermark is current');

  const penroTool = tools.get('penro_context')!;
  const [g1] = capturedCore!.view();
  const callId = 'pc_atomic_1';
  const changes = [{ start_id: g1.id, text: 'Condensed Turn 1.' }];
  session.append(
    'assistant/message',
    { turn: 2, step: 1, message: assistantMsg([{ type: 'tool-call', id: callId, name: 'penro_context', arguments: JSON.stringify({ action: 'replace', changes }) }]) },
    { surfaceOp: 'append' },
  );
  const res = await penroTool.execute({ action: 'replace', changes }, { callId, agent });
  session.append('tool/result', { turn: 2, step: 1, message: toolResultMsg(callId, res.text) }, { surfaceOp: 'append' });

  const surfaceBefore = [...session.surface.nodes];
  const historyBefore = capturedCore!.history();
  // agent/pre-step catches transient surface-lock failures without crashing the turn, prematurely adopting, or partially mutating the surface.
  await runPreStep(agent, [], 2, 2);
  assert.equal(batchCalls, 1);
  assert.deepEqual(session.surface.nodes, surfaceBefore, 'rejected atomic batch must leave zero partial writes on the surface');
  assert.deepEqual(capturedCore!.history(), historyBefore, 'rejected atomic batch must not prematurely adopt archive commit');

  // Next pre-step retries the exact persisted batch (identical outgoing message IDs) atomically and succeeds.
  await runPreStep(agent, [], 2, 3);
  assert.equal(batchCalls, 2);
  assert.deepEqual(batchSizes, [2, 2]);
  assert.deepEqual(batchIds[1], batchIds[0], 'retry must reuse persisted message IDs without regenerating');
  assert.equal(snapshotCalls, baselineSnapshots, 'batch flush must also avoid redundant snapshotEvents copies');
  const derived = session.deriveMessages();
  assert.ok(derived.some((m: AnyObj) => /<penro_summary/.test(m.content?.[0]?.text ?? '')));
  assert.ok(derived.some((m: AnyObj) => /<penro_receipt/.test(m.content?.[0]?.text ?? '')));
});

test('DSH tracks compaction/prune rewrites (host-faithful and omitted-step) for tool-call pairing and queued commits', async (t) => {
  const { workspace, directory } = tmpSession(t);
  const { ctx, tools, emit, emitSync, runPreStep } = createFakeCordis();
  let capturedCore: PenroLoop | undefined;
  createDshPlugin({ dshHome: directory, onCore: (c) => (capturedCore = c) }).apply(ctx);

  const session = new FakeDshSession('dsh-prune-tracking', workspace, (s, ev) => emitSync('session/event', s, ev));
  const agent = { session, options: { provider: 'mock', model: 'gpt-6-astra' } };
  await emit('agent/created', { agent, source: 'startup' });

  // Turn 1: tool call + result at turn 1, step 1
  session.append('user/message', userMsg('Inspect log A'), { surfaceOp: 'append' });
  session.append(
    'assistant/message',
    { turn: 1, step: 1, message: assistantMsg([{ type: 'tool-call', id: 'call_p1', name: 'bash', arguments: '{"command":"cat a.log"}' }]) },
    { surfaceOp: 'append' },
  );
  const rawRes1 = toolResultMsg('call_p1', 'huge raw output A');
  const res1Ev = session.append('tool/result', { turn: 1, step: 1, message: rawRes1 }, { surfaceOp: 'append' });

  // Turn 2: another tool call + result at turn 2, step 1
  session.append('user/message', userMsg('Inspect log B'), { surfaceOp: 'append' });
  session.append(
    'assistant/message',
    { turn: 2, step: 1, message: assistantMsg([{ type: 'tool-call', id: 'call_p2', name: 'bash', arguments: '{"command":"cat b.log"}' }]) },
    { surfaceOp: 'append' },
  );
  const rawRes2 = toolResultMsg('call_p2', 'huge raw output B');
  const res2Ev = session.append('tool/result', { turn: 2, step: 1, message: rawRes2 }, { surfaceOp: 'append' });

  // Prune Turn 1 before replace (with omitted turn/step metadata, testing stepBySeq inheritance).
  session.append('compaction/prune', { shadowedSeqs: [res1Ev.seq] });
  session.append(
    'tool/result',
    { message: { ...rawRes1, content: [{ type: 'text', text: '[pruned A]' }] } },
    { surfaceOp: { op: 'replace', startSeq: res1Ev.seq, endSeq: res1Ev.seq }, sourceEventSeqs: [res1Ev.seq] },
  );
  session.append('user/message', userMsg('Now clean up earlier turns'), { surfaceOp: 'append' });
  await runPreStep(agent, [], 3, 1);

  const penroTool = tools.get('penro_context')!;
  const nodes = capturedCore!.view();
  const group1 = nodes.find((n) => JSON.stringify(n.messages ?? '').includes('call_p1'))!;
  const group2 = nodes.find((n) => JSON.stringify(n.messages ?? '').includes('call_p2'))!;
  assert.ok(group1 && group2);

  // Stage a replacement covering BOTH Turn 1 (already pruned) and Turn 2 (still unpruned).
  const callId = 'pc_prune_1';
  const changes = [{ start_id: group1.id, end_id: group2.id, text: 'Condensed logs A and B.' }];
  session.append(
    'assistant/message',
    { turn: 3, step: 1, message: assistantMsg([{ type: 'tool-call', id: callId, name: 'penro_context', arguments: JSON.stringify({ action: 'replace', changes }) }]) },
    { surfaceOp: 'append' },
  );
  const res = await penroTool.execute({ action: 'replace', changes }, { callId, agent });
  session.append('tool/result', { turn: 3, step: 1, message: toolResultMsg(callId, res.text) }, { surfaceOp: 'append' });

  // Host-faithful DSH compaction/prune on Turn 2 AFTER replace is staged (preserving original turn:2, step:1).
  session.append('compaction/prune', { shadowedSeqs: [res2Ev.seq] });
  session.append(
    'tool/result',
    { turn: 2, step: 1, message: { ...rawRes2, content: [{ type: 'text', text: '[pruned B]' }] } },
    { surfaceOp: { op: 'replace', startSeq: res2Ev.seq, endSeq: res2Ev.seq }, sourceEventSeqs: [res2Ev.seq] },
  );

  // Flush must resolve res2Ev.seq -> pruned seq cleanly and replace both tool pairs with zero orphans!
  await runPreStep(agent, [], 3, 2);
  const derived = session.deriveMessages();
  assert.ok(!derived.some((m) => m.role === 'tool' && (m.toolCallId === 'call_p1' || m.toolCallId === 'call_p2')));
  assert.ok(derived.some((m) => /Condensed logs A and B\./.test(m.content?.[0]?.text ?? '')));
});

test('DSH replaces image prompts and prior summaries across bootstrap anchors while keeping tiny text-only prompts warm', async (t) => {
  for (const kind of ['image', 'summary', 'text'] as const) {
    const { workspace, directory } = tmpSession(t);
    const { ctx, tools, emit, emitSync, runPreStep } = createFakeCordis();
    let capturedCore: PenroLoop | undefined;
    createDshPlugin({ dshHome: directory, onCore: (c) => (capturedCore = c) }).apply(ctx);

    const session = new FakeDshSession(`dsh-bootstrap-${kind}`, workspace, (s, ev) => emitSync('session/event', s, ev));
    const agent = { session, options: { provider: 'mock', model: 'gpt-6-astra' } };
    await emit('agent/created', { agent, source: 'startup' });

    let preAnchorSeq: number;
    let anchorEv: AnyObj;
    if (kind === 'image') {
      preAnchorSeq = session.append(
        'user/message',
        {
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'image', mediaType: 'image/png', data: 'AAAA'.repeat(200) }],
          source: { kind: 'user' },
        },
        { surfaceOp: 'append' },
      ).seq;
      anchorEv = session.append(
        'user/message',
        { id: randomUUID(), role: 'user', content: [{ type: 'text', text: '# AGENTS.md' }], source: { kind: 'agent-instructions', form: 'instructions' } },
        { surfaceOp: 'append' },
      );
    } else if (kind === 'summary') {
      // Place anchor right after Turn 1 so summarizing Turn 1 leaves a SINGLETON <penro_summary> directly ahead of the anchor.
      session.append('user/message', userMsg('Early setup note'), { surfaceOp: 'append' });
      anchorEv = session.append(
        'user/message',
        { id: randomUUID(), role: 'user', content: [{ type: 'text', text: '# AGENTS.md' }], source: { kind: 'agent-instructions', form: 'instructions' } },
        { surfaceOp: 'append' },
      );
      session.append('user/message', userMsg('Keep going'), { surfaceOp: 'append' });
      await runPreStep(agent, [], 2, 1);
      const [firstNode] = capturedCore!.view();
      const c0 = 'pc_seed_summary';
      const ch0 = [{ start_id: firstNode.id, text: 'Early setup summary.' }];
      session.append('assistant/message', { turn: 2, step: 1, message: assistantMsg([{ type: 'tool-call', id: c0, name: 'penro_context', arguments: JSON.stringify({ action: 'replace', changes: ch0 }) }]) }, { surfaceOp: 'append' });
      const r0 = await tools.get('penro_context')!.execute({ action: 'replace', changes: ch0 }, { callId: c0, agent });
      session.append('tool/result', { turn: 2, step: 1, message: toolResultMsg(c0, r0.text) }, { surfaceOp: 'append' });
      await runPreStep(agent, [], 2, 2);
      const summaryMsg = session.deriveMessages().find((m) => /Early setup summary\./.test(m.content?.[0]?.text ?? ''))!;
      preAnchorSeq = session.snapshotEvents().find((e) => e.data?.id === summaryMsg.id)!.seq;
      assert.equal(session.surface.nodes[0], preAnchorSeq);
      assert.equal(session.surface.nodes[1], anchorEv.seq, 'summary must be a singleton directly ahead of the bootstrap anchor');
    } else {
      preAnchorSeq = session.append('user/message', userMsg('Tiny intro prompt'), { surfaceOp: 'append' }).seq;
      anchorEv = session.append(
        'user/message',
        { id: randomUUID(), role: 'user', content: [{ type: 'text', text: '# AGENTS.md' }], source: { kind: 'agent-instructions', form: 'instructions' } },
        { surfaceOp: 'append' },
      );
    }
    // Add a full turn AFTER the bootstrap anchor so a single replace span crosses the anchor (making pre-anchor segment !isLastSeg!).
    session.append('user/message', userMsg('Work after anchor'), { surfaceOp: 'append' });
    session.append('assistant/message', { turn: 3, step: 1, message: assistantMsg([{ type: 'text', text: 'Completed post-anchor work.' }]) }, { surfaceOp: 'append' });
    session.append('user/message', userMsg('Final current request'), { surfaceOp: 'append' });
    await runPreStep(agent, [], 4, 1);

    const penroTool = tools.get('penro_context')!;
    const nodes = capturedCore!.view();
    const startNode = nodes[0];
    const endNode = nodes.find((n) => JSON.stringify(n.messages ?? '').includes('Completed post-anchor work.'))!;
    assert.ok(startNode && endNode && startNode.id !== endNode.id);

    const callId = `pc_cross_${kind}`;
    const changes = [{ start_id: startNode.id, end_id: endNode.id, text: `Condensed ${kind} span across anchor.` }];
    session.append(
      'assistant/message',
      { turn: 4, step: 1, message: assistantMsg([{ type: 'tool-call', id: callId, name: 'penro_context', arguments: JSON.stringify({ action: 'replace', changes }) }]) },
      { surfaceOp: 'append' },
    );
    const res = await penroTool.execute({ action: 'replace', changes }, { callId, agent });
    session.append('tool/result', { turn: 4, step: 1, message: toolResultMsg(callId, res.text) }, { surfaceOp: 'append' });

    await runPreStep(agent, [], 4, 2);
    assert.ok(session.surface.nodes.includes(anchorEv.seq), `${kind}: protected bootstrap anchor must stay intact`);
    if (kind === 'text') {
      assert.ok(session.surface.nodes.includes(preAnchorSeq), 'tiny text-only prompt ahead of bootstrap anchor stays warm');
    } else {
      assert.ok(!session.surface.nodes.includes(preAnchorSeq), `${kind} ahead of bootstrap anchor must be replaced, not kept forever`);
    }
  }
});
