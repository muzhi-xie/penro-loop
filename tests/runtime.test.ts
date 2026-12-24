import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { appendFileSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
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

for (const hosted of [false, true]) {
  test(`projected forks require the target of a ${hosted ? 'hosted' : 'plain'} correction`, (t) => {
    const o = { ...session(t), preset: 'experimental' as const };
    const parent = new PenroLoop(o);
    const source = { id: 'source', role: 'assistant', content: 'private-source' };
    const tail = { id: 'tail', role: 'user', content: 'tail' };
    const [a] = parent.sync([source, tail]);
    const summary = parent.replace([{ start_id: a.id, text: 'private-summary' }]).messages[0];
    const rows: Message[] = [source, tail];
    if (hosted) {
      rows.push({ id: 'invocation', role: 'assistant', content: 'private-arguments', calls: ['c'] });
      parent.sync(rows);
    }
    const correction = parent.replace(
      [{ start_id: summary.id, text: 'private-note', correction: true }],
      hosted ? 'c' : undefined,
    );
    const note = correction.messages.at(-1)!;
    if (hosted) {
      rows.push({ id: 'receipt', role: 'user', content: `<penro_receipt>${correction.receipt}</penro_receipt>` });
      parent.sync(rows);
    }
    const folded = parent.replace([{ start_id: note.id, text: 'private-fold', override: true }]);
    for (const legacy of [false, true]) {
      if (legacy) {
        const file = join(o.directory, 'history.jsonl');
        writeFileSync(file, readFileSync(file, 'utf8').replaceAll(`,"correctionTarget":"${summary.id}"`, ''));
      }
      const reopened = new PenroLoop(o);
      const fork = (name: string, messages: Message[]) => {
        const session = name + (legacy ? '-old' : '');
        const options = { ...o, session, directory: join(o.workspace, session) };
        reopened.fork({ ...options, point: { commit: folded.commit }, messages });
        return new PenroLoop(options);
      };
      const kept = fork('kept', rows);
      assert.match(kept.historicalNode(note.id)!.text!, /private-note/);
      assert.ok(kept.view().some((node) => node.text?.startsWith('private-fold')));
      const nested = kept.fork({
        ...o, session: 'nested', directory: join(kept.archive, 'nested'), point: {}, messages: rows.slice(1),
      });
      assert.deepEqual(nested.view().map((node) => node.messages?.[0].id), ['tail']);
      const dropped = fork('dropped', rows.slice(1));
      assert.deepEqual(dropped.view().map((node) => node.messages?.[0].id), ['tail']);
      assert.equal(dropped.historicalNode(note.id), undefined);
      assert.deepEqual(dropped.receipts, {});
      assert.doesNotMatch(readFileSync(join(dropped.archive, 'history.jsonl'), 'utf8'), /private-|penro_receipt/);
    }
  });
}

test('a fork can reopen an earlier edit after a reset without inheriting unrelated facts or metadata', (t) => {
  const o = session(t);
  const root = new Runtime('private-root', join(o.workspace, 'private-root'), o.workspace);
  const call = (id: string): Message => ({ id, role: 'assistant', calls: [id], content: id });
  const [stale] = root.sync([call('private-call')]);
  root.replace([{ start_id: stale.id, end_id: '@end', replacement_markdown: 'private-note' }],
    'private-call', 'private-call', 'private-receipt');
  root.fork({ ...o, point: {} });
  const parent = new Runtime(o.session, o.directory, o.workspace);
  parent.sync([]);
  const [a] = parent.sync([call('a')]);
  const first = parent.replace([{ start_id: a.id, end_id: '@end', replacement_markdown: 'first' }], undefined, 'a');
  parent.sync([call('a'), call('b')]);
  const second = parent.replace([
    { start_id: first.messages[0].id, end_id: '@end', replacement_markdown: 'second' },
  ], undefined, 'b');
  parent.checkout(undefined);
  parent.sync([call('private-future')]);
  const before = readFileSync(join(o.directory, 'history.jsonl'), 'utf8');

  const directory = join(o.workspace, 'child');
  parent.fork({ session: 'child', directory, point: { commit: second.commit } });
  const open = () => new Runtime('child', directory, o.workspace);
  const child = open();
  const rollback = child.appliedEdit('a')?.commit;
  assert.equal(rollback, first.commit);
  child.checkout(rollback);
  assert.deepEqual(child.view(), first.messages);
  assert.deepEqual(child.history(), [first.commit]);
  assert.deepEqual(Object.keys(child.receipts), ['a']);
  assert.deepEqual(child.omittedCalls, []);
  assert.equal(child.storage.readVersion(first.commit).origin?.session, o.session);
  const cache = join(directory, 'active.json');
  unlinkSync(cache);
  const reopened = open();
  assert.deepEqual(reopened.view(), first.messages);
  assert.equal(JSON.parse(readFileSync(cache, 'utf8')).session, 'child');
  const [, next] = reopened.sync([call('a'), { id: 'next', role: 'user', content: 'new' }]);
  assert.ok(Number(next.id.slice(1)) > Number(second.messages[0].id.slice(1)));
  assert.deepEqual(open().view(), reopened.view());
  assert.doesNotMatch(readFileSync(join(directory, 'history.jsonl'), 'utf8'), /private-/);
  assert.equal(readFileSync(join(o.directory, 'history.jsonl'), 'utf8'), before);
});

test('a fork excludes an ancestor with a different revision of a retained raw ID', (t) => {
  const o = session(t);
  const parent = new Runtime(o.session, o.directory, o.workspace);
  const prompt = { id: 'prompt', role: 'user', content: 'question' };
  const call = { id: 'call', role: 'assistant', calls: ['tool'], content: 'private-draft' };
  const [a, pending] = parent.sync([prompt, call]);
  const draft = parent.replace([{ start_id: a.id, end_id: a.id, replacement_markdown: 'summary' }]);
  const [, completed] = parent.sync([
    prompt, { ...call, content: 'published' }, { id: 'result', role: 'toolResult', resultFor: 'tool', content: 'ok' },
  ]);
  assert.equal(completed.id, pending.id);
  const final = parent.replace([{ start_id: completed.id, end_id: completed.id, replacement_markdown: 'done' }]);
  assert.deepEqual(parent.sources(pending.id, draft.commit), [call]);
  const directory = join(o.workspace, 'child');
  parent.fork({ session: 'child', directory, point: { commit: final.commit } });
  const child = new Runtime('child', directory, o.workspace);
  assert.throws(() => child.checkout(draft.commit), /Unknown saved version/);
  assert.equal(child.sources(pending.id)[0].content, 'published');
  assert.doesNotMatch(readFileSync(join(directory, 'history.jsonl'), 'utf8'), /private-draft/);
});

test('an explicit active commit excludes later originals and pending group completions', (t) => {
  const o = session(t);
  const open = () => new Runtime(o.session, o.directory, o.workspace);
  const parent = open();
  const prompt = { id: 'prompt', role: 'user', content: 'question' };
  const call = { id: 'call', role: 'assistant', calls: ['c'], content: 'pending' };
  const [first, pending] = parent.sync([prompt, call]);
  const { commit } = parent.replace([{ start_id: first.id, end_id: first.id, replacement_markdown: 'X' }]);
  const rows = [
    prompt, call, { id: 'result', role: 'toolResult', resultFor: 'c', content: 'result' },
    { id: 'late', role: 'user', content: 'later' },
  ];
  const live = parent.sync(rows);
  assert.equal(live[1].id, pending.id);
  for (const runtime of [parent, open()]) {
    assert.deepEqual(runtime.sources(pending.id, commit), [call]);
    assert.throws(() => runtime.sources(live[2].id, commit), /Unknown message node/);
    assert.deepEqual(runtime.sources(pending.id), rows.slice(1, 3));
    assert.deepEqual(runtime.preview(rows, commit), live);
    assert.deepEqual(runtime.sync(rows), live);
  }
});

test('hidden revisions win over changed content and exact matches on other branches', (t) => {
  const o = session(t);
  const original: Message[] = [
    { id: 'photo', role: 'user', content: [{ type: 'image', data: 'original' }] },
    { id: 'removed', role: 'assistant', content: 'deleted' },
  ];
  const changed = original.map((m) => ({ ...m, content: 'changed-' + m.id }));
  const runtime = new Runtime(o.session, o.directory, o.workspace);
  const [image, removed] = runtime.sync(original);
  const first = runtime.replace([
    { start_id: image.id, end_id: image.id, replacement_markdown: 'description' },
    { start_id: removed.id, end_id: removed.id, replacement_file: null },
  ]);
  runtime.checkout(undefined);
  runtime.sync([]);
  runtime.checkout(first.commit);
  assert.deepEqual(runtime.sync(changed), first.messages);
  runtime.checkout(undefined);
  const [other] = runtime.sync(changed);
  const alternative = runtime.replace([{ start_id: other.id, end_id: other.id, replacement_markdown: 'other' }]);

  const reopened = new Runtime(o.session, o.directory, o.workspace);
  reopened.checkout(first.commit);
  assert.deepEqual(reopened.sync(changed), first.messages);
  assert.deepEqual(reopened.sources(first.messages[0].id), original.slice(0, 1));
  assert.deepEqual(reopened.sources(removed.id), original.slice(1));
  assert.deepEqual(reopened.sources(other.id), changed.slice(0, 1));
  const [, next] = reopened.sync([...changed, { id: 'later', role: 'user', content: 'later' }]);
  assert.ok(Number(next.id.slice(1)) > Number(alternative.messages[0].id.slice(1)));
  const directory = join(o.workspace, 'child');
  reopened.fork({ session: 'child', directory, point: { commit: first.commit } });
  const child = new Runtime('child', directory, o.workspace);
  child.sync([]);
  assert.deepEqual(child.sync(changed).map((node) => node.text), ['description']);
  assert.deepEqual(child.sources(image.id), original.slice(0, 1));
  assert.doesNotMatch(readFileSync(join(directory, 'history.jsonl'), 'utf8'), /changed-|later/);
});

test('a call consumed by an edit retains its revision when another branch completes it', (t) => {
  const o = session(t);
  const runtime = new Runtime(o.session, o.directory, o.workspace);
  const call = { id: 'call', role: 'assistant', calls: ['c'], content: 'edit' };
  const [pending] = runtime.sync([call]);
  const edit = runtime.replace([
    { start_id: pending.id, end_id: '@end', replacement_markdown: 'accepted' },
  ], undefined, 'c');
  runtime.checkout(undefined);
  const completed = [call, { id: 'result', role: 'toolResult', resultFor: 'c', content: 'other' }];
  const [other] = runtime.sync(completed);
  const reopened = new Runtime(o.session, o.directory, o.workspace);
  reopened.checkout(edit.commit);
  assert.deepEqual(reopened.sync([call]), edit.messages);
  assert.deepEqual(reopened.sources(edit.messages[0].id), [call]);
  reopened.checkout(undefined);
  assert.deepEqual(reopened.sources(other.id), completed);
});

test('through a raw message uses the head at first appearance, not the current branch', (t) => {
  const o = session(t);
  const open = () => new Runtime(o.session, o.directory, o.workspace);
  const parent = open();
  const raw = ['a', 'b', 'c'].map((id) => ({ id, role: 'user', content: id }));
  const [a] = parent.sync(raw.slice(0, 1));
  const first = parent.replace([{ start_id: a.id, end_id: a.id, replacement_markdown: 'X' }]);
  assert.equal(parent.checkout(undefined), true);
  assert.equal(parent.checkout(undefined), false);
  const [, b] = parent.sync(raw.slice(0, 2));
  parent.checkout(first.commit);
  const [, , c] = parent.sync(raw);
  parent.checkout(undefined);
  const reopened = open();
  assert.deepEqual(reopened.at({ through: c.id }).map((n) => n.id), [first.messages[0].id, b.id, c.id]);
  reopened.checkout(first.commit);
  const point = { through: b.id };
  assert.deepEqual(reopened.at(point).map((n) => n.id), [a.id, b.id]);
  const directory = join(o.workspace, 'child');
  reopened.fork({ session: 'child', directory, point });
  const child = new Runtime('child', directory, o.workspace);
  assert.deepEqual(child.view(), [a, b]);
  assert.equal(child.historicalNode(first.messages[0].id), undefined);
});

test('native replacements remain resolvable through an older raw boundary in a fork', (t) => {
  const o = session(t);
  const parent = new PenroLoop(o);
  const [a, b, future] = ['a', 'b', 'private-future'].map((id) => ({ id, role: 'user', content: id }));
  const [, boundary] = parent.sync([a, b]);
  parent.nativeCompacted({ key: 'native', summary: 'X', prefixIds: [a.id] });
  const id = parent.replacementFor('native')!;
  const replay = [{ id: 'native', role: 'user', content: 'X', replacement: id }, b];
  parent.sync(replay);
  const child = { ...o, session: 'child', directory: join(o.workspace, 'child') };
  parent.fork({ ...child, point: {} });
  parent.sync([...replay, future]);
  const projected = { ...o, session: 'projected', directory: join(o.workspace, 'projected') };
  parent.fork({ ...projected, point: { commit: parent.history().at(-1) }, messages: replay });
  for (const options of [child, projected]) {
    const reopened = new PenroLoop(options);
    const prefix = reopened.at({ through: boundary.id });
    assert.deepEqual(prefix.map((node) => node.id), [id, boundary.id]);
    assert.deepEqual(reopened.sources(id, prefix[0].commit), [a]);
    assert.equal(prefix[0].text, 'X');
    assert.equal(reopened.replacementFor('native'), id);
    reopened.sync([...replay, { ...future, id: 'late' }]);
    const nested = { ...o, session: options.session + '-nested', directory: options.directory + '-nested' };
    reopened.fork({ ...nested, point: { through: b.id } });
    const grandchild = new PenroLoop(nested);
    assert.deepEqual(grandchild.view().map((node) => node.id), [id, boundary.id]);
    assert.deepEqual(grandchild.sources(id), [a]);
    assert.doesNotMatch(readFileSync(join(nested.directory, 'history.jsonl'), 'utf8'), /private-/);
  }
});

test('storage exposes historical positions and seeds only the selected revisions', (t) => {
  const o = session(t);
  const parent = new Runtime(o.session, o.directory, o.workspace);
  const [a, b, other] = ['a', 'b', 'private'].map((id) => ({ id, role: 'user', content: id }));
  const [first] = parent.sync([a]);
  const x = parent.replace([{ start_id: first.id, end_id: first.id, replacement_markdown: 'X' }]);
  const [, second] = parent.sync([a, b, other]);
  assert.deepEqual(parent.storage.baseThrough(second.id), [first.id, second.id]);
  assert.equal(parent.storage.versionAtNode(first.id, false), undefined);
  assert.equal(parent.storage.versionAtNode(second.id, false), x.commit);
  assert.equal(parent.storage.versionAtNode(x.messages[0].id, true), x.commit);
  const state = parent.storage.load(o.session);
  state.base = parent.storage.baseThrough(second.id);
  state.session = 'child';
  const directory = join(o.workspace, state.session);
  const open = () => new Runtime(state.session, directory, o.workspace);
  const child = open();
  const commit = child.storage.seed(state, parent.storage);
  assert.deepEqual(open().at({ commit }).map((node) => node.id), [x.messages[0].id, second.id]);
  assert.throws(() => child.storage.seed(state, parent.storage), /not empty/);
  assert.doesNotMatch(readFileSync(join(directory, 'history.jsonl'), 'utf8'), /private/);
});

test('reset expands nested host replacement IDs before publication and on old journal replay', (t) => {
  const o = session(t);
  const open = () => new Runtime(o.session, o.directory, o.workspace);
  const parent = open();
  const [a, b] = parent.sync(['a', 'b'].map((id) => ({ id, role: 'user', content: id })));
  const x = parent.replace([{ start_id: a.id, end_id: a.id, replacement_markdown: 'x' }]).messages[0];
  const y = parent.replace([{ start_id: x.id, end_id: b.id, replacement_markdown: 'y' }]);
  const host = [{ id: 'native', role: 'user', content: 'y', replacement: y.messages[0].id }];
  parent.sync(host);
  parent.checkout(undefined);
  assert.deepEqual(parent.view(), [a, b]);
  assert.deepEqual(open().view(), [a, b]);
  parent.checkout(y.commit);
  parent.sync(host);
  appendFileSync(join(o.directory, 'history.jsonl'), '{"kind":"adopt"}\n');
  assert.deepEqual(open().view(), [a, b]);
  assert.deepEqual(JSON.parse(readFileSync(join(o.directory, 'active.json'), 'utf8')).active_ids, [a.id, b.id]);
});

test('adopted calls stay discoverable without publishing prepared edits or alternate previews', (t) => {
  const o = session(t);
  const open = () => new Runtime(o.session, o.directory, o.workspace);
  const runtime = open();
  const call = { id: 'assistant', role: 'assistant', content: 'edit', calls: ['c'] };
  const [pending] = runtime.sync([call]);
  const edit = runtime.prepare([
    { start_id: pending.id, end_id: '@end', replacement_markdown: 'accepted' },
  ], undefined, undefined, 'c');
  assert.equal(runtime.appliedEdit(call.id), undefined);
  assert.equal(open().appliedEdit(call.id), undefined);
  runtime.adopt(edit.commit);
  const receipt = runtime.receipts.c;
  const result = { id: 'result', role: 'toolResult', resultFor: 'c', content: 'complete' };
  const journal = join(o.directory, 'history.jsonl');
  const before = readFileSync(journal, 'utf8');
  assert.deepEqual(runtime.preview([call, result], undefined)[0].messages, [call, result]);
  assert.deepEqual(runtime.view(), edit.messages);
  assert.deepEqual(runtime.sources(pending.id), [call]);
  assert.equal(readFileSync(journal, 'utf8'), before);
  runtime.checkout(undefined);
  const reopened = open();
  const applied = reopened.appliedEdit(call.id)!;
  assert.deepEqual(applied, { commit: edit.commit, call: 'c' });
  applied.call = 'changed';
  assert.equal(reopened.appliedEdit(call.id)?.call, 'c');
  assert.equal(reopened.receiptsAt(edit.commit).c, receipt);
  assert.deepEqual(reopened.preview([call], edit.commit), edit.messages);
  assert.deepEqual(reopened.sources(edit.messages[0].id, edit.commit), [call]);
  assert.deepEqual(reopened.history(), []);
  assert.deepEqual(open().view(), [pending]);
});

test('fork host projection intersects the saved snapshot without copying stale groups or future rows', (t) => {
  const o = session(t);
  const parent = new Runtime(o.session, o.directory, o.workspace);
  const [safe, stale, excluded, boundary, future] = ['safe', 'private-old', 'private-excluded', 'boundary', 'future']
    .map((content, i) => ({ id: String(i), role: 'user', content }));
  const [first] = parent.sync([safe]);
  const ancestor = parent.replace([{ start_id: first.id, end_id: first.id, replacement_markdown: 'kept' }]);
  const [, old, hidden] = parent.sync([safe, stale, excluded, boundary]);
  const latest = parent.replace([{ start_id: old.id, end_id: hidden.id, replacement_markdown: 'private-edit' }]);
  const later = { id: 'later', role: 'user', content: 'shared later' };
  parent.sync([safe, stale, excluded, boundary, later, { id: 'other', role: 'user', content: 'private-later' }]);
  const directory = join(o.workspace, 'child');
  parent.fork({
    session: 'child', directory, point: { commit: latest.commit },
    messages: [safe, { ...stale, content: 'updated' }, boundary, later, future],
  });
  const child = new Runtime('child', directory, o.workspace);
  assert.deepEqual(child.view().map((n) => n.text ?? n.messages?.[0].content), ['kept', 'boundary', 'shared later']);
  assert.deepEqual(child.sources(ancestor.messages[0].id), [safe]);
  assert.ok(child.history().includes(ancestor.commit));
  assert.throws(() => child.checkout(latest.commit), /Unknown saved version/);
  assert.doesNotMatch(readFileSync(join(directory, 'history.jsonl'), 'utf8'), /private-|updated|future/);

  const raw = join(o.workspace, 'raw');
  parent.fork({ session: 'raw', directory: raw, point: { commit: undefined }, messages: [safe, later, future] });
  const unedited = new Runtime('raw', raw, o.workspace);
  assert.deepEqual(unedited.view().map((node) => node.messages?.[0].content), ['safe', 'shared later']);
  assert.equal(unedited.historicalNode(ancestor.messages[0].id), undefined);
});

test('projected forks preserve unrelated edits but exclude an invalidated call and receipt', (t) => {
  const o = session(t);
  const parent = new Runtime(o.session, o.directory, o.workspace);
  const source = { id: 'source', role: 'user', content: 'private-source' };
  const other = { id: 'other', role: 'user', content: 'unrelated' };
  const call = { id: 'call', role: 'assistant', content: 'private-arguments', calls: ['c'] };
  const [a, , pending] = parent.sync([source, other, call]);
  const edit = parent.replace([
    { start_id: a.id, end_id: a.id, replacement_markdown: 'private-summary' },
    { start_id: pending.id, end_id: '@end', replacement_file: null },
  ], undefined, 'c', 'private-receipt');
  const receipt = { id: 'result', role: 'user', content: `<penro_receipt>${parent.receipts.c}</penro_receipt>` };
  const later = { id: 'later', role: 'user', content: 'later' };
  parent.sync([source, other, call, receipt, later]);
  const fork = (session: string, first: Message) => {
    const directory = join(o.workspace, session);
    parent.fork({ session, directory, point: { commit: edit.commit }, messages: [first, call, receipt, later] });
    return new Runtime(session, directory, o.workspace);
  };
  const valid = fork('kept', source);
  assert.equal(valid.appliedEdit(call.id)?.call, 'c');
  assert.deepEqual(valid.view().map((n) => n.text ?? n.messages?.[0].id), ['private-summary', 'result', 'later']);
  const filtered = fork('filtered', other);
  assert.equal(filtered.appliedEdit(call.id), undefined);
  assert.deepEqual(filtered.view().map((n) => n.messages?.[0].id), ['other', 'later']);
  assert.doesNotMatch(readFileSync(join(filtered.storage.directory, 'history.jsonl'), 'utf8'), /private-/);
});

test('a host replacement with no raw sources refuses reset before writing', (t) => {
  const o = session(t);
  const runtime = new Runtime(o.session, o.directory, o.workspace);
  const [anchor] = runtime.sync([{ id: 'anchor', role: 'user', content: 'anchor' }]);
  const note = runtime.appendCorrection(anchor.id, 'note').messages.at(-1)!;
  const before = runtime.sync([{ id: 'native', role: 'user', content: 'note', replacement: note.id }]);
  const file = join(o.directory, 'history.jsonl');
  const journal = readFileSync(file, 'utf8');
  assert.throws(() => runtime.checkout(undefined), /Cannot restore originals/);
  assert.equal(readFileSync(file, 'utf8'), journal);
  assert.deepEqual(new Runtime(o.session, o.directory, o.workspace).view(), before);
});
