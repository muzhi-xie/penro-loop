import assert from 'node:assert/strict';
import { readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { movedPreview } from '../src/fork-archive.ts';
import { PenroLoop, type Message } from '../src/spi.ts';
import { buildToolIngressPreview } from '../src/tool-ingress.ts';
import { session } from './session.ts';

const assistant = (id: string, content = id): Message => ({ id, content, role: 'assistant' });
const tokens = (text: string) => text.length;
function evidence(root: string, directory: string) {
  const lines = readFileSync(join(root, 'history.txt'), 'utf8').split('\n');
  return [...directory.matchAll(/ → (.+)\/history\.txt:(\d+)-(\d+)/g)].map(([, prefix, first, last]) => {
    assert.equal(prefix, root);
    return lines.slice(+first - 1, +last).join('\n');
  });
}

test('inline fork ranges follow selected facts, including disjoint transfers through a second fold', (t) => {
  const o = { ...session(t), preset: 'paper-v1' as const };
  const parent = new PenroLoop(o);
  const first = assistant('first', 'first\nsecond'), last = assistant('last');
  parent.sync([assistant('private-old'), first]);
  const [unused, a, , b] = parent.sync([assistant('unused'), first, assistant('separator'), last, assistant('later')]);
  parent.replace([{ start_id: unused.id, text: null }]);
  const folded = parent.replace([
    { start_id: a.id, text: null }, { start_id: b.id, text: 'note' },
  ]).messages[1];
  const saved = parent.replace([{ start_id: folded.id, text: 'reconciled' }]);
  const child = { ...o, session: 'child', directory: join(o.workspace, 'child') };
  new PenroLoop(o).fork({ ...child, point: { commit: saved.commit, through: saved.messages[1].id } });
  rmSync(o.directory, { recursive: true });
  const reopened = new PenroLoop(child);
  for (const id of [folded.id, saved.messages[1].id]) {
    const text = reopened.historicalNode(id)!.text!;
    assert.deepEqual(evidence(child.directory, text), ['message: assistant\nlast', 'message: assistant\nfirst\nsecond']);
  }
  const grandchild = reopened.fork({ ...o, session: 'third', directory: join(o.workspace, 'third'), point: {} });
  assert.deepEqual(evidence(grandchild.archive, grandchild.view()[1].text!),
    ['message: assistant\nlast', 'message: assistant\nfirst\nsecond']);
  assert.doesNotMatch(readFileSync(join(child.directory, 'history.txt'), 'utf8'), /private-old/);
});

test('a transferred deletion beyond a fork boundary contributes no evidence or cues', (t) => {
  const o = session(t), parent = new PenroLoop(o);
  const [safe, secret] = parent.sync([assistant('safe'), assistant('private-future')]);
  const saved = parent.replace([{ start_id: safe.id, text: 'keep' }, { start_id: secret.id, text: null }]);
  const child = parent.fork({ ...o, session: 'child', directory: join(o.workspace, 'child'),
    point: { commit: saved.commit, through: saved.messages[0].id } });
  assert.deepEqual(evidence(child.archive, child.view()[0].text!), ['message: assistant\nsafe']);
  assert.doesNotMatch(readFileSync(join(child.archive, 'history.jsonl'), 'utf8'), /private-future/);
});

test('fork catalogs rebuild from selected sources, not the parent alias, catalog contents or stale offsets', (t) => {
  const o = { ...session(t), preset: 'paper-v1' as const, tokenEstimator: tokens };
  const parent = new PenroLoop({ ...o, workspaceLink: true });
  parent.sync([assistant('unselected')]);
  const body = Array.from({ length: 80 }, (_, i) => `${i}: ${'abc '.repeat(180)}`).join('\n');
  const [raw] = parent.sync([assistant('long', body)]);
  const initial = parent.replace([{ start_id: raw.id, text: 'first' }]).messages[0];
  const next = parent.replace([{ start_id: initial.id, text: 'second' }]).messages[0];
  assert.ok(next.text!.includes(`.penro/catalog/${next.id}.md`));
  for (const id of [initial.id, next.id])
    writeFileSync(join(o.directory, 'catalog', id + '.md'), '- private [1] → .penro/history.txt:1-2\n');
  const child = parent.fork({ ...o, session: 'child', directory: join(o.workspace, 'child'), point: {} });
  rmSync(o.directory, { recursive: true });
  const again = child.replace([{ start_id: next.id, text: 'third' }]).messages[0];
  for (const id of [initial.id, next.id, again.id]) {
    const file = join(child.archive, 'catalog', id + '.md');
    assert.ok(child.historicalNode(id)!.text!.includes(file));
    const page = readFileSync(file, 'utf8');
    assert.doesNotMatch(page, /private|unselected/);
    assert.equal(evidence(child.archive, page).join('\n'), 'message: assistant\n' + body);
  }
});

test('a fork retains text and JSON previews and their files, not unrelated offloads', (t) => {
  const o = { ...session(t), tokenEstimator: tokens };
  const parent = new PenroLoop(o);
  const text = 'long text\n'.repeat(5000), json = JSON.stringify({ data: 'a'.repeat(50000) });
  const a = parent.maybeOffloadToolOutput({ toolName: 'read', text })!;
  const b = parent.maybeOffloadToolOutput({ toolName: 'read', text: json })!;
  const image = { type: 'image', data: 'untouched' };
  const [raw] = parent.sync([
    { ...assistant('call'), calls: ['a', 'b'] },
    { id: 'a', role: 'toolResult', resultFor: 'a', content: [{ type: 'text', text: a.preview }, image] },
    { id: 'b', role: 'toolResult', resultFor: 'b', content: b.preview },
  ]);
  const saved = parent.replace([{ start_id: raw.id, text: 'results' }]);
  parent.maybeOffloadToolOutput({ toolName: 'read', text: 'private-future\n'.repeat(5000) });
  const child = parent.fork({ ...o, session: 'child', directory: join(o.workspace, 'child'), point: { commit: saved.commit } });
  rmSync(o.directory, { recursive: true });
  const [, first, second] = child.recover(saved.messages[0].id);
  const localA = a.file.replace(o.directory, child.archive), localB = b.file.replace(o.directory, child.archive);
  const preview = a.preview.replace(a.file, localA);
  assert.deepEqual(first.content, [{ type: 'text', text: preview }, image]);
  assert.ok(movedPreview(a.preview, preview, child.archive));
  assert.equal(second.content, b.preview.replace(b.file, localB));
  assert.equal(readFileSync(localA, 'utf8'), text);
  assert.equal(readFileSync(localB, 'utf8'), json);
  assert.equal(readdirSync(join(child.archive, 'tool-out')).length, 2);
  const archived = evidence(child.archive, child.view()[0].text!).join('\n');
  assert.ok(archived.includes(localA) && archived.includes(localB));

  const third = child.fork({ ...o, session: 'third', directory: join(o.workspace, 'third'), point: {} });
  rmSync(child.archive, { recursive: true });
  const again = localB.replace(child.archive, third.archive);
  assert.equal(third.recover(saved.messages[0].id)[2].content, b.preview.replace(b.file, again));
  assert.equal(readFileSync(again, 'utf8'), json);
});

test('a legacy preview cannot claim a later attachment with the same JSON summary', (t) => {
  const o = { ...session(t), tokenEstimator: tokens }, parent = new PenroLoop(o);
  const original = JSON.stringify({ data: 'a'.repeat(50000) });
  const future = JSON.stringify({ data: 'b'.repeat(50000) });
  const file = join(o.directory, 'tool-out', 't01.json');
  const legacy = buildToolIngressPreview(original, file, original.length);
  assert.equal(legacy, buildToolIngressPreview(future, file, future.length));
  parent.sync([
    { ...assistant('call'), calls: ['a'] },
    { id: 'a', role: 'toolResult', resultFor: 'a', content: legacy },
  ]);
  assert.equal(parent.maybeOffloadToolOutput({ toolName: 'read', text: future })!.file, file);
  const child = parent.fork({ ...o, session: 'child', directory: join(o.workspace, 'child'), point: {} });
  assert.equal(child.view()[0].messages![1].content, legacy);
  assert.deepEqual(readdirSync(join(child.archive, 'tool-out')), []);
});

test('a fork rejects changed attachment bytes even when the visible preview is unchanged', (t) => {
  const o = { ...session(t), tokenEstimator: tokens }, parent = new PenroLoop(o);
  const json = JSON.stringify({ data: 'a'.repeat(50000) });
  const text = '\uFFFD' + 'public\n'.repeat(7000);
  const a = parent.maybeOffloadToolOutput({ toolName: 'read', text: json })!;
  const b = parent.maybeOffloadToolOutput({ toolName: 'read', text })!;
  parent.sync([
    { ...assistant('call'), calls: ['a', 'b'] },
    { id: 'a', role: 'toolResult', resultFor: 'a', content: a.preview },
    { id: 'b', role: 'toolResult', resultFor: 'b', content: b.preview },
  ]);
  writeFileSync(a.file, JSON.stringify({ data: 'b'.repeat(50000) }));
  // Decoding before checking the digest would turn this invalid byte back into U+FFFD.
  writeFileSync(b.file, Buffer.concat([Buffer.from([0xff]), Buffer.from(text.slice(1))]));
  const child = parent.fork({ ...o, session: 'child', directory: join(o.workspace, 'child'), point: {} });
  assert.deepEqual(readdirSync(join(child.archive, 'tool-out')), []);
  assert.deepEqual(child.view()[0].messages, parent.view()[0].messages);
});

test('untrusted preview references cannot import future files, arbitrary paths or symlinks', (t) => {
  const o = { ...session(t), tokenEstimator: tokens }, parent = new PenroLoop(o);
  const text = 'public\n'.repeat(7000), future = 'private\n'.repeat(7000);
  const issued = parent.maybeOffloadToolOutput({ toolName: 'read', text })!;
  rmSync(issued.file);
  const file = join(o.directory, 'tool-out', 't01.txt'), link = join(o.directory, 'tool-out', 't02.txt');
  const outside = join(o.workspace, 't03.txt');
  writeFileSync(outside, text);
  symlinkSync(outside, link);
  const refs = [file, link, outside, `${o.directory}/tool-out/../../../t03.txt`];
  const rows: Message[] = refs.map((ref, i) => ({ id: 'r' + i, role: 'toolResult', resultFor: String(i),
    content: issued.preview.replace(issued.file, ref) }));
  parent.sync([{ ...assistant('call'), calls: refs.map((_, i) => String(i)) }, ...rows,
    assistant('mention', buildToolIngressPreview(future, file, future.length))]);
  const saved = parent.maybeOffloadToolOutput({ toolName: 'read', text: future })!;
  assert.equal(saved.file, file);
  const child = parent.fork({ ...o, session: 'child', directory: join(o.workspace, 'child'), point: { through: 'mention' } });
  assert.deepEqual(readdirSync(join(child.archive, 'tool-out')), []);
});
