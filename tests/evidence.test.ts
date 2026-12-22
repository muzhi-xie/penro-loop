import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { PenroLoop } from '../src/spi.ts';
import { evidenceCodec } from '../src/evidence.ts';
import { Runtime } from '../src/runtime.ts';
import { session } from './session.ts';

test('revision-local slices survive row relocation and reject unavailable source or invalid rows', () => {
  const r = (revision: string, first_line: number, last_line: number) => ({ revision, first_line, last_line });
  const from = evidenceCodec([r('a', 2, 4), r('b', 6, 8)], 'old', 'old');
  const spans = from.capture([{ cue: 'note [2] → example', count: 1, ref: 'old/history.txt:4-7' }]);
  const index = { version: 1 as const, prefix: 'old', bodyEnd: 1, spans };
  const to = evidenceCodec([r('b', 2, 4), r('a', 6, 8)], 'new', 'new');
  assert.deepEqual(to.render(index).map(x => x.ref), ['new/history.txt:8-8', 'new/history.txt:1-3']);
  assert.throws(() => evidenceCodec([], 'new', 'new').render(index), /Unresolvable/);
  for (const ref of ['old/history.txt:9-20', 'old/history.txt:3-2', 'other/history.txt:2-4'])
    assert.throws(() => from.capture([{ cue: 'bad', count: 1, ref }]), /Unresolvable/);
});

test('legacy journal upgrades at its next fold without rewriting old versions', t => {
  const o = session(t), old = new Runtime(o.session, o.directory, o.workspace);
  const input = [{ id:'a', role:'assistant', content:'rounding: half-even' }, { id:'b', role:'user', content:'next' }];
  const [a] = old.sync(input);
  const text = 'legacy\n<penro_directory>\n- old [1] → ' + o.directory + '/history.txt:2-3\n</penro_directory>';
  const saved = old.replace([{ start_id:a.id, end_id:a.id, replacement_markdown:text }]);
  const app = new PenroLoop(o);
  const [legacy] = app.sync(input);
  assert.equal(legacy.evidence, undefined);
  const child = app.fork({ ...session(t), point: { through: legacy.id } });
  assert.ok(child.view()[0].text?.includes('Legacy directory not portable'));
  assert.ok(!child.view()[0].text?.includes(o.directory));
  assert.equal(child.recover(legacy.id)[0].content, 'rounding: half-even');
  assert.throws(() => child.replace([{start_id:legacy.id, text:'follow-up'}]), /before forking/);
  const [fold] = app.replace([{start_id:legacy.id, text:'rounding rule'}]).messages;
  assert.equal(fold.evidence?.version, 1);
  assert.equal(app.at({commit:saved.commit})[0].text, text);
  assert.deepEqual(new PenroLoop(o).view()[0].evidence, fold.evidence);
});

test('new paginated folds do not parse mutable Markdown; fork resolves its own independent local source', t => {
  const o = session(t), b = session(t);
  const opts = { ...o, tokenEstimator: (s: string) => s.length };
  const core = new PenroLoop(opts);
  const original = 'A.' + '事'.repeat(36000) + '.Z';
  const input = [{ id:'raw', content:original, role:'assistant' }, { id:'q', content:'next question', role:'user' }];
  const [raw] = core.sync(input);
  const [first] = core.replace([{start_id:raw.id, text:'one'}]).messages;
  assert.ok(first.evidence?.spans.length);
  const parentPage = join(o.directory, 'catalog', first.id + '.md');
  const evidenceText = (page: string, history: string) => {
    const lines = history.split('\n');
    return [...page.matchAll(/history\.txt:(\d+)-(\d+)/g)].map(([,a,b]) => lines.slice(+a - 1, +b).join('\n')).join('\n');
  };
  const expected = evidenceText(readFileSync(parentPage, 'utf8'), readFileSync(join(o.directory, 'history.txt'),'utf8'));
  writeFileSync(parentPage, 'Human-edited presentation is not machine authority.\n');
  const child = core.fork({...b, point:{through:first.id}});
  const [local] = child.view();
  assert.ok(local.text?.includes(b.directory));
  assert.ok(!local.text?.includes(o.directory));
  const localPage = readFileSync(join(b.directory, 'catalog', first.id + '.local.md'), 'utf8');
  assert.equal(evidenceText(localPage,readFileSync(join(b.directory,'history.txt'),'utf8')),expected);
  assert.ok(localPage.includes(b.directory));
  assert.ok(!localPage.includes(o.directory));
  const localHistory = readFileSync(join(b.directory, 'history.txt'), 'utf8').split('\n');
  const refs = [...localPage.matchAll(/history\.txt:(\d+)-(\d+)/g)];
  assert.ok(refs.length > 5);
  assert.ok(refs.map(([,a,b]) => localHistory.slice(+a - 1, +b).join('\n')).join('').includes('.Z'));
  assert.equal(child.at({through:first.id})[0].text,local.text);
  assert.equal(child.historicalNode(first.id)?.text,local.text);
  unlinkSync(parentPage);
  const [next] = new PenroLoop(opts).replace([{start_id:first.id,text:'two'}]).messages;
  assert.deepEqual(next.evidence?.spans,first.evidence?.spans);
  child.setPreset('experimental');
  const correction = child.replace([{start_id:first.id, text:'new rounding rule',correction:true}]);
  assert.ok(!JSON.stringify(correction.messages).includes(o.directory));
  child.setPreset('latest');
  const [forkFold] = child.replace([{start_id:first.id,text:'child two'}]).messages;
  assert.deepEqual(forkFold.evidence?.spans, first.evidence?.spans);
  assert.ok(forkFold.text?.includes(b.directory));
});


test('published catalog survives a committed edit reporting projection failure', t => {
  const o = session(t), core = new PenroLoop({...o,tokenEstimator:s=>s.length});
  const [raw] = core.sync([{id:'data',role:'assistant',content:'records '.repeat(22000)}]);
  const real = Runtime.prototype.replace;
  const hook = t.mock.method(Runtime.prototype,'replace',function (this:Runtime,...args:Parameters<typeof real>) {
    real.apply(this,args);
    throw Object.assign(Error('projection publish failed after durable commit'),{committed:true});
  });
  assert.throws(()=>core.replace([{start_id:raw.id,text:'saved'}]), /after durable commit/);
  hook.mock.restore();
  const saved = new PenroLoop(o).view()[0];
  assert.ok(saved.text?.includes('/catalog/'));
  const page = readFileSync(join(o.directory,'catalog',saved.id+'.md'),'utf8');
  assert.ok(page.includes('history.txt:'));
});
