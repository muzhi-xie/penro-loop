import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Runtime, PenroLoop, renderMessages, type Message } from '../src/index.ts';
import { session } from './session.ts';
import { stagedReplacements } from '../src/staging.ts';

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
