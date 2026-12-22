/** Run independently for base and candidate: node scripts/bench-storage.mjs CHECKOUT N [N ...].
 * A trial appends one new complete group per call, then recovers random, late prefixes.
 * No provider, cache priming or network; measures local Storage, not model RTT. */
import {mkdtempSync,rmSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {performance} from 'node:perf_hooks';
import assert from 'node:assert/strict';
const [checkout,...sizes] = process.argv.slice(2);
const { Storage }=await import(pathToFileURL(join(resolve(checkout),'src/storage.ts')));
const id=i=>'r'+String(i).padStart(6,'0');
const percentile=(xs,p)=>xs.toSorted((a,b)=>a-b)[Math.ceil(xs.length*p)-1];
for(const arg of sizes){
  const n=Number(arg);
  if(!Number.isSafeInteger(n)||n<1)throw Error('positive integer N required');
  const dir=mkdtempSync(join(tmpdir(),'penro-storebench-'));
  try {
    let s=new Storage(dir);const st=s.load('bench'), times=[];
    const start=performance.now();
    for(let j=1;j<=n;j++){
      const k=id(j), node={id:k,complete:true,sources:[],messages:[{id:'m'+j,role:'assistant',content:'sample row '+j}]};
      st.base.push(k);st.nodes[k]=node;st.nextId=j+1;
      const t=performance.now(); s.append(st,[node]); times.push(performance.now()-t);
    }
    const app=performance.now()-start;
    const restart=performance.now();s=new Storage(dir);const cold=s.load('bench');const coldMs=performance.now()-restart;
    assert.deepEqual(cold.base,st.base);
    const qTimes=[];let sum=0;
    for(let i=0;i<51;i++){
      const pos=n-Math.floor((i*3571 % 1000)/1000*n*.1);
      const t=performance.now(), prefix=s.baseThrough(id(pos));
      qTimes.push(performance.now()-t);
      assert.equal(prefix.length,pos);assert.equal(prefix[0],id(1));assert.equal(prefix.at(-1),id(pos));sum+=prefix.length;
    }
    console.log(JSON.stringify({n,node:process.version,platform:process.platform,arch:process.arch,appendTotalMs:app,appendP50Ms:percentile(times,.5),appendP95Ms:percentile(times,.95),openPlusLoadMs:coldMs,latePrefixP50Ms:percentile(qTimes,.5),latePrefixP95Ms:percentile(qTimes,.95),journalBytes:statSync(join(dir,'history.jsonl')).size,checksum:sum}));
  } finally {rmSync(dir,{recursive:true,force:true})}
}
