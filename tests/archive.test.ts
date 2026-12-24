import test from 'node:test';
import assert from 'node:assert/strict';
import { statSync, readlinkSync, symlinkSync, writeFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { PenroLoop, type Message } from '../src/spi.ts';
import { recoverBody, readable } from '../src/structure-view.ts';
import { session } from './session.ts';

test('fork rejects ambiguous host IDs before creating the child archive', (t) => {
  const o = session(t);
  const parent = new PenroLoop(o);
  const prompt = { id: 'a', role: 'user', content: 'first' };
  const before = parent.sync([prompt]);
  const directory = join(o.workspace, 'child');
  for (const id of ['', prompt.id]) {
    const messages = [prompt, { id, role: 'assistant', content: 'different' }];
    assert.throws(() => parent.fork({ ...o, session: 'child', directory, point: {}, messages }),
      /unique stable message IDs/);
    assert.equal(existsSync(directory), false);
    assert.deepEqual(parent.view(), before);
  }
});

test('inline spans survive mixed deletion, fold and reopen', (t) => {
  const o = session(t);
  const core = new PenroLoop({ ...o, preset: 'paper-v1' });
  const raw = ['one', 'two', 'three'].map((id) => ({ id, content: id, role: 'user' }));
  const [a, b] = core.sync(raw);
  assert.equal(core.find(['two'])[0].id, b.id);
  const first = core.replace([
    { start_id: a.id, text: null },
    { start_id: b.id, text: 'notes' },
  ]).messages[0];
  assert.match(first.text!, /<penro_directory>/);
  const folded = core.replace([{ start_id: first.id, text: 'reconciled' }]).messages[0];
  assert.equal(folded.text!.match(/history\.txt:/g)?.length, 2);
  assert.ok(folded.text!.includes(o.directory));
  assert.equal(new PenroLoop(o).sync(raw)[0].id, folded.id);
  assert.equal(core.historicalNode(a.id)?.messages?.[0].content, 'one');
  assert.ok(!existsSync(join(o.workspace, '.penro')));
});
test('optional alias, Git exclusion and paginated references never exceed chunk budget', (t) => {
  const o = session(t);
  mkdirSync(join(o.workspace, '.git'));
  const opts = { ...o, workspaceLink: true, tokenEstimator: (s: string) => s.length };
  const core = new PenroLoop(opts);
  const body = '猫'.repeat(110000);
  const [a] = core.sync([{ id: 'long', content: body, role: 'assistant' }]);
  const result = core.replace([{ start_id: a.id, text: 'keep' }]).messages[0];
  assert.match(result.text!, /\.penro\/catalog/);
  const catalog = readFileSync(join(o.directory, 'catalog', result.id + '.md'), 'utf8');
  const lines = readFileSync(join(o.directory, 'history.txt'), 'utf8').split('\n');
  for (const dir of [o.directory, join(o.directory, 'catalog'), join(o.directory, 'tool-out')])
    assert.equal(statSync(dir).mode & 0o777, 0o700);
  for (const name of ['history.jsonl', 'history.txt', 'active.json', 'catalog/' + result.id + '.md'])
    assert.equal(statSync(join(o.directory, name)).mode & 0o777, 0o600);
  const refs = [...catalog.matchAll(/history\.txt:(\d+)-(\d+)/g)];
  assert.ok(refs.length > 40);
  assert.ok(catalog.includes('## 2:'));
  for (const [, from, to] of refs) assert.ok(lines.slice(+from - 1, +to).join('\n').length + 1 <= 2048);
  assert.equal(recoverBody(readable(body)), body);
  assert.equal(realpathSync(join(o.workspace, '.penro')), realpathSync(o.directory));
  new PenroLoop(opts);
  assert.equal(readFileSync(join(o.workspace, '.git/info/exclude'), 'utf8'), '/.penro\n');
});
test('original tool bytes retained, feedback counted once and archive reads bypass offload', (t) => {
  const o = session(t);
  const loop = new PenroLoop({ ...o, tokenEstimator: (s) => s.length });
  const text = '{"id":9007199254740993,"id":2,"v":"' + 'x'.repeat(40000) + '"}';
  const saved = loop.maybeOffloadToolOutput({ toolName: 'bash', text })!;
  assert.equal(readFileSync(saved.file, 'utf8'), text);
  assert.ok(saved.preview.includes(saved.file));
  assert.equal(loop.maybeOffloadToolOutput({ toolName: 'read', path: saved.file, text }), undefined);
  const raw: Message[] = [saved.file, join(o.directory, 'history.txt')].map((path, i) => ({
    id: String(i),
    role: 'assistant',
    content: '',
    callContents: { a: 'read ' + JSON.stringify({ path }) },
  }));
  loop.sync(raw);
  loop.buildTransientNotice();
  loop.buildTransientNotice();
  const stats = loop.status();
  assert.equal(stats.archive_miss_count, 1);
  assert.equal(stats.offload_reread_count, 1);
  assert.ok(stats.offload_q > 0.1);
  assert.ok(stats.policy_tau > 10);
});

test('unwritable Git exclude does not block archive startup', (t) => {
  const o = session(t);
  mkdirSync(join(o.workspace, '.git'));
  writeFileSync(join(o.workspace, '.git', 'info'), 'blocked');
  const core = new PenroLoop({ ...o, workspaceLink: true });
  assert.equal(core.archive, '.penro');
  assert.equal(realpathSync(join(o.workspace, '.penro')), realpathSync(o.directory));
});

test('dangling aliases are preserved and the session uses its absolute archive path', (t) => {
  const o = session(t);
  const alias = join(o.workspace, '.penro');
  symlinkSync('missing', alias);
  const core = new PenroLoop({ ...o, workspaceLink: true });
  assert.equal(core.archive, o.directory);
  assert.equal(readlinkSync(alias), 'missing');
});

test('ordinary prose about edits remains a protected request', (t) => {
  const loop = new PenroLoop(session(t));
  for (const content of ['Deleted r123 yesterday...', 'Replaced r123 with a draft', 'Deleted preparation notes',
    '<penro_receipt>unfinished', '<penro_receipt>Deleted r1.</penro_receipt> follow up']) {
    const [request] = loop.sync([
      { id: 'request', role: 'user', content },
      { id: 'receipt', role: 'user', content: '<penro_receipt>Deleted r123.</penro_receipt>' },
    ]);
    assert.throws(() => loop.replace([{ start_id: request.id, text: null }]), /Latest user request/);
  }
});
