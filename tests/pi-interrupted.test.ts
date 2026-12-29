import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPiExtension, deferStaleThreshold } from '../integrations/pi.ts';
import { Runtime, type PenroLoop, type Preset } from '../src/index.ts';
import { session } from './session.ts';
import { retainedState } from '../src/history.ts';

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
  return { o, core, messages, sync, tool, ctx, hooks };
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
    messages.push({ ...assistant(call('shared', tool.name, args)), usage: {} });
    const response = await tool.execute('shared', args, null, null, ctx);
    expected.push(response.content[0].text);
    messages.push({ role: 'toolResult', toolCallId: 'shared', content: response.content });
    sync();
  }
  assert.notEqual(expected[0], expected[1]);
  const tail = sync().slice(-2);
  assert.deepEqual(tail.map((m: any) => m.role), ['user', 'user']);
  expected.forEach((text, i) => assert.ok(tail[i].content.includes(text)));
  messages.splice(-2);
  assert.ok(sync().at(-1).content.includes(expected[0]));
  const branchEntries = messages.map((message, i) => ({ id: 'entry' + i, message }));
  assert.ok(deferStaleThreshold({ reason: 'threshold', branchEntries }, core.receipts));
});

test('legacy hosted corrections retain the receipt for the edited pending call only', () => {
  const pending = (id: string, call: string) => ({ id, complete: false, sources: [],
    messages: [{ id: 'owner-' + id, role: 'assistant', calls: [call], content: '' }] });
  const legacy = retainedState({ session: 'old', nextId: 4, base: ['r1', 'r2'],
    nodes: { r1: pending('r1', 'other'), r2: pending('r2', 'correct'),
      x3: { id: 'x3', text: 'Correction to x0: note', sources: ['r2'], complete: true } },
    edits: [{ sources: ['r2'], replacement: 'x3', order: 3 }],
    receipts: { correct: 'accepted', other: 'not on this branch' } });
  assert.deepEqual({ ...legacy.receipts }, { correct: 'accepted' });
});

test('a receipt never splits a deleted pair on repeated branch visits', async t => {
  const { core, messages, sync, tool, ctx } = fixture(t);
  messages.push({ role: 'assistant', content: 'old' }, { role: 'user', content: 'keep' });
  sync();
  const args = { action: 'replace', changes: [{ start_id: core.view()[0].id, text: null }] };
  messages.push(assistant(call('x', tool.name, args)));
  const response = await tool.execute('x', args, null, null, ctx);
  messages.push({ role: 'toolResult', toolCallId: 'x', content: response.content }, assistant(call('x')),
    { role: 'assistant', entryId: 'other', content: 'resume' });
  sync();
  messages.splice(-1, 1, result('x', 'deleted-output'));
  sync();
  const pair = core.view().at(-1)!;
  assert.ok(pair.complete);
  core.replace([{ start_id: pair.id, text: null }]);
  for (let i = 0; i < 3; i++) {
    const rendered = sync();
    assert.doesNotMatch(JSON.stringify(rendered), /deleted-output/);
    assert.equal(rendered.length, 2);
  }
});

test('a retry boundary resolves to its completed revision by host entry ID', t => {
  const { core, messages, sync, o } = fixture(t);
  messages.push(assistant(call('a')), { role: 'user', content: 'retry' });
  sync();
  messages.push({ role: 'assistant', content: 'resume' });
  sync();
  const child = core.fork({ ...o, session: 'child', directory: join(o.workspace, 'child'), point: { through: 'entry1:0' } });
  assert.deepEqual(child.view().map(n => n.complete), [false, true]);
  assert.equal(child.view()[1].messages![0].content, 'retry');
});

test('a snapshot taken while pending cannot rewind a completed predecessor', t => {
  const { core, messages, sync, o } = fixture(t);
  messages.push({ role: 'assistant', content: 'old' }, assistant(call('a')));
  sync();
  const [head, pending] = core.view();
  const before = core.replace([{ start_id: head.id, text: 'summary' }]);
  messages.push(result('a'), { role: 'user', content: 'next' });
  sync();
  const child = core.fork({ ...o, session: 'child', directory: join(o.workspace, 'child'), point: { through: 'entry3:0' } });
  assert.ok(child.historicalNode(pending.id)!.complete);
  assert.equal(child.view()[1].messages!.length, 2);
  assert.equal(core.at({ commit: before.commit }).at(-1)!.complete, false);
});

test('native checkpoint may cover a whole interrupted group, ordinary edits and partial cuts cannot', t => {
  const { core, messages, sync } = fixture(t);
  messages.push(assistant(call('a'), call('b')), result('a'), { role: 'assistant', content: 'resume' });
  sync();
  const group = core.view()[0];
  assert.throws(() => core.replace([{ start_id: group.id, text: 'no' }]), /incomplete/);
  const saved = { key: 'stored:0', summary: 'checkpoint', prefixIds: ['entry0:0'] };
  assert.throws(() => core.nativeCompacted(saved), /cuts a contiguous/);
  saved.prefixIds.push('entry1:0');
  core.nativeCompacted(saved);
  const replacement = core.replacementFor(saved.key)!;
  assert.equal(core.sources(replacement).length, 2);
  assert.equal(core.historicalNode(group.id)!.complete, false);
  assert.equal(core.view()[1].messages![0].content, 'resume');
});

test('a native checkpoint pins an interrupted source across reloads and later completions', t => {
  const { core, messages, sync, o } = fixture(t);
  messages.push(assistant(call('x')));
  sync();
  core.nativeCompacted({ key: 'saved:0', summary: 'checkpoint', prefixIds: ['entry0:0'] });
  const summary = core.replacementFor('saved:0')!;
  const original = core.sources(summary)[0];
  const boundary = { id: 'boundary', role: 'user', content: 'retry' };
  core.sync([{ id: 'saved:0', role: 'user', content: 'checkpoint', replacement: summary }, boundary]);
  const runtime = new Runtime(o.session, core.archive, o.workspace);
  runtime.sync([original]);
  runtime.sync([original, { id: 'later', role: 'tool', resultFor: 'x', content: 'future-private-output' }]);
  const directory = join(o.workspace, 'fork');
  runtime.fork({ session: 'child', directory, point: { through: boundary.id } });
  assert.doesNotMatch(readFileSync(join(directory, 'history.jsonl'), 'utf8'), /future-private-output/);
});

test('a newer receipt cannot overwrite a legacy correction in a prefix fork', t => {
  const o = session(t), runtime = new Runtime(o.session, o.directory, o.workspace);
  const owner = { id: 'legacy', role: 'assistant', content: '', calls: ['x'] };
  const [pending] = runtime.sync([owner]);
  const state = runtime.storage.load(o.session);
  const order = state.nextId++, replacement = 'x000002';
  state.nodes[replacement] = { id: replacement, sources: [pending.id], text: 'Correction to x0: note', complete: true };
  state.edits.push({ sources: [pending.id], replacement, order });
  state.receipts = { x: 'legacy receipt' };
  runtime.adopt(runtime.storage.commit(state, []));
  const boundary = { id: 'boundary', role: 'user', content: 'keep' };
  const tail = runtime.sync([owner, boundary, { ...owner, id: 'modern' }]).at(-1)!;
  const { commit } = runtime.replace([{ start_id: tail.id, end_id: '@end', replacement_file: null }], undefined, 'x');
  const directory = join(o.workspace, 'fork');
  runtime.fork({ session: 'child', directory, point: { commit, through: boundary.id } });
  assert.equal(new Runtime('child', directory, o.workspace).receipts.x, 'legacy receipt');
});

test('clipping a mixed edit preserves an earlier independent directory and ancestor', t => {
  const { core, o, messages, sync } = fixture(t);
  messages.push({ role: 'assistant', content: 'safe-original' });
  sync();
  const [safe] = core.replace([{ start_id: core.view()[0].id, text: 'first summary' }]).messages;
  messages.push({ role: 'assistant', content: 'second' }, { role: 'assistant', content: 'private-cue' });
  sync();
  const [, second, future] = core.view();
  const [, mixed] = core.replace([{ start_id: second.id, text: 'second summary' }, { start_id: future.id, text: null }]).messages;
  const child = core.fork({ ...o, session: 'child', directory: join(o.workspace, 'fork'), point: { through: mixed.id } });
  assert.match(safe.text!, /safe-original/);
  assert.equal(child.view()[0].text, safe.text);
  assert.ok(child.history().includes('v000001'));
  assert.doesNotMatch(child.view()[1].text!, /private-cue/);
});

test('a clipped self-consumption alone does not strip the hosted summary directory', async t => {
  const { core, o, messages, sync, tool, ctx } = fixture(t);
  messages.push({ role: 'assistant', content: 'safe-original' }, { role: 'user', content: 'continue' });
  sync();
  const args = { action: 'replace', changes: [{ start_id: core.view()[0].id, text: 'safe' }] };
  messages.push({ ...assistant(call('x', tool.name, args)), usage: {} });
  await tool.execute('x', args, null, null, ctx);
  const [summary] = core.view();
  const child = core.fork({ ...o, session: 'child', directory: join(o.workspace, 'fork'), point: { through: summary.id } });
  assert.match(summary.text!, /safe-original/);
  assert.equal(child.view()[0].text, summary.text);
});

test('a second mixed edit cannot transfer a clipped private cue into an earlier summary', t => {
  const { core, o, messages, sync } = fixture(t);
  for (const content of ['first', 'second', 'boundary', 'private-cue']) messages.push({ role: 'assistant', content });
  sync();
  const [first, second, boundary, future] = core.view();
  const [, mixed] = core.replace([{ start_id: second.id, text: 'second summary' }, { start_id: future.id, text: null }]).messages;
  const [combined] = core.replace([{ start_id: first.id, text: 'combined' }, { start_id: mixed.id, text: null }]).messages;
  assert.match(combined.text!, /private-cue/);
  const directory = join(o.workspace, 'child');
  core.fork({ ...o, session: 'child', directory, point: { commit: core.history().at(-1)!, through: boundary.id } });
  assert.doesNotMatch(readFileSync(join(directory, 'history.jsonl'), 'utf8'), /private-cue/);
});

test('a prefix fork cannot inherit directory cues for a deletion outside its history', t => {
  const { core, o, messages, sync } = fixture(t);
  messages.push({ role: 'assistant', content: 'original' }, { role: 'assistant', content: 'future-private-cue' });
  sync();
  const [first, future] = core.view();
  const [summary] = core.replace([{ start_id: first.id, text: 'safe' }, { start_id: future.id, text: null }]).messages;
  assert.match(summary.text!, /future-private-cue/);
  const directory = join(o.workspace, 'child');
  const child = core.fork({ ...o, session: 'child', directory, point: { through: summary.id } });
  assert.match(child.view()[0].text!, /^safe/);
  assert.doesNotMatch(readFileSync(join(directory, 'history.jsonl'), 'utf8'), /future-private-cue/);
  assert.match(core.view()[0].text!, /future-private-cue/);
});

test('a real result still closes its original batch across intervening user text', t => {
  const { core, messages, sync } = fixture(t);
  messages.push(assistant(call('x')), { role: 'user', content: 'additional context' }, result('x'));
  sync();
  assert.deepEqual(core.view().map(n => [n.complete, n.messages?.length]), [[true, 3]]);
});

for (const role of ['user', 'assistant']) test('Pi links compaction over an aborted turn before the next ' + role, t => {
  const { core, messages, sync, ctx, hooks } = fixture(t);
  messages.push({ ...assistant(call('x')), stopReason: 'aborted' },
    { role, entryId: 'kept', content: 'resume' });
  const firstKeptEntryId = 'kept';
  hooks.session_before_compact({ reason: 'manual', preparation: { firstKeptEntryId } }, ctx);
  const compactionEntry = { firstKeptEntryId, id: 'saved', summary: 'native checkpoint' };
  messages[0] = { role: 'compactionSummary', entryId: 'saved', summary: compactionEntry.summary };
  hooks.session_compact({ compactionEntry }, ctx);
  sync();
  const [summary, resume] = core.view();
  assert.equal(summary.text, compactionEntry.summary);
  assert.deepEqual(core.sources(summary.id).map(m => m.id), ['entry0:0']);
  assert.equal(resume.messages![0].content, 'resume');
  assert.equal(core.status().native_compaction_count, 1);
});

test('visiting partial and full batches in shuffled order preserves each retry prefix', t => {
  const { core, sync, messages } = fixture(t);
  let seed = 19;
  const random = () => seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  const branches = Array.from({ length: 12 }, (_, i) => {
    const count = random() % 4;
    const entries = [assistant(call('x'), call('y'), call('z')),
      ...['x', 'y', 'z'].slice(0, count).map(id => result(id, 'output-' + i)),
      { role: 'user', content: 'retry-' + i }, { role: 'assistant', content: 'resume' }];
    return entries.map((entry, j) => ({ ...entry, entryId: i + '-' + j }));
  });
  for (let round = 0; round < 48; round++) {
    const branch = branches[round < branches.length ? round : random() % branches.length];
    messages.splice(0, messages.length, ...branch.slice(0, -1));
    sync();
    messages.push(branch.at(-1));
    sync();
    const prefix = core.at({ through: branch.at(-2)!.entryId + ':0' });
    assert.deepEqual(prefix.flatMap(n => n.messages!.map(m => m.id)), branch.slice(0, -1).map(m => m.entryId + ':0'));
    assert.deepEqual(prefix.map(n => n.complete), [branch.length === 6, true]);
  }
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

test('Pi two-generation fork at an earlier post-compaction reply keeps deletions isolated', t => {
  const o = session(t), hooks: Record<string, Function> = {}, messages: any[] = [], entries: any[] = [];
  let core!: PenroLoop, sid = o.session;
  const ctx = {
    cwd: o.workspace,
    sessionManager: {
      getSessionId: () => sid,
      buildSessionProjection: () => ({ entries, messages }),
    },
  };
  createPiExtension({ preset: 'latest', agentDir: o.workspace, tokenEstimator: s => s.length, onCore: c => core = c })({
    on: (name: string, fn: Function) => hooks[name] = fn,
    registerTool() {},
  });
  hooks.session_start({}, ctx);
  const push = (m: any, entryId: string) => {
    messages.push(m);
    entries.push({ sourceEntry: { id: entryId }, messages: [m] });
  };
  for (const [idx, [role, content]] of ([
    ['user', 'intro'],
    ['assistant', 'excluded-secret'],
    ['user', 'deleted-msg'],
    ['assistant', 'independent'],
    ['user', 'request'],
  ] as const).entries()) {
    push({ role, content }, `id${idx}`);
  }
  hooks.context({ messages }, ctx);
  const [, a, d, i] = core.view();
  const [, fold] = core.replace([
    { start_id: a.id, end_id: d.id, text: 'excluded-fold' },
    { start_id: i.id, text: 'live' },
  ]).messages;
  core.replace([{ start_id: fold.id, text: null }]);

  const firstKeptEntryId = 'id2';
  hooks.session_before_compact({ reason: 'manual', preparation: { firstKeptEntryId } }, ctx);
  const compactionEntry = { id: 'saved', firstKeptEntryId, summary: 'checkpoint' };
  messages.splice(0, 2, { role: 'compactionSummary', summary: 'checkpoint' });
  entries.splice(0, 2, { sourceEntry: compactionEntry, messages: [messages[0]] });
  hooks.session_compact({ compactionEntry }, ctx);

  push({ role: 'assistant', content: 'after' }, 'entry-after');
  hooks.agent_settled({}, ctx);
  const expectedAtAfter = core.at({ through: 'entry-after:0' }).map(n => n.text?.split('\n')[0] ?? n.messages?.[0].content);

  push({ role: 'user', content: 'continue' }, 'entry-continue');
  push({ role: 'assistant', content: 'later' }, 'entry-later');
  hooks.agent_settled({}, ctx);

  const parentFile = join(o.workspace, 'parent.jsonl');
  writeFileSync(parentFile, JSON.stringify({ type: 'session', id: sid }) + '\n');
  sid = 'child';
  hooks.session_start({ reason: 'fork', previousSessionFile: parentFile }, ctx);
  hooks.context({ messages }, ctx);

  const childFile = join(o.workspace, 'child.jsonl');
  writeFileSync(childFile, JSON.stringify({ type: 'session', id: 'child' }) + '\n');
  messages.splice(-2);
  entries.splice(-2);
  sid = 'grand';
  hooks.session_start({ reason: 'fork', previousSessionFile: childFile }, ctx);
  hooks.context({ messages }, ctx);

  assert.deepEqual(core.view().map(n => n.text?.split('\n')[0] ?? n.messages?.[0].content), expectedAtAfter);
  const grandDir = core.archive;
  for (const name of ['history.jsonl', 'history.txt']) {
    assert.doesNotMatch(readFileSync(join(grandDir, name), 'utf8'), /excluded-/);
  }
});

for (const mode of ['bc', 'c-only'] as const) {
  test(`Pi fork back through B keeps deletion of A when later summary covers ${mode}`, t => {
    const o = session(t), hooks: Record<string, Function> = {}, messages: any[] = [], entries: any[] = [];
    let core!: PenroLoop, sid = o.session;
    const ctx = {
      cwd: o.workspace,
      sessionManager: {
        getSessionId: () => sid,
        buildSessionProjection: () => ({ entries, messages }),
      },
    };
    createPiExtension({ preset: 'latest', agentDir: o.workspace, tokenEstimator: s => s.length, onCore: c => core = c })({
      on: (name: string, fn: Function) => hooks[name] = fn,
      registerTool() {},
    });
    hooks.session_start({}, ctx);
    const push = (m: any, entryId: string) => {
      messages.push(m);
      entries.push({ sourceEntry: { id: entryId }, messages: [m] });
    };
    push({ role: 'user', content: 'A-deleted' }, 'entryA');
    push({ role: 'user', content: 'req0' }, 'entry0');
    hooks.context({ messages }, ctx);
    const [a] = core.view();
    core.replace([{ start_id: a.id, text: null }]);

    push({ role: 'assistant', content: 'B-keep' }, 'entryB');
    push({ role: 'assistant', content: 'C-later' }, 'entryC');
    push({ role: 'user', content: 'D-req' }, 'entryD');
    hooks.context({ messages }, ctx);

    const [, b, c] = core.view();
    core.replace([{ start_id: mode === 'bc' ? b.id : c.id, end_id: c.id, text: `summary-${mode}` }]);
    push({ role: 'assistant', content: 'E-tail' }, 'entryE');
    hooks.agent_settled({}, ctx);

    const parentFile = join(o.workspace, 'parent.jsonl');
    writeFileSync(parentFile, JSON.stringify({ type: 'session', id: sid }) + '\n');
    sid = 'child';
    hooks.session_start({ reason: 'fork', previousSessionFile: parentFile }, ctx);
    hooks.context({ messages }, ctx);

    const childFile = join(o.workspace, 'child.jsonl');
    writeFileSync(childFile, JSON.stringify({ type: 'session', id: 'child' }) + '\n');
    messages.splice(3);
    entries.splice(3);
    sid = 'grand';
    hooks.session_start({ reason: 'fork', previousSessionFile: childFile }, ctx);
    const projected = hooks.context({ messages }, ctx).messages;

    assert.deepEqual(projected.map((m: any) => m.content), ['req0', 'B-keep']);
    assert.deepEqual(core.view().map(n => n.messages?.[0].content), ['req0', 'B-keep']);
  });
}
