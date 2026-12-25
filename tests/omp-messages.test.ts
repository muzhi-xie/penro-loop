import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { canonical, render, type Host } from '../integrations/omp-messages.ts';
import type { Message, Node } from '../src/spi.ts';
import { session } from './session.ts';

const sdk = {
  isUserWrittenPrompt: (m: Host) => m.role === 'user' ? !m.synthetic && m.attribution !== 'agent' : m.attribution === 'user',
};
const scope = (id: string, wire: string) => `${id}/${wire}`;
function context(messages: Host[], branch = messages.map((message, i): Host => ({ type: 'message', id: `m${i}`, message }))) {
  return { sessionManager: { getModelBranchView: () => branch, buildSessionContext: () => ({ messages }) } };
}
function raw(...messages: Message[]): Node {
  return { id: messages[0].id, messages, complete: true, sources: [] };
}
function unexpectedSource(id: string): never {
  throw Error(`Unexpected summary ${id}`);
}

test('OMP uses persisted custom_message IDs across rebuilds and /shake; host-only rows are not records', () => {
  const note = { role: 'custom', customType: 'interrupted-thinking', content: 'resume', excludeFromContext: true };
  const interrupted = { role: 'assistant', stopReason: 'aborted', content: [{ type: 'thinking', thinking: 'partial' }] };
  const controls = ['plan-mode-context', 'prewalk-plan', 'vibe-mode-context'].map(customType =>
    ({ role: 'custom', customType, content: 'one run' }));
  const excluded = { role: 'bashExecution', output: 'secret', excludeFromContext: true };
  const synthetic = { role: 'user', synthetic: true, content: 'continue' };
  const transient = { role: 'custom', customType: 'notebook', content: 'temporary' };
  const entry = { type: 'custom_message', id: 'prompt', customType: 'skill-prompt', attribution: 'user',
    timestamp: new Date(25).toISOString(), display: true };
  for (const content of [[{ type: 'image', data: 'AA==', mimeType: 'image/png' }], [{ type: 'text', text: '[image removed]' }]]) {
    const prompt = { role: 'custom', customType: entry.customType, attribution: entry.attribution,
      timestamp: 25, content: structuredClone(content), display: true };
    const branch = [
      { ...entry, content },
      ...[excluded, ...controls, interrupted, synthetic].map((message, i) => ({ type: 'message', id: `m${i}`, message })),
    ];
    const messages = [prompt, excluded, ...controls, interrupted, note, transient, synthetic];
    const { records, originals } = canonical(sdk, context(messages, branch), scope, {});
    assert.deepEqual(records.map(m => [m.id, m.role]), [['prompt:0', 'user'], ['m5:0', 'custom']]);
    assert.deepEqual([...originals.values()], [prompt, synthetic]);
    assert.deepEqual(render(structuredClone(messages), originals, [raw(records[1])], unexpectedSource).slice(-7),
      [...controls, interrupted, note, transient, synthetic]);
  }
});

test('OMP keeps the pending batch, scopes reused wire IDs and retains the original successful result', () => {
  const read = { type: 'toolCall', id: 'wire', name: 'read', arguments: { path: 'src/index.ts:10-20' } };
  const edit = { type: 'toolCall', id: 'wire', name: 'penro_context', arguments: { action: 'replace' } };
  const failure = { role: 'toolResult', toolCallId: 'wire', isError: true, content: [{ type: 'text', text: 'failed' }] };
  const success = { role: 'toolResult', toolCallId: 'wire', timestamp: 50, content: [{ type: 'text', text: 'ok' }] };
  const messages = [
    { role: 'assistant', content: [read] }, failure, { role: 'assistant', content: [edit] }, success,
    { role: 'assistant', content: [edit, { ...read, id: 'parallel' }] },
  ];
  const { sessionManager } = context(messages);
  const model = { id: 'model' };
  const ctx = { model, sessionManager: { ...sessionManager, buildSessionContext(options: Host) {
    assert.equal(options.model, model);
    assert.deepEqual(options.inFlightToolCallIds, new Set(['wire', 'parallel']));
    return { messages };
  } } };
  const { records, originals, callId } = canonical(sdk, ctx, scope, { 'm0:0/wire': 'wrong', 'm2:0/wire': 'edited' }, 'wire');
  assert.equal(callId, 'm4:0/wire');
  assert.deepEqual(records[4].calls, ['m4:0/wire', 'm4:0/parallel']);
  assert.equal(records[0].callContents?.['m0:0/wire'], 'read {"path":"src/index.ts"}');
  assert.equal(read.arguments.path, 'src/index.ts:10-20');
  assert.equal(records[1].resultFor, 'm0:0/wire');
  assert.equal(records[3].role, 'user');
  assert.equal(records[3].content, '<penro_receipt>edited</penro_receipt>');
  assert.equal(originals.get(records[3].id), success);
});

test('OMP replay keeps each read target stable when a selector becomes a literal file', (t) => {
  if (process.platform === 'win32') return t.skip('colon is not a valid filename character');
  const { workspace } = session(t);
  const path = 'history.txt:12';
  const read = { type: 'toolCall', name: 'read', id: 'read', arguments: { path } };
  const messages = ['history.txt', path].flatMap(file => [
    { role: 'assistant', content: [read] },
    { role: 'toolResult', toolCallId: read.id, content: 'ok', details: { resolvedPath: join(workspace, file) } },
  ]);
  const ctx = { ...context(messages), cwd: workspace };
  const before = canonical(sdk, ctx, scope, {}).records;
  assert.equal(before[0].callContents?.['m0:0/read'], 'read {"path":"history.txt"}');
  assert.equal(before[2].callContents?.['m2:0/read'], 'read {"path":"history.txt:12"}');
  writeFileSync(join(workspace, path), 'literal');
  assert.deepEqual(canonical(sdk, ctx, scope, {}).records, before);
  assert.equal(read.arguments.path, path);
});

test('OMP renders a folded group at its first matched occurrence, preserving native and transient envelopes', () => {
  const facts = { role: 'assistant', timestamp: 10, content: [{ type: 'text', text: 'same' }] };
  const follow = { role: 'user', timestamp: 20, content: 'more' };
  const call = { role: 'assistant', timestamp: 30, content: [{ type: 'toolCall', id: 'e', name: 'penro_context', arguments: {} }] };
  const result = { role: 'toolResult', timestamp: 40, toolCallId: 'e', content: [{ type: 'text', text: 'done' }] };
  const messages = [facts, structuredClone(facts), follow, call, result];
  const { records, originals } = canonical(sdk, context(messages), scope, { 'm3:0/e': 'folded' });
  const summary = { id: 'x3', sources: ['x1', 'r2'], text: 'short', complete: true };
  const nodes = [raw(records[0]), summary, raw(records[4])];
  const sources = (id: string) => {
    assert.equal(id, 'x3');
    return records.slice(1, 3);
  };
  const native = { role: 'compactionSummary', summary: 'native', providerPayload: { encrypted_content: 'opaque' } };
  const side = { role: 'custom', customType: 'plan-mode-context', content: 'live' };
  const latest = { role: 'user', content: 'new', timestamp: 50 };
  const request: Host[] = [native, ...structuredClone(messages), latest];
  request.splice(3, 0, side);
  const before = structuredClone(request);
  const view = render(request, originals, nodes, sources);
  assert.equal(view[0], native);
  assert.equal(view[1], request[1]);
  assert.match(view[2].content, /<penro_summary id="x3"[\s\S]*short/);
  assert.equal(view[3], side);
  assert.equal(view[4].content, '<penro_receipt>folded</penro_receipt>');
  for (const frame of [view[2], view[4]]) {
    assert.equal(frame.role, 'user');
    assert.equal(frame.synthetic, true);
    assert.equal(frame.attribution, 'agent');
    assert.equal(frame.historyRewriteAt, 40);
  }
  assert.equal(view[5], latest);
  assert.deepEqual(render(request, originals, nodes, sources), view);
  assert.deepEqual(request, before);
  assert.deepEqual(render([side, latest], originals, nodes, sources), [side, latest]);
});

test('OMP marks a pure deletion before the next signed assistant without splitting a tool pair', () => {
  const user = { role: 'user', content: 'ask', timestamp: 1 };
  const deleted = { role: 'assistant', content: [{ type: 'text', text: 'omit' }], timestamp: 2 };
  const assistant = { role: 'assistant', timestamp: 3, content: [{ type: 'thinking', thinkingSignature: 'bound' },
    { type: 'toolCall', id: 'read', name: 'read', arguments: {} }] };
  const output = { role: 'toolResult', timestamp: 4, toolCallId: 'read', content: [] };
  const edit = { role: 'assistant', timestamp: 5, content: [{ type: 'toolCall', id: 'e', name: 'penro_context', arguments: {} }] };
  const receipt = { role: 'toolResult', toolCallId: 'e', timestamp: 6, content: [] };
  const messages = [user, deleted, assistant, output, edit, receipt];
  const { records, originals } = canonical(sdk, context(messages), scope, { 'm4:0/e': 'removed' });
  const nodes = [raw(records[0]), raw(records[2], records[3]), raw(records[5])];
  const view = render(messages, originals, nodes, unexpectedSource);
  assert.deepEqual(view[0], { ...user, historyRewriteAt: 6 });
  assert.deepEqual(view.slice(1, 3), [assistant, output]);
  assert.ok(!('historyRewriteAt' in user));
  const leading = render(messages.slice(1), originals, nodes, unexpectedSource);
  assert.equal(leading[0].historyRewriteAt, 6);
  assert.equal(leading[0].synthetic, true);
  assert.match(leading[0].content, /Earlier context removed/);
  assert.deepEqual(leading.slice(1, 3), [assistant, output]);
  assert.deepEqual(render([deleted], originals, nodes, unexpectedSource), []);
});

test('OMP relocates only an unmodified preview, leaving later extension edits and raw history intact', () => {
  const call = { role: 'assistant', content: [{ type: 'toolCall', id: 'read', name: 'read', arguments: {} }] };
  const result = { role: 'toolResult', toolCallId: 'read', timestamp: 12, content: [
    { type: 'text', text: 'old preview', annotation: true }, { type: 'text', text: 'old tail' },
  ] };
  const { records, originals } = canonical(sdk, context([call, result]), scope, {});
  records[1].content = [{ type: 'text', text: 'new preview' }];
  const clone = structuredClone(result);
  clone.content[1].text = 'extension tail';
  const nodes = [raw(...records)];
  const view = render([call, clone], originals, nodes, unexpectedSource);
  assert.deepEqual(view[1].content[0], { type: 'text', text: 'new preview', annotation: true });
  assert.equal(view[1].content[1], clone.content[1]);
  assert.equal(result.content[0].text, 'old preview');
  assert.equal(clone.content[0].text, 'old preview');
  clone.content[0].text = 'extension preview';
  assert.equal(render([call, clone], originals, nodes, unexpectedSource)[1], clone);
});

test('OMP excludes orphaned successful solo edits without losing prose, failures, lookups or pending calls', () => {
  const edit = { type: 'toolCall', name: 'penro_context', id: 'same', arguments: { action: 'replace', text: 'stale edit' } };
  const call = { role: 'assistant', content: [edit], stopReason: 'toolUse' };
  const mixed = { ...call, content: [{ type: 'text', text: 'independent', textSignature: 'bound' }, edit],
    providerPayload: { replay: 'stale payload' } };
  const success = { role: 'toolResult', toolCallId: 'same', timestamp: 3, content: [{ type: 'text', text: 'stale result' }] };
  const note = { role: 'custom', customType: 'status', content: 'status' };
  const user = { role: 'user', content: 'question' };
  const messages = [user, call, success, mixed, note, structuredClone(success),
    { role: 'user', content: 'later prompt', timestamp: 50 }];
  const { records, originals } = canonical(sdk, context(messages), scope, {});
  assert.deepEqual(records.map(m => m.id), ['m0:0', 'm3:0', 'm4:0', 'm6:0']);
  assert.deepEqual(records[1].content, [{ type: 'text', text: 'independent' }]);
  assert.doesNotMatch(JSON.stringify(records), /stale/);
  const view = render(structuredClone(messages), originals, [raw(...records)], unexpectedSource);
  assert.deepEqual(view.map(m => m.role), ['user', 'assistant', 'custom', 'user']);
  assert.equal(view[0].historyRewriteAt, 3);
  assert.deepEqual(view[1].content, records[1].content);
  assert.doesNotMatch(JSON.stringify(view), /stale/);
  assert.equal(mixed.content[1], edit);
  const lookup = { ...call, content: [{ ...edit, arguments: { action: 'find' } }] };
  const parallel = { ...call, content: [edit, { ...edit, name: 'read', id: 'other' }] };
  for (const keep of [[call], [call, { ...success, isError: true }], [lookup, success], [parallel, success]]) {
    const retained = canonical(sdk, context(keep), scope, {});
    assert.equal(retained.records[0].calls?.[0], 'm0:0/same');
    assert.deepEqual(render(keep, retained.originals, [raw(...retained.records)], unexpectedSource), keep);
  }
});

test('OMP matches rebuilt branch summaries despite request-only rewrite markers', () => {
  const entry = { type: 'branch_summary', id: 'fork', fromId: 'parent', summary: 'old', timestamp: new Date(5).toISOString() };
  const summary = { role: 'branchSummary', fromId: 'parent', summary: 'old', timestamp: 5, details: {} };
  const { records, originals } = canonical(sdk, context([summary], [entry]), scope, {});
  assert.equal(records[0].id, 'fork:0');
  const other = { ...summary, fromId: 'other' };
  assert.deepEqual(render([other, { ...summary, shakeRewriteAt: 10 }], originals, [], unexpectedSource), [other]);
});
