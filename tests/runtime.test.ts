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
  const revised = [raw[0], { ...raw[1], content: 'Pruned evidence', representationDowngrade: true }];
  const [current] = loop.sync(revised);
  assert.equal(current.id, original.id);
  assert.deepEqual(current.messages, revised);
  assert.deepEqual(loop.sources(original.id), raw);
  assert.equal(loop.sync([raw[0], { ...revised[1], representationDowngrade: false }])[0].id, original.id);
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
  const revised = [raw[0], { ...raw[1], content: 'Pruned', representationDowngrade: true }];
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

test('a raw boundary restores the exact visible revisions and pinned hidden sources at that time', (t) => {
  const o = session(t);
  const loop = new PenroLoop(o);
  const raw = ['first', 'second'].map((id) => ({ id, role: 'assistant', content: id }));
  const [first] = loop.sync(raw);
  const revised = raw.map((m) => ({ ...m, content: m.id + '\nPruned ' + m.id, representationDowngrade: true }));
  loop.sync(revised);
  const summary = loop.replace([{ start_id: first.id, text: 'First summary' }]).messages[0];
  const boundary = { id: 'boundary', role: 'user', content: 'Next' };
  loop.sync([...revised, boundary]);
  loop.sync([revised[0], { ...revised[1], content: 'Later prune' }, boundary]);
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
  const pruned = { ...result, content: 'Pruned', representationDowngrade: true };
  const [second] = loop.sync([{ ...call, content: 'Regenerated' }, pruned]);
  assert.notEqual(second.id, first.id);
  const [third] = loop.sync([{ ...call, bodyContent: 'Changed', representationDowngrade: true }, pruned]);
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
    loop.sync([read, { ...result, content: 'Pruned', representationDowngrade: true }]);
    loop.buildTransientNotice();
    assert.equal(loop.status().archive_miss_count, 1);
    const [changed] = loop.sync([
      { ...read, callContents: { lookup: 'read {"path":"other.txt"}' }, representationDowngrade: true },
      result,
    ]);
    assert.notEqual(changed.id, updated.id);
    loop.buildTransientNotice();
    assert.equal(loop.status().archive_miss_count, 1);
  });
}
