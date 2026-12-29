import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { publicMessage } from '../integrations/dsh.ts';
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
