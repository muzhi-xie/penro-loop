import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, writeFileSync, renameSync, mkdirSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { PenroLoop } from '../src/spi.ts';
import { session } from './session.ts';

test('model-facing projections stay local after tail repair, reopen, fork, refold and another restart', t => {
  const P=session(t), C=session(t);
  const opts={...P,tokenEstimator:(s:string)=>s.length};
  const p=new PenroLoop(opts);
  const raw=[
   {id:'u1',role:'user',content:'calendar cutoff = noon'},
   {id:'f1',role:'assistant',content:'Table\n'+'📂段'.repeat(16000)+'FINAL-END'},
   {id:'u2',role:'user',content:'eligible quantity?'},
   {id:'f2',role:'assistant',content:'48 units on file'},
   {id:'u3',role:'user',content:'closing?'}
  ];
  const g=p.sync(raw);
  const first=p.replace([{start_id:g[0].id, end_id:g[1].id,text:'cutoff table'}]).messages[0];
  assert.ok(first.evidence!.spans.length>10);
  const second=p.replace([{start_id:first.id, text:'base rule'}, {start_id:g[3].id, text:null}]).messages[0];
  const refs=(app:PenroLoop,n:typeof first,dir:string) => {
    const page=readFileSync(join(dir,'catalog',n.id+(n.text!.includes('.local.md')?'.local.md':'.md')),'utf8');
    const rows=readFileSync(join(dir,'history.txt'),'utf8').split('\n');
    const hits=[...page.matchAll(/history\.txt:(\d+)-(\d+)/g)].map(([,a,b])=>rows.slice(+a-1,+b).join('\n'));
    assert.ok(hits.join('').includes('48 units on file'));
    assert.ok(hits.join('').includes('FINAL-END'));
    assert.ok(app.recover(n.id).some(m=>m.id==='f1'));
    return hits.join('\n');
  };
  const truth=refs(p,second,P.directory);
  const log=join(P.directory,'history.jsonl'), txt=join(P.directory,'history.txt');
  const logBefore=readFileSync(log);
  appendFileSync(log,'{"partial":');
  const full=readFileSync(txt); writeFileSync(txt,full.subarray(0,full.length-33));
  const reopened=new PenroLoop(opts);
  reopened.sync(raw);
  assert.ok(readFileSync(log).equals(logBefore));
  assert.ok(readFileSync(txt).equals(full));
  assert.equal(refs(reopened, reopened.view()[0], P.directory), truth);
  const child=reopened.fork({...C,point:{commit:reopened.history().at(-1)!}});
  for(const nodes of [child.view(),child.at({through:second.id}),[child.historicalNode(second.id)!],child.sync(raw)]) {
    assert.ok(!JSON.stringify(nodes).includes(P.directory));
    assert.ok(JSON.stringify(nodes).includes(C.directory));
  }
  assert.equal(child.find([P.directory]).length,0); assert.ok(child.find([C.directory]).length > 0);
  const again=child.replace([{start_id:second.id,text:'local copy'}]).messages[0];
  assert.equal(refs(child,again,C.directory),truth);
  const reopenedChild=new PenroLoop({...C,tokenEstimator:opts.tokenEstimator});
  assert.equal(refs(reopenedChild,reopenedChild.view()[0],C.directory),truth);
  assert.equal(refs(reopened,reopened.view()[0],P.directory),truth);
});

test('real filesystem projection failure does not revoke an adopted paginated catalog', t => {
  const o = session(t), core = new PenroLoop({...o,tokenEstimator:s=>s.length});
  const [raw] = core.sync([{id:'data',role:'assistant',content:'records '.repeat(22000)}]);
  const active=join(o.directory,'active.json');
  renameSync(active,active+'.before');
  mkdirSync(active); // this fixture makes only the derived projection unavailable.
  assert.throws(()=>core.replace([{start_id:raw.id,text:'saved catalog'}]), (e:unknown) =>
    e instanceof Error && 'committed' in e && e.committed === true);
  const saved=core.view()[0];
  assert.ok(saved.text?.includes('/catalog/'));
  rmdirSync(active);
  const recovered=new PenroLoop(o).view()[0];
  assert.equal(recovered.id,saved.id);
  assert.ok(readFileSync(join(o.directory,'catalog',saved.id+'.md'),'utf8').includes('history.txt:'));
  assert.equal(JSON.parse(readFileSync(active,'utf8')).active_ids[0],saved.id);
});
test('historical host-call replay returns local summary links in every returned message field',t => {
  const p=session(t),c=session(t),base=new PenroLoop({...p,tokenEstimator:s=>s.length});
  const [raw]=base.sync([{id:'f',role:'assistant',content:'view '.repeat(5511)},
   {id:'q',role:'user',content:'next'}, {id:'cp',role:'assistant',content:'fold',calls:['op']}]);
  const edit=base.replace([{start_id:raw.id,text:'retained'}],'op');
  const child=base.fork({...c,point:{commit:edit.commit}});
  const accepted=child.completedHostCall('op');
  assert.ok(accepted);
  assert.ok(accepted.messages.some(n=>n.text?.includes(c.directory)));
  assert.ok(!JSON.stringify(accepted.messages).includes(p.directory));
});
