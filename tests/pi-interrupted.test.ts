import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPiExtension, deferStaleThreshold } from '../integrations/pi.ts';
import { Runtime, type PenroLoop, type Preset } from '../src/index.ts';
import { session } from './session.ts';

function fixture(t: TestContext, preset: Preset = 'latest') {
  const o = session(t), hooks: Record<string, Function> = {}, messages: any[] = [];
  let core!: PenroLoop, tool: any;
  const ctx = { cwd: o.workspace, sessionManager: {
    getSessionId: () => o.session,
    buildSessionProjection: () => ({ messages, entries: messages.map((m, i) => ({
      sourceEntry: { id: m.entryId ?? 'entry' + i }, messages: [m],
    })) }),
  } };
  createPiExtension({ preset, agentDir: o.workspace, tokenEstimator: s => s.length, onCore: c => core = c })({
    on: (name: string, fn: Function) => hooks[name] = fn,
    registerTool: (value: unknown) => tool = value,
  });
  hooks.session_start({}, ctx);
  const sync = () => hooks.context({ messages }, ctx).messages;
  return { o, core, messages, sync, tool, ctx };
}
const assistant = (...content: unknown[]) => ({ role: 'assistant', content });
const call = (id: string, name = 'bash', args = {}) => ({ type: 'toolCall', id, name, arguments: args });
const result = (toolCallId: string, text = 'done') => ({ role: 'toolResult', toolCallId, content: [{ type: 'text', text }] });

test('a partial branch cannot make an assistant tool call into a fork boundary', t => {
  const { core, messages, sync, o } = fixture(t);
  messages.push({ role: 'assistant', content: 'old' }, { role: 'user', content: 'request' },
    assistant(call('a')), result('a', 'later-output'));
  sync();
  const [old, , pair] = core.view();
  assert.equal(pair.complete, true);
  core.replace([{ start_id: old.id, end_id: old.id, text: null }, { start_id: pair.id, text: null }]);
  messages.splice(3, 1, { role: 'assistant', content: 'different branch' });
  sync();
  const child = { ...o, session: 'child', directory: join(o.workspace, 'child') };
  assert.throws(() => core.fork({ ...child, point: { through: 'entry2:0' } }), /starts tool calls/);
  assert.ok(!existsSync(join(child.directory, 'history.jsonl')));
  core.fork({ ...child, point: { through: 'entry1:0' } });
  for (const file of ['history.jsonl', 'history.txt'])
    assert.doesNotMatch(readFileSync(join(child.directory, file), 'utf8'), /later-output/);
});

for (const fullFirst of [false, true]) {
  test('fork after a partial batch excludes the other branch, full first: ' + fullFirst, t => {
    const { core, messages, sync, o } = fixture(t);
    messages.push({ role: 'assistant', content: 'head' }, assistant(call('x'), call('y')), result('x'));
    const later = { ...result('y', 'other-branch-private'), entryId: 'other' };
    if (fullFirst) {
      messages.push(later, { role: 'user', content: 'next' });
      sync();
      const [head, pair] = core.view();
      core.replace([{ start_id: head.id, end_id: pair.id, text: null }]);
      messages.splice(3);
    }
    messages.push({ role: 'user', content: 'retry' }, { role: 'assistant', content: 'ok' });
    sync();
    const retry = core.view().find(node => node.messages?.[0].content === 'retry')!;
    if (!fullFirst) {
      messages.splice(3);
      sync(); // even revisiting the incomplete tail must not make it mutable again
      messages.push(later);
      sync();
    }
    const child = { ...o, session: 'child', directory: join(o.workspace, 'child') };
    core.fork({ ...child, point: { through: retry.id } });
    for (const file of ['history.jsonl', 'history.txt'])
      assert.doesNotMatch(readFileSync(join(child.directory, file), 'utf8'), /other-branch-private/);
  });
}

test('a legacy projection with missing call IDs is not a completed historical boundary', t => {
  const o = session(t), runtime = new Runtime(o.session, o.directory, o.workspace);
  const [legacy] = runtime.sync([{ id: 'assistant', role: 'assistant', calls: [],
    content: [{ type: 'tool_call', name: 'read' }], callContents: { a: 'read {}' } }]);
  for (const through of ['assistant', legacy.id])
    assert.throws(() => runtime.fork({ ...o, session: 'child', directory: join(o.workspace, 'child'), point: { through } }),
      /starts tool calls|completed message/);
});

for (const preset of ['latest', 'paper-v1'] as const) {
  test(`${preset}: interrupted and revisited reads do not add policy observations`, t => {
    const { core, messages, sync } = fixture(t, preset);
    const saved = core.maybeOffloadToolOutput({ toolName: 'bash', text: 'x'.repeat(50000) })!;
    const read = (id: string, path: string) => call(id, 'read', { path });
    const observe = () => {
      sync();
      core.buildTransientNotice();
      const s = core.status();
      return [s.archive_miss_count, s.offload_reread_count, s.offload_q, s.policy_tau];
    };
    const before = observe();
    messages.push({ ...assistant(read('a', core.archive + '/history.txt'), read('b', saved.file)), stopReason: 'aborted' },
      { role: 'assistant', content: 'resume' });
    assert.deepEqual(observe(), before);
    messages.push(assistant(read('a', core.archive + '/history.txt'), call('c')), result('a'), result('c'));
    const full = observe();
    assert.equal(full[0], 1);
    assert.equal(core.view()[0].complete, false);
    const other = messages.pop();
    messages.push({ role: 'assistant', content: 'fork' });
    assert.deepEqual(observe(), full);
    messages.splice(-1, 1, other);
    assert.deepEqual(observe(), full);
  });
}

test('a consumed Pi call cannot capture a later tool or its result under the same ID', async t => {
  const { core, messages, sync, tool, ctx } = fixture(t);
  messages.push({ role: 'assistant', content: 'old' }, { role: 'user', content: 'keep' });
  sync();
  const args = { action: 'replace', changes: [{ start_id: core.view()[0].id, text: null }] };
  messages.push(assistant(call('same', tool.name, args)));
  const response = await tool.execute('same', args, null, null, ctx);
  messages.push({ role: 'toolResult', toolCallId: 'same', content: response.content });
  assert.match(sync().at(-1).content, /penro_receipt/);
  messages.push({ ...assistant(call('same')), usage: {} });
  sync();
  assert.equal(core.view().at(-1)!.complete, false);
  messages.push(result('same', 'ordinary result'));
  assert.deepEqual(sync().slice(-2), messages.slice(-2));
  const tail = core.view().at(-1)!;
  assert.equal(tail.messages!.length, 2);
  assert.equal(tail.complete, true);
  assert.equal(deferStaleThreshold({ reason: 'threshold', branchEntries: messages.map(message => ({ message })) }, core.receipts), false);
});

test('two replacements sharing a tool ID keep their own receipts without host details', async t => {
  const { core, messages, sync, tool, ctx } = fixture(t);
  messages.push({ role: 'assistant', content: 'first' }, { role: 'assistant', content: 'second' },
    { role: 'user', content: 'keep' });
  sync();
  const expected: string[] = [];
  for (const node of core.view().slice(0, 2)) {
    const args = { action: 'replace', changes: [{ start_id: node.id, text: null }] };
    messages.push(assistant(call('shared', tool.name, args)));
    const response = await tool.execute('shared', args, null, null, ctx);
    expected.push(response.content[0].text);
    messages.push({ role: 'toolResult', toolCallId: 'shared', content: response.content });
    sync();
  }
  assert.notEqual(expected[0], expected[1]);
  const tail = sync().slice(-2);
  assert.deepEqual(tail.map((m: any) => m.role), ['user', 'user']);
  expected.forEach((text, i) => assert.ok(tail[i].content.includes(text)));
});

test('sync indexes previous incomplete groups once for an unseen suffix', t => {
  const o = session(t), runtime = new Runtime(o.session, o.directory, o.workspace);
  const rows = (start: number) => Array.from({ length: 128 }, (_, i) => ({
    id: String(start + i), role: 'user', content: 'test',
  }));
  const first = rows(0);
  runtime.sync([...first, { id: 'pending', role: 'assistant', content: '', calls: ['x'] }]);
  let visits = 0;
  const base = runtime['state'].base;
  base.forEach((id, i) => Object.defineProperty(base, i, { get() { visits++; return id; } }));
  runtime.sync([...first, ...rows(128)]);
  assert.ok(visits < base.length * 5, `visited ${visits} previous entries`);
});
