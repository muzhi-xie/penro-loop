/** node scripts/test-export-v1-session.mjs /path/to/pristine/upstream-at-5a6ffa4
 * Its dependencies must be installed. This test uses no network, credential, or model. */
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,existsSync,readFileSync,mkdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';import{join,resolve}from'node:path';import {pathToFileURL} from 'node:url';
import{Storage as V2}from'../src/storage.ts';
import{Runtime}from'../src/runtime.ts';import{PenroLoop}from'../src/spi.ts';
import{exportV1Session}from'./export-v1-session.mjs';
if(!process.argv[2])throw Error('Supply a pristine legacy checkout');
const upstream=resolve(process.argv[2]), load=(name)=>import(pathToFileURL(join(upstream,'src',name+'.ts')));
const {Storage:V1}=await load('storage'),{PenroLoop:OldLoop}=await load('spi');
const root=mkdtempSync(join(tmpdir(),'penro-downgrade-')), source=join(root,'source'),target=join(root,'converted');
const options=directory=>({session:'s',workspace:root,directory,workspaceLink:false});
const json=o=>JSON.parse(JSON.stringify(o));
try{
  const input=new PenroLoop(options(source)), messages=Array.from({length:256},(_,i)=>({id:'m'+i,role:i===255?'user':'assistant',content:'sample row '+i}));
  input.sync(messages.slice(0,64));input.sync(messages);const rt=new Runtime('s',source,root);
  const [first]=rt.view();const prepared=rt.prepare([{start_id:first.id,end_id:first.id,replacement_markdown:'plain summary'}]);rt.adopt(prepared.commit);
  const newer=new PenroLoop(options(source)), record=readFileSync(join(source,'history.jsonl'));
  const check=await exportV1Session(source,target,true);
  assert.ok(check.events>256);assert.ok(!existsSync(target));await exportV1Session(source,target);
  const older=new OldLoop(options(target));
  assert.deepEqual(json(older.view()),json(newer.view()));assert.deepEqual(older.history(),newer.history());
  assert.deepEqual(json(older.recover(first.id)),json(newer.recover(first.id)));
  assert.deepEqual(json(older.at({through:'m221'})),json(newer.at({through:'m221'})));
  const v1=new V1(target),v2=new V2(source);
  assert.deepEqual(v1.load('s'),v2.load('s'));
  assert.deepEqual(v1.baseThrough('r000200'),v2.baseThrough('r000200'));
  await assert.rejects(exportV1Session(source,target),/nonexistent directory/);
  await assert.rejects(exportV1Session(source,join(source,'nested'),true),/nonexistent directory/);
  assert.deepEqual(readFileSync(join(source,'history.jsonl')),record);
  // Unsupported fork/external-path/corrupt data must leave no apparently converted session.
  const blocked=join(root,'blocked');
  const old=JSON.parse('{"kind":"version","value":{"meta":{"origin":{}}}}');
  for(const event of [old,{kind:'fact',key:'x',node:{evidence:{version:1}}},{kind:'future-format'}]){
    const bad=mkdtempSync(join(root,'unsupported-'));writeFileSync(join(bad,'history.jsonl'),JSON.stringify(event)+'\n');
    await assert.rejects(exportV1Session(bad,blocked));assert.ok(!existsSync(blocked));
  }
  mkdirSync(join(source,'unknown-asset'));await assert.rejects(exportV1Session(source,blocked),/Unknown archive entry/);
  console.log('PASS: upstream 5a6ffa4 opened converted host session; public view, history, at, recover and complete storage equal; dry-run, no overwrite, source untouched and fail-closed checks passed');
}finally{rmSync(root,{recursive:true,force:true})}
