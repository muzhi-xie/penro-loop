import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { Runtime, PenroLoop, type Message } from '../src/index.ts';
import * as indexModule from '../src/index.ts';
import * as spiModule from '../src/spi.ts';
import { session } from './session.ts';
import { applyEdit, currentIds, messageSemanticFingerprint, type Edit } from '../src/messages.ts';
import { hostInternals, runtimeInternals } from '../src/host-internals.ts';
import { renderMessages } from '../src/spi.ts';
import { UnifiedExpectedValueEngine } from '../src/engine.ts';
import { resolvePriceRates } from '../src/policy-types.ts';
import { POLICY_PRIORS } from '../src/policy-estimators.ts';

const syncDowngrade = (loop: PenroLoop, messages: Message[], downgradeIds: string[]) =>
  hostInternals.get(loop)!.sync(messages, new Set(downgradeIds));
const syncRuntimeDowngrade = (runtime: Runtime, messages: Message[], downgradeIds: string[]) =>
  runtimeInternals.get(runtime)!.sync(messages, new Set(downgradeIds));

test('parallel tools stay indivisible and incomplete until the final result', (t) => {
  const loop = new PenroLoop(session(t));
  const raw: Message[] = [
    { id: 'a', role: 'assistant', content: 'calls', calls: ['c', 'd'] },
    { id: 'b', role: 'toolResult', resultFor: 'd', content: 'done' },
  ];
  const [pending] = loop.sync(raw);
  assert.equal(pending.complete, false);
  assert.throws(() => loop.replace([{ start_id: pending.id, text: null }]), /incomplete/);
  raw.push({ id: 'c', role: 'toolResult', resultFor: 'c', content: 'done' });
  const groups = loop.sync(raw);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].id, pending.id);
  assert.ok(groups[0].complete);
  assert.throws(() => loop.at({ through: 'b' }), /inside/);
  assert.deepEqual(loop.at({ through: 'c' })[0].messages, raw);
});
test('batched edits reject invalid ranges without publishing partial results', (t) => {
  const loop = new PenroLoop(session(t));
  const [a, b, c] = loop.sync(['a', 'b', 'c'].map((id) => ({ id, role: 'user', content: id })));
  const before = loop.view();
  for (const edit of [
    { start_id: b.id, end_id: a.id, text: null },
    { start_id: c.id, text: null },
    { start_id: a.id, text: 'dup' },
    { start_id: 'r123456', text: null },
    { start_id: b.id, text: ' ' },
  ])
    assert.throws(() => loop.replace([{ start_id: a.id, text: 'first' }, edit]));
  assert.deepEqual(loop.view(), before);
  assert.deepEqual(loop.history(), []);
});
test('immutable snapshots, file capture, restart, fork and source recovery', (t) => {
  const o = session(t),
    runtime = new Runtime(o.session, o.directory, o.workspace);
  const [a, b] = runtime.sync(['a', 'b', 'c'].map((id) => ({ id, role: 'user', content: id })));
  const file = join(o.workspace, 'note');
  writeFileSync(file, 'before');
  const first = runtime.replace([{ start_id: a.id, end_id: b.id, replacement_file: file }]);
  writeFileSync(file, 'after');
  const id = first.messages[0].id;
  runtime.replace([{ start_id: id, end_id: id, replacement_markdown: 'new' }]);
  const loop = new PenroLoop(o);
  assert.equal(loop.at({ commit: first.commit })[0].text, 'before');
  const child = loop.fork({
    ...o,
    session: 'two',
    directory: join(o.workspace, 'two'),
    point: { commit: first.commit },
  });
  assert.deepEqual(
    child.sources(id).map((m) => m.content),
    ['a', 'b'],
  );
  assert.equal(child.view()[0].text, 'before');
  assert.equal(loop.view()[0].text, 'new');
  assert.throws(() => runtime.prepare([{ start_id: 'missing', end_id: b.id, replacement_file: null }]));
});

test('fork retains safe ancestors but never publishes later facts or snapshots', (t) => {
  const o = session(t);
  const parent = new PenroLoop(o);
  const raw = ['first', 'boundary', 'private-future'].map((id) => ({ id, role: 'assistant', content: id }));
  const [first] = parent.sync(raw.slice(0, 1));
  const safe = parent.replace([{ start_id: first.id, text: 'safe' }]);
  const [, boundary, future] = parent.sync(raw);
  const later = parent.replace([{ start_id: boundary.id, text: 'second' }]);
  const tail = parent.replace([{ start_id: future.id, text: 'private-summary' }]);
  const summary = later.messages[1].id;
  for (const [index, point] of [
    { through: summary }, { commit: later.commit, through: summary }, { commit: safe.commit },
  ].entries()) {
    const options = { ...o, session: 'child' + index, directory: join(o.workspace, 'child' + index) };
    parent.fork({ ...options, point });
    const child = new PenroLoop(options);
    assert.deepEqual(child.view().map(n => n.id), parent.at(point).map(n => n.id));
    assert.ok(child.history().includes(safe.commit));
    for (const commit of [later.commit, tail.commit]) {
      assert.ok(!child.history().includes(commit));
      assert.throws(() => child.at({ commit }), /Unknown saved version/);
    }
    for (const id of [future.id, tail.messages.at(-1)!.id]) {
      assert.equal(child.historicalNode(id), undefined);
      assert.throws(() => child.sources(id), /Unknown message node/);
      assert.throws(() => child.at({ through: id }), /Unknown historical message/);
    }
    for (const commit of child.history()) {
      const nodes = child.at({ commit });
      assert.doesNotMatch(JSON.stringify([nodes, nodes.flatMap(n => child.sources(n.id))]), /private-/);
    }
    if (point.through) assert.equal(child.sources(summary)[0].content, 'boundary');
    for (const name of ['history.jsonl', 'history.txt'])
      assert.doesNotMatch(readFileSync(join(options.directory, name), 'utf8'), /private-/);
  }
});

test('a later rewritten correction cannot follow its anchor into a prefix fork', (t) => {
  const o = session(t);
  const parent = new PenroLoop({ ...o, preset: 'experimental' });
  const [old, anchor] = parent.sync(['old', 'anchor'].map(id => ({ id, role: 'user', content: id })));
  const summary = parent.replace([{ start_id: old.id, text: 'summary' }]).messages[0];
  const correction = parent.replace([{ start_id: summary.id, text: 'private-note', correction: true }]).messages.at(-1)!;
  const rewrite = parent.replace([{ start_id: correction.id, text: 'private-rewrite', override: true }]);
  const opts = { ...o, session: 'child', directory: join(o.workspace, 'child') };
  parent.fork({ ...opts, point: { commit: rewrite.commit, through: anchor.id } });
  const child = new PenroLoop(opts);
  assert.deepEqual(child.view().map(n => n.id), [summary.id, anchor.id]);
  assert.doesNotMatch(readFileSync(join(opts.directory, 'history.jsonl'), 'utf8'), /private-/);
});

test('raw content revisions preserve group identity and the first complete readable evidence', (t) => {
  const o = session(t);
  const options = { ...o, preset: 'latest' as const, tokenEstimator: (text: string) => text.length };
  const loop = new PenroLoop(options);
  const raw: Message[] = [
    { id: 'call', role: 'assistant', content: 'lookup evidence', calls: ['call_a'] },
    { id: 'result', role: 'toolResult', resultFor: 'call_a', content: 'Original evidence\n' + 'detail\n'.repeat(80) },
  ];
  const [original] = loop.sync(raw);
  const tokens = loop.find(['lookup evidence'])[0].tokens;
  const path = join(o.directory, 'history.txt');
  const evidence = readFileSync(path, 'utf8');
  const revised = [raw[0], { ...raw[1], content: 'Pruned evidence' }];
  const [current] = syncDowngrade(loop, revised, ['result']);
  assert.equal(current.id, original.id);
  assert.deepEqual(current.messages, revised);
  assert.deepEqual(loop.sources(original.id), raw);
  assert.equal(loop.sync(revised)[0].id, original.id);
  assert.ok(loop.find(['lookup evidence'])[0].tokens < tokens);
  assert.deepEqual(loop.find(['Original evidence']), []);
  assert.equal(readFileSync(path, 'utf8'), evidence);

  const reopened = new PenroLoop(options);
  assert.deepEqual(reopened.view()[0], current);
  assert.equal(reopened.sync(revised)[0].id, original.id);
  for (const through of [original.id, 'result']) {
    const child = reopened.fork({
      ...o, session: through, directory: join(o.workspace, through), point: { through },
    });
    assert.deepEqual(child.sources(child.view()[0].id), raw);
    assert.deepEqual(child.view()[0].messages, raw);
    for (const name of ['history.jsonl', 'history.txt']) {
      const history = readFileSync(join(child.archive, name), 'utf8');
      assert.match(history, /Original evidence/);
      assert.doesNotMatch(history, /Pruned evidence/);
    }
  }
  const summary = reopened.replace([{ start_id: original.id, text: 'Retained evidence' }]).messages[0];
  assert.deepEqual(reopened.sources(summary.id), raw);
  assert.deepEqual(reopened.historicalNode(original.id)?.messages, raw);
  assert.equal(reopened.status().compactionSavedTokens, 0);
  const child = reopened.fork({
    ...o, session: 'summary', directory: join(o.workspace, 'summary'), point: { through: summary.id },
  });
  assert.deepEqual(child.sources(summary.id), raw);
  assert.match(readFileSync(join(child.archive, 'history.txt'), 'utf8'), /Original evidence/);
  assert.doesNotMatch(readFileSync(join(child.archive, 'history.jsonl'), 'utf8'), /Pruned evidence/);
  const reference = /history\.txt:(\d+)-(\d+)/.exec(summary.text!)!;
  assert.ok(reference);
  assert.match(evidence.split('\n').slice(+reference[1] - 1, +reference[2]).join('\n'), /Original evidence/);
  assert.equal(readFileSync(path, 'utf8').match(new RegExp(`^@@ ${original.id} `, 'gm'))?.length, 1);
});

test('hidden raw evidence stays immutable through host revisions, reload and fork', (t) => {
  const o = session(t);
  const loop = new PenroLoop(o);
  const raw: Message[] = [
    { id: 'assistant', role: 'assistant', calls: ['call_a'], content: 'call' },
    { id: 'result', role: 'toolResult', resultFor: 'call_a', content: 'Unpruned original' },
  ];
  const [group] = loop.sync(raw);
  const result = loop.replace([{ start_id: group.id, text: 'Summary' }]);
  const summary = result.messages[0];
  const revised = [raw[0], { ...raw[1], content: 'Pruned' }];
  assert.deepEqual(syncDowngrade(loop, revised, ['result']).map(n => n.id), [summary.id]);
  assert.deepEqual(loop.sources(summary.id), raw);

  // Simulate a newer live fact recorded independently of the adopted summary.
  // Its content-addressed original must never override a hidden version ref.
  const runtime = new Runtime(o.session, o.directory, o.workspace);
  runtime.storage.append(runtime.storage.load(o.session), [{ ...group, messages: revised }]);
  const reopened = new PenroLoop(o);
  assert.deepEqual(syncDowngrade(reopened, revised, ['result']).map(n => n.id), [summary.id]);
  assert.deepEqual(reopened.sources(summary.id), raw);
  const fork = reopened.fork({ ...o, session: 'child', directory: join(o.workspace, 'child'), point: {} });
  assert.deepEqual(fork.sources(summary.id), raw);
  assert.match(readFileSync(join(fork.archive, 'history.txt'), 'utf8'), /Unpruned original/);
  assert.doesNotMatch(readFileSync(join(fork.archive, 'history.txt'), 'utf8'), /Pruned/);
});

test('a raw boundary restores the exact visible revisions and pinned hidden sources at that time', (t) => {
  const o = session(t);
  const loop = new PenroLoop(o);
  const raw = ['first', 'second'].map((id) => ({ id, role: 'assistant', content: id }));
  const [first] = loop.sync(raw);
  const revised = raw.map((m) => ({ ...m, content: m.id + '\nPruned ' + m.id }));
  syncDowngrade(loop, revised, raw.map((m) => m.id));
  const summary = loop.replace([{ start_id: first.id, text: 'First summary' }]).messages[0];
  const boundary = { id: 'boundary', role: 'user', content: 'Next' };
  syncDowngrade(loop, [...revised, boundary], ['first', 'second']);
  syncDowngrade(loop, [revised[0], { ...revised[1], content: 'Later prune' }, boundary], ['first', 'second']);
  const child = new PenroLoop(o).fork({
    ...o, session: 'child', directory: join(o.workspace, 'child'), point: { through: boundary.id },
  });
  assert.deepEqual(child.sources(summary.id), [raw[0]]);
  assert.deepEqual(child.view()[1].messages, [revised[1]]);
  for (const file of ['history.txt', 'history.jsonl'])
    assert.doesNotMatch(readFileSync(join(child.archive, file), 'utf8'), /Later prune|Pruned first/);
});

test('same-ID semantic edits isolate visible and summarized user, assistant and tool messages', (t) => {
  const o = session(t);
  const loop = new PenroLoop(o);
  const raw: Message[] = [
    { id: 'question', role: 'user', content: 'Original question' },
    { id: 'answer', role: 'assistant', content: 'Original answer' },
    { id: 'call', role: 'assistant', content: 'Lookup', calls: ['lookup'] },
    { id: 'result', role: 'toolResult', resultFor: 'lookup', content: 'Original result' },
    { id: 'latest', role: 'user', content: 'Continue' },
  ];
  const original = loop.sync(raw);
  const edit = (word: string) => raw.map((m) => ({ ...m, content: String(m.content).replace('Original', word) }));
  const revised = loop.sync(edit('Revised'));
  for (const [i, old] of original.slice(0, 3).entries()) {
    assert.notEqual(revised[i].id, old.id);
    assert.deepEqual(loop.sources(old.id), old.messages);
    assert.deepEqual(loop.historicalNode(old.id), old);
  }
  const child = loop.fork({
    ...o, session: 'child', directory: join(o.workspace, 'child'), point: { through: original[2].id },
  });
  assert.deepEqual(child.view(), original.slice(0, 3));
  assert.doesNotMatch(readFileSync(join(child.archive, 'history.jsonl'), 'utf8'), /Revised/);
  const saved = loop.replace([{ start_id: revised[0].id, text: 'Prior question' }]);
  assert.equal(loop.at({ through: 'result' }).at(-1)?.id, original[2].id);
  assert.equal(loop.at({ commit: saved.commit, through: 'result' }).at(-1)?.id, revised[2].id);
  const summary = loop.replace([{ start_id: revised[1].id, end_id: revised[2].id, text: 'Prior work' }]).messages[1];
  const corrected = loop.sync(edit('Corrected'));
  assert.deepEqual(corrected.flatMap((node) => node.messages ?? []), edit('Corrected'));
  assert.deepEqual(loop.sources(summary.id), edit('Revised').slice(1, 4));
  assert.deepEqual(loop.sync(edit('Corrected')), corrected);
  assert.match(readFileSync(join(o.directory, 'history.txt'), 'utf8'), /Corrected result/);
});

test('explicit summary coverage and deletions only hide the matching raw revision', (t) => {
  const loop = new PenroLoop(session(t));
  const raw = ['summarized', 'deleted'].map((id) => ({ id, role: 'assistant', content: id }));
  const [a, b] = loop.sync(raw);
  const [summary] = loop.replace([{ start_id: a.id, text: 'Saved' }, { start_id: b.id, text: null }]).messages;
  const host = { id: 'host', role: 'user', content: 'Saved', replacement: summary.id };
  assert.deepEqual(loop.sync([...raw, host]).map((node) => node.id), [summary.id]);
  const edits = raw.map((m) => ({ ...m, content: 'Corrected ' + m.id }));
  const nodes = loop.sync([...edits, host]);
  assert.deepEqual(nodes.flatMap((node) => node.messages ?? []), edits);
  assert.deepEqual(loop.sources(summary.id), [raw[0]]);
});

test('a downgrade cannot mask a changed sibling or assistant body', (t) => {
  const loop = new PenroLoop(session(t));
  const call = { id: 'call', role: 'assistant', content: 'Lookup', calls: ['lookup'], bodyContent: 'Body' };
  const result = { id: 'result', role: 'toolResult', resultFor: 'lookup', content: 'Original' };
  const [first] = loop.sync([call, result]);
  const pruned = { ...result, content: 'Pruned' };
  const [second] = syncDowngrade(loop, [{ ...call, content: 'Regenerated' }, pruned], ['result']);
  assert.notEqual(second.id, first.id);
  const [third] = syncDowngrade(loop, [{ ...call, bodyContent: 'Changed' }, pruned], ['call', 'result']);
  assert.notEqual(third.id, first.id);
  assert.notEqual(third.id, second.id);
});

for (const preset of ['paper-v1', 'latest'] as const) {
  test(preset + ' observes an archive read once after a same-ID call rewrite', (t) => {
    const loop = new PenroLoop({ ...session(t), preset });
    const call = { id: 'call', role: 'assistant', content: '', calls: ['lookup'],
      callContents: { lookup: 'read {"path":"notes.txt"}' } };
    const result = { id: 'result', role: 'toolResult', resultFor: 'lookup', content: 'Output' };
    const [original] = loop.sync([call, result]);
    loop.buildTransientNotice();
    assert.equal(loop.status().archive_miss_count, 0);
    const read = { ...call, callContents: { lookup: 'read {"path":".penro/history.txt"}' } };
    const [updated] = loop.sync([read, result]);
    assert.notEqual(updated.id, original.id);
    loop.buildTransientNotice();
    assert.equal(loop.status().archive_miss_count, 1);
    syncDowngrade(loop, [read, { ...result, content: 'Pruned' }], ['result']);
    loop.buildTransientNotice();
    assert.equal(loop.status().archive_miss_count, 1);
    const [changed] = syncDowngrade(loop, [
      { ...read, callContents: { lookup: 'read {"path":"other.txt"}' } },
      result,
    ], ['call']);
    assert.notEqual(changed.id, updated.id);
    loop.buildTransientNotice();
    assert.equal(loop.status().archive_miss_count, 1);
  });
}

test('repeated prunes follow the live corrected result even when an older prune is identical', (t) => {
  const options = session(t);
  const loop = new PenroLoop(options);
  const call = { id: 'call', role: 'assistant', calls: ['read'], content: 'Read file' };
  const result = { id: 'result', role: 'toolResult', resultFor: 'read', content: 'Original A' };
  const pruned = [call, { ...result, content: '[pruned]' }];
  const [a] = loop.sync([call, result]);
  assert.equal(syncDowngrade(loop, pruned, ['result'])[0].id, a.id);
  const corrected = [call, { ...result, content: 'Corrected B' }];
  const [b] = loop.sync(corrected);
  assert.notEqual(b.id, a.id);
  assert.equal(syncDowngrade(loop, pruned, ['result'])[0].id, b.id);
  assert.deepEqual(loop.view()[0].messages, pruned);
  assert.deepEqual(loop.sources(a.id), [call, result]);
  assert.deepEqual(loop.sources(b.id), corrected);
  const reopened = new PenroLoop(options);
  const log = join(options.directory, 'history.jsonl');
  const before = readFileSync(log, 'utf8');
  assert.equal(syncDowngrade(reopened, pruned, ['result'])[0].id, b.id);
  assert.equal(readFileSync(log, 'utf8'), before);
});

test('reordering message and nested argument keys preserves summarized and deleted revisions', (t) => {
  const loop = new PenroLoop(session(t));
  const raw: Message[] = [
    { id: 'a', role: 'assistant', calls: ['read'], content: [
      { type: 'tool_call', name: 'read', arguments: { path: 'file', range: { start: 1, end: 2 } } },
    ] },
    { id: 'b', role: 'toolResult', content: 'Evidence', resultFor: 'read' },
    { id: 'c', role: 'assistant', content: [{ type: 'text', text: 'Remove' }] },
  ];
  const [pair, other] = loop.sync(raw);
  const [summary] = loop.replace([{ start_id: pair.id, text: 'Read file' }, { start_id: other.id, text: null }]).messages;
  const reordered: Message[] = [
    { role: 'assistant', content: [
      { arguments: { range: { end: 2, start: 1 }, path: 'file' }, name: 'read', type: 'tool_call' },
    ], calls: ['read'], id: 'a', bodyContent: undefined },
    { role: 'toolResult', resultFor: 'read', content: 'Evidence', id: 'b' },
    { role: 'assistant', content: [{ text: 'Remove', type: 'text' }], id: 'c' },
  ];
  assert.deepEqual(loop.sync(reordered).map((node) => node.id), [summary.id]);
  assert.deepEqual(loop.sources(summary.id), raw.slice(0, 2));
});

test('a leftover call cannot absorb an explicit summary or the following user', (t) => {
  const loop = new PenroLoop(session(t));
  const call = { id: 'call', role: 'assistant', calls: ['lookup'], content: 'Lookup' };
  const result = { id: 'result', role: 'toolResult', resultFor: 'lookup', content: 'Original' };
  const user = { id: 'next', role: 'user', content: 'Continue' };
  const [pair, latest] = loop.sync([call, result, user]);
  const [summary] = loop.replace([{ start_id: pair.id, text: 'Found' }]).messages;
  const host = { id: 'host', role: 'user', content: 'Found', replacement: summary.id };
  assert.deepEqual(loop.sync([call, host, user]).map((n) => n.id), [summary.id, latest.id]);
  const edited = { ...call, content: 'New lookup' };
  const nodes = loop.sync([edited, host, user]);
  assert.deepEqual(nodes[0].messages, [edited]);
  assert.equal(nodes[0].complete, false);
  assert.deepEqual(nodes.slice(1).map((n) => n.id), [summary.id, latest.id]);
  assert.deepEqual(loop.sources(summary.id), [call, result]);
});

test('a fork recovers earlier summaries across a missing ancestor without replaying later edits', (t) => {
  const options = session(t);
  const parent = new PenroLoop(options);
  const first = { id: 'first', role: 'assistant', content: 'Initial evidence' };
  const removed = { id: 'removed', role: 'assistant', content: 'Unretained fact' };
  const [a, unretained] = parent.sync([first, removed]);
  const early = parent.replace([{ start_id: a.id, text: 'Earlier summary' }]);
  const boundary = { id: 'boundary', role: 'assistant', content: 'After summary' };
  const last = { id: 'last', role: 'assistant', content: 'Later work' };
  const [summary, after, tail] = parent.sync([first, boundary, last]);
  parent.replace([{ start_id: after.id, end_id: tail.id, text: 'Later summary' }]);
  const child = parent.fork({
    ...options, session: 'fork', directory: join(options.workspace, 'fork'), point: {},
  });
  assert.ok(!child.history().includes(early.commit));
  assert.equal(child.historicalNode(unretained.id), undefined);
  const prefix = child.at({ through: boundary.id });
  assert.deepEqual(prefix.map((node) => node.id), [summary.id, after.id]);
  assert.equal(prefix[0].text, summary.text);
  assert.equal(prefix[0].commit, undefined);
  assert.deepEqual(child.sources(summary.id), [first]);
  assert.match(child.view().at(-1)!.text!, /Later summary/);
});

test('a fork can read through an explicit host summary without its parent snapshot', (t) => {
  const options = session(t);
  const parent = new PenroLoop(options);
  const [first] = parent.sync(['first', 'removed'].map((id) => ({ id, role: 'assistant', content: id })));
  const saved = parent.replace([{ start_id: first.id, text: 'Saved' }]);
  const summary = saved.messages[0];
  const boundary = { id: 'after', role: 'user', content: 'After summary' };
  parent.sync([{ id: 'host', role: 'user', content: 'Saved', replacement: summary.id }, boundary]);
  const child = parent.fork({
    ...options, session: 'fork', directory: join(options.workspace, 'fork'), point: {},
  });
  assert.ok(!child.history().includes(saved.commit));
  const prefix = child.at({ through: boundary.id });
  assert.equal(prefix[0].text, summary.text);
  assert.deepEqual(prefix[1].messages, [boundary]);
});

test('a fork of a live pruned group keeps its first complete evidence after reload', (t) => {
  const options = session(t);
  const parent = new PenroLoop(options);
  const call = { id: 'call', role: 'assistant', calls: ['read'], content: 'Read' };
  const result = { id: 'result', role: 'toolResult', resultFor: 'read', content: 'Complete evidence' };
  const [pair] = parent.sync([call, result]);
  const pruned = [call, { ...result, content: '[pruned]' }];
  syncDowngrade(parent, pruned, ['result']);
  const fork = { ...options, session: 'fork', directory: join(options.workspace, 'fork') };
  parent.fork({ ...fork, point: {} });
  const child = new PenroLoop(fork);
  assert.deepEqual(child.view()[0].messages, pruned);
  assert.deepEqual(child.recover(pair.id), [call, result]);
  assert.deepEqual(child.sources(pair.id), [call, result]);
  const history = readFileSync(join(fork.directory, 'history.txt'), 'utf8');
  assert.match(history, /Complete evidence/);
  assert.doesNotMatch(history, /\[pruned\]/);
});

test('sync, legacy source lookup and reconciliation avoid full snapshot reads', (t) => {
  const o = session(t);
  const runtime = new Runtime(o.session, o.directory, o.workspace);
  const raw = [
    { id: 'first', role: 'assistant', content: 'First' },
    { id: 'second', role: 'assistant', content: 'Second' },
    { id: 'call', role: 'assistant', content: 'Replace', calls: ['pc'] },
  ];
  const [first, second, call] = runtime.sync(raw);
  const prior = runtime.replace([{ start_id: first.id, end_id: first.id, replacement_markdown: 'Earlier' }]);
  const staged = runtime.replace([
    { start_id: second.id, end_id: second.id, replacement_file: null },
    { start_id: call.id, end_id: '@end', replacement_file: null },
  ], undefined, 'pc');
  const storage = runtime.storage;
  storage.readVersion = () => assert.fail('Unexpected full snapshot read');
  storage.load = () => assert.fail('Unexpected archive reload');
  runtime.sync(raw);
  assert.deepEqual(runtime.pendingEditSources('pc'), [
    { ids: ['second'], fingerprints: [messageSemanticFingerprint(raw[1])] },
    { ids: ['call'], fingerprints: [messageSemanticFingerprint(raw[2])] },
  ]);
  const subset = storage.versionNodes(staged.commit, [prior.messages[0].id]);
  assert.deepEqual(Object.keys(subset).sort(), [first.id, prior.messages[0].id].sort());
  runtime.alignPublished('pc', undefined, new Set());
  const ids = [prior.messages[0].id, second.id, call.id];
  assert.deepEqual(runtime.view().map((node) => node.id), ids);
  assert.deepEqual(JSON.parse(readFileSync(join(o.directory, 'active.json'), 'utf8')).active_ids, ids);
  assert.equal(runtime.receipts.pc, undefined);
});

test('host publication internals stay outside public entry points', () => {
  for (const entry of [spiModule, indexModule]) {
    assert.equal('hostInternals' in entry, false);
    assert.equal('runtimeInternals' in entry, false);
    assert.equal('PendingPolicyCommit' in entry, false);
    assert.equal('StageReplaceOptions' in entry, false);
    assert.equal('canonicalJson' in entry, false);
    assert.equal('messageSemanticFingerprint' in entry, false);
    assert.equal('stripThinkingKeyWithoutId' in entry, false);
    assert.equal('replayEdits' in entry, false);
  }
});

test('B4 fork at a version with an incomplete call excludes its future result', (t) => {
  const options = session(t);
  const parent = new PenroLoop(options);
  const first = { id: 'first', role: 'assistant', content: 'Earlier work' };
  const call = { id: 'call', role: 'assistant', content: 'Read', calls: ['read'] };
  const [earlier, pending] = parent.sync([first, call]);
  const { commit } = parent.replace([{ start_id: earlier.id, text: 'Earlier summary' }]);
  const result = { id: 'result', role: 'toolResult', resultFor: 'read', content: 'PRIVATE_FUTURE_RESULT' };
  parent.sync([first, call, result]);
  assert.deepEqual(parent.recover(pending.id), [call, result]);
  const fork = { ...options, session: 'child', directory: join(options.workspace, 'child') };
  const child = parent.fork({ ...fork, point: { commit } });
  assert.equal(child.view().at(-1)?.complete, false);
  assert.deepEqual(child.recover(pending.id), [call]);
  assert.deepEqual(new PenroLoop(fork).recover(pending.id), [call]);
  for (const file of ['history.jsonl', 'history.txt'])
    assert.doesNotMatch(readFileSync(join(fork.directory, file), 'utf8'), /PRIVATE_FUTURE_RESULT/);
});

test('B5 raw boundary unwinds a future explicit summary in a fork seed', (t) => {
  const options = session(t);
  const parent = new PenroLoop(options);
  const [first] = parent.sync(['A', 'omitted'].map((id) => ({ id, role: 'assistant', content: id })));
  const [s1] = parent.replace([{ start_id: first.id, text: 'S1' }]).messages;
  const boundary = { id: 'B', role: 'user', content: 'Earlier request' };
  const explicit = (replacement: string) => ({ id: 'host', role: 'user', content: replacement, replacement });
  const [, b] = parent.sync([explicit(s1.id), boundary, { id: 'later', role: 'assistant', content: 'Later' }]);
  const [s2] = parent.replace([{ start_id: s1.id, text: 'FUTURE_CORRECTION' }]).messages;
  parent.sync([explicit(s2.id), boundary]);
  const child = parent.fork({ ...options, session: 'child', directory: join(options.workspace, 'child'), point: {} });
  assert.deepEqual(child.view().map((n) => n.id), ['x000006', 'r000004']);
  const past = child.at({ through: b.id });
  assert.deepEqual(past.map((n) => n.id), [s1.id, b.id]);
  assert.equal(past[0].text, s1.text);
  assert.doesNotMatch(JSON.stringify(past), /FUTURE_CORRECTION/);
  const prefix = child.fork({
    ...options, session: 'past', directory: join(options.workspace, 'past'), point: { through: b.id },
  });
  assert.deepEqual(prefix.recover(s1.id), parent.recover(s1.id));
  assert.doesNotMatch(readFileSync(join(prefix.archive, 'history.jsonl'), 'utf8'), /FUTURE_CORRECTION/);
});

test('M2 covered call stays paired with a corrected result through a later prune', (t) => {
  const loop = new PenroLoop(session(t));
  const call = { id: 'call', role: 'assistant', content: 'Read', calls: ['read'] };
  const result = { id: 'result', role: 'toolResult', resultFor: 'read', content: 'Before' };
  const user = { id: 'user', role: 'user', content: 'Continue' };
  const [pair] = loop.sync([call, result, user]);
  const [summary] = loop.replace([{ start_id: pair.id, text: 'Saved' }]).messages;
  const explicit = { id: 'host', role: 'user', content: 'Saved', replacement: summary.id };
  const corrected = { ...result, content: 'Corrected' };
  const [live, saved] = loop.sync([call, corrected, explicit, user]);
  assert.equal(live.complete, true);
  assert.notEqual(live.id, pair.id);
  assert.deepEqual(live.messages, [call, corrected]);
  assert.equal(saved.id, summary.id);
  const pruned = { ...result, content: '[pruned]' };
  const [current] = syncDowngrade(loop, [call, pruned, explicit, user], ['result']);
  assert.equal(current.id, live.id);
  assert.deepEqual(current.messages, [call, pruned]);
  assert.deepEqual(loop.sources(live.id), [call, corrected]);
  assert.deepEqual(loop.sources(summary.id), [call, result]);
});

test('M3 serialized SPI arguments and body keys preserve hidden revisions', (t) => {
  const loop = new PenroLoop(session(t));
  function pair(id: string, reorder: boolean): Message[] {
    const args = reorder ? '{ "b":2, "a":1 }' : '{"a":1,"b":2}';
    return [
      { id, role: 'assistant', content: 'Read', calls: [id], callContents: { [id]: 'read ' + args },
        bodyContent: reorder ? '[{"text":"Read","type":"text"}]' : '[{"type":"text","text":"Read"}]' },
      { id: id + '-result', role: 'toolResult', resultFor: id, content: 'Output' },
    ];
  }
  const [a, b] = loop.sync([...pair('a', false), ...pair('b', false)]);
  const [saved] = loop.replace([{ start_id: a.id, text: 'Saved' }, { start_id: b.id, text: null }]).messages;
  assert.deepEqual(loop.sync([...pair('a', true), ...pair('b', true)]).map((n) => n.id), [saved.id]);
  const changed = pair('a', true);
  changed[0].callContents = { a: 'read {"a":3,"b":2}' };
  assert.deepEqual(loop.sync(changed)[0].messages, changed);
});

test('M7 disjoint core deletions scale linearly at 50, 100 and 200 edits', (t) => {
  const samples: number[] = [];
  for (const count of [50, 100, 200]) {
    const loop = new PenroLoop({ ...session(t), tokenEstimator: (text) => text.length });
    const nodes = loop.sync(Array.from({ length: 2 * count }, (_, i) => ({
      id: String(i), role: 'assistant', content: 'Evidence ' + i,
    })));
    const changes = nodes.filter((_, i) => i % 2 === 0).map((n) => ({ start_id: n.id, text: null }));
    const indexOf = Array.prototype.indexOf;
    const has = Set.prototype.has;
    let work = 0;
    // Count range search distances and source membership probes, not elapsed time.
    try {
      Array.prototype.indexOf = function (this: unknown[], value: unknown, start?: number) {
        const pos = indexOf.call(this, value, start);
        if (typeof value === 'string' && /^r\d+$/.test(value)) work += pos < 0 ? this.length : pos + 1;
        return pos;
      };
      Set.prototype.has = function (this: Set<unknown>, value: unknown) {
        if (typeof value === 'string' && /^r\d+$/.test(value)) work++;
        return has.call(this, value);
      };
      const result = loop.replace(changes);
      assert.equal(result.messages.length, count);
      assert.equal(loop.view().length, count);
    } finally {
      Array.prototype.indexOf = indexOf;
      Set.prototype.has = has;
    }
    assert.ok(work >= count);
    samples.push(work);
  }
  assert.equal(samples[2] - samples[1], 2 * (samples[1] - samples[0]));
});

test('M7 batched replay agrees with sequential folds, overlaps and insertions', () => {
  const base = ['a', 'b', 'c', 'd', 'e'];
  const edits: Edit[] = [
    { order: 1, sources: ['a', 'c'], replacement: 'x1' },
    { order: 2, sources: ['b'], replacement: 'x2' },
    { order: 3, sources: ['c', 'd'], replacement: 'x3' },
    { order: 4, sources: ['x1', 'x2'], replacement: 'x4' },
    { order: 5, sources: ['x4'], replacement: 'x5', insertAfter: true },
    { order: 6, sources: ['x5', 'e'], replacement: null },
  ];
  for (let i = 1; i <= edits.length; i++) {
    const prefix = edits.slice(0, i);
    assert.deepEqual(currentIds({ session: 'test', nextId: 7, base, nodes: {}, edits: prefix }),
      prefix.reduce(applyEdit, base));
  }
});

test('B2 hosted correction remains inactive until explicit adoption', (t) => {
  const options = { ...session(t), preset: 'experimental' as const };
  const loop = new PenroLoop(options);
  const source = { id: 'work', role: 'assistant', content: 'Old evidence' };
  const [raw] = loop.sync([source]);
  const [summary] = loop.replace([{ start_id: raw.id, text: 'Summary' }]).messages;
  const call = { id: 'call', role: 'assistant', calls: ['fix'], content: 'Correction' };
  const before = loop.sync([source, call]);
  const internal = hostInternals.get(loop)!;
  const { result, policyCommit } = internal.prepareReplace([
    { start_id: summary.id, text: 'Updated evidence', correction: true },
  ], 'fix');
  assert.equal(policyCommit, undefined);
  assert.ok(result.receipt);
  assert.equal(loop.receipts.fix, undefined);
  assert.deepEqual(loop.view(), before);
  assert.deepEqual(new PenroLoop(options).view(), before);
  internal.adoptPrepared(result.commit);
  assert.equal(loop.receipts.fix, result.receipt);
  assert.match(loop.view().at(-1)!.text!, /Updated evidence/);
  assert.equal(loop.view()[0].text, summary.text);
});

test('S1 nativeCompacted over shadowed summary scales linearly at 50, 100 and 200 nodes', (t) => {
  const samples: number[] = [];
  for (const count of [50, 100, 200]) {
    const loop = new PenroLoop({ ...session(t), tokenEstimator: (text) => text.length });
    const raw = Array.from({ length: count }, (_, i) => ({
      id: `m${i}`, role: 'assistant', content: `Evidence ${i}`,
    }));
    const nodes = loop.sync(raw);
    const [summary] = loop.replace([{ start_id: nodes[0].id, end_id: nodes.at(-1)!.id, text: 'Local summary' }]).messages;
    const prefixIds = [summary.id, ...raw.map((m) => m.id)];
    const values = Object.values;
    let scanned = 0;
    try {
      Object.values = function (obj: object) {
        const list = values(obj);
        scanned += list.length;
        return list;
      } as typeof Object.values;
      loop.nativeCompacted({ key: 'ckpt-1', summary: 'Native checkpoint', prefixIds });
    } finally {
      Object.values = values;
    }
    assert.ok(loop.replacementFor('ckpt-1'));
    assert.equal(loop.view().length, 1);
    samples.push(scanned);
  }
  assert.equal(samples[2] - samples[1], 2 * (samples[1] - samples[0]));
});

test('B5 multi-hop fork isolates post-B downgrade and rejects post-B semantic edit', (t) => {
  const o1 = session(t);
  const p1 = new PenroLoop(o1);
  const aCall: Message = { id: 'a-call', role: 'assistant', content: 'Read', calls: ['c1'] };
  const aRes: Message = { id: 'a-res', role: 'toolResult', resultFor: 'c1', content: 'ORIGINAL_PRE_B' };
  const bMsg: Message = { id: 'b-msg', role: 'user', content: 'Boundary B' };
  const [aNode, bNode] = p1.sync([aCall, aRes, bMsg]);
  syncDowngrade(p1, [aCall, { ...aRes, content: 'DOWNGRADED_POST_B' }, bMsg], ['a-res']);
  const c1 = p1.fork({ ...o1, session: 'child-1', directory: join(o1.workspace, 'child-1'), point: {} });
  assert.match(JSON.stringify(c1.view()[0].messages), /DOWNGRADED_POST_B/);
  assert.deepEqual(c1.at({ through: bNode.id })[0].messages, [aCall, aRes]);
  const g1 = c1.fork({ ...o1, session: 'grand-1', directory: join(o1.workspace, 'grand-1'), point: { through: bNode.id } });
  assert.deepEqual(g1.view()[0].messages, [aCall, aRes]);
  assert.deepEqual(g1.sources(aNode.id), [aCall, aRes]);
  assert.doesNotMatch(readFileSync(join(g1.archive, 'history.jsonl'), 'utf8'), /DOWNGRADED_POST_B/);

  const o2 = session(t);
  const p2 = new PenroLoop(o2);
  const aOrig: Message = { id: 'a-msg', role: 'assistant', content: 'A_BEFORE_B' };
  const [, b2] = p2.sync([aOrig, bMsg]);
  p2.sync([{ ...aOrig, content: 'A_EDITED_AFTER_B' }, bMsg]);
  const c2 = p2.fork({ ...o2, session: 'child-2', directory: join(o2.workspace, 'child-2'), point: {} });
  assert.throws(() => c2.at({ through: b2.id }), /Cannot isolate the selected historical prefix/);
  assert.throws(
    () => c2.fork({ ...o2, session: 'grand-2', directory: join(o2.workspace, 'grand-2'), point: { through: b2.id } }),
    /Cannot isolate the selected historical prefix/,
  );
});

test('C2 thinking redaction before and after compaction and alongside tool pruning avoids duplication', (t) => {
  const loop = new PenroLoop(session(t));
  const withThinking: Message = {
    id: 'a1',
    role: 'assistant',
    content: [{ type: 'thinking', text: 'private plan' }, { type: 'text', text: 'Answer' }],
  };
  const [n1] = loop.sync([withThinking]);
  const redactedMsg: Message = { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Answer' }] };
  const [n2] = loop.sync([redactedMsg]);
  assert.equal(n2.id, n1.id);
  assert.deepEqual(n2.messages, [redactedMsg]);
  assert.deepEqual(loop.view()[0].messages, [redactedMsg]);
  assert.deepEqual(loop.sources(n1.id), [withThinking]);
  const [n3] = loop.sync([{ id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Changed' }] }]);
  assert.notEqual(n3.id, n1.id);

  const callWithThinking: Message = {
    id: 'a2',
    role: 'assistant',
    content: [{ type: 'thinking', text: 'check' }, { type: 'tool_call', name: 'read', arguments: { path: 'a.ts' } }],
    calls: ['c1'],
    callContents: { c1: 'read {"path":"a.ts"}' },
  };
  const fullResult: Message = { id: 't1', role: 'toolResult', resultFor: 'c1', content: 'Full tool output' };
  const [, pair] = loop.sync([n3.messages![0], callWithThinking, fullResult]);
  const callNoThinking: Message = {
    id: 'a2',
    role: 'assistant',
    content: [{ type: 'tool_call', name: 'read', arguments: { path: 'a.ts' } }],
    calls: ['c1'],
    callContents: { c1: 'read {"path":"a.ts"}' },
  };
  const prunedResult: Message = {
    id: 't1',
    role: 'toolResult',
    resultFor: 'c1',
    content: '[pruned]',
  };
  const [, updatedPair] = syncDowngrade(loop, [n3.messages![0], callNoThinking, prunedResult], ['t1']);
  assert.equal(updatedPair.id, pair.id);
  assert.deepEqual(loop.sources(pair.id), [callWithThinking, fullResult]);

  const [, summary] = loop.replace([{ start_id: pair.id, text: 'Condensed read' }]).messages;
  const afterCompact = syncDowngrade(loop, [
    n3.messages![0],
    callNoThinking,
    prunedResult,
    { id: 'sum-host', role: 'user', content: 'Condensed read', replacement: summary.id },
  ], ['t1']);
  assert.deepEqual(afterCompact.map((n) => n.id), [n3.id, summary.id]);
});

test('C3 engine preserves upstream compactionOutputTokens 0 fallback and deferred confirm keeps newer output', (t) => {
  for (const preset of ['paper-v1', 'latest'] as const) {
    const engine = new UnifiedExpectedValueEngine({
      preset,
      window: 100000,
      unified: { priceRates: resolvePriceRates(undefined) },
    });
    engine.input(50000, 1, 0, 3000);
    engine.compacted({
      kind: 'append',
      pool: 'done',
      newSummaryTokens: [200],
      removedNodeCount: 4,
      removedSummaryCount: 0,
      removedTokens: 10000,
      compactionOutputTokens: 0,
    });
    const expected = POLICY_PRIORS.EWMA_RATIO_ALPHA * 3000 +
      (1 - POLICY_PRIORS.EWMA_RATIO_ALPHA) * POLICY_PRIORS.INIT_COMPACT_OUT;
    assert.equal(engine.onlineStats().ewma_compact_out, expected);
    assert.equal(expected, 1600);
  }

  const loop = new PenroLoop(session(t));
  const [m1, m2] = loop.sync([
    { id: 'm1', role: 'assistant', content: 'First evidence' },
    { id: 'm2', role: 'assistant', content: 'Second evidence' },
    { id: 'c', role: 'assistant', content: 'Replace', calls: ['pc'] },
  ]);
  loop.recordUsage({ input: 5000, output: 600 });
  const internal = hostInternals.get(loop)!;
  const staged = internal.prepareReplace([{ start_id: m1.id, text: 'Summary 1' }], 'pc');
  internal.adoptPrepared(staged.result.commit);
  loop.recordUsage({ input: 9000, output: 4000 });
  internal.confirmReplace(staged.policyCommit);
  const priorAfterFirst = loop.status().ewma_compact_out;
  loop.replace([{ start_id: m2.id, text: 'Summary 2' }]);
  assert.ok(loop.status().ewma_compact_out > priorAfterFirst + 500);
});

test('C4 rollback over pruned result matches reopen and versionMeta returns an immutable clone', (t) => {
  const o = session(t);
  const runtime = new Runtime(o.session, o.directory, o.workspace);
  const call: Message = { id: 'call', role: 'assistant', content: 'Read', calls: ['c1'] };
  const result: Message = { id: 'res', role: 'toolResult', resultFor: 'c1', content: 'Full evidence' };
  const replaceCall: Message = { id: 'pc-msg', role: 'assistant', content: 'Replace', calls: ['pc'] };
  const [pair] = runtime.sync([call, result]);
  const pruned: Message = { ...result, content: '[pruned]' };
  syncRuntimeDowngrade(runtime, [call, pruned, replaceCall], ['res']);
  const staged = runtime.replace([
    { start_id: pair.id, end_id: pair.id, replacement_markdown: 'Summary' },
    { start_id: 'r000002', end_id: '@end', replacement_file: null },
  ], undefined, 'pc');
  const meta = runtime.storage.versionMeta(staged.commit)!;
  meta.base.push('corrupted');
  meta.edits.push({ sources: ['x'], replacement: null, order: 999 });
  assert.ok(!runtime.storage.versionMeta(staged.commit)!.base.includes('corrupted'));
  assert.equal(runtime.storage.versionMeta(staged.commit)!.edits.some((e) => e.order === 999), false);

  runtime.alignPublished('pc', staged.commit, new Set());
  const reopened = new Runtime(o.session, o.directory, o.workspace);
  assert.deepEqual(runtime.view(), reopened.view());
  assert.deepEqual(runtime.view()[0].messages, [call, pruned]);
  assert.deepEqual(runtime.sources(pair.id), [call, result]);
});

test('R4-B4 nativeCompacted on same-ID edited bootstrap prompt preserves intervening live request', (t) => {
  const loop = new PenroLoop(session(t));
  const u1Orig: Message = { id: 'u1', role: 'user', content: 'Bootstrap original' };
  const u2Live: Message = { id: 'u2', role: 'user', content: 'Latest human request' };
  const [n1] = loop.sync([u1Orig, u2Live]);
  const [summary] = loop.replace([{ start_id: n1.id, text: 'Summary of u1' }]).messages;
  const u1Edited: Message = { id: 'u1', role: 'user', content: 'Bootstrap edited' };
  const hostSummary: Message = { id: 'sum-msg', role: 'user', content: summary.text!, replacement: summary.id };
  const before = loop.sync([u1Edited, u2Live, hostSummary]);
  assert.equal(before.length, 3);
  loop.nativeCompacted({ key: 'ckpt-u1', summary: 'Native u1 only', prefixIds: ['u1'] });
  const ckptId = loop.replacementFor('ckpt-u1')!;
  assert.ok(ckptId);
  const after = loop.sync([
    { id: 'ckpt-msg', role: 'user', content: 'Native u1 only', replacement: ckptId },
    u2Live,
    hostSummary,
  ]);
  assert.equal(after.filter((n) => n.id === ckptId).length, 1);
  assert.ok(after.some((n) => n.messages?.some((m) => m.id === 'u2' && m.content === 'Latest human request')));
  assert.ok(after.some((n) => n.id === summary.id));
  // Non-contiguous selections spanning an unselected live request must fail closed.
  assert.throws(
    () => loop.nativeCompacted({ key: 'ckpt-gap', summary: 'Bad gap', prefixIds: [ckptId, summary.id] }),
    /not contiguous/,
  );
});

test('R4-M1 multi-hop fork at B reconstructs exact revision A in original -> A -> B -> C', (t) => {
  const o = session(t);
  const parent = new PenroLoop(o);
  const call: Message = { id: 'c-msg', role: 'assistant', content: 'Read', calls: ['c1'] };
  const orig: Message = { id: 'r-msg', role: 'toolResult', resultFor: 'c1', content: 'ORIGINAL_REV' };
  const revA: Message = { id: 'r-msg', role: 'toolResult', resultFor: 'c1', content: 'REV_A_BEFORE_B' };
  const revC: Message = { id: 'r-msg', role: 'toolResult', resultFor: 'c1', content: 'REV_C_AFTER_B' };
  const bMsg: Message = { id: 'b-msg', role: 'user', content: 'Boundary B' };
  const cMsg: Message = { id: 'd-msg', role: 'user', content: 'Later C' };
  const [aNode] = parent.sync([call, orig]);
  syncDowngrade(parent, [call, revA], ['r-msg']);
  const [, bNode] = parent.sync([call, revA, bMsg]);
  syncDowngrade(parent, [call, revC, bMsg, cMsg], ['r-msg']);

  const child = parent.fork({ ...o, session: 'child-m1', directory: join(o.workspace, 'child-m1'), point: {} });
  assert.equal(child.view()[0].messages?.[1].content, 'REV_C_AFTER_B');
  const childAtB = child.at({ through: bNode.id });
  assert.equal(childAtB[0].messages?.[1].content, 'REV_A_BEFORE_B');
  assert.equal(childAtB[1].messages?.[0].content, 'Boundary B');

  const grand = child.fork({ ...o, session: 'grand-m1', directory: join(o.workspace, 'grand-m1'), point: { through: bNode.id } });
  assert.equal(grand.view()[0].messages?.[1].content, 'REV_A_BEFORE_B');
  assert.equal(grand.at({ through: bNode.id })[0].messages?.[1].content, 'REV_A_BEFORE_B');
  assert.equal(grand.sources(aNode.id)[1].content, 'ORIGINAL_REV');
  assert.doesNotMatch(readFileSync(join(grand.archive, 'history.jsonl'), 'utf8'), /REV_C_AFTER_B/);
});

test('R4-M6 dependent fold replay and nested-fold checkpoint expansion scale linearly', (t) => {
  const replaySamples: number[] = [];
  for (const count of [50, 100, 200]) {
    const base = Array.from({ length: count + 1 }, (_, i) => `r${i}`);
    const edits: Edit[] = [];
    let prev = 'r0';
    for (let i = 1; i <= count; i++) {
      const next = `x${i}`;
      edits.push({ order: i, sources: [prev, `r${i}`], replacement: next });
      prev = next;
    }
    const mapGet = Map.prototype.get;
    let ops = 0;
    try {
      Map.prototype.get = function (this: Map<unknown, unknown>, key: unknown) {
        ops++;
        return mapGet.call(this, key);
      };
      const out = currentIds({ session: 'fold', nextId: count + 2, base, nodes: {}, edits });
      assert.deepEqual(out, [prev]);
    } finally {
      Map.prototype.get = mapGet;
    }
    assert.deepEqual(edits.reduce(applyEdit, base), [prev]);
    replaySamples.push(ops);
  }
  assert.equal(replaySamples[2] - replaySamples[1], 2 * (replaySamples[1] - replaySamples[0]));

  const nestedSamples: number[] = [];
  for (const count of [50, 100, 200]) {
    const loop = new PenroLoop({ ...session(t), tokenEstimator: (text) => text.length });
    const raw = Array.from({ length: count + 1 }, (_, i) => ({
      id: `m${i}`, role: 'assistant', content: `Fact ${i}`,
    }));
    const nodes = loop.sync(raw);
    let top = loop.replace([{ start_id: nodes[0].id, end_id: nodes[1].id, text: 'Fold 1' }]).messages[0];
    for (let i = 2; i <= count; i++) {
      top = loop.replace([{ start_id: top.id, end_id: nodes[i].id, text: `Fold ${i}` }]).messages[0];
    }
    const push = Array.prototype.push;
    let work = 0;
    try {
      Array.prototype.push = function (this: unknown[], ...items: unknown[]) {
        work += items.length;
        return push.apply(this, items);
      };
      const recovered = loop.sources(top.id);
      assert.equal(recovered.length, count + 1);
      loop.nativeCompacted({ key: 'ckpt-nested', summary: 'Native nested', prefixIds: [top.id] });
    } finally {
      Array.prototype.push = push;
    }
    assert.ok(loop.replacementFor('ckpt-nested'));
    nestedSamples.push(work);
  }
  assert.ok(nestedSamples[2] - nestedSamples[1] <= 2.5 * (nestedSamples[1] - nestedSamples[0]) + 100);
});

test('R5-B1a multi-hop fork through B after summarizing A and appending C preserves A original', (t) => {
  const o = session(t);
  const parent = new PenroLoop(o);
  const aMsg: Message = { id: 'a-msg', role: 'assistant', content: 'Evidence A' };
  const bMsg: Message = { id: 'b-msg', role: 'user', content: 'Boundary B' };
  const cMsg: Message = { id: 'c-msg', role: 'user', content: 'Later C' };
  const [aNode, bNode] = parent.sync([aMsg, bMsg]);
  parent.replace([{ start_id: aNode.id, text: 'Summary of A' }]);
  const [, , cNode] = parent.sync([aMsg, bMsg, cMsg]);

  const child = parent.fork({ ...o, session: 'child-r5a', directory: join(o.workspace, 'child-r5a'), point: { through: cNode.id } });
  const atB = child.at({ through: bNode.id });
  assert.deepEqual(atB.map((n) => n.id), [aNode.id, bNode.id]);
  assert.deepEqual(atB[0].messages, [aMsg]);
  assert.deepEqual(atB[1].messages, [bMsg]);

  const grand = child.fork({ ...o, session: 'grand-r5a', directory: join(o.workspace, 'grand-r5a'), point: { through: bNode.id } });
  assert.deepEqual(grand.view().map((n) => n.id), [aNode.id, bNode.id]);
  assert.deepEqual(grand.view()[0].messages, [aMsg]);
  assert.deepEqual(grand.sources(aNode.id), [aMsg]);
  assert.doesNotMatch(readFileSync(join(grand.archive, 'history.jsonl'), 'utf8'), /Summary of A|Later C/);
});

test('R5-B1b current-state fork after earlier summary preserves original and boundary revision A', (t) => {
  const o = session(t);
  const parent = new PenroLoop(o);
  const earlier: Message = { id: 'early', role: 'assistant', content: 'Earlier fact' };
  const [earlyNode] = parent.sync([earlier]);
  const [earlySummary] = parent.replace([{ start_id: earlyNode.id, text: 'Earlier summary' }]).messages;

  const call: Message = { id: 'c-msg', role: 'assistant', content: 'Read', calls: ['c1'] };
  const orig: Message = { id: 'r-msg', role: 'toolResult', resultFor: 'c1', content: 'ORIGINAL_TOOL' };
  const revA: Message = { id: 'r-msg', role: 'toolResult', resultFor: 'c1', content: 'PRUNE_A_BEFORE_B' };
  const revC: Message = { id: 'r-msg', role: 'toolResult', resultFor: 'c1', content: 'PRUNE_C_AFTER_B' };
  const bMsg: Message = { id: 'b-msg', role: 'user', content: 'Boundary B' };
  const [, toolNode] = parent.sync([earlier, call, orig]);
  syncDowngrade(parent, [earlier, call, revA], ['r-msg']);
  const [, , bNode] = parent.sync([earlier, call, revA, bMsg]);
  syncDowngrade(parent, [earlier, call, revC, bMsg], ['r-msg']);

  const child = parent.fork({ ...o, session: 'child-r5b', directory: join(o.workspace, 'child-r5b'), point: {} });
  assert.equal(child.view()[0].id, earlySummary.id);
  assert.equal(child.view()[1].messages?.[1].content, 'PRUNE_C_AFTER_B');
  assert.equal(child.sources(toolNode.id)[1].content, 'ORIGINAL_TOOL');

  const atB = child.at({ through: bNode.id });
  assert.equal(atB[0].id, earlySummary.id);
  assert.equal(atB[1].messages?.[1].content, 'PRUNE_A_BEFORE_B');
  assert.equal(atB[2].messages?.[0].content, 'Boundary B');

  const grand = child.fork({ ...o, session: 'grand-r5b', directory: join(o.workspace, 'grand-r5b'), point: { through: bNode.id } });
  assert.equal(grand.view()[1].messages?.[1].content, 'PRUNE_A_BEFORE_B');
  assert.equal(grand.sources(toolNode.id)[1].content, 'ORIGINAL_TOOL');
  assert.doesNotMatch(readFileSync(join(grand.archive, 'history.jsonl'), 'utf8'), /PRUNE_C_AFTER_B/);
});

test('R5-M1 partial native compaction over A+B summary retains B and folds once B is also compacted', (t) => {
  const loop = new PenroLoop(session(t));
  const a: Message = { id: 'a', role: 'user', content: 'Fact A' };
  const b: Message = { id: 'b', role: 'assistant', content: 'Fact B' };
  const c: Message = { id: 'c', role: 'user', content: 'Keep C' };
  const [nA, nB] = loop.sync([a, b, c]);
  const [summary] = loop.replace([{ start_id: nA.id, end_id: nB.id, text: 'Summary of A+B' }]).messages;

  loop.nativeCompacted({ key: 'ckpt-a', summary: 'Native A only', prefixIds: ['a'] });
  assert.equal(loop.replacementFor('ckpt-a'), undefined);
  assert.equal(loop.status().native_compaction_count, 1);

  const afterFirst = loop.sync([
    { id: 'ckpt-a', role: 'compactionSummary', content: 'Native A only' },
    b,
    c,
  ]);
  assert.equal(afterFirst.length, 3);
  assert.equal(afterFirst[0].messages?.[0].content, 'Native A only');
  assert.equal(afterFirst[1].id, summary.id);
  assert.equal(afterFirst[1].text, summary.text);
  assert.equal(afterFirst[2].messages?.[0].content, 'Keep C');
  assert.deepEqual(loop.sources(summary.id), [a, b]);

  loop.nativeCompacted({ key: 'ckpt-ab', summary: 'Native A+B', prefixIds: ['ckpt-a', 'b'] });
  const foldedId = loop.replacementFor('ckpt-ab');
  assert.ok(foldedId);
  const afterSecond = loop.sync([
    { id: 'ckpt-ab', role: 'compactionSummary', content: 'Native A+B', replacement: foldedId },
    c,
  ]);
  assert.equal(afterSecond.length, 2);
  assert.equal(afterSecond[0].text, 'Native A+B');
  assert.equal(afterSecond[1].messages?.[0].content, 'Keep C');
});

test('R5-N1 renderMessages scales linearly across summary x message counts and keeps host order', () => {
  const samples: number[] = [];
  for (const count of [50, 100, 200]) {
    const originals = new Map<string, string>();
    const nodes = [];
    for (let i = 0; i < count; i++) {
      originals.set(`m${i}`, `raw-${i}`);
      nodes.push({ id: `x${i}`, text: `sum-${i}`, sources: [], complete: true });
      nodes.push({ id: `r${i}`, messages: [{ id: `m${i}`, role: 'user', content: `raw-${i}` }], sources: [], complete: true });
    }
    const mapIter = Map.prototype[Symbol.iterator];
    let iterated = 0;
    try {
      Map.prototype[Symbol.iterator] = function* (this: Map<unknown, unknown>) {
        for (const entry of mapIter.call(this)) {
          iterated++;
          yield entry;
        }
      } as typeof Map.prototype[typeof Symbol.iterator];
      const rendered = renderMessages(nodes, originals, (n) => n.text!);
      assert.equal(rendered.length, count * 2);
      assert.equal(rendered[0], 'sum-0');
      assert.equal(rendered[1], 'raw-0');
      assert.equal(rendered.at(-1), `raw-${count - 1}`);
    } finally {
      Map.prototype[Symbol.iterator] = mapIter;
    }
    samples.push(iterated);
  }
  assert.equal(samples[2] - samples[1], 2 * (samples[1] - samples[0]));

  // Verify out-of-order raw messages within a flush still emit in originals insertion order.
  const ordered = new Map<string, string>([['first', 'F'], ['second', 'S'], ['third', 'T']]);
  const out = renderMessages(
    [
      { id: 'r2', messages: [{ id: 'third', role: 'user', content: 'T' }], sources: [], complete: true },
      { id: 'r0', messages: [{ id: 'first', role: 'user', content: 'F' }], sources: [], complete: true },
      { id: 'x1', text: 'MID', sources: [], complete: true },
      { id: 'r1', messages: [{ id: 'second', role: 'user', content: 'S' }], sources: [], complete: true },
    ],
    ordered,
    (n) => n.text!,
  );
  assert.deepEqual(out, ['F', 'T', 'MID', 'S']);
});
