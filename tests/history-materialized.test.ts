import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { publicMessage } from '../integrations/dsh.ts';
import { Runtime } from '../src/runtime.ts';
import { PenroLoop, type Node } from '../src/spi.ts';
import { session } from './session.ts';

function published(core: PenroLoop, summary: Node) {
  const message = publicMessage({
    id: `published-${summary.id}`,
    role: 'user',
    content: [{ type: 'text', text: summary.text }],
    source: { kind: 'penro-loop', replacementId: summary.id },
  }, core);
  assert.equal(message.replacement, summary.id);
  return message;
}

function fixture(t: TestContext) {
  const o = session(t);
  const core = new PenroLoop(o);
  const raw = ['independent', 'original', 'private-cue', 'later'].map((content, i) => ({
    id: `raw-${i}`, role: 'assistant', content,
  }));
  const [first, a, b, later] = core.sync(raw);
  const [, mixed] = core.replace([
    { start_id: a.id, text: 'summary' },
    { start_id: b.id, text: null },
  ]).messages;
  assert.match(mixed.text!, /private-cue/);
  const child = { ...o, session: 'child', directory: join(o.workspace, 'child') };
  return { core, raw, first, b, later, mixed, child };
}

test('only the first summary in a mixed edit loses the clipped deletion directory', t => {
  const o = session(t);
  const core = new PenroLoop(o);
  const [a, b, c] = core.sync(['original', 'independent', 'private-cue'].map((content, i) => ({
    id: `raw-${i}`, role: 'assistant', content,
  })));
  const { commit, messages: [mixed, safe] } = core.replace([
    { start_id: a.id, text: 'summary' },
    { start_id: b.id, text: 'safe' },
    { start_id: c.id, text: null },
  ]);
  assert.match(mixed.text!, /private-cue/);
  assert.match(safe.text!, /independent/);
  const point = { commit, through: safe.id };
  assert.deepEqual(core.at(point).map(n => n.text), ['summary', safe.text]);
  const directory = join(o.workspace, 'child');
  const fork = core.fork({ ...o, session: 'child', directory, point });
  assert.deepEqual(fork.view().map(n => n.text), ['summary', safe.text]);
  assert.doesNotMatch(readFileSync(join(directory, 'history.jsonl'), 'utf8'), /private-cue/);

  const folded = core.replace([
    { start_id: safe.id, text: 'safe fold' },
    { start_id: mixed.id, text: 'mixed fold' },
  ]);
  assert.match(folded.messages[0].text!, /private-cue/);
  assert.match(folded.messages[1].text!, /independent/);
  const prefix = core.at({ commit: folded.commit, through: folded.messages[1].id });
  assert.deepEqual(prefix.map(n => n.text), ['mixed fold', folded.messages[1].text]);
});

test('a replayed fold selects its tool revision instead of the older fork seed', t => {
  const o = session(t);
  const parent = new PenroLoop(o);
  const anchor = { id: 'anchor', role: 'assistant', content: 'anchor' };
  const call = { id: 'call', role: 'assistant', content: 'call', calls: ['wire'] };
  const note = { id: 'note', role: 'user', content: 'private-note' };
  const result = { id: 'result', role: 'toolResult', content: 'result', resultFor: 'wire' };
  const [first, stale] = parent.sync([anchor, call, note, result]);
  const point = { through: result.id };
  const options = { ...o, directory: join(o.workspace, 'child') };
  const child = parent.fork({ ...options, point });
  const [seed] = child.history();
  const [, clean] = child.sync([anchor, call, result]);
  const [inner] = child.replace([{ start_id: first.id, end_id: clean.id, text: 'inner' }]).messages;
  const [outer] = child.replace([{ start_id: inner.id, text: 'outer' }]).messages;
  assert.deepEqual(child.sync([anchor]).map(n => n.id), [outer.id]);

  const reopened = new PenroLoop(options);
  assert.deepEqual(reopened.at({ commit: seed, ...point }).map(n => n.id), [first.id, stale.id]);
  assert.deepEqual(reopened.at(point).map(n => n.id), [first.id, clean.id]);
  const directory = join(o.workspace, 'descendant');
  reopened.fork({ ...o, directory, point });
  const descendant = new PenroLoop({ ...o, directory });
  assert.deepEqual(descendant.view().map(n => n.messages), [[anchor], [call, result]]);
  for (const name of ['history.jsonl', 'history.txt'])
    assert.doesNotMatch(readFileSync(join(directory, name), 'utf8'), /private-note/);
});

test('a prefix through a published summary drops the absent deletion cue but keeps an independent directory', t => {
  const { core, raw, first, b, later, mixed, child } = fixture(t);
  const [safe] = core.replace([{ start_id: first.id, text: 'safe' }]).messages;
  core.sync([published(core, safe), published(core, mixed), raw[3]]);
  const { commit } = core.replace([{ start_id: later.id, text: 'next' }]);
  const point = { commit, through: mixed.id };
  assert.equal(core.at(point)[1].text, 'summary');
  const fork = core.fork({ ...child, point });
  assert.match(safe.text!, /independent/);
  assert.equal(fork.view()[0].text, safe.text);
  assert.equal(fork.view()[1].text, 'summary');
  assert.equal(fork.historicalNode(b.id), undefined);
  assert.doesNotMatch(readFileSync(join(child.directory, 'history.jsonl'), 'utf8'), /private-cue/);
  assert.match(core.view()[1].text!, /private-cue/);
});

test('a published fold cannot transfer a clipped directory through a later mixed deletion', t => {
  const { core, raw, first, later, mixed, child } = fixture(t);
  core.sync([raw[0], published(core, mixed), raw[3]]);
  const [, folded] = core.replace([{ start_id: mixed.id, text: 'folded' }]).messages;
  core.sync([raw[0], published(core, folded), raw[3]]);
  const { commit, messages: [combined] } = core.replace([
    { start_id: first.id, text: 'combined' },
    { start_id: folded.id, text: null },
  ]);
  assert.match(combined.text!, /private-cue/);
  const fork = core.fork({ ...child, point: { commit, through: later.id } });
  assert.equal(fork.historicalNode(mixed.id)?.text, 'summary');
  assert.equal(fork.historicalNode(folded.id)?.text, 'folded');
  assert.equal(fork.historicalNode(combined.id)?.text, 'combined');
  assert.doesNotMatch(readFileSync(join(child.directory, 'history.jsonl'), 'utf8'), /private-cue/);
});

test('a thin fork remembers the deletion recipient when earlier versions are not copied', t => {
  const o = session(t);
  const core = new PenroLoop(o);
  const raw = ['earlier', 'independent', 'original', 'private-cue', 'end', 'future'].map((content, i) => ({
    id: `raw-${i}`, role: 'assistant', content,
  }));
  const [first, a, b, c, boundary] = core.sync(raw);
  const [earlier] = core.replace([{ start_id: first.id, text: 'prior' }]).messages;
  const { commit, messages: [, safe, mixed] } = core.replace([
    { start_id: c.id, text: null },
    { start_id: b.id, text: 'summary' },
    { start_id: a.id, text: 'safe' },
  ]);
  assert.match(earlier.text!, /earlier/);
  assert.match(safe.text!, /independent/);
  assert.match(mixed.text!, /private-cue/);
  const fork = core.fork({
    ...o, session: 'child', directory: join(o.workspace, 'child'),
    point: { commit, through: boundary.id },
  });
  assert.equal(fork.history().length, 1);
  assert.equal(fork.view()[2].text, mixed.text);
  const directory = join(o.workspace, 'descendant');
  const descendant = fork.fork({
    ...o, session: 'descendant', directory,
    point: { commit: fork.history()[0], through: mixed.id },
  });
  assert.deepEqual(descendant.view().map(n => n.text), [earlier.text, safe.text, 'summary']);
  assert.doesNotMatch(readFileSync(join(directory, 'history.jsonl'), 'utf8'), /private-cue/);
});

test('a retained deletion keeps its cue until a descendant prefix clips it', t => {
  const { core, raw, b, later, mixed, child } = fixture(t);
  core.sync([raw[0], published(core, mixed), raw[2], raw[3]]);
  const { commit, messages: [, , next] } = core.replace([{ start_id: later.id, text: 'next' }]);
  const fork = core.fork({ ...child, point: { commit, through: next.id } });
  assert.equal(fork.view()[1].text, mixed.text);
  assert.equal(fork.historicalNode(b.id)?.messages?.[0].content, 'private-cue');
  const directory = join(child.workspace, 'descendant');
  const descendant = fork.fork({
    ...child, session: 'descendant', directory,
    point: { commit: fork.history().at(-1)!, through: mixed.id },
  });
  assert.equal(descendant.view()[1].text, 'summary');
  assert.doesNotMatch(readFileSync(join(directory, 'history.jsonl'), 'utf8'), /private-cue/);
});

test('a partial deleted fold is not clipped if its published directory recipient lost provenance', t => {
  const o = session(t);
  const core = new PenroLoop(o);
  const [c, d, b, a] = ['c', 'd', 'b', 'excluded-cue'].map(id => ({ id, role: 'assistant', content: id }));
  const [first, second, start, end] = core.sync([c, d, b, a]);
  const [, , fold] = core.replace([{ start_id: start.id, end_id: end.id, text: 'fold' }]).messages;
  const [recipient] = core.replace([
    { start_id: first.id, end_id: second.id, text: 'retained' },
    { start_id: fold.id, text: null },
  ]).messages;
  assert.match(recipient.text!, /excluded-cue/);
  core.nativeCompacted({ key: 'checkpoint', summary: 'native', prefixIds: [c.id] });
  assert.deepEqual(core.sync([published(core, recipient), b]).map(n => n.id), [recipient.id]);
  const directory = join(o.workspace, 'child');
  assert.throws(() => core.fork({ ...o, session: 'child', directory, point: {} }), /spanning the historical boundary/);
  assert.ok(!existsSync(directory));
});

for (const transfer of [false, true]) test(`an untracked directory matters only on a retained transfer path: ${transfer}`, t => {
  const o = session(t);
  const core = new PenroLoop(o);
  const [u, v, a, b, c] = ['private-u', 'private-v', 'private-a', 'b', 'c']
    .map(id => ({ id, role: 'assistant', content: id }));
  const [first, second, start, end, last] = core.sync([u, v, a, b, c]);
  const [old, fold] = core.replace([
    { start_id: first.id, end_id: second.id, text: 'old' },
    { start_id: start.id, end_id: end.id, text: 'fold' },
  ]).messages;
  core.nativeCompacted({ key: 'checkpoint', summary: 'native', prefixIds: [u.id] });
  core.sync([published(core, old), a, b, c]);
  core.replace([
    { start_id: old.id, text: null },
    { start_id: fold.id, text: null },
    ...(transfer ? [{ start_id: last.id, text: 'recipient' }] : []),
  ]);
  core.sync(transfer ? [b, c] : [b]);
  const directory = join(o.workspace, 'child');
  const fork = () => core.fork({ ...o, session: 'child', directory, point: {} });
  if (transfer) {
    assert.throws(fork, /spanning the historical boundary/);
    assert.ok(!existsSync(directory));
  } else {
    const child = fork();
    assert.deepEqual(child.sync([b]), []);
    assert.equal(child.historicalNode(old.id), undefined);
    assert.doesNotMatch(readFileSync(join(directory, 'history.jsonl'), 'utf8'), /private-/);
  }
});

test('a copied version with a missing transaction clips directory cues from all possible recipients', t => {
  const o = session(t);
  const parent = new PenroLoop(o);
  const [a, b, c] = ['a', 'excluded-cue', 'c'].map(id => ({ id, role: 'assistant', content: id }));
  const call = { id: 'call', role: 'assistant', content: 'pending', calls: ['wire'] };
  const result = { id: 'result', role: 'toolResult', content: 'complete', resultFor: 'wire' };
  const [start, excluded, independent, pending] = parent.sync([a, b, c, call]);
  const first = parent.replace([{ start_id: start.id, end_id: excluded.id, text: 'fold' }]);
  const [fold] = first.messages;
  const [, , completed] = parent.sync([a, c, call, result]);
  assert.equal(completed.id, pending.id);
  const second = parent.replace([
    { start_id: independent.id, text: 'retained' },
    { start_id: fold.id, text: null },
  ]);
  assert.match(second.messages[0].text!, /excluded-cue/);
  parent.sync([a, b, c, call, result]);

  const child = parent.fork({ ...o, session: 'child', directory: join(o.workspace, 'child'), point: {} });
  assert.equal(child.history()[0], second.commit);
  const directory = join(o.workspace, 'descendant');
  const descendant = child.fork({ ...o, session: 'descendant', directory, point: { commit: second.commit } });
  assert.equal(descendant.view()[0].text, 'retained');
  assert.deepEqual(descendant.sync([a, c, call, result]).map(n => n.id), [second.messages[0].id, completed.id]);
  assert.equal(descendant.historicalNode(excluded.id), undefined);
  assert.equal(descendant.historicalNode(fold.id), undefined);
  for (const name of ['history.jsonl', 'history.txt'])
    assert.doesNotMatch(readFileSync(join(directory, name), 'utf8'), /excluded-cue/);
});

test('a discarded draft does not make a later deletion recipient ambiguous', t => {
  const o = session(t);
  const runtime = new Runtime(o.session, o.directory, o.workspace);
  const [a, b, c] = runtime.sync(['original', 'independent-cue', 'excluded-cue']
    .map(id => ({ id, role: 'assistant', content: id })));
  runtime.prepare([{ start_id: c.id, end_id: c.id, replacement_file: null }]);

  const parent = new PenroLoop(o);
  const { commit, messages: [mixed, independent] } = parent.replace([
    { start_id: a.id, text: 'mixed' },
    { start_id: b.id, text: 'independent' },
    { start_id: c.id, text: null },
  ]);
  assert.match(mixed.text!, /excluded-cue/);
  assert.match(independent.text!, /independent-cue/);
  const directory = join(o.workspace, 'child');
  const fork = parent.fork({ ...o, session: 'child', directory, point: { commit, through: independent.id } });
  assert.deepEqual(fork.view().map(n => n.text), ['mixed', independent.text]);
  assert.doesNotMatch(readFileSync(join(directory, 'history.jsonl'), 'utf8'), /excluded-cue/);

  const full = { ...o, session: 'full', directory: join(o.workspace, 'full') };
  parent.fork({ ...full, point: {} });
  const reopened = new PenroLoop(full);
  const point = { commit, through: independent.id };
  assert.deepEqual(reopened.at(point).map(n => n.text), ['mixed', independent.text]);
  const descendant = join(o.workspace, 'descendant');
  reopened.fork({ ...o, session: 'descendant', directory: descendant, point });
  assert.doesNotMatch(readFileSync(join(descendant, 'history.jsonl'), 'utf8'), /excluded-cue/);
});

for (const kind of ['native', 'rewrite', 'correction', 'mixed', 'retained']) test(`only transferred entries clip a published directory: ${kind}`, t => {
  const o = session(t);
  const parent = new PenroLoop({ ...o, preset: 'experimental' });
  const [d, cue, a, b] = ['d', 'private-cue', 'safe-start', 'safe-end'].map(id => ({ id, role: 'assistant', content: id }));
  parent.sync([d]);
  parent.nativeCompacted({ key: 'checkpoint', summary: 'native', prefixIds: [d.id] });
  const native = parent.replacementFor('checkpoint')!;
  if (kind === 'correction') parent.replace([{ start_id: native, text: 'note', correction: true }]);
  if (kind === 'rewrite') parent.replace([{ start_id: native, text: 'rewrite', override: true }]);
  const mixed = kind === 'mixed' || kind === 'retained';
  const groups = parent.sync(mixed ? [d, cue, a, b] : [d, a, b]);
  const [summary] = parent.replace([
    { start_id: groups.at(-2)!.id, end_id: groups.at(-1)!.id, text: 'summary' },
    { start_id: groups[0].id, end_id: groups.at(-3)!.id, text: null },
  ]).messages;
  assert.match(summary.text!, /safe-start/);
  if (mixed) assert.match(summary.text!, /private-cue/);
  parent.nativeCompacted({ key: 'cut', summary: 'unwrap', prefixIds: [a.id] });
  const retained = kind === 'retained' ? [cue] : [];
  parent.sync([...retained, published(parent, summary)]);

  const directory = join(o.workspace, 'child');
  const child = parent.fork({ ...o, session: 'child', directory, point: {} });
  assert.equal(child.view()[0].text, kind === 'mixed' ? 'summary' : summary.text);
  if (!retained.length) assert.doesNotMatch(readFileSync(join(directory, 'history.jsonl'), 'utf8'), /private-cue/);
});

test('deleting a materialized checkpoint alone cannot expose its raw input in a prefix fork', t => {
  const o = session(t);
  const parent = new PenroLoop(o);
  const [a, boundary] = ['a', 'boundary'].map(id => ({ id, role: 'assistant', content: id }));
  parent.sync([a]);
  parent.nativeCompacted({ key: 'checkpoint', summary: 'native', prefixIds: [a.id] });
  const native = parent.replacementFor('checkpoint')!;
  parent.replace([{ start_id: native, text: null }]);
  const checkpoint = { id: 'checkpoint', role: 'compactionSummary', content: 'native', replacement: native };
  const [end] = parent.sync([checkpoint, boundary]);

  const directory = join(o.workspace, 'child');
  const point = { through: boundary.id };
  assert.throws(() => parent.fork({ ...o, session: 'child', directory, point }), /spanning the historical boundary/);
  assert.ok(!existsSync(directory));
  assert.deepEqual(parent.sync([a, boundary]), [end]);
});

for (const mode of ['range', 'checkpoint first', 'fold first']) for (const nested of [false, true])
test(`a partial fold deletion cannot lose a sibling checkpoint, ${mode}, nested: ${nested}`, t => {
  const o = session(t);
  const parent = new PenroLoop(o);
  const [a, b, c] = ['a', 'b', 'c'].map(id => ({ id, role: 'assistant', content: id }));
  const [, start, end] = parent.sync([a, b, c]);
  parent.nativeCompacted({ key: 'checkpoint', summary: 'native', prefixIds: [a.id] });
  const native = parent.replacementFor('checkpoint')!;
  const sibling = nested ? parent.replace([{ start_id: native, text: 'wrapper' }]).messages[0].id : native;
  const [, fold] = parent.replace([{ start_id: start.id, end_id: end.id, text: 'fold' }]).messages;
  const ids = mode === 'fold first' ? [fold.id, sibling] : [sibling, fold.id];
  parent.replace(mode === 'range'
    ? [{ start_id: sibling, end_id: fold.id, text: null }]
    : ids.map(start_id => ({ start_id, text: null })));
  assert.deepEqual(parent.sync([{
    id: 'checkpoint', role: 'compactionSummary', content: 'native', replacement: native,
  }, b]), []);

  const directory = join(o.workspace, 'child');
  assert.throws(() => parent.fork({ ...o, session: 'child', directory, point: {} }), /spanning the historical boundary/);
  assert.ok(!existsSync(directory));
  assert.deepEqual(parent.sync([a, b]), []);
});

for (const materialized of [false, true]) test(`separate deletions survive raw replay with a retained creation edit, materialized: ${materialized}`, t => {
  const o = session(t);
  const parent = new PenroLoop(o);
  const [a, b, c] = ['a', 'b', 'excluded-cue'].map(id => ({ id, role: 'assistant', content: id }));
  const [first, start, end] = parent.sync([a, b, c]);
  if (!materialized) parent.nativeCompacted({ key: 'checkpoint', summary: 'native', prefixIds: [a.id] });
  const [sibling, fold] = parent.replace([
    ...(materialized ? [{ start_id: first.id, text: 'published' }] : []),
    { start_id: start.id, end_id: end.id, text: 'fold' },
  ]).messages;
  parent.replace([{ start_id: sibling.id, text: null }, { start_id: fold.id, text: null }]);
  assert.deepEqual(parent.sync([materialized ? published(parent, sibling) : a, b]), []);

  const directory = join(o.workspace, 'child');
  const options = { ...o, session: 'child', directory };
  parent.fork({ ...options, point: {} });
  const child = new PenroLoop(options);
  assert.deepEqual(child.sync([a, b]), []);
  assert.equal(child.historicalNode(fold.id), undefined);
  assert.doesNotMatch(readFileSync(join(directory, 'history.jsonl'), 'utf8'), /excluded-cue/);
});

test('deleting a published correction beside a clipped fold does not require the omitted anchor', t => {
  const o = session(t);
  const parent = new PenroLoop({ ...o, preset: 'experimental' });
  const [a, b, c] = ['a', 'excluded-cue', 'anchor'].map(id => ({ id, role: 'assistant', content: id }));
  const [start, end, last] = parent.sync([a, b, c]);
  const [fold, target] = parent.replace([
    { start_id: start.id, end_id: end.id, text: 'fold' },
    { start_id: last.id, text: 'target' },
  ]).messages;
  const note = parent.replace([{ start_id: target.id, text: 'note', correction: true }]).messages.at(-1)!;
  parent.replace([{ start_id: fold.id, text: null }, { start_id: note.id, text: null }]);
  assert.deepEqual(parent.sync([a, published(parent, note)]), []);

  const options = { ...o, session: 'child', directory: join(o.workspace, 'child') };
  parent.fork({ ...options, point: {} });
  const child = new PenroLoop(options);
  assert.deepEqual(child.sync([a]), []);
  assert.equal(child.historicalNode(target.id), undefined);
  assert.doesNotMatch(readFileSync(join(options.directory, 'history.jsonl'), 'utf8'), /excluded-cue/);
});

for (const clipped of [false, true]) test(`a deleted fold cannot lose a materialized checkpoint, clipped: ${clipped}`, t => {
  const o = session(t);
  const parent = new PenroLoop(o);
  const [a, b] = ['a', 'b'].map(id => ({ id, role: 'assistant', content: id }));
  const [, end] = parent.sync([a, b]);
  parent.nativeCompacted({ key: 'checkpoint', summary: 'native', prefixIds: [a.id] });
  const native = parent.replacementFor('checkpoint')!;
  const [fold] = parent.replace([{ start_id: native, end_id: end.id, text: 'fold' }]).messages;
  parent.replace([{ start_id: fold.id, text: null }]);
  const checkpoint = { id: 'checkpoint', role: 'compactionSummary', content: 'native', replacement: native };
  assert.deepEqual(parent.sync(clipped ? [checkpoint] : [checkpoint, b]), []);

  const directory = join(o.workspace, 'child');
  assert.throws(() => parent.fork({ ...o, session: 'child', directory, point: {} }), /spanning the historical boundary/);
  assert.ok(!existsSync(directory));
});

for (const kind of ['direct', 'fold', 'nested', 'hidden']) test(`a checkpoint cannot silently lose a deletion: ${kind}`, t => {
  const o = session(t);
  const root = new PenroLoop(o);
  const [a, b] = ['a', 'b'].map(id => ({ id, role: 'assistant', content: id }));
  root.sync([a, b]);
  root.nativeCompacted({ key: 'checkpoint', summary: 'native', prefixIds: [a.id] });
  const native = {
    id: 'checkpoint', role: 'compactionSummary', content: 'native', replacement: root.replacementFor('checkpoint'),
  };
  root.sync([native, b]);
  const parent = root.fork({ ...o, session: 'parent', directory: join(o.workspace, 'parent'), point: {} });
  const [first, end] = parent.sync([a, b]);
  const start = kind === 'nested' ? parent.replace([{ start_id: first.id, text: 'inner' }]).messages[0] : first;
  if (kind === 'direct') {
    parent.replace([{ start_id: first.id, end_id: end.id, text: null }]);
  } else {
    const [fold] = parent.replace([{ start_id: start.id, end_id: end.id, text: 'fold' }]).messages;
    parent.replace([{ start_id: fold.id, text: null }]);
  }
  assert.deepEqual(parent.sync(kind === 'hidden' ? [native] : [native, b]).map(n => n.id), [native.replacement]);

  const directory = join(o.workspace, 'child');
  assert.throws(() => parent.fork({ ...o, session: 'child', directory, point: {} }), /spanning the historical boundary/);
  assert.ok(!existsSync(directory));
  assert.deepEqual(parent.sync([a, b]), []);
});

test('a clipped materialized summary still deletes its raw sources after a prefix fork', t => {
  const o = session(t);
  const parent = new PenroLoop(o);
  const [cue, a, b, boundary] = ['excluded-cue', 'a', 'b', 'boundary:0']
    .map(id => ({ id, role: 'assistant', content: id }));
  const [obsolete, start, end] = parent.sync([cue, a, b]);
  const [inner] = parent.replace([
    { start_id: start.id, text: 'inner' },
    { start_id: obsolete.id, text: null },
  ]).messages;
  const [outer] = parent.replace([{ start_id: inner.id, end_id: end.id, text: 'outer' }]).messages;
  parent.replace([{ start_id: outer.id, text: null }]);
  const [anchor] = parent.sync([published(parent, inner), boundary]);

  const directory = join(o.workspace, 'child');
  const options = { ...o, session: 'child', directory };
  const child = parent.fork({ ...options, point: { through: boundary.id } });
  assert.deepEqual(child.view().map(n => n.id), [anchor.id]);
  assert.equal(child.historicalNode(inner.id)?.text, 'inner');
  assert.deepEqual(new PenroLoop(options).sync([a, boundary]).map(n => n.id), [anchor.id]);
  for (const name of ['history.jsonl', 'history.txt'])
    assert.doesNotMatch(readFileSync(join(directory, name), 'utf8'), /excluded-cue/);
});
