import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { PenroLoop, type Node } from '../src/spi.ts';
import { groupMessages, isComplete } from '../src/messages.ts';
import { receiptMessage, summaryMessage } from '../src/prompts.ts';
import {
  deriveStreamKey, enforceCacheControlBudget, isMainPenroRequest, isSystemReminderOnly,
  projectAnthropicRequest, toPenroMessages, validateAnthropicMessages,
  type AnthropicContentBlock as Block, type AnthropicMessage as Message, type AnthropicRequest,
} from '../integrations/anthropic-translate.ts';
import { AnthropicSseTap, parseAnthropicJsonResponse } from '../integrations/anthropic-sse.ts';
import { session } from './session.ts';

const user = (content: Message['content']): Message => ({ role: 'user', content });
const assistant = (content: Message['content']): Message => ({ role: 'assistant', content });
const system = (content: Message['content']): Message => ({ role: 'system', content });
const text = (value: string): Block => ({ type: 'text', text: value });
const call = (id: string, name = 'Read'): Block => ({ type: 'tool_use', id, name, input: { path: id } });
const result = (id: string): Block => ({ type: 'tool_result', tool_use_id: id, content: 'output ' + id });
const reminder = '<system-reminder>Available: mcp__my-agent__penro_context\n</system-reminder>';

test('main requests include deferred tools only in a coding harness reminder', () => {
  const path = '/v1/messages';
  const deferred = { messages: [user([text(reminder), text('task')])], tools: [{ name: 'ToolSearch' }] };
  assert.ok(isMainPenroRequest(path, deferred));
  assert.ok(isMainPenroRequest(path + '/count_tokens', deferred));
  assert.ok(isMainPenroRequest(path, { messages: [user('work')], system: [text(reminder)],
    tools: [{ name: 'Read' }, { name: 'Bash' }] }));
  assert.ok(isMainPenroRequest(path, {
    messages: [user('work'), system([text('Deferred tools:\nmcp__penro__penro_context')])],
    tools: [{ name: 'ToolSearch' }],
  }));
  for (const name of ['penro_context', 'mcp__penro__penro_context'])
    assert.ok(isMainPenroRequest(path, { tools: [{ name }], messages: [user('work')] }));
  for (const body of [
    { ...deferred, max_tokens: 1 }, { ...deferred, messages: [] },
    { ...deferred, tools: [{ name: 'Bash' }] },
    { ...deferred, tools: [{ name: 'other_penro_context' }] },
    { ...deferred, messages: [user('Mention mcp__my-agent__penro_context')] },
    { ...deferred, messages: [user(reminder.replace('penro_context', 'penro_context_more'))] },
    { ...deferred, messages: [user([result('a')])] },
  ]) assert.equal(isMainPenroRequest(path, body), false);
  assert.equal(isMainPenroRequest('/v1/other', deferred), false);
});

test('human identities survive reminder changes, repeats and tool continuations', () => {
  const first = user(reminder + ' inspect');
  const messages = [user(reminder), first, assistant('done'), user('inspect'), user(reminder)];
  const key = deriveStreamKey({ messages });
  assert.match(key, /^[a-f0-9]{16}$/);
  assert.equal(key, deriveStreamKey({ messages: [user('inspect')] }));
  assert.notEqual(key, deriveStreamKey({ messages: [user('subtask')] }));
  assert.notEqual(deriveStreamKey({ messages: [assistant('raw')] }), deriveStreamKey({ messages: [assistant('other')] }));
  assert.ok(isSystemReminderOnly(user([text(' '), text(reminder)])));
  assert.ok(!isSystemReminderOnly(assistant(reminder)));
  assert.ok(!isSystemReminderOnly(user([result('a'), text(reminder)])));
  const { records, lastUserHash, hasNewUserTurn } = toPenroMessages(messages, {});
  assert.equal(records[0].role, 'hostNotice');
  assert.match(records[0].id, /^u:rem:[a-f0-9]{16}:0$/);
  assert.equal(records[4].id, records[0].id.slice(0, -1) + '1');
  assert.equal(records[1].id, 'u:txt:' + key + ':0');
  assert.equal(records[3].id, 'u:txt:' + key + ':1');
  assert.ok(hasNewUserTurn);
  assert.notEqual(lastUserHash, toPenroMessages([first], {}).lastUserHash);
  const next = toPenroMessages([...messages, assistant([call('a')]), user([result('a')])], {});
  assert.equal(next.lastUserHash, lastUserHash);
  assert.equal(next.hasNewUserTurn, false);
});

test('identity preserves plain text and includes canonical media even without a caption', () => {
  const caption = text('describe');
  const digest = createHash('sha256').update('describe').digest('hex').slice(0, 16);
  const identity = (message: Message) => {
    const messages = [message];
    return [deriveStreamKey({ messages }), toPenroMessages(messages, {}).records[0].id];
  };
  for (const message of [user('describe'), user([caption])])
    assert.deepEqual(identity(message), [digest, 'u:txt:' + digest + ':0']);
  for (const type of ['image', 'document']) {
    for (const prefix of [[], [caption]]) {
      const a = user([...prefix, { type, source: { data: 'A', format: 'raw' } }]);
      const b = user([...prefix, { type, source: { data: 'B', format: 'raw' } }]);
      const retry = user([...prefix, { source: { format: 'raw', data: 'A' }, type, cache_control: { type: 'ephemeral' } }]);
      assert.deepEqual(identity(a), identity(retry));
      assert.notEqual(identity(a)[0], identity(b)[0]);
      assert.notEqual(identity(a)[1], identity(b)[1]);
    }
  }
  const args = (input: unknown) => toPenroMessages([assistant([{ ...call('read'), input }])], {}).records[0].callContents;
  assert.deepEqual(args({ z: { b: 2, a: 1 }, a: 3 }), args({ a: 3, z: { a: 1, b: 2 } }));
  assert.notDeepEqual(args({ type: 'setting', cache_control: 1 }), args({ type: 'setting', cache_control: 2 }));
});

test('single and batched tool results close the exact SPI group without losing wire blocks', () => {
  const thinking = { type: 'thinking', thinking: 'plan', signature: 'keep' };
  const extra = { type: 'image', source: { data: 'small' } };
  const msg = assistant([thinking, text('here'), call('z'), extra, call('a')]);
  const outputs = user([{ ...result('a'), is_error: true }, { ...result('z'), content: [text('yes')] }]);
  const { records, originals } = toPenroMessages([msg, outputs], {});
  assert.equal(originals.get('a:tu:a,z'), msg);
  assert.equal(originals.get('u:tr:a,z'), outputs);
  assert.deepEqual(records[0].calls, ['z', 'a']);
  assert.deepEqual(records[0].callContents, { z: 'Read {"path":"z"}', a: 'Read {"path":"a"}' });
  assert.deepEqual(JSON.parse(records[0].bodyContent!), [text('here'), extra]);
  assert.deepEqual(records[0].content, [
    { type: 'thinking', text: 'plan' }, text('here'),
    { type: 'tool_call', name: 'Read', arguments: { path: 'z' } }, extra,
    { type: 'tool_call', name: 'Read', arguments: { path: 'a' } },
  ]);
  assert.equal(records[1].role, 'toolResult');
  assert.deepEqual(records[1].resultContents, { a: 'output a', z: 'yes' });
  assert.deepEqual(records[1].resultErrors, { a: true, z: false });
  assert.deepEqual(groupMessages(records), [records]);
  assert.ok(isComplete(records));
  const one = toPenroMessages([assistant([call('a')]), user([{ ...result('a'), is_error: true }, text(reminder)])], {});
  assert.deepEqual(one.records[1], {
    id: 'u:tr:a', role: 'toolResult', resultFor: 'a', isError: true, content: 'output a',
  });
  const mixed = toPenroMessages([assistant([call('a')]), user([result('a'), text('new task')])], {});
  assert.equal(mixed.records[1].role, 'user');
  assert.ok(mixed.hasNewUserTurn && isComplete(mixed.records));
});

test('validation rejects missing, late, duplicate and stray results and empty messages', () => {
  const start = user('ask');
  const calls = assistant([call('a'), call('b')]);
  const answers = user([result('b'), result('a')]);
  assert.ok(validateAnthropicMessages([start, calls, answers]).valid);
  assert.ok(validateAnthropicMessages([start, system('env'), calls, answers, system('cwd'), assistant('ok')]).valid);
  for (const messages of [
    [], [assistant('first')], [system('only')], [system('env'), assistant('first')], [start, start],
    [start, system('a'), system('b')], [user(' ')], [user([])], [user([text('')])],
    [start, calls], [start, calls, system('interrupt'), answers],
    [start, calls, user([result('a')])], [user([result('z')])],
    [start, calls, user('late'), assistant('later'), answers],
    [start, calls, user([result('a'), result('a')])], [start, assistant([call('a'), call('a')]), answers],
  ]) assert.equal(validateAnthropicMessages(messages).valid, false);
});

test('cache budget keeps the latest markers and strips any transient marker without mutating inputs', () => {
  const mark = (s: string) => ({ ...text(s), cache_control: { type: 'ephemeral' } });
  const system = [mark('a'), mark('b')];
  const original = [user([mark('1'), mark('2')]), assistant([mark('3')]),
    user([mark('4'), mark('<penro_notice>now</penro_notice>')])];
  const before = structuredClone(original);
  for (const [fixed, expected] of [[0, ['3', '4']], [1, ['4']], [2, []]] as const) {
    const output = enforceCacheControlBudget(system.slice(0, fixed), system, original);
    const all = output.flatMap((m) => m.content as Block[]);
    assert.deepEqual(all.filter((b) => b.cache_control).map((b) => b.text), expected);
  }
  assert.deepEqual(original, before);
});

test('request caching reserves one breakpoint alongside tools, system and messages', (t) => {
  const core = new PenroLoop(session(t));
  const cache_control = { type: 'ephemeral' };
  const mark = (value: string) => ({ ...text(value), cache_control });
  const body = {
    cache_control, tools: [{ name: 'Read', cache_control }], system: [mark('system')],
    messages: [user([mark('first')]), assistant([mark('middle')]), user([mark('last')])],
  };
  const projected = projectAnthropicRequest(body, core, { frozen: true });
  assert.ok(projected.projected);
  assert.equal((JSON.stringify(projected.body).match(/"cache_control"/g) ?? []).length, 4);
  assert.deepEqual(projected.body.messages, [user([text('first')]), assistant([text('middle')]), user([mark('last')])]);
  assert.deepEqual(projected.body.cache_control, cache_control);
});

test('projection merges roles, isolates transient notices, and fails open for invalid closure', (t) => {
  const core = new PenroLoop(session(t));
  const turns: boolean[] = [];
  core.buildTransientNotice = (turn = false) => {
    turns.push(turn);
    return turn ? 'Context space is low now' : 'regular';
  };
  const body = { messages: [user('one'), user('two'), assistant('answer')] };
  assert.equal(projectAnthropicRequest(body, core, { readOnly: true }).projected, false);
  const projected = projectAnthropicRequest(body, core, { newTurn: true });
  assert.equal(projected.noticeKind, 'urgent');
  assert.deepEqual(projected.body.messages, [
    user([text('one'), text('two')]), assistant('answer'), user([text('Context space is low now')]),
  ]);
  const next = projectAnthropicRequest({ messages: [user('last')] }, core);
  assert.equal(next.noticeKind, 'notice');
  assert.deepEqual(next.body.messages, [user([text('last'), text('regular')])]);
  const bad = { messages: [user('go'), assistant([call('a')])] };
  const fallback = projectAnthropicRequest(bad, core, { frozen: true });
  assert.equal(fallback.body, bad);
  assert.equal(fallback.projected, false);
  assert.ok(fallback.fallbackReason);
  assert.deepEqual(turns, [true, false]);
  assert.deepEqual(body.messages, [user('one'), user('two'), assistant('answer')]);
});

test('deleting the first user leaves a leading receipt in counts and normal projections', (t) => {
  const core = new PenroLoop(session(t));
  const body = { messages: [user('past'), assistant('answer'), user('latest')] };
  const { records: previous } = toPenroMessages(body.messages, {});
  core.sync(previous);
  core.replace([{ start_id: 'r000001', text: null }]);
  for (const readOnly of [true, false]) {
    const projected = projectAnthropicRequest(body, core, { readOnly, previous });
    assert.ok(projected.projected, projected.fallbackReason);
    assert.deepEqual(projected.body.messages, [
      user([text(receiptMessage('Earlier context removed.'))]), assistant('answer'), user('latest'),
    ]);
    assert.ok(validateAnthropicMessages(projected.body.messages).valid);
    assert.equal(core.view()[0].id, 'r000002');
  }
});

test('deleting a middle user moves thinking ahead of merged assistant text and calls', (t) => {
  const core = new PenroLoop(session(t));
  const thinking = { type: 'thinking', thinking: 'plan', signature: 'signed' };
  const redacted = { type: 'redacted_thinking', data: 'opaque' };
  const body = { messages: [
    user('first'), assistant('before'), user('middle'), assistant([thinking, redacted, text('after'), call('read')]),
    user([result('read')]), assistant('done'), user('latest'),
  ] };
  const before = structuredClone(body);
  const { records: previous } = toPenroMessages(body.messages, {});
  core.sync(previous);
  core.replace([{ start_id: 'r000003', text: null }]);
  for (const readOnly of [true, false]) {
    const projected = projectAnthropicRequest(body, core, { readOnly, previous });
    assert.ok(projected.projected, projected.fallbackReason);
    assert.deepEqual(projected.body.messages, [
      user('first'), assistant([thinking, redacted, text('before'), text('after'), call('read')]),
      user([result('read')]), assistant('done'), user('latest'),
    ]);
  }
  assert.deepEqual(body, before);
});

test('consumed calls drop standalone thinking and keep only the assistant explanation', (t) => {
  const core = new PenroLoop(session(t));
  const receipts = { fold: 'success' };
  Object.defineProperty(core, 'receipts', { value: receipts });
  const redacted = { type: 'redacted_thinking', data: 'opaque' };
  const receipt = text(receiptMessage(receipts.fold));
  for (const prefix of [[], [{ type: 'thinking', thinking: 'plan' }], [redacted], [redacted, text('keep')]]) {
    const messages = [
      user('ask'), assistant([...prefix, call('fold', 'penro_context')]), user([result('fold')]),
    ];
    const translation = toPenroMessages(messages, receipts);
    assert.deepEqual(translation.consumed, new Set(['fold']));
    const keep = prefix.some((block) => block.type === 'text');
    assert.deepEqual(translation.records.filter((m) => m.role === 'assistant').map((m) => [m.id, m.content]),
      keep ? [['a:tu:fold', [text('keep')]]] : []);
    Object.defineProperty(messages, Symbol.iterator, {
      value() { throw Error('Projection must reuse the translated call IDs'); },
    });
    const projected = projectAnthropicRequest({ messages }, core, { translation });
    assert.ok(projected.projected, projected.fallbackReason);
    assert.deepEqual(projected.body.messages, keep
      ? [user('ask'), assistant([text('keep')]), user([receipt])]
      : [user([text('ask'), receipt])]);
  }
});

test('inline system messages stay stable across string/array shapes and preserve folding', (t) => {
  const core = new PenroLoop(session(t));
  const turn1 = [user('task'), system([text('env info')]), assistant([call('read')]), user([result('read')]), assistant('done'), user('latest')];
  const p1 = projectAnthropicRequest({ messages: turn1 }, core, { frozen: true });
  assert.ok(p1.projected && p1.synced);
  const turn2 = [user('task'), system('env info'), assistant([call('read')]), user([result('read')]), assistant('done'), user('latest')];
  const p2 = projectAnthropicRequest({ messages: turn2 }, core, { frozen: true });
  assert.ok(p2.projected && p2.synced);
  assert.equal(core.view().length, 5);
  assert.equal(core.view()[1].id, 'r000002');
  core.replace([{ start_id: 'r000001', text: null }]);
  const deletedLead = projectAnthropicRequest({ messages: turn2 }, core, { frozen: true });
  assert.ok(deletedLead.projected);
  assert.equal(deletedLead.body.messages[0].role, 'user');
  assert.equal(deletedLead.body.messages[1].role, 'system');
  core.replace([{ start_id: 'r000003', text: 'folded read' }]);
  const folded = projectAnthropicRequest({ messages: turn2 }, core, { frozen: true });
  assert.ok(folded.projected);
  assert.deepEqual(folded.body.messages.map((m) => m.role), ['system', 'user', 'assistant', 'user']);
  assert.match(JSON.stringify(folded.body.messages[1]), /folded read/);
});

test('read-only projection keeps new input, existing summaries and mixed receipt siblings', (t) => {
  const core = new PenroLoop(session(t));
  const body: AnthropicRequest = { messages: [user('past'), assistant('done'), user('latest')] };
  projectAnthropicRequest(body, core, { frozen: true });
  core.replace([{ start_id: core.view()[0].id, text: 'retained' }]);
  const before = core.view();
  core.sync = () => { throw Error('unexpected sync'); };
  core.buildTransientNotice = () => { throw Error('unexpected policy update'); };
  Object.defineProperty(core, 'receipts', { value: { fold: 'success' } });
  const extra = [
    assistant([text('keep'), call('fold', 'mcp__p__penro_context'), call('b')]),
    user([result('fold'), result('b')]),
  ];
  const projected = projectAnthropicRequest({ messages: [...body.messages, ...extra] }, core, { readOnly: true });
  assert.ok(projected.projected);
  const wire = JSON.stringify(projected.body.messages);
  assert.match(wire, /penro_summary/);
  assert.match(wire, /retained/);
  assert.match(wire, /<penro_receipt>success/);
  assert.match(wire, /keep/);
  assert.match(wire, /output b/);
  assert.doesNotMatch(wire, /output fold|penro_context/);
  assert.deepEqual(core.view(), before);
});

test('many summary boundaries preserve host order, deduplicate parts and slice consumed calls in one pass', (t) => {
  const core = new PenroLoop(session(t));
  const messages: Message[] = [];
  const receipts: Record<string, string> = {};
  const expected: Message[] = [];
  const nodes: Node[] = [];
  let priorResults: Block[] = [];
  for (let i = 0; i < 40; i++) {
    const fold = 'fold-' + i;
    const read = 'read-' + i;
    receipts[fold] = 'done ' + i;
    messages.push(user('past ' + i), assistant([call(fold, 'penro_context'), call(read)]),
      user([result(fold), result(read)]));
    const summary = { id: 'summary-' + i, sources: ['past-' + i], complete: true, text: 'retained ' + i };
    nodes.push(summary);
    expected.push(user([...priorResults, text(summaryMessage(summary))]), assistant([call(read)]));
    priorResults = [result(read), text(receiptMessage(receipts[fold]))];
  }
  expected.push(user(priorResults));
  Object.defineProperty(core, 'receipts', { value: receipts });
  const translation = toPenroMessages(messages, receipts);
  const { originals, records } = translation;
  // Supply duplicate parts in reverse node order to exercise host-order reconstruction.
  core.sync = () => nodes.flatMap((summary, i) => {
    const [, calls, results] = records.slice(3 * i, 3 * i + 3);
    return [summary, { id: 'raw-' + i, sources: [], complete: true, messages: [results, calls, calls] }];
  });
  let scans = 0;
  const keys = originals.keys.bind(originals);
  originals.keys = () => { scans++; return keys(); };
  Object.defineProperty(originals, Symbol.iterator, {
    value() { throw Error('Unexpected full scan across a summary boundary'); },
  });
  const projected = projectAnthropicRequest({ messages }, core, { frozen: true, translation });
  assert.ok(projected.projected, projected.fallbackReason);
  assert.equal(scans, 1);
  assert.deepEqual(projected.body.messages, expected);
});

test('SSE tap decodes fragmented UTF-8 and reports tool starts before usage is complete', () => {
  const seen: string[] = [];
  const tap = new AnthropicSseTap((call) => seen.push(call.name));
  const start = { type: 'message_start', message: { usage: { input_tokens: 0, output_tokens: 0 } } };
  const block = { content_block: call('a', 'tool-\u03bb') };
  const data = 'data: ' + JSON.stringify(start) + '\r\n\r\nevent: content_block_start\r\ndata: ' +
    JSON.stringify(block) + '\r\n\r\n';
  for (const byte of new TextEncoder().encode(data)) tap.push(Uint8Array.of(byte));
  assert.deepEqual(seen, ['tool-\u03bb']);
  tap.push(': ping\n\ndata: invalid\n\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},\n');
  tap.push('data: "usage":{"input_tokens":7,"cache_read_input_tokens":5,"cache_creation_input_tokens":3,"output_tokens":4}}\n\n');
  tap.push('data: {"type":"message_stop"}\n\n');
  assert.deepEqual(tap.finish(), {
    completed: true, stopReason: 'tool_use', toolCalls: [{ id: 'a', name: 'tool-\u03bb' }],
    usage: { input: 15, cached: 5, output: 4 },
  });
});

test('SSE scans fragmented frames linearly and accepts every split blank line', (t) => {
  const seen: string[] = [];
  const tap = new AnthropicSseTap(({ id }) => seen.push(id));
  const frame = (id: string, name: string) => 'data: ' + JSON.stringify({
    type: 'content_block_start', content_block: call(id, name),
  });
  const name = 'x'.repeat(512 * 1024);
  const bytes = new TextEncoder().encode(frame('large', name));
  const size = 1024;
  // Measure input to the delimiter scans independent of machine speed.
  const scan = t.mock.method(String.prototype, 'matchAll');
  try {
    for (let i = 0; i < bytes.length; i += size) tap.push(bytes.subarray(i, i + size));
  } finally {
    scan.mock.restore();
  }
  const scanned = scan.mock.calls.reduce((total, invocation) => total + String(invocation.this).length, 0);
  assert.ok(scanned >= bytes.length && scanned <= bytes.length + 3 * Math.ceil(bytes.length / size));
  const expected = [{ id: 'large', name }];
  for (const [i, delimiter] of ['\r\n\r\n', '\n\r\n', '\n\n', '\r\n\n'].entries()) {
    if (i) {
      const id = 'small-' + i;
      tap.push(frame(id, 'Read'));
      expected.push({ id, name: 'Read' });
    }
    assert.equal(seen.length, i);
    for (const byte of new TextEncoder().encode(delimiter)) tap.push(Uint8Array.of(byte));
    assert.deepEqual(seen, expected.map(({ id }) => id));
  }
  tap.push('data: {"type":"message_stop"}\r');
  assert.deepEqual(tap.finish(), { completed: true, toolCalls: expected, usage: undefined });
});

test('SSE errors invalidate usage even after a stop reason and before a trailing stop', () => {
  for (const error of [
    { type: 'error', error: { type: 'overloaded_error' } }, {}, { type: 'message_delta', error: true },
  ]) {
    for (const trailingStop of [false, true]) {
      const tap = new AnthropicSseTap();
      tap.push('data: {"type":"message_start","message":{"usage":{"input_tokens":9}}}\n\n');
      tap.push('data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n');
      tap.push('event: error\ndata: ' + JSON.stringify(error) + '\n\n');
      if (trailingStop) tap.push('data: {"type":"message_stop"}\n\n');
      const observed = tap.finish();
      assert.equal(observed.completed, false);
      assert.equal(observed.usage, undefined);
    }
  }
});

test('direct split usage ignores zero regressions, bad counts and incomplete streams', () => {
  const usage = { input_tokens: 30, cache_creation_input_tokens: 8, cache_read_input_tokens: 5, output_tokens: 1 };
  const start = 'data: ' + JSON.stringify({ type: 'message_start', message: { usage } }) + '\n\n';
  const truncated = new AnthropicSseTap();
  truncated.push(start);
  assert.equal(truncated.finish().usage, undefined);
  const tap = new AnthropicSseTap();
  tap.push(start);
  tap.push('data: ' + JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' },
    usage: { input_tokens: 0, cache_creation_input_tokens: -1, cache_read_input_tokens: 1.5, output_tokens: 9 } }));
  assert.deepEqual(tap.finish().usage, { input: 43, cached: 5, output: 9 });
  const parsed = parseAnthropicJsonResponse({ content: [call('b'), text('done')], usage, stop_reason: 'tool_use' });
  assert.deepEqual(parsed, { completed: true, stopReason: 'tool_use', toolCalls: [{ id: 'b', name: 'Read' }],
    usage: { input: 43, cached: 5, output: 1 } });
  assert.deepEqual(parseAnthropicJsonResponse({ usage: { input_tokens: 10 } }).usage, { input: 10, cached: 0, output: 0 });
  assert.equal(parseAnthropicJsonResponse({ usage: { input_tokens: -1 } }).usage, undefined);
  assert.equal(parseAnthropicJsonResponse({ type: 'error', usage }).usage, undefined);
});
