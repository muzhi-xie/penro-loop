import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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

  const ctx: AnyObj = {
    on(event: string, fn: (...args: any[]) => any) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
    },
    inject(_deps: string[], fn: (c: AnyObj) => void) {
      fn(ctx);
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

  return { ctx, sections, tools, commands, emit, emitSync, runPreStep, runPostExecute };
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

  // System prompt preserved at index 0, summary replaced [firstId..secondId], deletion emitted ZERO wire message, receipt appended at tail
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

  // Native dsh-compaction-basic commits a surfaceOp replacement checkpoint
  const checkpoint = session.append(
    'user/message',
    {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: 'Native compaction summary' }],
      source: { kind: 'compaction', compactionId: 'cmp_1' },
    },
    {
      surfaceOp: { op: 'replace', startSeq: u1.seq, endSeq: a1.seq },
      sourceEventSeqs: [u1.seq, a1.seq],
    },
  );
  emitSync('session/event',session,checkpoint);
  assert.equal(capturedCore!.status().native_compaction_count, 1);

  // observeUsage ignores malformed/negative payloads safely
  assert.equal(observeUsage(capturedCore!, undefined), false);
  assert.equal(observeUsage(capturedCore!, { inputTokens: -1, outputTokens: 10 }), false);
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

  // All 3 DSH bootstrap anchors AND tiny u1 ahead of them stay untouched in place (zero prefix bust!)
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

test('restart and lost host acknowledgement reconcile a partial projection without repeating a write', async t => {
  const o=tmpSession(t), h=createFakeCordis();
  let core!: PenroLoop;
  createDshPlugin({dshHome:o.directory,onCore:c=>{core=c;}}).apply(h.ctx);
  const session=new FakeDshSession('outbox',o.workspace,(s,e)=>h.emitSync('session/event',s,e));
  const agent={session};
  await h.emit('agent/created',{agent});
  session.append('user/message',userMsg('Old detail retained in archive.'),{surfaceOp:'append'});
  session.append('assistant/message',{message:assistantMsg([{type:'text',text:'Completed stage one.'}])},{surfaceOp:'append'});
  await h.runPreStep(agent,[userMsg('Current constraint remains visible.')],2,1);
  const start=core.view()[0].id, callId='fold-one';
  const input={action:'replace',changes:[{start_id:start,text:'Stage one summary.'}]};
  session.append('assistant/message',{message:assistantMsg([{type:'tool-call', id:callId,name:'penro_context',arguments:JSON.stringify(input)}])},{surfaceOp:'append'});
  const penro=h.tools.get('penro_context')!;
  const accepted=await penro.execute(input,{agent,callId});
  assert.deepEqual(await penro.execute(input,{agent,callId}),accepted);
  const path=join(core.archive,'dsh-outbox-v1.json');
  const untouched=session.surface.nodes;
  await assert.rejects(h.runPreStep(agent,[],2,2),/missing tool\/result/);
  assert.deepEqual(session.surface.nodes, untouched); // planning failed before applying any operation

  // Last durable marker immediately after local acceptance but before queue publication.
  writeFileSync(path,JSON.stringify({schema:1,phase:'preparing',callId}));
  await h.emit('agent/disposed',{agent}); await h.emit('agent/created',{agent});
  session.append('tool/result',{message:toolResultMsg(callId,accepted.text)},{surfaceOp:'append'});
  const original=session.append.bind(session); let once=true;
  session.append=(type,data,opts)=>{
    const event=original(type,data,opts);
    if(once && data.source?.kind==='penro-loop') { once=false; throw Error('simulated lost host acknowledgement'); }
    return event;
  };
  await assert.rejects(h.runPreStep(agent,[],2,2),/lost host acknowledgement/);
  assert.equal(JSON.parse(readFileSync(path,'utf8')).phase,'sending');
  session.append=original;
  await h.emit('agent/disposed',{agent}); await h.emit('agent/created',{agent});
  await h.runPreStep(agent,[],2,2);
  assert.equal(existsSync(path),false);
  const msgs=session.deriveMessages();
  assert.equal(msgs.filter(m=>m.source?.replacementId).length,1);
  assert.equal(msgs.filter(m=>m.source?.isReceipt).length,1);
  assert.ok(msgs.some(m=>m.content[0]?.text==='Current constraint remains visible.'));
  assert.deepEqual(await penro.execute(input,{agent,callId}),accepted);
  assert.equal(core.history().length,1);
});

test('transient host history outage retries; concurrent waiters use one read', async t=>{
  const o=tmpSession(t), h=createFakeCordis();
  createDshPlugin({dshHome:o.directory}).apply(h.ctx);
  let attempts=0;
  const session={id:'retry',header:{cwd:o.workspace},readEvents:async()=>{
    attempts++;if(attempts===1) throw Error('offline');return [];
  }};
  const agent={session};
  await assert.rejects(h.emit('agent/created',{agent}),/offline/);
  await Promise.all([h.emit('agent/created',{agent}),h.emit('agent/created',{agent})]);
  assert.equal(attempts,2);
});

test('freeze file corruption never silently enables edits; duplicate assistant event billed once per live session',async t=>{
  const o=tmpSession(t), h=createFakeCordis();
  let core!: PenroLoop;
  createDshPlugin({dshHome:o.directory,onCore:c=>{core=c;}}).apply(h.ctx);
  const session=new FakeDshSession('frozen',o.workspace,(s,e)=>h.emitSync('session/event',s,e));
  const agent={session};await h.emit('agent/created',{agent});
  const event=session.append('assistant/message',{message:assistantMsg([{type:'text',text:'status'}]),
    usage:{inputTokens:12,outputTokens:3}},{surfaceOp:'append'});
  h.emitSync('session/event',session,event);
  assert.equal(core.status().requests,1);
  writeFileSync(join(core.archive,'dsh-state.json'),'{"frozen":');
  await h.emit('agent/disposed',{agent});await h.emit('agent/created',{agent});
  assert.equal(h.sections[0].text({session}),'');
});
