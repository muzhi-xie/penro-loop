import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { Runtime, PenroLoop, type Message } from '../src/index.ts';
import { session } from './session.ts';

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
  const options = { ...o, tokenEstimator: (text: string) => text.length };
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
  const [current] = loop.sync(revised);
  assert.equal(current.id, original.id);
  assert.deepEqual(current.messages, revised);
  assert.ok(loop.find(['lookup evidence'])[0].tokens < tokens);
  assert.deepEqual(loop.find(['Original evidence']), []);
  assert.equal(readFileSync(path, 'utf8'), evidence);

  const reopened = new PenroLoop(options);
  assert.deepEqual(reopened.view()[0], current);
  assert.equal(reopened.sync(revised)[0].id, original.id);
  const summary = reopened.replace([{ start_id: original.id, text: 'Retained evidence' }]).messages[0];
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
  assert.deepEqual(loop.sync(revised).map(n => n.id), [summary.id]);
  assert.deepEqual(loop.sources(summary.id), raw);

  // Simulate a newer live fact recorded independently of the adopted summary.
  // Its content-addressed original must never override a hidden version ref.
  const runtime = new Runtime(o.session, o.directory, o.workspace);
  runtime.storage.append(runtime.storage.load(o.session), [{ ...group, messages: revised }]);
  const reopened = new PenroLoop(o);
  assert.deepEqual(reopened.sync(revised).map(n => n.id), [summary.id]);
  assert.deepEqual(reopened.sources(summary.id), raw);
  const fork = reopened.fork({ ...o, session: 'child', directory: join(o.workspace, 'child'), point: {} });
  assert.deepEqual(fork.sources(summary.id), raw);
  assert.match(readFileSync(join(fork.archive, 'history.txt'), 'utf8'), /Unpruned original/);
  assert.doesNotMatch(readFileSync(join(fork.archive, 'history.txt'), 'utf8'), /Pruned/);
});
