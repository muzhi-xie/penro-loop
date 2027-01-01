import assert from 'node:assert/strict';
import test from 'node:test';
import { canonical, projection, type Host } from '../integrations/omp-messages.ts';
import type { Message, Node } from '../src/spi.ts';

const sdk = {
  isUserWrittenPrompt: (m: Host) => m.attribution === 'user' && m.customType === 'skill-prompt',
  findScopedSettings: () => ({ rawValue: () => undefined }),
};
function context(messages: Host[], branch = messages.map((message, i): Host => ({ type: 'message', id: `m${i}`, message }))) {
  return { cwd: '/project', sessionManager: { getModelBranchView: () => branch, buildSessionContext: () => ({ messages }) } };
}
function raw(...messages: Message[]): Node {
  return { id: messages[0].id, messages, complete: true, sources: [] };
}
function unexpectedSource(id: string): never {
  throw Error(`Unexpected summary ${id}`);
}
const edit = { type: 'toolCall', id: 'wire', name: 'penro_context', arguments: { action: 'replace', text: 'old edit' } };
const replace = { ...edit, name: 'penro_replace', arguments: { changes: [{ start_id: 'r1', end_id: 'r1', text: null }] } };
const find = { ...edit, name: 'penro_find', arguments: { queries: ['earlier'] } };
const read = { type: 'toolCall', id: 'wire', name: 'read', arguments: { path: 'src/index.ts:10-20' } };
const success = { role: 'toolResult', toolCallId: 'wire', content: 'done', timestamp: 40 };

test('OMP protects real tasks, including delegated prompts and parent wakes, not automated turns', () => {
  const agent = { role: 'user', attribution: 'agent', content: 'delegated step' };
  const incoming = { role: 'custom', customType: 'irc:incoming', attribution: 'agent', content: 'wake' };
  const tasks = [
    { role: 'user', content: 'ask' }, agent, { ...agent, steering: true, parentIrc: { from: 'Main' } },
    { role: 'custom', customType: 'skill-prompt', attribution: 'user', content: '/skill:x' },
    { ...incoming, customType: 'live-delegation' }, { ...incoming, details: { fromParent: true } },
  ];
  const messages = [...tasks, { ...agent, synthetic: true }, { ...agent, steering: true },
    { ...agent, content: '[budget notice] Wrap up' },
    { ...agent, content: [{ type: 'text', text: '[MCP notification] 1 resource(s) updated:' }] },
    { ...incoming, details: { fromParent: true, wakeRelay: true } }, incoming,
    { role: 'developer', synthetic: true, content: 'continue' }];
  const { records } = canonical(sdk, context(messages), {});
  assert.deepEqual(records.filter(m => m.role === 'user').map(m => m.id), tasks.map((_, i) => `m${i}:0`));
});

test('OMP keeps only the approved directive and its restored reference out of edits, including old summaries', () => {
  const path = 'local://my.plan[1].md', text = `<plan path="${path}">\nkeep the exact constraint\n</plan>`;
  const approval = { type: 'mode_change', mode: 'none', id: 'approval', data: { approvedPlanFilePath: path } };
  const plan = { role: 'developer', synthetic: true, content: text, timestamp: 20 };
  const queued = { ...plan, content: [{ type: 'text', text: `执行\n${text}\n` }] };
  const ref = { role: 'custom', customType: 'plan-mode-reference', content: text, display: false, timestamp: 30 };
  const reference = { ...ref, type: 'custom_message', id: 'ref', timestamp: new Date(30).toISOString() };
  for (const approved of [plan, queued]) {
    const other = [
      { ...plan, content: text.replace(path, 'local://draft.md') },
      { ...plan, content: 'continue' }, { ...plan, synthetic: false }, { ...plan, role: 'user' },
      { ...plan, content: text.replace('</plan>', '') },
    ];
    const messages = [{ ...plan }, ...other, approved, { ...plan, timestamp: 21 }, ref];
    const branch = context(messages).sessionManager.getModelBranchView();
    branch.splice(1, 0, approval);
    branch[branch.length - 1] = reference;
    const { records, originals } = canonical(sdk, context(messages, branch), {});
    const deleted = projection(originals, [], unexpectedSource)(structuredClone(messages));
    assert.deepEqual(deleted.filter(m => m.role !== 'user').map(m => [m.role, m.content]),
      [['developer', approved.content], ['custom', ref.content]]);
    const summary = { id: 'x1', sources: ['r1'], text: 'work only', complete: true };
    const view = projection(originals, [summary], () => records)(structuredClone(messages));
    assert.match(view[0].content, /work only/);
    assert.deepEqual(view.slice(1), [approved, ref]);
    assert.deepEqual(projection(originals, [summary], () => records)([structuredClone(approved)]), [approved]);
  }
});

test('OMP protects the approved RPC proposal batch, not earlier proposals or results quoting the plan', () => {
  const path = 'local://run.md', content = [{ type: 'text', text: `Plan approved.\n<plan path="${path}">\nrun\n</plan>` }];
  const approval = { type: 'mode_change', mode: 'none', id: 'approval', data: { approvedPlanFilePath: path } };
  const details = { planFilePath: path, planExists: true, title: 'run' };
  const note = { role: 'custom', customType: 'status', content: 'working' };
  const other = { ...success, toolName: read.name, content, details };
  for (const name of ['propose', 'bash']) {
    const propose = { type: 'toolCall', id: 'plan', name, arguments: {} };
    const call = { role: 'assistant', content: [read, propose] };
    const result = { ...success, toolName: name, toolCallId: 'plan', content, details: name === 'propose' ? details
      : { toolCommands: [{ mode: 'execute', tool: 'propose', exitCode: 0, inner: details }] } };
    const exchange = [call, result, note, other];
    const messages = [...structuredClone(exchange), ...exchange, { ...note, content: 'finished' }];
    const branch = context(messages).sessionManager.getModelBranchView();
    branch.splice(5, 0, approval);
    const { records, originals } = canonical(sdk, context(messages, branch), {});
    const summary = { id: 'x1', sources: ['r1'], text: 'earlier work', complete: true };
    const view = projection(originals, [summary], () => records)(structuredClone(messages));
    assert.match(view[0].content, /earlier work/);
    assert.deepEqual(view.slice(1), exchange);
    for (const wrong of [{ ...result, isError: true }, { ...result, content: 'not approved' },
      { ...result, details: { ...details, planFilePath: 'local://other.md' } }, { ...other, toolCallId: 'plan' }]) {
      const frames = [call, wrong, other];
      const rows = context(frames).sessionManager.getModelBranchView();
      rows.splice(1, 0, approval);
      const rejected = canonical(sdk, context(frames, rows), {});
      assert.deepEqual(projection(rejected.originals, [], unexpectedSource)(frames), []);
    }
  }
});

test('OMP uses the live model view and its readable boundary without reloading compacted bodies', () => {
  const model = { id: 'reader' };
  const old = { type: 'compaction', id: 'old', summary: 'readable', timestamp: new Date(10).toISOString() };
  const incompatible = { ...old, id: 'new', summary: 'unreadable' };
  const frame = { role: 'compactionSummary', timestamp: 10, summary: old.summary,
    providerPayload: { items: ['opaque'] }, blocks: [{ type: 'image', data: 'opaque' }] };
  const cold = { role: 'assistant', timestamp: 1, get content(): never { throw Error('cold history'); } };
  const prompt = { role: 'user', content: 'retained request' };
  const answer = { role: 'assistant', timestamp: 20, content: 're-expanded answer' };
  const branch = context([cold, prompt, answer]).sessionManager.getModelBranchView();
  branch.splice(2, 0, old);
  branch.push(incompatible);
  const messages = [frame, prompt, { role: 'custom', customType: 'notebook', content: 'ephemeral' }, answer];
  const ctx = { ...context([cold], branch), agent: { id: 'main' }, model };
  const session = { sessionManager: ctx.sessionManager, buildDisplaySessionContext(reader: Host) {
    assert.equal(reader, model);
    return { messages };
  } };
  const live = { ...sdk, AgentRegistry: { global: () => ({ get: (id: string) => id === 'main' ? { session } : undefined }) },
    getReadableCompactionEntry(path: Host[], reader: Host) {
      assert.equal(path, branch);
      assert.equal(reader, model);
      return old;
    } };
  const { records, originals, native } = canonical(live, ctx, {});
  assert.equal(native, old);
  assert.deepEqual(records.map(m => m.id), ['m1:0', 'm2:0']);
  assert.equal(projection(originals, [], unexpectedSource)(messages)[0], frame);
  assert.equal(canonical({ ...live, getReadableCompactionEntry: () => null }, ctx, {}).native, undefined);
  assert.equal(canonical({ ...live, getReadableCompactionEntry: () => incompatible }, ctx, {}).native, undefined);
});

test('OMP requires a matching emitted compaction after reset and never guesses between identical boundaries', () => {
  const saved = { type: 'compaction', id: 'one', summary: 'native' };
  const second = { ...saved, id: 'two' };
  const reset = { type: 'reset_boundary', id: 'reset' };
  const frame = { role: 'compactionSummary', summary: saved.summary };
  const selected = { ...sdk, getReadableCompactionEntry: () => saved };
  for (const host of [sdk, selected]) {
    assert.equal(canonical(host, context([], [saved]), {}).native, undefined);
    assert.equal(canonical(host, context([frame], [saved, reset]), {}).native, undefined);
  }
  assert.equal(canonical(selected, context([frame], [saved, second]), {}).native, saved);
  assert.equal(canonical(sdk, context([frame], [saved, second]), {}).native, undefined);
  assert.equal(canonical(sdk, context([frame], [saved, reset, second]), {}).native, second);
  const different = { ...second, timestamp: new Date(12).toISOString() };
  const first = { ...saved, timestamp: new Date(11).toISOString() };
  assert.equal(canonical(sdk, context([{ ...frame, timestamp: 11 }], [first, different]), {}).native, first);
});

test('OMP resolves rebuilt custom envelopes, keeps native and interrupted controls, excludes private output', () => {
  const interrupted = { role: 'assistant', stopReason: 'aborted', content: [{ type: 'thinking', thinking: 'partial' }] };
  const note = { role: 'custom', customType: 'interrupted-thinking', content: 'resume', excludeFromContext: true };
  const controls = ['plan-mode-context', 'prewalk-plan', 'vibe-mode-context'].map(customType =>
    ({ role: 'custom', customType, content: 'one run' }));
  const native = { role: 'compactionSummary', summary: 'native', timestamp: 1 };
  const prompt = { role: 'custom', customType: 'skill-prompt', content: 'skill', attribution: 'user', timestamp: 25 };
  const entry = { ...prompt, type: 'custom_message', id: 'prompt', timestamp: new Date(25).toISOString() };
  const excluded = { role: 'bashExecution', output: 'secret', excludeFromContext: true };
  const temporary = { role: 'custom', customType: 'notebook', content: 'temporary' };
  const messages = [native, ...controls, interrupted, note, prompt, excluded];
  const branch = [...context(messages).sessionManager.getModelBranchView().filter(e => e.message !== prompt), entry];
  const { records, originals } = canonical(sdk, context([...messages, temporary], branch), {});
  assert.deepEqual(records.map(m => [m.id, m.role]), [['prompt:0', 'user']]);
  const render = projection(originals, [], unexpectedSource);
  assert.deepEqual(render(structuredClone(messages)), [native, ...controls, interrupted, note]);
  assert.deepEqual(render([temporary, excluded, ...controls]), [temporary, ...controls]);
  const unchanged = projection(originals, [raw(...records)], unexpectedSource);
  assert.deepEqual(unchanged(messages), messages.slice(0, -1));
});

test('OMP resolves reversed colliding custom envelopes with linear content reads in both directions', () => {
  function work(count: number) {
    let reads = 0;
    const messages = Array.from({ length: count }, (_, i) => ({
      role: 'custom', customType: 'status', timestamp: 10, content: [{ type: 'text', text: String(i) }],
    }));
    const branch = messages.map((m, i) => ({
      type: 'custom_message', id: String(i), customType: m.customType, timestamp: new Date(m.timestamp).toISOString(),
      get content() { reads++; return m.content; },
    }));
    const { records, originals } = canonical(sdk, context(structuredClone(messages).reverse(), branch), {});
    assert.deepEqual(records.map(m => m.id), branch.map(e => e.id + ':0').reverse());
    const persisted = reads;
    reads = 0;
    const render = projection(originals, [], unexpectedSource);
    const extra = { ...messages[0], content: 'unsynced' };
    const request = messages.map(m => ({ ...m, get content() { reads++; return m.content; } }));
    assert.deepEqual(render([extra, ...request]), [extra]);
    return { persisted, projected: reads };
  }
  const small = work(8), large = work(64);
  assert.ok(large.persisted <= small.persisted * 8);
  assert.ok(large.projected <= small.projected * 8);
});

test('OMP uses the scoped retained window and the complete pending batch, namespacing reused wire IDs', () => {
  const failure = { ...success, isError: true, timestamp: 20 };
  const messages = [{ role: 'user', content: 'expired' }, { role: 'assistant', content: [read] }, failure,
    { role: 'assistant', content: [edit] }, success, { role: 'assistant', content: [find, { ...read, id: 'other' }] }];
  const scoped = { ...sdk, findScopedSettings: () => ({ rawValue: () => 2048 }) };
  const { sessionManager } = context(messages);
  const model = { id: 'model' };
  const ctx = { model, cwd: '/project', sessionManager: { ...sessionManager, buildSessionContext(options: Host) {
    assert.equal(options.model, model);
    assert.deepEqual(options.inFlightToolCallIds, new Set(['wire', 'other']));
    return { messages: options.retainedMessageTokenBudget === 2048 ? messages.slice(1) : messages };
  } } };
  const { records, originals, callId, matched } = canonical(scoped, ctx, { 'm1:0:wire': 'wrong', 'm3:0:wire': 'edited' }, 'wire');
  assert.equal(callId, 'm5:0:wire');
  assert.equal(matched, 1);
  assert.deepEqual(records[4].calls, ['m5:0:wire', 'm5:0:other']);
  assert.equal(records[0].callContents?.['m1:0:wire'], 'read {"path":"src/index.ts"}');
  assert.equal(records[4].callContents?.['m5:0:wire'], 'penro_context {"action":"find","queries":["earlier"]}');
  assert.equal(read.arguments.path, 'src/index.ts:10-20');
  assert.equal(records[1].resultFor, 'm1:0:wire');
  assert.equal(records[3].content, '<penro_receipt>edited</penro_receipt>');
  assert.equal(originals.get(records[3].id), success);
});

test('OMP retries a missing in-flight batch through the manager but prefers the complete live view', () => {
  const pending = { role: 'assistant', content: [find, { ...read, id: 'sibling' }] };
  const model = { id: 'reader' }, messages: Host[] = [];
  const sessionManager = { ...context([pending]).sessionManager, buildSessionContext(options: Host) {
    assert.equal(options.model, model);
    assert.equal(options.retainedMessageTokenBudget, 42);
    assert.deepEqual(options.inFlightToolCallIds, new Set(['wire', 'sibling']));
    return { messages: [pending] };
  } };
  const ctx = { agent: { id: 'main' }, sessionManager, model };
  const session = { sessionManager, buildDisplaySessionContext: () => ({ messages }), settings: { rawValue: () => 42 } };
  const live = { ...sdk, AgentRegistry: { global: () => ({ get: () => ({ session }) }) } };
  assert.equal(canonical(live, ctx, {}, 'wire').callId, 'm0:0:wire');
  messages.push(pending);
  session.settings.rawValue = () => { throw Error('unexpected rebuild'); };
  assert.deepEqual(canonical(live, ctx, {}, 'wire').records[0].calls, ['m0:0:wire', 'm0:0:sibling']);
});

test('OMP normalizes only core call metadata, keeping split and legacy calls distinct for replay', () => {
  const legacy = { ...edit, arguments: { action: 'replace', ...replace.arguments } };
  const messages = [legacy, replace].flatMap((call, i) => [
    { role: 'assistant', timestamp: i, content: [call] },
    { ...success, toolName: call.name, timestamp: i + 1 },
  ]);
  const before = structuredClone(messages);
  const { records, originals, matched } = canonical(sdk, context(messages), { 'm0:0:wire': 'first', 'm2:0:wire': 'second' });
  assert.equal(matched, 2);
  const metadata = `penro_context ${JSON.stringify(legacy.arguments)}`;
  for (const [i, call] of [[0, legacy], [2, replace]] as const) {
    assert.equal(records[i].callContents?.[`m${i}:0:wire`], metadata);
    assert.deepEqual(records[i].content, [{ type: 'tool_call', name: call.name, arguments: call.arguments }]);
  }
  const view = projection(originals, [raw(...records)], unexpectedSource)(structuredClone(messages));
  assert.deepEqual(view.map(m => m.content), [[legacy], '<penro_receipt>first</penro_receipt>',
    [replace], '<penro_receipt>second</penro_receipt>']);
  assert.deepEqual(messages, before);
});

test('collapsed split calls use their name, even with reused IDs, timestamps and misleading receipt details', () => {
  const exchange = (name: string) => [
    { role: 'assistant', timestamp: 10, content: [{ ...edit, name, arguments: {} }] },
    { ...success, toolName: name, details: { status: 'replaced' } },
  ];
  const lookup = exchange('penro_find'), messages = [...exchange('penro_replace'), ...lookup];
  const { records, originals, matched } = canonical(sdk, context(messages), { 'm2:0:wire': 'wrong' });
  assert.equal(matched, 0);
  assert.equal(records[0].callContents?.['m2:0:wire'], 'penro_context {"action":"find"}');
  assert.equal(records[1].resultFor, 'm2:0:wire');
  const render = projection(originals, [raw(...records)], unexpectedSource);
  assert.deepEqual(render(structuredClone(lookup)), lookup);
  const saved = canonical(sdk, context(messages), { 'm0:0:wire': 'saved' });
  assert.equal(saved.matched, 1);
  assert.equal(saved.records[1].content, '<penro_receipt>saved</penro_receipt>');
});

test('OMP reserves exact owners and leaves indistinguishable partial replacement clones alone', () => {
  const call = { role: 'assistant', timestamp: 10, content: [replace] };
  const result = { ...success, toolName: replace.name };
  const stale = [call, result], saved = structuredClone(stale);
  const { records, originals } = canonical(sdk, context([...stale, ...saved]), { 'm2:0:wire': 'saved' });
  const render = projection(originals, [raw(...records)], unexpectedSource);
  const receipt = '<penro_receipt>saved</penro_receipt>';
  assert.deepEqual(render(stale), []);
  assert.deepEqual(render(saved).map(m => m.content), [[replace], receipt]);
  assert.deepEqual(render(structuredClone(saved)), saved);
  assert.deepEqual(render(structuredClone([result])), [result]);
  assert.deepEqual(render([...saved, ...stale]).map(m => m.content), [[replace], receipt]);
  const single = canonical(sdk, context(saved), { 'm0:0:wire': 'saved' });
  const unique = projection(single.originals, [raw(...single.records)], unexpectedSource);
  const clone = { ...result, content: 'provider output', details: { status: 'replaced' } };
  assert.equal(unique([clone])[0].content, receipt);
  assert.deepEqual(unique([clone, saved[1]]).map(m => m.content), [clone.content, receipt]);
});

test('OMP scopes either ambiguous half of a cloned tool exchange to its unique sibling', () => {
  const call = { role: 'assistant', timestamp: 10, content: [replace] };
  const result = { ...success, toolName: replace.name };
  const stale = [call, result], side = { role: 'custom', customType: 'status', content: 'unrelated' };
  for (const saved of [
    [structuredClone(call), { ...result, timestamp: 41 }],
    [{ ...call, timestamp: 11 }, structuredClone(result)],
  ]) {
    const { records, originals } = canonical(sdk, context([...stale, ...saved]), { 'm2:0:wire': 'saved' });
    const render = projection(originals, [raw(...records)], unexpectedSource);
    const receipt = '<penro_receipt>saved</penro_receipt>';
    assert.deepEqual(render(structuredClone(stale)), []);
    assert.deepEqual(render(structuredClone(saved)).map(m => m.content), [[replace], receipt]);
    const request = [structuredClone(saved[0]), side, structuredClone(saved[1]), ...structuredClone(stale)];
    const view = render(request);
    assert.deepEqual(view.map(m => m.content), [[replace], side.content, receipt]);
    assert.equal(view[1], side);
  }
});

test('OMP leaves competing clones and overlapping crop aliases intact instead of editing half a pair', () => {
  const prose = { type: 'text', text: 'independent' };
  const call = { role: 'assistant', timestamp: 10, content: [prose, replace] };
  const result = { ...success, toolName: replace.name };
  const stale = [call, result];
  const { records, originals } = canonical(sdk, context(stale), {});
  const render = projection(originals, [raw(...records)], unexpectedSource);
  const cropped = { ...call, content: [prose], stopReason: 'stop' };
  for (const request of [[...stale, ...stale], [call, result, cropped], [cropped, call, result],
    [call, result, { ...result }], [call, { ...result, timestamp: 41 }]]) {
    assert.deepEqual(render(structuredClone(request)), request);
  }
  assert.deepEqual(render([...structuredClone(stale), ...stale]).map(m => m.content), [call.content, result.content, [prose]]);
});

test('OMP uses distinct payloads to resolve reordered same-wire clones without consuming unrelated frames', () => {
  const stale = [{ role: 'assistant', timestamp: 10, content: [replace] }, { ...success, toolName: replace.name }];
  const saved = [{ ...stale[0], content: [{ ...replace, arguments: {} }] }, { ...stale[1], content: 'second' }];
  const { records, originals } = canonical(sdk, context([...stale, ...saved]), { 'm2:0:wire': 'saved' });
  const render = projection(originals, [raw(...records)], unexpectedSource);
  const extra = { ...success, toolName: replace.name, content: 'another result' };
  const request = structuredClone([extra, saved[0], { ...saved[1], details: { provider: 'changed' } }, ...stale]);
  assert.deepEqual(render(request).map(m => m.content), [extra.content, saved[0].content, '<penro_receipt>saved</penro_receipt>']);
});

test('OMP suppresses stale successful solo replacements, preserving unrelated prose and non-successes', () => {
  const call = { role: 'assistant', content: [edit], stopReason: 'toolUse' };
  const mixed = { ...call, content: [{ type: 'text', text: 'independent', textSignature: 'bound' }, replace],
    providerPayload: { replay: 'stale payload' } };
  const note = { role: 'custom', customType: 'status', content: 'status' };
  const messages = [{ role: 'user', content: 'ask' }, call, success, mixed, note, structuredClone(success)];
  const { records, originals, matched } = canonical(sdk, context(messages), {});
  assert.equal(matched, 0);
  assert.deepEqual(records.map(m => m.id), ['m0:0', 'm3:0', 'm4:0']);
  assert.deepEqual(records[1].content, [{ type: 'text', text: 'independent' }]);
  const view = projection(originals, [raw(...records)], unexpectedSource)(structuredClone(messages));
  assert.deepEqual(projection(originals, [], unexpectedSource, records)(structuredClone(messages)), view);
  const summary = { id: 'x1', sources: ['r1'], complete: true, text: 'earlier task' };
  const preview = projection(originals, [summary], () => [records[0]], records.slice(1))(structuredClone(messages));
  assert.match(preview[0].content, /earlier task/);
  assert.deepEqual(preview.slice(1), view.slice(1));
  assert.deepEqual(view.map(m => m.role), ['user', 'assistant', 'custom']);
  assert.deepEqual(view[1].content, records[1].content);
  assert.doesNotMatch(JSON.stringify([view, records]), /old edit|bound|stale payload|done/);
  const lookup = { ...call, content: [{ ...edit, arguments: { action: 'find' } }] };
  const parallel = { ...call, content: [edit, { ...read, id: 'other' }] };
  const collapsed = { ...call, content: [{ ...edit, arguments: {} }] };
  const replaced = { ...success, details: { status: 'replaced' } };
  assert.deepEqual(canonical(sdk, context([collapsed, replaced]), {}).records, []);
  assert.deepEqual(canonical(sdk, context([{ ...call, content: [{ ...replace, arguments: {} }] }, success]), {}).records, []);
  for (const keep of [[call], [call, { ...success, isError: true }], [lookup, success], [parallel, success],
    [collapsed, { ...replaced, isError: true }], [lookup, replaced], [{ ...call, content: [find] }, replaced],
    [{ ...call, content: [replace] }, { ...success, isError: true }]]) {
    const retained = canonical(sdk, context(keep), { 'm0:0:wire': 'old' }, 'wire');
    assert.equal(retained.matched, 0);
    assert.equal(retained.records[0].calls?.[0], 'm0:0:wire');
    assert.deepEqual(projection(retained.originals, [raw(...retained.records)], unexpectedSource)(keep), keep);
  }
});

test('OMP reserves a retained assistant before resolving a stripped sibling sharing its first block', () => {
  const first = { role: 'assistant', timestamp: 10, content: [read] };
  const next = { role: 'assistant', timestamp: 20, content: [read, { ...read, id: 'other' }] };
  const messages = [first, success, next, structuredClone(success)];
  const branch = context(messages).sessionManager.getModelBranchView();
  const live = messages.with(2, { ...next, content: [read] });
  const { records } = canonical(sdk, context(live, branch), {});
  assert.deepEqual(records.map(m => m.calls?.[0] ?? m.resultFor), ['m0:0:wire', 'm0:0:wire', 'm2:0:wire', 'm2:0:wire']);
});

test('OMP scopes a reanswered partial batch to its persisted owner despite earlier and later wire reuse', () => {
  const ask = { type: 'toolCall', id: 'ask', name: 'ask', arguments: { prompt: 'which?' } };
  const signed = { type: 'thinking', thinking: 'choose', thinkingSignature: 'bound' };
  const batch = { role: 'assistant', timestamp: 2, stopReason: 'toolUse', providerPayload: { bound: true },
    content: [signed, { type: 'redactedThinking', data: 'secret' }, ask, read] };
  const partial = { ...batch, content: [{ type: 'thinking', thinking: 'choose' }, ask] };
  const messages: Host[] = [{ role: 'assistant', timestamp: 1, content: [read] }, success, batch,
    { role: 'toolResult', toolCallId: 'ask', content: 'changed' },
    { role: 'assistant', timestamp: 3, content: [read] }, structuredClone(success)];
  const branch = context(messages).sessionManager.getModelBranchView();
  const live = messages.with(2, partial);
  for (const replay of [messages, live]) {
    const { records, originals } = canonical(sdk, context([structuredClone(partial), ...replay], branch), {});
    assert.deepEqual(records.map(m => m.calls?.[0] ?? m.resultFor),
      ['m0:0:wire', 'm0:0:wire', 'm2:0:ask', 'm2:0:ask', 'm4:0:wire', 'm4:0:wire']);
    const render = projection(originals, [raw(...records)], unexpectedSource);
    const summary = { id: 'x1', sources: ['r2'], complete: true, text: 'new answer' };
    const folded = projection(originals, [raw(...records.slice(0, 2)), summary, raw(...records.slice(4))], () => records.slice(2, 4));
    for (const request of [messages, live]) {
      const view = render(structuredClone(request));
      assert.deepEqual(view[2], { role: 'assistant', timestamp: 2, stopReason: 'toolUse', content: partial.content });
      assert.deepEqual(view.slice(3), messages.slice(3));
      const projected = folded(structuredClone(request));
      assert.deepEqual(projected.slice(0, 2), messages.slice(0, 2));
      assert.match(projected[2].content, /new answer/);
      assert.deepEqual(projected.slice(3), messages.slice(4));
    }
  }
});

test('OMP renders a summary once per request, without reloading sources or changing unrelated envelopes', () => {
  const facts = { role: 'assistant', timestamp: 10, content: [{ type: 'text', text: 'same' }] };
  const messages = [facts, structuredClone(facts), { role: 'user', timestamp: 20, content: 'more' },
    { role: 'assistant', timestamp: 30, content: [edit] }, success];
  const { records, originals } = canonical(sdk, context(messages), { 'm3:0:wire': 'folded' });
  const summary = { id: 'x3', sources: ['x1', 'r2'], text: 'short', complete: true };
  let loads = 0;
  const render = projection(originals, [raw(records[0]), summary, raw(records[4])], id => {
    assert.equal(id, 'x3');
    loads++;
    return records.slice(1, 3);
  });
  const native = { role: 'compactionSummary', summary: 'native', providerPayload: { encrypted_content: 'opaque' } };
  const side = { role: 'custom', customType: 'plan-mode-context', content: 'live' };
  const extra = { role: 'user', content: 'unsynced', timestamp: 20 };
  const request: Host[] = [native, ...structuredClone(messages), extra];
  request.splice(3, 0, side);
  const before = structuredClone(request);
  const view = render(request);
  assert.equal(view[0], native);
  assert.equal(view[1], request[1]);
  assert.match(view[2].content, /<penro_summary id="x3"[\s\S]*short/);
  assert.equal(view[3], side);
  assert.equal(view[4].content, '<penro_receipt>folded</penro_receipt>');
  for (const frame of [view[2], view[4]]) {
    assert.equal(frame.synthetic, true);
    assert.equal(frame.attribution, 'agent');
    assert.equal(frame.historyRewriteAt, 40);
  }
  assert.equal(view[5], extra);
  assert.deepEqual(render(structuredClone(request)), view);
  assert.deepEqual(render([side, extra]), [side, extra]);
  assert.equal(loads, 1);
  assert.deepEqual(request, before);
});

test('OMP marks deletions before signed turns and invalidates only downstream full Responses snapshots', () => {
  const turn = (timestamp: number, flags: Host) => ({ role: 'assistant', timestamp,
    content: [{ type: 'thinking', thinkingSignature: 'bound' }],
    providerPayload: { type: 'openaiResponsesHistory', items: [{ role: 'user', content: 'old' }], ...flags } });
  const messages = [turn(1, {}), { role: 'user', timestamp: 2, content: 'old' },
    turn(3, { dt: false }), turn(4, { dt: true }), turn(5, { type: 'other' })];
  const { records, originals } = canonical(sdk, context(messages), {});
  const request: Host[] = [...messages, turn(6, {})];
  const before = structuredClone(request);
  const render = projection(originals, [raw(records[0], ...records.slice(2))], unexpectedSource);
  const view = render(request);
  assert.deepEqual(view[0], { ...request[0], shakeRewriteAt: 2 });
  assert.deepEqual(render(request.slice(0, 1)), view.slice(0, 1));
  assert.equal(view[1].providerPayload, undefined);
  assert.equal(view[2], request[3]);
  assert.equal(view[3], request[4]);
  assert.equal(view[4].providerPayload, undefined);
  assert.deepEqual(request, before);
  const leading = render(request.slice(1));
  assert.equal(leading[0].historyRewriteAt, 2);
  assert.equal(leading[0].synthetic, true);
  assert.equal(leading[1].providerPayload, undefined);
});

test('OMP binds hidden attachments and the video lookup span to the user, not earlier notices', () => {
  const notice = { role: 'custom', display: false, customType: 'catalog', content: 'unrelated', timestamp: 1 };
  const video = { ...notice, customType: 'video-attachment', content: 'movie', details: { index: 1, path: 'movie.mp4' } };
  const image = { ...notice, attribution: 'user', customType: 'image-attachment-description', content: 'preview' };
  const update = { ...notice, content: 'catalog update', timestamp: 2 };
  const user = { role: 'user', timestamp: 3, content: [{ type: 'image', data: 'AA==', mimeType: 'image/png' }] };
  const messages = [notice, video, update, image, user];
  const { records, originals } = canonical(sdk, context(messages), {});
  assert.deepEqual(records.map(m => [m.id, m.role]), [['m0:0', 'custom'], ['m4:0', 'user']]);
  assert.deepEqual(records[1].content, [
    ...['movie', 'catalog update', 'preview'].map(text => ({ type: 'text', text })), ...user.content,
  ]);
  const folded = { id: 'x1', sources: ['r1'], complete: true, text: 'movie' };
  const render = projection(originals, [raw(records[0]), folded], () => [records[1]]);
  const view = render(structuredClone(messages));
  assert.equal(view[0].content, 'unrelated');
  assert.match(view[1].content, /penro_summary/);
  assert.deepEqual(view.slice(2), []);
  assert.deepEqual(render([notice, video]), view);
});

test('OMP archives all converted execution and file-mention frames without inline media payloads', () => {
  const bash = { role: 'bashExecution', command: 'false', output: '', exitCode: 1 };
  const python = { role: 'pythonExecution', code: 'print(42)', output: '42', exitCode: 2 };
  const video = { type: 'video', mimeType: 'video/mp4', preview: { type: 'image', data: 'private bytes' } };
  const mention = { role: 'fileMention', files: [{ path: 'notes', content: 'memo' }, { path: 'movie', video }] };
  const messages = [bash, python, mention];
  const native = { ...sdk, convertToLlm([m]: Host[]) {
    if (m === mention) return [
      { role: 'developer', content: [{ type: 'text', text: 'memo' }] },
      { role: 'user', content: [{ type: 'text', text: 'movie' }, video] },
    ];
    return [{ role: 'user', content: [{ type: 'text', text: `${m.command ?? m.code} exit ${m.exitCode}` }] }];
  } };
  const { records, originals } = canonical(native, context(messages), {});
  assert.deepEqual(records.map(m => m.content), [
    [{ type: 'text', text: 'false exit 1' }], [{ type: 'text', text: 'print(42) exit 2' }],
    [{ type: 'text', text: 'memo' }, { type: 'text', text: 'movie' }, { type: 'video', mimeType: 'video/mp4' }],
  ]);
  assert.deepEqual(projection(originals, [raw(...records)], unexpectedSource)(messages), messages);
});

test('OMP ignores only the context history index on execution clones', () => {
  const index = Symbol('agent.message.contextHistoryIndex');
  const bash = { role: 'bashExecution', command: 'pwd', output: '/project', timestamp: 1 };
  const clone = { ...bash, [index]: 4 };
  const host = { ...sdk, convertToLlm: () => [{ content: [{ type: 'text', text: bash.output }] }] };
  const { originals } = canonical(host, context([bash]), {});
  const render = projection(originals, [], unexpectedSource);
  assert.deepEqual(render([clone]), []);
  assert.equal(clone[index], 4);
  for (const changed of [{ ...clone, output: 'different' }, { ...clone, [Symbol('other')]: true }])
    assert.deepEqual(render([changed]), [changed]);
});
