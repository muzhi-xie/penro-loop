import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createDshPlugin } from '../integrations/dsh.ts';
import type { PenroLoop } from '../src/spi.ts';
import { session as tmpSession } from './session.ts';

type Host = Record<string, any>;

/** Replay the same append-only DSH log and ordered surface across plugin reloads. */
function harness(t: TestContext) {
  const { directory, workspace } = tmpSession(t);
  const events: Host[] = [];
  const nodes: number[] = [];
  const listeners = new Map<string, (...args: any[]) => any>();
  let core!: PenroLoop;
  let tool!: Host;
  let failAt = 0;
  const session = {
    id: 'tool-batches', header: { cwd: workspace }, surface: { nodes },
    snapshotEvents: () => events.slice(),
    deriveMessages: () => nodes.map(seq => events[seq].data.message ?? events[seq].data),
    append(type: string, data: Host, options: Host = {}) {
      if (typeof options.surfaceOp === 'object' && --failAt === 0) throw Error('host write interrupted');
      const seq = events.length;
      const event = { seq, type, data, ...options };
      if (options.surfaceOp === 'append') nodes.push(seq);
      else if (options.surfaceOp) {
        const start = nodes.indexOf(options.surfaceOp.startSeq);
        const end = nodes.indexOf(options.surfaceOp.endSeq);
        assert.ok(start >= 0 && end >= start);
        assert.deepEqual(options.sourceEventSeqs, nodes.slice(start, end + 1));
        nodes.splice(start, end - start + 1, seq);
      }
      events.push(event);
      listeners.get('session/event')!(session, event);
      return event;
    },
  };
  const agent = { session };
  function reload() {
    listeners.clear();
    createDshPlugin({ dshHome: directory, onCore: c => core = c }).apply({
      on: (name: string, fn: (...args: any[]) => any) => listeners.set(name, fn),
      tools: { register: (def: Host) => tool = def }, systemPrompt: { section() {} },
    });
  }
  reload();
  const surface = { surfaceOp: 'append' };
  const text = (value: string) => [{ type: 'text', text: value }];
  const user = (value: string) => ({ id: `m${events.length}`, role: 'user', source: { kind: 'user' }, content: text(value) });
  async function step(turn: number, step: number, prompt?: string) {
    const messages = prompt ? [user(prompt)] : [];
    await listeners.get('agent/pre-step')!({ agent, turn, step, messages }, async () => ({ kind: 'enter', messages }));
    for (const message of messages) session.append('user/message', message, surface);
    session.append('step/start', { turn, step });
  }
  function anchor() {
    const message = { id: `m${events.length}`, role: 'user', source: { kind: 'runtime-context', form: 'snapshot' }, content: text('Host state') };
    return session.append('user/message', message, surface).seq;
  }
  function assistant(turn: number, step: number, content: Host[]) {
    const message = { id: `m${events.length}`, role: 'assistant', content, source: { kind: 'model' } };
    return session.append('assistant/message', { turn, step, message }, surface).seq;
  }
  function call(turn: number, step: number, id: string, name = 'bash', args: Host = { command: 'pwd' }) {
    const data = { name, arguments: JSON.stringify(args) };
    const seq = assistant(turn, step, [{ type: 'tool-call', id, ...data }]);
    session.append('tool/call', { turn, step, callId: id, ...data });
    return seq;
  }
  function result(turn: number, step: number, id: string, output: string, isError = false) {
    const message = { isError, id: `m${events.length}`, role: 'tool', toolCallId: id, source: { kind: 'tool', callId: id }, content: text(output) };
    return session.append('tool/result', { turn, step, message }, surface).seq;
  }
  const execute = (callId: string, args: Host) => tool.execute(args, { agent, callId });
  async function replace(turn: number, step: number, id = 'x') {
    const args = { action: 'replace', changes: [{ start_id: core.view()[0].id, text: 'Earlier findings' }] };
    const seq = call(turn, step, id, 'penro_context', args);
    const out = await execute(id, args);
    assert.equal(out.status, 'replaced');
    return { seq, receipt: out.text };
  }
  return {
    nodes, step, call, result, replace, reload, execute, anchor, messages: session.deriveMessages, core: () => core,
    interruptWrite: (ordinal: number) => { failAt = ordinal; },
    fact: () => assistant(1, 1, text('Old facts')),
    probe: () => listeners.get('agent/pre-step')!({ agent, turn: 1, step: 3 }, async () => ({ kind: 'stop' })),
  };
}

test('DSH interrupted replace cannot consume a retry and a later bash result with its ID', async t => {
  const h = harness(t);
  h.fact();
  await h.step(1, 2);
  await h.replace(1, 2);
  // The pre-step hook runs before DSH publishes the incoming user retry.
  await h.step(2, 1, 'Retry and preserve the new output');
  h.reload();
  h.call(2, 1, 'x');
  h.result(2, 1, 'x', 'unrelated output');
  const before = h.nodes.slice();
  await h.step(2, 2);
  assert.deepEqual(h.nodes, before, 'no part of the stale plan may be published');
  h.reload();
  const args = { action: 'find', queries: ['unrelated output'] };
  h.call(2, 2, 'x', 'penro_context', args);
  assert.match((await h.execute('x', args)).text, /unrelated output/);
  assert.deepEqual(h.nodes.slice(0, -1), before);
});

for (const restart of [false, true]) test('DSH only adopts published edits, restart: ' + restart, async t => {
  const h = harness(t);
  h.fact();
  await h.step(1, 2);
  const old = h.core().view()[0].id;
  await h.replace(1, 2);
  if (restart) h.reload();
  await h.step(2, 1, 'Retry');
  await h.step(2, 2);
  assert.equal(h.core().view()[0].id, old);
  assert.equal(h.core().receipts.x, undefined);
  assert.equal(h.core().status().append_count, 0);
  const { receipt } = await h.replace(2, 2, 'x');
  if (restart) h.reload();
  h.result(2, 2, 'x', receipt);
  await h.step(2, 3);
  assert.ok(h.messages()[0].source.replacementId);
  assert.equal(h.core().view()[0].id, h.messages()[0].source.replacementId);
  assert.equal(h.core().receipts.x, receipt);
  assert.equal(h.core().status().append_count, 1);
});

test('DSH never adopts a replacement whose tool returned an error', async t => {
  const h = harness(t);
  h.fact();
  await h.step(1, 2);
  await h.replace(1, 2);
  h.result(1, 2, 'x', 'Aborted by user', true);
  const before = h.nodes.slice();
  h.reload();
  await h.step(1, 3);
  assert.deepEqual(h.nodes, before);
  assert.equal(h.core().receipts.x, undefined);
  assert.equal(h.core().status().append_count, 0);
});

test('DSH resumes a partial surface write without duplicating or losing the first edit', async t => {
  const h = harness(t);
  h.fact();
  await h.step(1, 2);
  const { receipt } = await h.replace(1, 2);
  h.result(1, 2, 'x', receipt);
  h.interruptWrite(2);
  await h.step(1, 3);
  const first = h.messages()[0];
  assert.ok(first.source.replacementId);
  assert.equal(h.core().receipts.x, undefined);
  h.reload();
  await h.step(1, 4);
  assert.equal(h.messages()[0].id, first.id);
  assert.equal(h.core().view()[0].id, first.source.replacementId);
  assert.equal(h.core().receipts.x, receipt);
  assert.equal(h.messages().filter(m => m.source?.isReceipt).length, 1);
  const args = { action: 'find', queries: ['Earlier findings'] };
  h.call(1, 4, 'lookup', 'penro_context', args);
  assert.match((await h.execute('lookup', args)).text, /Earlier findings/);
});

test('DSH does not overwrite a newer native checkpoint with a staged replacement', async t => {
  const h = harness(t);
  h.fact();
  h.fact();
  await h.step(1, 2);
  const args = { action: 'replace', changes: [{ start_id: h.core().view()[1].id, text: 'Second fact' }] };
  h.call(1, 2, 'x', 'penro_context', args);
  const out = await h.execute('x', args);
  h.core().nativeCompacted({ key: 'C', summary: 'First fact', prefixIds: [h.messages()[0].id] });
  const checkpoint = h.core().replacementFor('C');
  assert.ok(checkpoint);
  h.result(1, 2, 'x', out.text);
  const before = h.nodes.slice();
  h.reload();
  await h.step(1, 3);
  assert.equal(h.core().replacementFor('C'), checkpoint);
  assert.deepEqual(h.nodes, before);
  assert.equal(h.core().receipts.x, undefined);
});

test('DSH delayed flush recovers only the original result when a later batch reuses the ID', async t => {
  const h = harness(t);
  h.fact();
  await h.step(1, 2);
  const { seq, receipt } = await h.replace(1, 2);
  await h.probe(); // still no result: retain the plan, do not partially apply it
  assert.equal(h.nodes.at(-1), seq);
  h.result(1, 2, 'x', receipt);
  const later = [h.call(2, 1, 'x'), h.result(2, 1, 'x', 'keep this result')];
  h.reload();
  await h.step(2, 2);
  assert.deepEqual(h.nodes.slice(-2), later);
  assert.ok(h.messages()[0].source.replacementId);
  assert.equal(h.messages()[1].source.isReceipt, true);
  assert.equal(h.nodes.length, 4);
});

test('DSH closure permits replacing only the first of two completed batches reusing a call ID', async t => {
  const h = harness(t);
  h.call(1, 1, 'x');
  h.result(1, 1, 'x', 'first');
  const second = [h.call(1, 2, 'x'), h.result(1, 2, 'x', 'second')];
  await h.step(1, 3);
  const { receipt } = await h.replace(1, 3, 'y');
  h.result(1, 3, 'y', receipt);
  await h.step(1, 4);
  assert.deepEqual(h.nodes.slice(1, 3), second);
  assert.ok(h.messages()[0].source.replacementId);
  assert.equal(h.messages()[3].source.isReceipt, true);
  assert.equal(h.nodes.length, 4);
});

test('DSH closure does not exempt a previous batch with the active ID from orphan checks', async t => {
  const h = harness(t);
  h.call(1, 1, 'x');
  h.result(1, 1, 'x', 'first');
  h.result(1, 1, 'x', 'duplicate result outside the first group');
  await h.step(1, 2);
  await assert.rejects(h.replace(1, 2, 'x'), /surviving result outside/);
});

test('DSH preserving a host anchor between a call and its result leaves neither half behind', async t => {
  const h = harness(t);
  const call = h.call(1, 1, 'x');
  const anchor = h.anchor();
  const result = h.result(1, 1, 'x', 'first');
  await h.step(1, 2);
  const { receipt, seq } = await h.replace(1, 2, 'x');
  const selfAnchor = h.anchor();
  const selfResult = h.result(1, 2, 'x', receipt);
  await h.step(1, 3);
  assert.ok(h.nodes.includes(anchor) && h.nodes.includes(selfAnchor));
  assert.ok(!h.nodes.includes(call) && !h.nodes.includes(result));
  assert.ok(!h.nodes.includes(seq) && !h.nodes.includes(selfResult));
  assert.ok(h.messages().some(m => m.source.isReceipt));
  assert.ok(h.messages().some(m => m.source.replacementId));
});

test('DSH adjacent results from a different step cannot settle a persisted pending call', async t => {
  const h = harness(t);
  h.fact();
  await h.step(1, 2);
  await h.replace(1, 2);
  h.result(1, 3, 'x', 'wrong step');
  const before = h.nodes.slice();
  h.reload();
  await h.step(1, 4);
  assert.deepEqual(h.nodes, before);
});

test('DSH find and replace cannot claim another tool with the same ID as their self call', async t => {
  const h = harness(t);
  h.fact();
  await h.step(1, 2);
  h.call(1, 2, 'x', 'program');
  const out = await h.execute('x', { action: 'find', queries: ['Old facts'] });
  assert.equal(out.self_id, undefined);
  assert.match(out.text, /self_id: unavailable/);
  const start_id = out.text.match(/r\d{6,}/)?.[0];
  assert.ok(start_id);
  await assert.rejects(h.execute('x', { action: 'replace', changes: [{ start_id, text: null }] }), /Run replace alone/);
});
