import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Runtime, PenroLoop, renderMessages, estimateNodeTokens, type ContextOptions, type Message, type Node } from '../src/index.ts';
import { session } from './session.ts';
import { stagedReplacements } from '../src/staging.ts';
import { publicMessage } from '../integrations/dsh.ts';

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

for (const copied of [false, true]) test('raw through keeps fork edits across reopen, copied ancestor: ' + copied, t => {
  const o = session(t);
  const [a, b, c, d, future, e] = ['parent-only-A', 'B', 'C', 'd:0', 'parent-only-future', 'child-only-E']
    .map(id => ({ id, role: 'assistant', content: id }));
  let parent = new PenroLoop(o);
  if (copied) {
    parent.sync([b, c]);
    parent = parent.fork({ ...o, directory: join(o.workspace, 'parent'), point: {} });
  }
  const ancestors = parent.history();
  const [, deleted, folded] = parent.sync([a, b, c]);
  parent.replace([{ start_id: deleted.id, text: null }, { start_id: folded.id, text: 'Y' }]);
  const [summary, boundary] = parent.sync([b, c, d, future]);
  const point = { through: copied ? d.id : boundary.id };
  const expected = [summary.id, boundary.id];
  const options = { ...o, directory: join(o.workspace, 'child') };
  parent.fork({ ...options, point });
  const child = new PenroLoop(options);
  assert.deepEqual(child.history().slice(0, -1), ancestors);
  assert.deepEqual(child.view().map(n => n.id), expected);
  assert.deepEqual(child.at(point).map(n => n.id), expected);
  assert.doesNotMatch(readFileSync(join(options.directory, 'history.jsonl'), 'utf8'), /parent-only/);

  if (!copied) {
    const branch = parent.fork({ ...o, directory: join(o.workspace, 'branch'), point });
    branch.sync([b, c, d, e]);
    const next = { ...o, directory: join(o.workspace, 'next') };
    branch.fork({ ...next, point: { through: e.id } });
    const reopened = new PenroLoop(next);
    assert.deepEqual(reopened.at({ through: d.id }).map(n => n.id), expected);
    const back = reopened.fork({ ...o, directory: join(o.workspace, 'back'), point });
    assert.deepEqual(back.view().map(n => n.id), expected);
    assert.doesNotMatch(readFileSync(join(back.archive, 'history.jsonl'), 'utf8'), /parent-only|child-only/);
  }

  const local = child.replace([{ start_id: summary.id, text: 'child-only-rewrite' }]);
  const [, , later] = child.sync([b, c, d, e]);
  child.replace([{ start_id: later.id, text: 'child-only-latest' }]);
  const reopened = new PenroLoop(options);
  const edited = [local.messages[0].id, boundary.id];
  assert.deepEqual(reopened.at(point).map(n => n.id), expected);
  assert.deepEqual(reopened.at({ commit: local.commit, through: d.id }).map(n => n.id), edited);
  assert.deepEqual(reopened.at({ through: later.id }).map(n => n.id), [...edited, later.id]);
  const nextOptions = { ...o, directory: join(o.workspace, 'with-edit') };
  reopened.fork({ ...nextOptions, point: { through: e.id } });
  const next = new PenroLoop(nextOptions);
  assert.deepEqual(next.at(point).map(n => n.id), expected);
  assert.deepEqual(next.at({ commit: local.commit, through: d.id }).map(n => n.id), edited);
  if (!copied) {
    // A legacy thin archive can retain just the edit, without its seed
    // or that seed's live event. Its inherited origin isn't a snapshot.
    const source = new Runtime(o.session, options.directory, o.workspace);
    const thin = new Runtime(o.session, join(o.workspace, 'thin'), o.workspace);
    const commit = thin.storage.commit(source.storage.readVersion(local.commit), []);
    thin.adopt(commit);
    assert.deepEqual(thin.at(point).map(n => n.id), [deleted.id, folded.id, boundary.id]);
    assert.deepEqual(thin.at({ commit, ...point }).map(n => n.id), edited);
  }
  const directory = join(o.workspace, 'descendant');
  const descendant = reopened.fork({ ...o, directory, point: { through: copied ? boundary.id : d.id } });
  assert.deepEqual(descendant.view().map(n => n.id), expected);
  for (const name of ['history.jsonl', 'history.txt'])
    assert.doesNotMatch(readFileSync(join(directory, name), 'utf8'), /parent-only|child-only/);
});

function legacyCopy(directory: string) {
  const journal = join(directory, 'history.jsonl');
  const entries = readFileSync(journal, 'utf8').trimEnd().split('\n');
  const live = entries.findLastIndex(line => JSON.parse(line).kind === 'live');
  const lines = entries.filter((line, i) => i === live || JSON.parse(line).kind !== 'live');
  writeFileSync(journal, lines.join('\n') + '\n');
}

for (const mode of ['rewrite', 'append', 'append and rewrite', 'selected commit']) test('an orphan copy cannot recreate a lost fork seed: ' + mode, t => {
  const o = session(t);
  const parent = new PenroLoop(o);
  const [a, b, e] = ['A', 'B', 'later-E'].map(id => ({ id, role: 'assistant', content: id }));
  const [first, boundary] = parent.sync([a, b]);
  const point = { through: b.id };
  const selected = mode === 'selected commit' ? parent.replace([{ start_id: first.id, text: 'initial' }]) : undefined;
  const child = parent.fork({ ...o, directory: join(o.workspace, 'child'), point: { ...point, commit: selected?.commit } });
  if (mode.startsWith('append')) child.sync([a, b, e]);
  if (mode !== 'append') child.replace([{ start_id: child.view()[0].id, text: 'later-X' }]);
  const edited = child.view()[0].id;
  const source = new Runtime(o.session, child.archive, o.workspace);
  const thin = new Runtime(o.session, join(o.workspace, 'thin'), o.workspace);
  const commit = thin.storage.commit(source.storage.load(o.session), []);
  thin.adopt(commit);
  const options = { ...o, directory: join(o.workspace, 'copy') };
  thin.fork({ ...options, point: {} });
  for (const [index, archive] of [thin.storage.directory, options.directory].entries()) {
    const reopened = new PenroLoop({ ...o, directory: archive });
    assert.deepEqual(reopened.at({ commit, ...point }).map(n => n.id), [edited, boundary.id]);
    assert.deepEqual(reopened.at(point).map(n => n.id), [first.id, boundary.id]);
    const directory = join(o.workspace, 'prefix-' + index);
    const prefix = reopened.fork({ ...o, directory, point: { through: boundary.id } });
    assert.deepEqual(prefix.view().map(n => n.id), [first.id, boundary.id]);
    for (const name of ['history.jsonl', 'history.txt'])
      assert.doesNotMatch(readFileSync(join(directory, name), 'utf8'), /later-/);
  }
});

for (const copied of [true, false]) test('published tool revisions require a historical position, saved base: ' + copied, t => {
  const o = session(t);
  const parent = new PenroLoop(o);
  const [anchor, d, excluded] = ['anchor', 'boundary', 'excluded'].map(id => ({ id, role: 'assistant', content: id }));
  const call = { id: 'call', role: 'assistant', content: 'original', calls: ['wire'] };
  const result = { id: 'result', role: 'toolResult', content: 'result', resultFor: 'wire' };
  const [first, original] = parent.sync([anchor, call, result, ...(copied ? [] : [excluded])]);
  const [, summary] = parent.replace([{ start_id: original.id, text: 'summary' }]).messages;
  const published = { id: 'published', role: 'user', content: summary.text!, replacement: summary.id };
  parent.sync([anchor, published, d]);
  const options = { ...o, directory: join(o.workspace, 'child') };
  const child = parent.fork({ ...options, point: { through: d.id } });
  const [alternate] = child.sync([{ ...call, id: 'other', content: 'alternate' }, result]);
  child.sync([anchor, published, d]);
  const reopened = new PenroLoop(options);
  const point = { through: result.id };
  const expected = copied ? [first.id, original.id] : [alternate.id];
  assert.deepEqual(reopened.at(point).map(n => n.id), expected);
  if (!copied) assert.throws(() => reopened.at({ through: original.id }), /No historical message position/);
  const directory = join(o.workspace, 'descendant');
  const prefix = reopened.fork({ ...o, directory, point });
  assert.deepEqual(prefix.view().map(n => n.id), expected);
  assert.equal(prefix.historicalNode(copied ? alternate.id : original.id), undefined);
  assert.doesNotMatch(readFileSync(join(directory, 'history.jsonl'), 'utf8'), /"excluded"|"boundary"/);
});

test('a missing checkpoint base rejects alternate tool history carrying extra prefix, reused calls, deleted checkpoints, or later turns unless selected explicitly', t => {
  const o = session(t);
  const a = { id: 'A', role: 'assistant', content: 'A' };
  const call = { id: 'call', role: 'assistant', content: 'call', calls: ['wire'] };
  const result = { id: 'result', role: 'toolResult', content: 'result', resultFor: 'wire' };
  const note = { id: 'note', role: 'user', content: 'branch-note' };
  const turn = { id: 'turn', role: 'user', content: 'next-question' };
  const tail = { id: 'tail', role: 'assistant', content: 'tail' };
  const extraCall = { id: 'second', role: 'assistant', content: 'parallel', calls: ['extra'] };
  const extraResult = { id: 's-result', role: 'toolResult', content: 'branch-note', resultFor: 'extra' };
  const reusedCall = { id: 'second-2', role: 'assistant', content: 'reused', calls: ['extra'] };
  const reusedResult = { id: 's-result-2', role: 'toolResult', content: 'branch-note', resultFor: 'extra' };

  for (const variant of [
    'in-group',
    'preceding-note',
    'interleaved-tool',
    'deleted-checkpoint',
    'reused-pair',
    'cross-group-reused-pair',
    'moved-later-turn',
  ] as const) {
    const root = join(o.workspace, variant);
    const parent = new PenroLoop({ ...o, directory: join(root, 'parent') });
    const baseRaw =
      variant === 'reused-pair' || variant === 'cross-group-reused-pair'
        ? [a, extraCall, extraResult, call, result]
        : [a, call, result];
    parent.sync([...baseRaw, turn, tail]);
    parent.nativeCompacted({ key: 'checkpoint', summary: 'checkpoint', prefixIds: [...baseRaw.map(m => m.id), turn.id] });
    const checkpoint = {
      id: 'checkpoint',
      role: 'compactionSummary',
      content: 'checkpoint',
      replacement: parent.replacementFor('checkpoint'),
    };
    parent.sync([checkpoint, tail]);
    parent.sync([checkpoint]);

    const childOptions = { ...o, session: 'child', directory: join(root, 'child') };
    const child = parent.fork({ ...childOptions, point: {} });
    const branchMessages =
      variant === 'in-group' || variant === 'deleted-checkpoint'
        ? [a, call, note, result]
        : variant === 'preceding-note'
          ? (child.sync([a, note]), [a, note, { ...call, id: 'other' }, result])
          : variant === 'interleaved-tool'
            ? [a, call, extraCall, extraResult, result]
            : variant === 'reused-pair'
              ? [a, extraCall, extraResult, call, reusedCall, reusedResult, result]
              : variant === 'cross-group-reused-pair'
                ? (child.sync([a, extraCall, extraResult]), [a, extraCall, extraResult, call, reusedCall, reusedResult, result])
                : [a, turn, { ...call, id: 'other' }, result];
    const synced = child.sync(branchMessages);
    const alternate = synced.at(-1)!;
    const expectedIds =
      variant === 'preceding-note' || variant === 'moved-later-turn' || variant === 'reused-pair' || variant === 'cross-group-reused-pair'
        ? [synced[0].id, synced[1].id, alternate.id]
        : [synced[0].id, alternate.id];
    const expectedMsgs =
      variant === 'in-group' || variant === 'deleted-checkpoint'
        ? [[a.id], [call.id, note.id, result.id]]
        : variant === 'preceding-note'
          ? [[a.id], [note.id], ['other', result.id]]
          : variant === 'interleaved-tool'
            ? [[a.id], [call.id, extraCall.id, extraResult.id, result.id]]
            : variant === 'reused-pair' || variant === 'cross-group-reused-pair'
              ? [[a.id], [extraCall.id, extraResult.id], [call.id, reusedCall.id, reusedResult.id, result.id]]
              : [[a.id], [turn.id], ['other', result.id]];
    if (variant === 'deleted-checkpoint') {
      child.nativeCompacted({ key: 'stale', summary: 'stale', prefixIds: branchMessages.map(m => m.id) });
      const stale = {
        id: 'stale',
        role: 'compactionSummary',
        content: 'stale',
        replacement: child.replacementFor('stale'),
      };
      child.sync([stale, checkpoint]);
      child.replace([{ start_id: stale.replacement!, text: null }]);
    } else {
      child.sync([checkpoint]);
    }

    const reopened = new PenroLoop(childOptions);
    assert.throws(() => reopened.at({ through: result.id }), /Ambiguous tool history/);
    const descendantDir = join(root, 'descendant');
    assert.throws(
      () => reopened.fork({ ...o, session: 'descendant', directory: descendantDir, point: { through: result.id } }),
      /Ambiguous tool history/,
    );
    assert.equal(existsSync(descendantDir), false);

    const explicitDir = join(root, 'explicit');
    const explicit = reopened.fork({ ...o, session: 'explicit', directory: explicitDir, point: { through: alternate.id } });
    assert.deepEqual(explicit.view().map(n => n.id), expectedIds);
    const explicitReopened = new PenroLoop({ ...o, session: 'explicit', directory: explicitDir });
    assert.deepEqual(explicitReopened.view().map(n => n.id), expectedIds);
    assert.deepEqual(explicitReopened.view().map(n => n.messages?.map(m => m.id)), expectedMsgs);
    assert.ok(explicitReopened.historicalNode(alternate.id));
    if (variant !== 'moved-later-turn') {
      assert.match(readFileSync(join(explicitDir, 'history.jsonl'), 'utf8'), /branch-note/);
      assert.match(readFileSync(join(explicitDir, 'history.txt'), 'utf8'), /branch-note/);
    }
  }
});

test('a stale saved fork seed and chronological tool substitution are rejected when resolving by result ID', t => {
  const o = session(t);
  const a = { id: 'A', role: 'assistant', content: 'A' };
  const call1 = { id: 'call1', role: 'assistant', content: 'call1', calls: ['wire'] };
  const res1 = { id: 'res1', role: 'toolResult', content: 'res1', resultFor: 'wire' };
  const call2 = { id: 'call2', role: 'assistant', content: 'call2', calls: ['wire'] };
  const res2 = { id: 'res2', role: 'toolResult', content: 'res2', resultFor: 'wire' };
  const note = { id: 'note', role: 'user', content: 'branch-note' };
  const tail = { id: 'tail', role: 'assistant', content: 'tail' };

  // Chronological substitution: A -> call1 -> res1 -> call2 -> res2 vs A -> call2 -> res1
  const chronoRoot = join(o.workspace, 'chrono');
  const p1 = new PenroLoop({ ...o, directory: join(chronoRoot, 'parent') });
  p1.sync([a, call1, res1, call2, res2, tail]);
  p1.nativeCompacted({ key: 'cp', summary: 'cp', prefixIds: [a.id, call1.id, res1.id, call2.id, res2.id] });
  const cp1 = { id: 'cp', role: 'compactionSummary', content: 'cp', replacement: p1.replacementFor('cp') };
  p1.sync([cp1, tail]);
  p1.sync([cp1]);
  const c1Opts = { ...o, session: 'child', directory: join(chronoRoot, 'child') };
  const c1 = p1.fork({ ...c1Opts, point: {} });
  c1.sync([a, call2, res1]);
  c1.sync([cp1]);
  const r1 = new PenroLoop(c1Opts);
  assert.throws(() => r1.at({ through: res1.id }), /Ambiguous tool history/);
  assert.throws(() => r1.fork({ ...o, session: 'desc', directory: join(chronoRoot, 'desc'), point: { through: res1.id } }), /Ambiguous tool history/);

  // Stale saved fork seed when clean checkpoint loses its raw position
  const seedRoot = join(o.workspace, 'seed');
  const p2 = new PenroLoop({ ...o, directory: join(seedRoot, 'parent') });
  p2.sync([a, call1, note, res1]);
  const forked = p2.fork({ ...o, session: 'forked', directory: join(seedRoot, 'forked'), point: { through: res1.id } });
  forked.nativeCompacted({ key: 'stale', summary: 'stale', prefixIds: [a.id, call1.id, note.id, res1.id] });
  const stale = { id: 'stale', role: 'compactionSummary', content: 'stale', replacement: forked.replacementFor('stale') };
  forked.sync([a, call1, res1, { id: 'excluded', role: 'assistant', content: 'excluded' }]);
  forked.nativeCompacted({ key: 'clean', summary: 'clean', prefixIds: [a.id, call1.id, res1.id] });
  const clean = { id: 'clean', role: 'compactionSummary', content: 'clean', replacement: forked.replacementFor('clean') };
  forked.sync([stale, clean]);
  forked.replace([{ start_id: stale.replacement!, text: null }]);
  const fOpts = { ...o, session: 'grand', directory: join(seedRoot, 'grand') };
  forked.fork({ ...fOpts, point: {} });
  const r2 = new PenroLoop(fOpts);
  assert.throws(() => r2.at({ through: res1.id }), /Ambiguous tool history/);
  assert.throws(() => r2.fork({ ...o, session: 'desc', directory: join(seedRoot, 'desc'), point: { through: res1.id } }), /Ambiguous tool history/);

  // Two saved seeds sharing a tool group where a later seed adds a branch note
  const dualRoot = join(o.workspace, 'dual-seed');
  const p3 = new PenroLoop({ ...o, directory: join(dualRoot, 'parent') });
  const [first] = p3.sync([a, call1, res1]);
  const before = p3.replace([{ start_id: first.id, text: 'A' }]);
  p3.sync([a, note, call1, res1]);
  const sel = p3.replace([{ start_id: before.messages[0].id, text: 'A revised' }]);
  const c3 = p3.fork({ ...o, session: 'child', directory: join(dualRoot, 'child'), point: { through: res1.id, commit: sel.commit } });
  c3.nativeCompacted({ key: 'old', summary: 'old', prefixIds: [a.id, note.id, call1.id, res1.id] });
  const old = { id: 'old', role: 'compactionSummary', content: 'old', replacement: c3.replacementFor('old') };
  const cleanSet = [a, { ...call1, id: 'other' }, res1];
  c3.sync([...cleanSet, tail]);
  c3.nativeCompacted({ key: 'cp', summary: 'cp', prefixIds: cleanSet.map(m => m.id) });
  const cp3 = { id: 'cp', role: 'compactionSummary', content: 'cp', replacement: c3.replacementFor('cp') };
  c3.sync([old, cp3]);
  c3.replace([{ start_id: old.replacement!, text: null }]);
  const g3Opts = { ...o, session: 'grand', directory: join(dualRoot, 'grand') };
  c3.fork({ ...g3Opts, point: {} });
  const r3 = new PenroLoop(g3Opts);
  assert.throws(() => r3.at({ through: res1.id }), /Ambiguous tool history/);
  assert.throws(() => r3.fork({ ...o, session: 'desc', directory: join(dualRoot, 'desc'), point: { through: res1.id } }), /Ambiguous tool history/);
});

test('a saved tool position recovers the skipped deletion but not the later fold', t => {
  const o = session(t);
  const parent = new PenroLoop(o);
  const removed = { id: 'removed', role: 'assistant', content: 'removed' };
  const start = { id: 'start', role: 'assistant', content: 'first', calls: ['a'] };
  const finish = { id: 'finish', role: 'toolResult', content: 'done', resultFor: 'a' };
  const call = { id: 'call', role: 'assistant', content: 'second', calls: ['b'] };
  const result = { id: 'result', role: 'toolResult', content: 'done', resultFor: 'b' };
  const [del] = parent.sync([removed, start]);
  const deletion = parent.replace([{ start_id: del.id, text: null }]);
  const raw = [removed, start, finish, call, result];
  const [completed, group] = parent.sync(raw);
  const { commit, messages: [, summary] } = parent.replace([{ start_id: group.id, text: 'later-fold' }]);
  const reply = { id: 'reply', role: 'assistant', content: 'later-reply' };
  parent.sync([removed, start, finish, { id: 'published', role: 'user', content: summary.text!, replacement: summary.id }, reply]);
  const options = { ...o, directory: join(o.workspace, 'child') };
  parent.fork({ ...options, point: { through: reply.id } });
  const child = new PenroLoop(options);
  assert.ok(!child.history().includes(deletion.commit) && child.history().includes(commit));
  const point = { through: result.id };
  const expected = [completed.id, group.id];
  assert.deepEqual(child.at(point).map(n => n.id), expected);
  const next = child.fork({ ...o, directory: join(o.workspace, 'next'), point });
  assert.deepEqual(next.view().map(n => n.id), expected);
  assert.deepEqual(next.sync(raw).map(n => n.id), expected);
  assert.equal(next.historicalNode(summary.id), undefined);
});

test('a deleted checkpoint cannot select a stale revision of a visible tool result', t => {
  const o = session(t);
  const parent = new PenroLoop(o);
  const call = { id: 'call', role: 'assistant', content: 'call', calls: ['wire'] };
  const result = { id: 'result', role: 'toolResult', content: 'done', resultFor: 'wire' };
  const note = { id: 'note', role: 'user', content: 'old-note' };
  const [stale] = parent.sync([call, note, result]);
  parent.nativeCompacted({ key: 'old', summary: 'old', prefixIds: [call.id, note.id, result.id] });
  const [clean] = parent.sync([call, result]);
  parent.nativeCompacted({ key: 'clean', summary: 'clean', prefixIds: [call.id, result.id] });
  parent.sync(['old', 'clean'].map(id => ({
    id, role: 'compactionSummary', content: id, replacement: parent.replacementFor(id),
  })));
  parent.replace([{ start_id: parent.replacementFor('old')!, text: null }]);
  const point = { through: result.id };
  assert.deepEqual(parent.at(point).map(n => n.id), [clean.id]);
  const child = parent.fork({ ...o, directory: join(o.workspace, 'child'), point });
  assert.deepEqual(child.view().map(n => n.messages), [[call, result]]);
  assert.equal(child.historicalNode(stale.id), undefined);
});

for (const restore of [false, true]) test('materialized tool history respects the raw boundary, restored: ' + restore, t => {
  const o = session(t);
  const parent = new PenroLoop(o);
  const a = { id: 'A', role: 'assistant', content: 'A' };
  const call = { id: 'call', role: 'assistant', content: 'call', calls: ['wire'] };
  const result = { id: 'result', role: 'toolResult', content: 'done', resultFor: 'wire' };
  const raw = [a, call, result];
  if (restore) {
    const [del] = parent.sync([a, { id: 'omitted', role: 'assistant', content: 'omitted' }]);
    parent.replace([{ start_id: del.id, text: null }]);
  }
  const group = parent.sync(raw).at(-1)!;
  if (!restore) {
    parent.sync([a]);
    parent.nativeCompacted({ key: 'later', summary: 'later', prefixIds: [a.id] });
    parent.sync([{ id: 'later', role: 'compactionSummary', content: 'later', replacement: parent.replacementFor('later') }, call, result]);
  }
  parent.nativeCompacted({ key: 'outer', summary: 'outer', prefixIds: ['later', call.id, result.id] });
  const outer = { id: 'outer', role: 'compactionSummary', content: 'outer', replacement: parent.replacementFor('outer') };
  parent.sync(restore ? [a, outer] : [outer]);
  const child = parent.fork({ ...o, directory: join(o.workspace, 'child'), point: {} });
  const point = { through: result.id };
  const next = { ...o, directory: join(o.workspace, 'next'), point };
  if (!restore) {
    assert.throws(() => child.at(point), /No historical message position/);
    assert.throws(() => child.fork(next), /No historical message position/);
    assert.equal(existsSync(next.directory), false);
    return;
  }
  child.sync(raw);
  assert.deepEqual(child.at(point).map(n => n.id), [group.id]);
  assert.deepEqual(child.fork(next).view().map(n => n.id), [group.id]);
});

test('a materialized fork keeps its seeded tool group for an archived host endpoint', t => {
  const o = session(t);
  const parent = new PenroLoop(o);
  const call = { id: 'call:0', role: 'assistant', content: 'call', calls: ['wire'] };
  const result = { id: 'result:0', role: 'toolResult', content: 'result', resultFor: 'wire' };
  const abandoned = { id: 'other:0', role: 'user', content: 'child-only-note' };
  const [original] = parent.sync([call, result]);
  const point = { through: result.id };
  const options = { ...o, session: 'child', directory: join(o.workspace, 'child') };
  const child = parent.fork({ ...options, point });

  const [alternate] = child.sync([call, abandoned, result]);
  assert.notEqual(alternate.id, original.id);
  assert.deepEqual(child.at(point).map(n => n.id), [alternate.id]);
  child.sync([call, result]);
  child.nativeCompacted({ key: 'native:0', summary: 'checkpoint', prefixIds: [call.id, result.id] });
  child.sync([{
    id: 'native:0', role: 'compactionSummary', content: 'checkpoint', replacement: child.replacementFor('native:0'),
  }]);

  const reopened = new PenroLoop(options);
  assert.deepEqual(reopened.at(point).map(n => n.id), [original.id]);
  const directory = join(o.workspace, 'descendant');
  const descendant = reopened.fork({ ...o, session: 'descendant', directory, point });
  assert.deepEqual(descendant.view().map(n => n.messages?.map(m => m.id)), [[call.id, result.id]]);
  for (const name of ['history.jsonl', 'history.txt'])
    assert.doesNotMatch(readFileSync(join(directory, name), 'utf8'), /child-only-note/);
});

for (const nested of [false, true]) test('published checkpoint selects the clean tool revision, nested: ' + nested, t => {
  const o = session(t);
  const parent = new PenroLoop(o);
  const call = { id: 'call', role: 'assistant', content: 'call', calls: ['wire'] };
  const result = { id: 'result', role: 'toolResult', content: 'result', resultFor: 'wire' };
  const note = { id: 'note', role: 'user', content: 'private-note' };
  const [stale] = parent.sync([call, note, result]);
  const point = { through: result.id };
  const options = { ...o, directory: join(o.workspace, 'child') };
  const child = parent.fork({ ...options, point });
  const [seed] = child.history();
  const [clean] = child.sync([call, result]);
  assert.deepEqual(child.at(point).map(n => n.id), [clean.id]);
  const publish = (key: string, prefixIds: string[]) => {
    child.nativeCompacted({ key, summary: key, prefixIds });
    child.sync([{ id: key, role: 'compactionSummary', content: key, replacement: child.replacementFor(key) }]);
  };
  publish('native', [call.id, result.id]);
  if (nested) publish('outer', ['native']);
  const reopened = new PenroLoop(options);
  assert.deepEqual(reopened.at({ commit: seed, ...point }).map(n => n.id), [stale.id]);
  assert.deepEqual(reopened.at(point).map(n => n.id), [clean.id]);
  const directory = join(o.workspace, 'descendant');
  const descendant = reopened.fork({ ...o, directory, point });
  assert.deepEqual(descendant.view().map(n => n.messages), [[call, result]]);
  for (const name of ['history.jsonl', 'history.txt'])
    assert.doesNotMatch(readFileSync(join(directory, name), 'utf8'), /private-note/);
});

test('replaying a raw fork seed cannot alias a discarded DSH replacement', t => {
  const o = session(t);
  const parent = new PenroLoop(o);
  const [a] = parent.sync([{ id: 'A', role: 'assistant', content: 'A' }]);
  const point = { through: 'A' };
  const child = parent.fork({ ...o, directory: join(o.workspace, 'child'), point });
  const [x] = child.replace([{ start_id: a.id, text: 'X' }]).messages;
  const options = { ...o, directory: join(o.workspace, 'descendant') };
  child.fork({ ...options, point });
  const descendant = new PenroLoop(options);
  const [y] = descendant.replace([{ start_id: a.id, text: 'Y' }]).messages;
  assert.notEqual(y.id, x.id);
  assert.equal(descendant.historicalNode(x.id), undefined);
  const inherited = publicMessage({
    id: 'inherited', role: 'user', content: [{ type: 'text', text: x.text }],
    source: { kind: 'penro-loop', replacementId: x.id },
  }, descendant);
  assert.equal(inherited.replacement, undefined);
});

for (const edit of ['delete', 'rewrite']) test('earlier raw through predates the fork seed ' + edit, t => {
  const o = session(t);
  const parent = new PenroLoop(o);
  const [a, b, c] = ['A', 'B', 'C'].map(id => ({ id, role: 'assistant', content: id }));
  const [first] = parent.sync([a]);
  const [x] = parent.replace([{ start_id: first.id, text: 'X' }]).messages;
  const [, earlier] = parent.sync([a, b]);
  parent.replace([edit === 'delete' ? { start_id: earlier.id, text: null } : { start_id: x.id, text: 'Y' }]);
  const expected = parent.sync([a, b, c]).map(n => n.id);
  const options = { ...o, directory: join(o.workspace, 'child') };
  parent.fork({ ...options, point: { through: c.id } });
  const child = new PenroLoop(options);
  assert.deepEqual(child.at({ through: b.id }).map(n => n.id), [x.id, earlier.id]);
  const earlierFork = child.fork({ ...o, directory: join(o.workspace, 'earlier'), point: { through: earlier.id } });
  assert.deepEqual(earlierFork.view().map(n => n.id), [x.id, earlier.id]);
  child.replace([{ start_id: expected[0], text: 'local' }]);
  assert.deepEqual(new PenroLoop(options).at({ through: c.id }).map(n => n.id), expected);
});

for (const mode of ['legacy', 'legacy rewrite', 'older commit', 'intermediate fork']) test('a copied seed keeps its last edit: ' + mode, t => {
  const o = session(t);
  const parent = new PenroLoop(o);
  const [a, b, c, d] = ['A', 'B', 'excluded-C', 'D'].map(id => ({ id, role: 'assistant', content: id }));
  const [first, boundary] = parent.sync([a, b, c]);
  const { commit, messages: [summary] } = parent.replace([{ start_id: first.id, text: 'X' }]);
  if (mode === 'older commit') parent.replace([{ start_id: summary.id, text: 'excluded-C' }]);
  const source = mode === 'intermediate fork'
    ? parent.fork({ ...o, directory: join(o.workspace, 'middle'), point: { commit, through: c.id } })
    : parent;
  const child = source.fork({ ...o, directory: join(o.workspace, 'child'), point: { commit, through: b.id } });
  const local = mode === 'legacy rewrite' ? child.replace([{ start_id: summary.id, text: 'local' }]) : undefined;
  child.sync([a, b, d]);
  const options = { ...o, directory: join(o.workspace, 'descendant') };
  child.fork({ ...options, point: { through: d.id } });
  if (mode !== 'older commit') legacyCopy(options.directory);
  const reopened = new PenroLoop(options);
  assert.deepEqual(reopened.at({ through: boundary.id }).map(n => n.id), [summary.id, boundary.id]);
  if (local)
    assert.deepEqual(reopened.at({ commit: local.commit, through: b.id }).map(n => n.id), [local.messages[0].id, boundary.id]);
  assert.doesNotMatch(readFileSync(join(options.directory, 'history.jsonl'), 'utf8'), /excluded-C/);
});

test('a copied seed does not replace the first live projection of an earlier endpoint', t => {
  const o = session(t);
  const parent = new PenroLoop(o);
  const [a, b, c, d] = ['A', 'B', 'C', 'D'].map(id => ({ id, role: 'assistant', content: id }));
  const [first, last] = parent.sync([a, c]);
  const [x] = parent.replace([{ start_id: first.id, end_id: last.id, text: 'X' }]).messages;
  const [, boundary] = parent.sync([a, b, c, d]);
  const { commit, messages: [y] } = parent.replace([{ start_id: x.id, text: 'Y' }]);
  const child = parent.fork({ ...o, directory: join(o.workspace, 'child'), point: { commit, through: d.id } });
  child.sync([{ id: 'published', role: 'user', content: y.text!, replacement: y.id }, b, d]);
  const options = { ...o, directory: join(o.workspace, 'descendant') };
  child.fork({ ...options, point: {} });

  const reopened = new PenroLoop(options);
  const expected = [y.id, boundary.id];
  assert.deepEqual(reopened.at({ through: b.id }).map(n => n.id), expected);
  const earlier = reopened.fork({ ...o, directory: join(o.workspace, 'earlier'), point: { through: boundary.id } });
  assert.deepEqual(earlier.view().map(n => n.id), expected);
  assert.deepEqual(earlier.sources(y.id).map(m => m.id), [a.id, c.id]);
});

test('only an explicit fork boundary preserves a fold spanning its raw position', t => {
  const o = session(t);
  const parent = new PenroLoop(o);
  const [a, b, c, d] = ['A', 'B', 'C', 'D'].map(id => ({ id, role: 'assistant', content: id }));
  const [first, boundary, last] = parent.sync([a, b, c]);
  parent.sync([a, c]);
  const [x] = parent.replace([{ start_id: first.id, end_id: last.id, text: 'X' }]).messages;
  parent.sync([a, b, c]);
  const child = parent.fork({ ...o, directory: join(o.workspace, 'child'), point: {} });
  const earlier = child.fork({ ...o, directory: join(o.workspace, 'earlier'), point: { through: b.id } });
  assert.deepEqual(earlier.view().map(n => n.id), [first.id, boundary.id]);

  const [, , tail] = parent.sync([a, b, c, d]);
  const { commit } = parent.replace([{ start_id: tail.id, text: 'later' }]);
  const options = { ...o, directory: join(o.workspace, 'explicit') };
  parent.fork({ ...options, point: { commit, through: b.id } });
  const repeated = new PenroLoop(options).fork({
    ...o, directory: join(o.workspace, 'repeated'), point: { through: boundary.id },
  });
  assert.deepEqual(repeated.view().map(n => n.id), [x.id, boundary.id]);
  assert.deepEqual(repeated.sources(x.id).map(m => m.id), [a.id, c.id]);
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

test('native compaction unwrapping preserves kept messages when host cuts mid-summary (including nested folds)', (t) => {
  const o = session(t);
  const loop = new PenroLoop(o);
  const raw: Message[] = [
    { id: 'a', role: 'user', content: 'turn A' },
    { id: 'b', role: 'assistant', content: 'turn B' },
    { id: 'c', role: 'user', content: 'turn C' },
  ];
  const [nA, nB] = loop.sync(raw);
  loop.replace([{ start_id: nA.id, end_id: nB.id, text: 'Summary X of A+B' }]);

  // Host compacts A only and explicitly keeps B and C -> X must unwrap so B survives intact.
  loop.nativeCompacted({ key: 'k1:0', summary: 'Native summary of A', prefixIds: ['a'] });
  const synced = loop.sync([
    { id: 'k1:0', role: 'compactionSummary', content: 'Native summary of A', replacement: loop.replacementFor('k1:0') },
    raw[1],
    raw[2],
  ]);
  assert.equal(synced.length, 3);
  assert.equal(synced[0].text, 'Native summary of A');
  assert.deepEqual(synced[1].messages?.map((m) => m.content), ['turn B']);
  assert.deepEqual(synced[2].messages?.map((m) => m.content), ['turn C']);
  assert.deepEqual(loop.recover(synced[0].id).map((m) => m.content), ['turn A']);

  // Nested fold: [A, B] -> X1, [X1, C] -> X2; host compacts [A, B] keeping C -> unwraps X2, folds X1 cleanly.
  const o2 = session(t);
  const loop2 = new PenroLoop(o2);
  const raw2: Message[] = [
    { id: 'a', role: 'user', content: 'A' },
    { id: 'b', role: 'assistant', content: 'B' },
    { id: 'c', role: 'assistant', content: 'C' },
    { id: 'd', role: 'user', content: 'D' },
  ];
  const [gA, gB, gC] = loop2.sync(raw2);
  const x1 = loop2.replace([{ start_id: gA.id, end_id: gB.id, text: 'X1' }]).messages[0];
  loop2.replace([{ start_id: x1.id, end_id: gC.id, text: 'X2' }]);
  loop2.nativeCompacted({ key: 'k2:0', summary: 'Native AB', prefixIds: ['a', 'b'] });
  const after2 = loop2.sync([
    { id: 'k2:0', role: 'compactionSummary', content: 'Native AB', replacement: loop2.replacementFor('k2:0') },
    raw2[2],
    raw2[3],
  ]);
  assert.equal(after2[0].text, 'Native AB');
  assert.deepEqual(after2[1].messages?.map((m) => m.content), ['C']);
  assert.deepEqual(loop2.recover(after2[0].id).map((m) => m.content), ['A', 'B']);
});

function compactAcrossDeletedFold(o: ContextOptions) {
  const parent = new PenroLoop(o);
  const raw = ['intro', 'excluded-source', 'deleted-tail', 'independent'].map(content => ({
    id: `${content}:0`, role: 'assistant', content,
  }));
  const [, a, b, c] = parent.sync(raw);
  const [, folded, live] = parent.replace([
    { start_id: a.id, end_id: b.id, text: 'excluded-fold' },
    { start_id: c.id, text: 'live' },
  ]).messages;
  parent.replace([{ start_id: folded.id, text: null }]);
  parent.nativeCompacted({ key: 'native:0', summary: 'checkpoint', prefixIds: [raw[0].id, raw[1].id] });
  const native = parent.replacementFor('native:0')!;
  const host = [{ id: 'native:0', role: 'compactionSummary', content: 'checkpoint', replacement: native }, ...raw.slice(2)];
  parent.sync(host);
  return { parent, raw, host, a, b, folded, live, native };
}

test('a full fork across a deleted fold keeps the native summary and the deletion, not the excluded history', t => {
  const o = session(t);
  const { parent, raw, host, a, b, folded, live, native } = compactAcrossDeletedFold(o);
  const directory = join(o.workspace, 'child');
  const child = parent.fork({ ...o, session: 'child', directory, point: {} });
  assert.deepEqual(child.view().map(n => n.id), [native, live.id]);
  assert.deepEqual(child.sync(host).map(n => n.text), ['checkpoint', live.text]);
  assert.deepEqual(child.sources(native), [raw[0]]);
  assert.deepEqual(child.sources(live.id), [raw[3]]);
  assert.deepEqual(child.historicalNode(b.id)?.messages, [raw[2]]);
  assert.equal(child.historicalNode(a.id), undefined);
  assert.equal(child.historicalNode(folded.id), undefined);
  for (const name of ['history.jsonl', 'history.txt'])
    assert.doesNotMatch(readFileSync(join(directory, name), 'utf8'), /excluded-/);
});

test('a Pi-style fork through a post-compaction entry preserves the deletion but not later messages', t => {
  const o = session(t);
  const { parent, host, live, native } = compactAcrossDeletedFold(o);
  const entry = { id: 'after-cut:0', role: 'assistant', content: 'boundary' };
  const prefix = [...host, entry];
  const [, , end, future] = parent.sync([...prefix, { id: 'later:0', role: 'user', content: 'excluded-future' }]);
  const [, rewrite] = parent.replace([{ start_id: live.id, text: 'excluded-rewrite' }]).messages;
  const directory = join(o.workspace, 'child');
  const child = new PenroLoop(o).fork({ ...o, session: 'child', directory, point: { through: entry.id } });
  assert.deepEqual(child.view().map(n => n.id), [native, live.id, end.id]);
  assert.deepEqual(child.sync(prefix).map(n => n.id), [native, live.id, end.id]);
  for (const later of [future, rewrite]) assert.equal(child.historicalNode(later.id), undefined);
  for (const name of ['history.jsonl', 'history.txt'])
    assert.doesNotMatch(readFileSync(join(directory, name), 'utf8'), /excluded-/);

  const descendant = child.fork({
    ...o, session: 'descendant', directory: join(o.workspace, 'descendant'),
    point: { commit: child.history().at(-1), through: live.id },
  });
  assert.deepEqual(descendant.sync(host).map(n => n.id), [native, live.id]);
  assert.equal(descendant.historicalNode(end.id), undefined);
});

test('a partial fold must stay isolated until its dependent fold is deleted, including transferred cues', t => {
  const o = session(t);
  const parent = new PenroLoop(o);
  const raw = ['excluded-cue', 'tail', 'other', 'recipient'].map(id => ({ id, role: 'assistant', content: id }));
  const [a, b, c, d] = parent.sync(raw);
  const [fold] = parent.replace([{ start_id: a.id, end_id: b.id, text: 'inner' }]).messages;
  const [outer] = parent.replace([{ start_id: fold.id, end_id: c.id, text: 'outer' }]).messages;
  parent.sync(raw.slice(1));
  const options = { ...o, session: 'child', directory: join(o.workspace, 'child'), point: {} };
  assert.throws(() => parent.fork(options), /spanning the historical boundary/);
  const [recipient] = parent.replace([
    { start_id: outer.id, text: null },
    { start_id: d.id, text: 'remaining' },
  ]).messages;
  assert.match(recipient.text!, /excluded-cue/);
  const child = parent.fork(options);
  assert.deepEqual(child.sync(raw.slice(1)).map(n => n.text), ['remaining']);
  assert.doesNotMatch(readFileSync(join(options.directory, 'history.jsonl'), 'utf8'), /excluded-cue/);
});

for (const reused of [false, true]) {
  test(`a split deleted checkpoint cannot turn a pending tool into a deletion (reused ID: ${reused})`, t => {
    const o = session(t);
    const parent = new PenroLoop(o);
    const earlier = { id: 'earlier', role: 'assistant', content: 'earlier replace', calls: ['wire'] };
    const retained = reused ? [earlier] : [];
    if (reused) {
      const [old] = parent.sync([{ id: 'old', role: 'assistant', content: 'obsolete' }, earlier]);
      parent.replace([{ start_id: old.id, text: null }], 'wire');
    }
    const prefix = { id: 'prefix', role: 'assistant', content: 'prefix' };
    const pending = { id: 'pending', role: 'assistant', content: 'ordinary tool', calls: ['wire'] };
    parent.sync([...retained, prefix, pending]);
    parent.nativeCompacted({ key: 'checkpoint', summary: 'native', prefixIds: [prefix.id, pending.id] });
    parent.replace([{ start_id: parent.replacementFor('checkpoint')!, text: null }]);
    assert.deepEqual(parent.sync([...retained, pending]), []);

    const directory = join(o.workspace, 'child');
    assert.throws(() => parent.fork({ ...o, session: 'child', directory, point: {} }), /spanning the historical boundary/);
    assert.ok(!existsSync(directory));
    const result = { id: 'result', role: 'toolResult', content: 'done', resultFor: 'wire' };
    assert.deepEqual(parent.sync([...retained, pending, result]).flatMap(n => n.messages ?? []), [pending, result]);
  });
}

test('a split hosted summary cannot become a deletion of its incomplete call', t => {
  const o = session(t);
  const parent = new Runtime(o.session, o.directory, o.workspace);
  const pending = { id: 'pending', role: 'assistant', content: 'replace', calls: ['wire'] };
  const [first] = parent.sync([{ id: 'first', role: 'assistant', content: 'old' }, pending]);
  const [summary] = parent.replace([
    { start_id: first.id, end_id: '@end', replacement_markdown: 'fold' },
  ], undefined, 'wire').messages;
  parent.replace([{ start_id: summary.id, end_id: summary.id, replacement_file: null }]);
  assert.deepEqual(parent.sync([pending]), []);
  const directory = join(o.workspace, 'child');
  assert.throws(() => parent.fork({ session: 'child', directory, point: {} }), /spanning the historical boundary/);
  assert.ok(!existsSync(directory));
});

test('a legacy tool block with a missing call ID cannot be flattened into a deletion', t => {
  const o = session(t);
  const parent = new PenroLoop(o);
  const pending: Message = {
    id: 'pending', role: 'assistant', calls: [], content: [{ type: 'tool_call', name: 'read' }],
  };
  const [first, last] = parent.sync([{ id: 'first', role: 'assistant', content: 'old' }, pending]);
  const [fold] = parent.replace([{ start_id: first.id, end_id: last.id, text: 'fold' }]).messages;
  parent.replace([{ start_id: fold.id, text: null }]);
  assert.deepEqual(parent.sync([pending]), []);

  const directory = join(o.workspace, 'child');
  assert.throws(() => parent.fork({ ...o, session: 'child', directory, point: {} }), /spanning the historical boundary/);
  assert.ok(!existsSync(directory));
});

for (const nested of [false, true]) test(`a deleted partial fold cannot inherit an appended correction, nested: ${nested}`, t => {
  const o = session(t);
  const parent = new PenroLoop({ ...o, preset: 'experimental' });
  const [earlier, tail] = ['excluded-correction-target', 'anchor'].map(id => ({ id, role: 'assistant', content: id }));
  const [first] = parent.sync([earlier, tail]);
  const [summary] = parent.replace([{ start_id: first.id, text: 'earlier' }]).messages;
  const correction = parent.replace([{ start_id: summary.id, text: 'private correction', correction: true }]).messages.at(-1)!;
  const end = nested
    ? parent.replace([{ start_id: correction.id, text: 'rewrite', override: true }]).messages.at(-1)!
    : correction;
  const [fold] = parent.replace([{ start_id: summary.id, end_id: end.id, text: 'fold' }]).messages;
  parent.replace([{ start_id: fold.id, text: null }]);
  assert.deepEqual(parent.sync([tail]), []);

  const directory = join(o.workspace, 'child');
  assert.throws(() => parent.fork({ ...o, session: 'child', directory, point: {} }), /spanning the historical boundary/);
  assert.ok(!existsSync(directory));
});

test('a deleted partial fold is still rejected when archived as a materialized dependency', t => {
  const o = session(t);
  const parent = new PenroLoop(o);
  const [a, b] = parent.sync(['a', 'b'].map(id => ({ id, role: 'assistant', content: id })));
  const [, live] = parent.replace([{ start_id: b.id, text: 'live' }]).messages;
  const [fold] = parent.replace([{ start_id: a.id, end_id: live.id, text: 'fold' }]).messages;
  parent.replace([{ start_id: fold.id, text: null }]);
  assert.deepEqual(parent.sync([live, fold].map(n => ({
    id: `published-${n.id}`, role: 'user', content: n.text!, replacement: n.id,
  }))), []);
  const directory = join(o.workspace, 'child');
  assert.throws(() => parent.fork({ ...o, session: 'child', directory, point: {} }), /spanning the historical boundary/);
  assert.ok(!existsSync(directory));
});

test('a failed staged reservation leaves the live tail and ID counter unchanged', (t) => {
  const o = session(t);
  const rt = new Runtime(o.session, o.directory, o.workspace);
  const [first] = rt.sync([{ id: 'one', role: 'user', content: 'raw' }]);
  const next = rt.nextSummaryId(0);
  const publish = rt.storage.publish.bind(rt.storage);
  rt.storage.publish = () => { throw new Error('ENOSPC'); };
  const stage = () => rt.replace(
    [{ start_id: first.id, end_id: first.id, replacement_markdown: 'candidate' }],
    undefined, undefined, '', false, undefined, true,
  );
  assert.throws(stage, /ENOSPC/);
  assert.equal(rt.nextSummaryId(0), next);
  rt.storage.publish = publish;
  const candidate = stage();
  assert.equal(candidate.messages[0].id, next);
  assert.equal(rt.view()[0].id, first.id);
  const reopened = new Runtime(o.session, o.directory, o.workspace);
  assert.equal(reopened.view()[0].id, first.id);
  assert.equal(reopened.nextSummaryId(0), rt.nextSummaryId(0));
  assert.notEqual(rt.nextSummaryId(0), next);
});

test('staged adoption still succeeds when the derived history cannot be refreshed', (t) => {
  const o = session(t);
  const loop = new PenroLoop(o);
  const [first] = loop.sync([
    { id: 'one', role: 'user', content: 'old' },
    { id: 'latest', role: 'user', content: 'keep' },
    { id: 'two', role: 'assistant', content: 'replace', calls: ['replace'] },
  ]);
  const staged = stagedReplacements.get(loop)!;
  const plan = staged.prepare([{ start_id: first.id, text: 'retained' }], 'replace');
  const history = join(o.directory, 'history.txt');
  rmSync(history);
  mkdirSync(history);
  staged.adopt(plan);
  assert.equal(loop.receipts.replace, plan.receipt);
  assert.equal(new Runtime(o.session, o.directory, o.workspace).receipts.replace, plan.receipt);
});

test('transient disk failure during sync rolls back memory and post-commit refresh errors do not fail replace', (t) => {
  const o = session(t);
  const rt = new Runtime(o.session, o.directory, o.workspace);
  rt.sync([
    { id: 'm1', role: 'user', content: 'one' },
    { id: 'm2', role: 'assistant', content: 'two' },
  ]);
  const origAppend = rt.storage.append.bind(rt.storage);
  let failOnce = true;
  rt.storage.append = (state, added) => {
    if (failOnce) {
      failOnce = false;
      throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    }
    return origAppend(state, added);
  };
  const three: Message[] = [
    { id: 'm1', role: 'user', content: 'one' },
    { id: 'm2', role: 'assistant', content: 'two' },
    { id: 'm3', role: 'user', content: 'three' },
  ];
  assert.throws(() => rt.sync(three), /ENOSPC/);
  assert.equal(rt.view().length, 2, 'in-memory state must remain unchanged after failed disk write');
  rt.sync(three);
  const reopened = new Runtime(o.session, o.directory, o.workspace);
  assert.equal(reopened.view().length, 3, 'retry after transient failure must persist and reopen cleanly');

  // Post-commit refreshOrganization failure (e.g. history.txt temporarily blocked) must not fail an already-committed replace.
  const o2 = session(t);
  const loop = new PenroLoop(o2);
  const [n1] = loop.sync([
    { id: 'u1', role: 'user', content: 'old' },
    { id: 'u2', role: 'user', content: 'latest' },
  ]);
  const origReplace = loop.replace.bind(loop);
  // Ensure history.txt exists for pre-commit span lookup, then block it is unnecessary — verify normal commit + renderMessages order:
  const res = origReplace([{ start_id: n1.id, text: 'compact' }]);
  assert.match(res.messages[0].text!, /^compact\n<penro_directory>/);
  // Also verify renderMessages preserves original host order across multiple summaries.
  const originals = new Map<string, string>();
  const nodes = [];
  for (let i = 0; i < 40; i++) {
    const id = `m${i}`;
    originals.set(id, id);
    if (i % 5 === 0) nodes.push({ id: `x${i}`, text: `S${i}`, sources: [], complete: true });
    else nodes.push({ id: `r${i}`, sources: [], complete: true, messages: [{ id, role: 'user', content: id }] });
  }
  const rendered = renderMessages(nodes, originals, (n) => n.text!);
  assert.equal(rendered.length, 40);
  assert.equal(rendered[0], 'S0');
  assert.equal(rendered[1], 'm1');
  assert.equal(rendered[5], 'S5');
  assert.equal(rendered[39], 'm39');
  // Verify unreadable post-commit history.txt dir cannot break experimental tail correction either.
  const o3 = { ...session(t), preset: 'experimental' as const };
  const exp = new PenroLoop(o3);
  const [e1] = exp.sync([
    { id: 'e1', role: 'user', content: 'first' },
    { id: 'e2', role: 'user', content: 'latest' },
  ]);
  const s1 = exp.replace([{ start_id: e1.id, text: 'base summary' }]).messages[0];
  rmSync(join(o3.directory, 'history.txt'), { force: true });
  mkdirSync(join(o3.directory, 'history.txt'));
  const corr = exp.replace([{ start_id: s1.id, text: 'clarification', correction: true }]);
  assert.ok(corr.messages.some((n) => n.text?.includes('clarification')));
});

test('PenroLoop.preview matches sync parity without mutating state, archive files, counters, or next IDs', (t) => {
  const normalize = (nodes: ReturnType<PenroLoop['view']>, dir: string) =>
    nodes.map((n) => (n.text === undefined ? n : { ...n, text: n.text.replaceAll(dir, '<DIR>') }));
  const snapshotFiles = (dir: string) => {
    const out: Record<string, string> = {};
    for (const name of ['history.jsonl', 'active.json', 'history.txt']) {
      const path = join(dir, name);
      if (existsSync(path)) out[name] = readFileSync(path, 'utf8');
    }
    return out;
  };

  // 1. Parity across summaries, deletions, nested folds, pending tool completion, revisions, and trailing unsaved turns.
  const oA = session(t);
  const oB = session(t);
  const loopA = new PenroLoop(oA);
  const loopB = new PenroLoop(oB);

  const initial = [
    { id: 'u1', role: 'user' as const, content: 'turn 1' },
    { id: 'a1', role: 'assistant' as const, content: 'reply 1', calls: ['c1'] },
    { id: 't1', role: 'toolResult' as const, content: 'result 1', resultFor: 'c1' },
    { id: 'u2', role: 'user' as const, content: 'turn 2' },
    { id: 'a2', role: 'assistant' as const, content: 'reply 2' },
    { id: 'u3', role: 'user' as const, content: 'turn 3' },
    { id: 'a3', role: 'assistant' as const, content: 'pending call', calls: ['c3'] },
  ];

  for (const loop of [loopA, loopB]) {
    const synced = loop.sync(initial);
    // Summarize u1+a1/t1 and delete u2, then fold with a2.
    const step1 = loop.replace([
      { start_id: synced[0].id, end_id: synced[1].id, text: 'Summary 1' },
      { start_id: synced[2].id, end_id: synced[2].id, text: null },
    ]);
    loop.replace([{ start_id: step1.messages[0].id, end_id: step1.messages[1].id, text: 'Folded 1+2' }]);
  }

  const probe = [
    ...initial.slice(0, 6),
    { id: 'a3', role: 'assistant' as const, content: 'pending call', calls: ['c3'] },
    { id: 't3', role: 'toolResult' as const, content: 'completed in preview only', resultFor: 'c3' },
    { id: 'u4', role: 'user' as const, content: 'unsaved side request' },
  ];

  const filesBefore = snapshotFiles(oA.directory);
  const viewBefore = loopA.view();
  const historyBefore = loopA.history();
  const receiptsBefore = loopA.receipts;
  const statusBefore = loopA.status();

  const preview1 = loopA.preview(probe);
  const preview2 = loopA.preview(probe);
  const syncedB = loopB.sync(probe);

  assert.deepEqual(normalize(preview1, oA.directory), normalize(syncedB, oB.directory));
  assert.deepEqual(preview2, preview1);
  assert.deepEqual(snapshotFiles(oA.directory), filesBefore, 'preview must not write archive or derived files');
  assert.deepEqual(loopA.view(), viewBefore, 'preview must not mutate active view or pending tail');
  assert.deepEqual(loopA.history(), historyBefore);
  assert.deepEqual(loopA.receipts, receiptsBefore);
  assert.deepEqual(loopA.status(), statusBefore);

  // Mutating returned preview nodes must not leak into runtime state.
  preview1[0].sources.push('tampered');
  const tailNode = preview1.at(-1)!;
  tailNode.messages![0].content = 'mutated';
  assert.deepEqual(loopA.view(), viewBefore);
  assert.deepEqual(normalize(loopA.preview(probe), oA.directory), normalize(syncedB, oB.directory));

  // Invalid inputs must fail with the same error and leave state/disk untouched.
  assert.throws(() => loopA.preview([{ id: '', role: 'user', content: 'bad' }]), /Expected unique stable message IDs/);
  assert.throws(
    () => loopA.preview([{ id: 'dup', role: 'user', content: 'a' }, { id: 'dup', role: 'user', content: 'b' }]),
    /Expected unique stable message IDs/,
  );
  assert.deepEqual(snapshotFiles(oA.directory), filesBefore);
  assert.deepEqual(loopA.view(), viewBefore);

  // Revised content for an already-synced message ID matches sync() parity without modifying live state.
  const revisedProbe = [
    ...initial.slice(0, 5),
    { id: 'u3', role: 'user' as const, content: 'turn 3 (revised)' },
    initial[6],
  ];
  const oRev = session(t);
  const loopRev = new PenroLoop(oRev);
  const revSynced = loopRev.sync(initial);
  const revStep1 = loopRev.replace([
    { start_id: revSynced[0].id, end_id: revSynced[1].id, text: 'Summary 1' },
    { start_id: revSynced[2].id, end_id: revSynced[2].id, text: null },
  ]);
  loopRev.replace([{ start_id: revStep1.messages[0].id, end_id: revStep1.messages[1].id, text: 'Folded 1+2' }]);
  assert.deepEqual(normalize(loopA.preview(revisedProbe), oA.directory), normalize(loopRev.sync(revisedProbe), oRev.directory));
  assert.deepEqual(snapshotFiles(oA.directory), filesBefore);
  assert.deepEqual(loopA.view(), viewBefore);

  // Provisional preview IDs are not consumed: completing the tail and syncing U reuses the same next ID with zero trace of u4.
  const previewTailId = preview1.at(-1)!.id;
  const actualAfter = loopA.sync([
    ...initial,
    { id: 't3-real', role: 'toolResult', content: 'real result', resultFor: 'c3' },
    { id: 'u5', role: 'user', content: 'real next turn' },
  ]);
  assert.equal(actualAfter.at(-1)!.id, previewTailId);
  assert.equal(actualAfter.some((n) => n.messages?.some((m) => m.id === 'u4' || m.id === 't3')), false);

  // 2. Native compaction + fork parity.
  const oC = session(t);
  const oD = session(t);
  const loopC = new PenroLoop(oC);
  const loopD = new PenroLoop(oD);
  const natBase = [
    { id: 'n1', role: 'user' as const, content: 'alpha' },
    { id: 'n2', role: 'assistant' as const, content: 'beta' },
    { id: 'n3', role: 'user' as const, content: 'gamma' },
  ];
  for (const loop of [loopC, loopD]) {
    loop.sync(natBase);
    loop.nativeCompacted({ key: 'nc:0', summary: 'native alpha', prefixIds: ['n1'] });
  }
  const natProbe = [...natBase, { id: 'n4', role: 'assistant' as const, content: 'unsaved delta' }];
  const natFilesBefore = snapshotFiles(oC.directory);
  assert.deepEqual(loopC.preview(natProbe), loopD.sync(natProbe));
  assert.deepEqual(snapshotFiles(oC.directory), natFilesBefore);

  // Forked child previewing an excluded part must keep fork isolation and zero disk writes.
  const childDir = join(session(t).directory, 'child');
  const child = loopC.fork({ session: 'child-preview', directory: childDir, workspace: oC.workspace, point: {} });
  const childFilesBefore = snapshotFiles(childDir);
  const childPreview = child.preview([...natBase, { id: 'n5', role: 'user', content: 'aside question' }]);
  assert.equal(childPreview.at(-1)!.messages![0].id, 'n5');
  assert.deepEqual(snapshotFiles(childDir), childFilesBefore);

  // 3. Repeated preview on a large unseen suffix writes zero bytes and stays fast.
  const oPerf = session(t);
  const perfLoop = new PenroLoop(oPerf);
  perfLoop.sync([{ id: 'p0', role: 'user', content: 'seed' }]);
  const perfFilesBefore = snapshotFiles(oPerf.directory);
  const bigSuffix = [
    { id: 'p0', role: 'user' as const, content: 'seed' },
    ...Array.from({ length: 200 }, (_, i) => ({
      id: `extra-${i}`,
      role: (i % 2 === 0 ? 'assistant' : 'user') as 'assistant' | 'user',
      content: `payload ${i}`,
    })),
  ];
  const t0 = performance.now();
  for (let i = 0; i < 10; i++) {
    const out = perfLoop.preview(bigSuffix);
    assert.equal(out.length, 201);
  }
  assert.ok(performance.now() - t0 < 2000, 'repeated preview over 200 unseen messages must stay fast');
  assert.deepEqual(snapshotFiles(oPerf.directory), perfFilesBefore);
});

test('projection and token memoization keep mutable nodes uncached, honor custom estimators, and avoid >1024 LRU thrashing', (t) => {
  // 1. External mutable Node objects must never return stale cached token counts.
  const external: Node = { id: 'r000001', sources: [], complete: true, text: 'hello' };
  const tok1 = estimateNodeTokens(external);
  external.text = 'hello world with many more distinct tokens for measurement';
  const tok2 = estimateNodeTokens(external);
  assert.ok(tok2 > tok1, 'external mutable node must not use WeakMap cache');

  // 2. Custom tokenEstimator must always run and bypass default WeakMap cache.
  let estimatorCalls = 0;
  const oCustom = {
    ...session(t),
    tokenEstimator: (text: string) => {
      estimatorCalls++;
      return Math.max(1, Math.ceil(text.length / 4));
    },
  };
  const customLoop = new PenroLoop(oCustom);
  customLoop.sync([
    { id: 'c1', role: 'user', content: 'alpha' },
    { id: 'c2', role: 'assistant', content: 'beta' },
  ]);
  customLoop.recordUsage({ input: 5000, output: 100, cached: 4000 });
  customLoop.buildTransientNotice(true);
  const callsAfterFirst = estimatorCalls;
  customLoop.recordUsage({ input: 5500, output: 100, cached: 4500 });
  customLoop.buildTransientNotice(true);
  assert.ok(estimatorCalls > callsAfterFirst, 'custom tokenEstimator must not be bypassed by default WeakMap cache');

  // 3. Key-order differences and toJSON methods in messages preserve exact JSON equality semantics in reconcile().
  const oEq = session(t);
  const eqLoop = new PenroLoop(oEq);
  const baseMsg: Message = { id: 'k1', role: 'user', content: 'same', isError: false };
  const [nBase] = eqLoop.sync([baseMsg]);
  // Reordered keys (content before role) serialize differently in JSON.stringify; ensure reconcile handles both cleanly.
  const reordered = { id: 'k1', content: 'same', role: 'user', isError: false } as Message;
  const [nReordered] = eqLoop.sync([reordered]);
  assert.notEqual(nReordered.id, nBase.id, 'different JSON serialization must not alias via equalFlatMessage');
  // Identical key order and primitive values reuse the existing node ID without re-adding.
  const [nSame] = eqLoop.sync([{ id: 'k1', role: 'user', content: 'same', isError: false }]);
  assert.equal(nSame.id, nBase.id);

  // 4. Deep nested fold DAG (120 levels) resolves original messages iteratively in left-to-right order.
  const oDeep = session(t);
  const deepLoop = new PenroLoop(oDeep);
  const deepMsgs: Message[] = [
    ...Array.from({ length: 121 }, (_, i) => ({
      id: `d${i}`,
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `step ${i}`,
    })),
    { id: 'd-tail', role: 'user', content: 'protected tail' },
  ];
  let view = deepLoop.sync(deepMsgs);
  for (let i = 0; i < 120; i++) {
    view = deepLoop.replace([{ start_id: view[0].id, end_id: view[1].id, text: `fold ${i}` }]).messages;
  }
  const recovered = deepLoop.recover(view[0].id);
  assert.equal(recovered.length, 121);
  assert.equal(recovered[0].id, 'd0');
  assert.equal(recovered[120].id, 'd120');

  // 5. >1024 nodes (exceeding the 1024-entry text LRU) must not thrash BPE on repeated buildTransientNotice calls.
  const oBig = { ...session(t), usableWindow: 400000 };
  const bigLoop = new PenroLoop(oBig);
  const bigMsgs: Message[] = Array.from({ length: 1100 }, (_, i) => ({
    id: `b${i}`,
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `turn ${i}: alpha beta gamma delta ${i}`,
  }));
  bigLoop.sync(bigMsgs);
  bigLoop.recordUsage({ input: 60000, output: 100, cached: 50000 });
  bigLoop.buildTransientNotice(true); // warm node token cache once
  const tStart = performance.now();
  for (let r = 0; r < 5; r++) {
    bigLoop.recordUsage({ input: 60500 + r * 100, output: 100, cached: 50000 });
    bigLoop.buildTransientNotice(true);
  }
  assert.ok(performance.now() - tStart < 500, 'repeated notices past 1024 nodes must hit WeakMap without BPE thrash');
});

test('a descendant fork at an earlier post-compaction endpoint keeps deletions across skipped ancestor commits', (t) => {
  const o = session(t);
  const parent = new PenroLoop(o);
  const raw = ['intro', 'excluded-source', 'deleted-tail', 'independent', 'request'].map((content) => ({
    id: `${content}:0`,
    role: 'assistant',
    content,
  }));
  const [, a, b, c] = parent.sync(raw);
  const [, fold] = parent.replace([
    { start_id: a.id, end_id: b.id, text: 'excluded-fold' },
    { start_id: c.id, text: 'live' },
  ]).messages;
  parent.replace([{ start_id: fold.id, text: null }]);
  parent.nativeCompacted({ key: 'native:0', summary: 'checkpoint', prefixIds: [raw[0].id, raw[1].id] });
  const compacted = [{ id: 'native:0', role: 'compactionSummary', content: 'checkpoint', replacement: parent.replacementFor('native:0') }, ...raw.slice(2)];
  const after = { id: 'after:0', role: 'assistant', content: 'after' };
  const later = [
    { id: 'continue:0', role: 'user', content: 'continue' },
    { id: 'later:0', role: 'assistant', content: 'later' },
  ];
  parent.sync([...compacted, after, ...later]);

  const childOpts = { ...o, session: 'child', directory: join(o.workspace, 'child') };
  parent.fork({ ...childOpts, point: {} });
  const reopenedChild = new PenroLoop(childOpts);
  const expectedAtAfter = parent.at({ through: after.id }).map((n) => n.id);
  assert.deepEqual(reopenedChild.at({ through: after.id }).map((n) => n.id), expectedAtAfter);
  assert.deepEqual(reopenedChild.at({ through: after.id }).map((n) => n.text?.split('\n')[0] ?? n.messages?.[0].content), [
    'checkpoint',
    'live',
    'request',
    'after',
  ]);

  const grandDir = join(o.workspace, 'grand');
  const grand = reopenedChild.fork({ ...o, session: 'grand', directory: grandDir, point: { through: after.id } });
  assert.deepEqual(grand.view().map((n) => n.id), expectedAtAfter);
  assert.equal(grand.historicalNode(a.id), undefined);
  assert.equal(grand.historicalNode(fold.id), undefined);
  for (const name of ['history.jsonl', 'history.txt']) {
    assert.doesNotMatch(readFileSync(join(grandDir, name), 'utf8'), /excluded-/);
  }
});

test('a copied ancestor after skipped commits preserves pre-existing deletions at earlier endpoints', (t) => {
  const o = session(t);
  const parent = new PenroLoop(o);
  const [intro, a, b, c, d] = ['intro', 'A', 'B', 'C', 'D'].map((id) => ({ id, role: 'assistant', content: id }));
  const call = { id: 'call', role: 'assistant', content: 'calling', calls: ['wire'] };
  const result = { id: 'result', role: 'toolResult', content: 'done', resultFor: 'wire' };
  const [, del] = parent.sync([intro, a, call]);
  parent.replace([{ start_id: del.id, text: null }]);
  parent.nativeCompacted({ key: 'native', summary: 'checkpoint', prefixIds: [intro.id] });
  const raw = [
    { id: 'native', role: 'compactionSummary', content: 'checkpoint', replacement: parent.replacementFor('native') },
    a,
    call,
    result,
    b,
    c,
  ];
  const view = parent.sync(raw);
  parent.replace([{ start_id: view.find((n) => n.messages?.[0].id === 'B')!.id, text: 'summary' }]);
  parent.sync([...raw, d]);

  const childOpts = { ...o, session: 'child', directory: join(o.workspace, 'child') };
  parent.fork({ ...childOpts, point: { through: 'D' } });
  const child = new PenroLoop(childOpts);
  const point = { through: 'B' };
  const expected = parent.at(point).map((n) => n.text?.split('\n')[0] ?? n.messages?.[0].id);
  assert.deepEqual(child.at(point).map((n) => n.text?.split('\n')[0] ?? n.messages?.[0].id), expected);

  const grand = child.fork({ ...o, session: 'grand', directory: join(o.workspace, 'grand'), point });
  assert.deepEqual(grand.view().map((n) => n.text?.split('\n')[0] ?? n.messages?.[0].id), expected);
  assert.deepEqual(grand.sync(raw.slice(0, -1)).map((n) => n.text?.split('\n')[0] ?? n.messages?.[0].id), expected);
});

test('explicit commit and summary forks preserve the parent ID high-water mark', (t) => {
  const o = session(t);
  const parent = new PenroLoop(o);
  const [a, b] = parent.sync([
    { id: 'A', role: 'assistant', content: 'A' },
    { id: 'B', role: 'assistant', content: 'B' },
  ]);
  const { commit, messages: [x] } = parent.replace([{ start_id: a.id, text: 'X' }]);
  const [discarded] = parent.replace([{ start_id: x.id, text: 'discarded' }]).messages;

  for (const [name, point] of [
    ['commit-only', { commit }],
    ['commit-through', { commit, through: b.id }],
    ['summary-through', { through: x.id }],
  ] as const) {
    const child = parent.fork({ ...o, session: name, directory: join(o.workspace, name), point });
    const [created] = child.replace([{ start_id: x.id, text: 'child-summary' }]).messages;
    assert.notEqual(created.id, discarded.id);
    assert.equal(child.historicalNode(discarded.id), undefined);
    const inherited = publicMessage({
      id: `inherited-${name}`,
      role: 'user',
      content: [{ type: 'text', text: discarded.text! }],
      source: { kind: 'penro-loop', replacementId: discarded.id },
    }, child);
    assert.equal(inherited.replacement, undefined);
  }
});
