/** node scripts/bench_hotpaths.ts <checkout> <render|find|map|notice> <size> [repeats=15]
 * Synthetic, scoped component benchmarks. Compare two checkouts in fresh Node processes.
 * Fixture creation and digest validation are outside the timed region; no network or LLM.
 */
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Node, Message } from '../src/messages.ts';
const [root, op, sizeArg, repsArg] = process.argv.slice(2);
const size=Number(sizeArg), reps=Number(repsArg??15);
if(!root || !['render','find','map','notice'].includes(op) || !Number.isSafeInteger(size) || size < 1
  || !Number.isSafeInteger(reps) || reps<1) throw Error('Supply checkout, operation, size and optional repetitions.');
const load=(name:string)=>import(pathToFileURL(resolve(root,'src',name+'.ts')).href);
const {PenroLoop,renderMessages}=await load('spi') as typeof import('../src/spi.ts');
const {buildNaturalContextMap}=await load('context-map') as typeof import('../src/context-map.ts');
const {UnifiedExpectedValueEngine}=await load('engine') as typeof import('../src/engine.ts');
const {estimateTextTokens}=await load('measure') as typeof import('../src/measure.ts');
const dir=mkdtempSync(join(tmpdir(),'penro-hotbench-'));
try {
  // Isolate lazy encoder startup; "first" means first operation on this fixture, not Node boot.
  estimateTextTokens('runtime readiness');
  const raw=Array.from({length:size},(_,i):Message=>({id:'m'+i,role:i%2?'assistant':'user',
    content:(op==='find'? 'event line with intermediate output. '.repeat(26) : 'note ') +
      i + (i===size-1?' NEEDLE-8231':'')}));
  const nodes=raw.map((m,i):Node=>({id:'r'+String(i).padStart(6,'0'),sources:[],complete:true,messages:[m]}));
  let run:()=>unknown;
  if(op==='render'){
    // All raw envelopes are interleaved with one summary each; stress the published Pi projection path.
    const original=new Map(raw.map(m=>[m.id,m.id]));
    const interleaved=nodes.flatMap((n,i)=>[n,{id:'x'+i,text:'summary',complete:true,sources:[]}]);
    run=()=>renderMessages(interleaved,original,n=>n.text!);
  } else if(op==='find'){
    const core = new PenroLoop({session:'benchmark',workspace:dir,directory:join(dir,'session')});
    core.sync(raw); run=()=>core.find(['not-there-1','not-there-2','NEEDLE-8231']);
  } else if(op==='map'){
    run=()=>buildNaturalContextMap(nodes,12000,4000,1500,400);
  } else {
    // Fresh controller state per trial keeps the no-notice decision invariant.
    run=()=>{const engine=new UnifiedExpectedValueEngine({preset:'latest',window:1_000_000,unified:{}});
      engine.setActiveNodesProvider(()=>nodes);engine.input(3000,1,0,50); return engine.buildTransientNotice()??null;};
  }
  const sample=()=>{const t=performance.now();const result=run();return {ms:performance.now()-t,result};};
  const {ms:firstMs,result}=sample(), digest=createHash('sha256').update(JSON.stringify(result)).digest('hex').slice(0,16);
  run();run();
  const times=Array.from({length:reps},()=>sample().ms).sort((a,b)=>a-b);
  const pct=(q:number)=>Number(times[Math.ceil(q*times.length)-1].toFixed(3));
  const checked=createHash('sha256').update(JSON.stringify(run())).digest('hex').slice(0,16);
  if(checked!==digest) throw Error('Unequal results across trials');
  console.log(JSON.stringify({op,size,node:process.version,reps,firstMs:+firstMs.toFixed(3),
    p50Ms:pct(.5),p95Ms:pct(.95),minMs:times[0],maxMs:times.at(-1),digest,
    ...(op==='notice'?{shouldNotify:result!==null}:{})}));
} finally {rmSync(dir,{recursive:true,force:true});}
