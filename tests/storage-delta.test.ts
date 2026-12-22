import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { CommittedProjectionError, Storage } from '../src/storage.ts';
import { Runtime } from '../src/runtime.ts';
import { currentIds } from '../src/messages.ts';

test('v1 full snapshots -> v2 deltas: matching earliest historical order across reorder, duplicate and truncation', t => {
  const dir=mkdtempSync(join(tmpdir(),'penro-legacy-')); t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'history.jsonl'), snapshots=[['a','b'],['b','c','a','a'],[],['z','b']];
  const facts=[...'abczwvqx'].map(id=>JSON.stringify({kind:'fact',key:id,node:{id,text:id,complete:true,sources:[]}})).join('\n')+'\n';
  writeFileSync(file,facts+snapshots.map((base,i)=>JSON.stringify({kind:'live',value:{session:'s',base,nextId:i+2}})).join('\n')+'\n');
  const first=new Map<string,string[]>();
  function expectBase(base:string[]) { base.forEach((id,i)=>{if(!first.has(id))first.set(id,base.slice(0,i+1))});}
  snapshots.forEach(expectBase);
  let store=new Storage(dir);
  for(const [k,prefix] of first)assert.deepEqual(store.baseThrough(k),prefix);
  const st=store.load('s');
  assert.deepEqual(st.base,['z','b']);
  let prior=readFileSync(file,'utf8');store.publish(st);assert.equal(readFileSync(file,'utf8'),prior);
  for(const base of [['z','b','w'],['a','w','v'],['w','v','q'],[],['q','c','x','q']]){
    st.base=base;st.nextId++;expectBase(base);
    store.publish(st);assert.deepEqual(store.load('s').base,base);
  }
  const deltaLog=readFileSync(file,'utf8').slice(prior.length).trim().split('\n').map(j=>JSON.parse(j));
  assert.equal(deltaLog.length,5);assert.ok(deltaLog.every(e=>e.kind==='live-delta'));assert.equal(deltaLog[0].value.keep,2);
  store=new Storage(dir);
  for(const [k,prefix] of first)assert.deepEqual(store.baseThrough(k),prefix);
  assert.throws(()=>store.baseThrough('never'),/No historical message/);
  const returned=store.baseThrough('w');returned.length=0;assert.deepEqual(store.baseThrough('w'),first.get('w'));
});

test('n single appends write n new base IDs; active.json projection matches adopted edits, cold and warm',t=>{
  const dir=mkdtempSync(join(tmpdir(),'penro-linear-')); t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let store=new Storage(dir);const st=store.load('s');
  for(let i=1;i<=128;i++){const k='r'+String(i).padStart(6,'0');st.base.push(k);st.nextId=i+1;
    const node={id:k,complete:true,sources:[],messages:[{id:'m'+i,role:'assistant',content:'body'}]};
    st.nodes[k]=node;store.append(st,[node]);}
  const records=readFileSync(join(dir,'history.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line));
  assert.equal(records.length,128);
  const events=records.flatMap(e=>e.penroJournalBatch===1?e.events:[e]);
  assert.equal(events.filter(e=>e.kind==='live-delta').reduce((n,e)=>n+e.value.append.length,0),128);
  const original=st.base[0];const summary={id:'x000129',sources:[original],text:'test',complete:true};
  const candidate={...st,nextId:130,nodes:{...st.nodes,[summary.id]:summary},edits:[{order:129,replacement:summary.id,sources:[original]}]};
  const version=store.commit(candidate,[summary]);store.activate(version);
  function check(){assert.deepEqual(JSON.parse(readFileSync(join(dir,'active.json'),'utf8')).active_ids,currentIds(store.load('s')))}
  check();writeFileSync(join(dir,'active.json'), '{}');store=new Storage(dir);check();
  rmSync(join(dir,'active.json'));store=new Storage(dir);check();
  assert.deepEqual(store.baseThrough(st.base[127]),st.base);assert.equal(store.readVersion(version).nodes[summary.id].text,'test');
});

test('unknown delta target, out-of-range prefix and unknown record kind stop replay', t => {
  const dir=mkdtempSync(join(tmpdir(),'penro-invalid-')); t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const journal=join(dir,'history.jsonl');
  for(const record of [
    {kind:'live-delta',value:{session:'s',nextId:2,keep:0,append:['missing']}},
    {kind:'live-delta',value:{session:'s',nextId:2,keep:1,append:[]}},
    {kind:'unrecognized',value:{}},
  ]){
    writeFileSync(journal,JSON.stringify(record)+'\n');
    assert.throws(()=>new Storage(dir),/Invalid live history delta|Unknown journal event/);
  }
});

test('a cache failure after durable adoption cannot roll the head back or falsify the live view',t=>{
  const dir=mkdtempSync(join(tmpdir(),'penro-adopt-')); t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const rt=new Runtime('s',dir,dir);
  const [first]=rt.sync([{id:'a',role:'assistant',content:'past'},{id:'b',role:'user',content:'now'}]);
  const prepared=rt.prepare([{start_id:first.id,end_id:first.id,replacement_markdown:'folded'}]);
  const cache=join(dir,'active.json');
  rmSync(cache);mkdirSync(cache);
  assert.throws(()=>rt.adopt(prepared.commit),CommittedProjectionError);
  assert.equal(rt.view()[0].text,'folded');
  rmSync(cache,{recursive:true});
  const restarted=new Runtime('s',dir,dir);
  assert.equal(restarted.view()[0].text,'folded');
  assert.equal(JSON.parse(readFileSync(cache,'utf8')).adopted_version,prepared.commit);
});
