import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { PenroLoop } from '../src/spi.ts';
import { session } from './session.ts';

const child = `
import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
const [opt, stage, id] = process.argv.slice(1);
if(stage==='partial') {
  const write=fs.writeFileSync;
  fs.writeFileSync=function(path,body,options) {
    if(typeof path==='string' && path.includes('/catalog/') && typeof body==='string') {
      write(path,body.slice(0,16),options); process.exit(71);
    }
    return write(path,body,options);
  };
  syncBuiltinESMExports();
}
const {PenroLoop}=await import('./src/spi.ts');
if(stage==='published') {
  const {Runtime}=await import('./src/runtime.ts');
  Runtime.prototype.replace=()=>process.exit(72); // after the page is linked, before the journal transaction
}
new PenroLoop({...JSON.parse(opt), tokenEstimator:s=>s.length}).replace([{start_id:id,text:'prepared'}]);
`;

for(const stage of ['partial','published'] as const)
  test('interrupted paged fold remains retryable: '+stage,t=>{
    const o=session(t), opts={...o,tokenEstimator:(s:string)=>s.length};
    const app=new PenroLoop(opts);
    const [a,b]=app.sync(['first','second'].map(id=>({id,role:'assistant',content:(id+' ').repeat(14000)})));
    const exit=spawnSync(process.execPath,['--input-type=module','-e',child,JSON.stringify(o),stage,a.id],{encoding:'utf8'});
    assert.equal(exit.status,stage==='partial'?71:72,exit.stderr);
    const reopened=new PenroLoop(opts);
    assert.deepEqual(reopened.view().map(n=>n.id),[a.id,b.id]);
    const canonical=join(o.directory,'catalog','x000003.md');
    assert.equal(existsSync(canonical),stage==='published');
    const old=stage==='published'?readFileSync(canonical,'utf8'):undefined;
    const resumed=reopened.replace([{start_id:stage==='partial'?a.id:b.id,text:'completed'}]);
    const n=resumed.messages.find(n=>n.text)!;
    const ref=n.text!.match(/ → (.+\.md)\n<\/penro_directory>$/)?.[1];
    assert.ok(ref);
    if(stage==='published') {assert.notEqual(ref,canonical);assert.equal(readFileSync(canonical,'utf8'),old);}
    else assert.equal(ref,canonical);
    const rows=readFileSync(join(o.directory,'history.txt'),'utf8').split('\n');
    const body=Array.from(readFileSync(ref,'utf8').matchAll(/history\.txt:(\d+)-(\d+)/g),([,a,b])=>rows.slice(+a-1,+b).join('\n')).join('\n');
    assert.ok(body.includes(stage==='partial'?'first first':'second second'));
    assert.ok(!body.includes(stage==='partial'?'second second':'first first'));
    assert.equal(new PenroLoop(opts).view().find(n=>n.text)?.text,n.text);
  });
