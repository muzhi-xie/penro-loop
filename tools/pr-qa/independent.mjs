// Reproducible black-box acceptance for the public host SPI; no LLM or network needed.
// Usage: node tools/pr-qa/independent.mjs TRUSTED_CHECKOUT correctness|bench|cold|loc|lifecycle|cacheprobe
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync, readFileSync, writeFileSync, statSync, existsSync, readdirSync,realpathSync, rmSync, appendFileSync, cpSync} from 'node:fs';
import {tmpdir,availableParallelism,release,arch} from 'node:os';
import {join,resolve,relative} from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {execFileSync,spawnSync} from 'node:child_process';
import {performance} from 'node:perf_hooks';
const [root0,mode='correctness']=process.argv.slice(2);
if (!root0) throw Error('Usage: node independent.mjs TRUSTED_CHECKOUT correctness|bench|cold|loc|lifecycle|cacheprobe');
const publicModes = ['correctness','bench','cold','loc','lifecycle','cacheprobe'];
if (!publicModes.includes(mode)) {
 const tmpParent=process.env.PENRO_QA_CHILD_ROOT;
 if (!tmpParent || !['reopen','crash-after-commit','cold-one'].includes(mode))
   throw Error('Invalid mode; internal dataset workers are not CLI entry points.');
 if (mode!=='cold-one' && !['parent','crashed'].some(n=>resolve(process.argv[4]??'.')===join(tmpParent,n)))
   throw Error('Invalid internal fixture directory.');
}
if (publicModes.includes(mode) && process.argv.length>4) throw Error('Unexpected CLI arguments.');
for (const k of ['SAMPLES','WARMUP','COLD_SAMPLES','LIFECYCLE_SAMPLES'])
 if (process.env[k]!==undefined && (!/^\d+$/.test(process.env[k]) || !Number.isSafeInteger(Number(process.env[k])) || Number(process.env[k])<(k==='WARMUP'?0:1))) throw Error('Invalid '+k);
if (process.env.SIZES && !process.env.SIZES.split(',').every(x=>/^\d+$/.test(x)&&Number.isSafeInteger(+x)&&+x>=8)) throw Error('Invalid SIZES; use integers >= 8.');
if (process.env.KINDS && !process.env.KINDS.split(',').every(k=>['repeat','append','repeat-copy'].includes(k))) throw Error('Unknown KINDS.');
const root=resolve(root0), here=fileURLToPath(import.meta.url), git=(...opts)=>execFileSync('git',['-C',root,...opts],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trimEnd();
let hasGit=false;try{hasGit=realpathSync(git('rev-parse','--show-toplevel'))===realpathSync(root)}catch{}
const dirs=['src','integrations','tests','scripts','examples'];
function sourceFiles(){
 if(hasGit)return git('ls-files','-z','--',...dirs).split('\0').filter(Boolean);
 const files=[];function walk(sub){for(const item of readdirSync(join(root,sub),{withFileTypes:true})){const r=join(sub,item.name);if(item.isDirectory())walk(r);else if(item.isFile())files.push(r)}}for(const sub of dirs)if(existsSync(join(root,sub)))walk(sub);
 return files.sort();
}
const sourceList=sourceFiles(),production=sourceList.filter(f=>/^(src|integrations)\/.*\.[cm]?[jt]sx?$/.test(f)).sort();
const h=createHash('sha256');for(const f of production)h.update(f+'\0').update(readFileSync(join(root,f))).update('\0');
const base={format:1,mode,sha:hasGit?git('rev-parse','HEAD'):null,productionSourceFingerprint:h.digest('hex'),inventory:hasGit?'tracked git files':'unversioned source tree',trackedDirty:hasGit?!!git('diff','--name-only','HEAD','--',...dirs):null,node:process.version,os:release(),arch:arch(),cpus:availableParallelism(),started:new Date().toISOString()};
const tmp=mkdtempSync(join(tmpdir(),'penro-blackbox-')), pathFor=id=>join(tmp,id);
const opts=id=>({directory:pathFor(id),session:id,workspace:tmp,workspaceLink:false,preset:'latest',model:'offline-fixture-unknown',usableWindow:112000});
const out=(r)=>process.stdout.write(JSON.stringify({...base,...r},null,2)+'\n');
const count=Number(process.env.SAMPLES??101), warm=Number(process.env.WARMUP??8), clock=()=>performance.now();
const quant=(xs,p)=>xs.toSorted((a,b)=>a-b)[Math.max(0,Math.ceil(p*xs.length)-1)];
const measures=xs=>({n:xs.length,p50_ms:quant(xs,.5),p95_ms:quant(xs,.95),p99_ms:quant(xs,.99),min_ms:Math.min(...xs),max_ms:Math.max(...xs),raw_ms:xs});
const messages=n=>Array.from({length:n},(_,i)=>{
  let content='record '+i+': '+('global metric=count; validation step completed; ').repeat(3+i%4)+(i%16===0?' constraint: totals exclude test traffic.':'');
  const m={id:'m'+String(i),role:i%16===0?'user':'assistant',content};
  if (i%16===5) Object.assign(m,{calls:['t'+i],content:[{type:'tool_call',name:'read',arguments:{path:'report'+(i%5)+'.txt'}}]});
  if (i%16===6) Object.assign(m,{role:'toolResult',resultFor:'t'+(i-1)});
  return m;
});
let spi;
const load=()=>import(pathToFileURL(join(root,'src','spi.ts')).href);
function render(nodes,rows){const map=new Map(rows.map(m=>[m.id,m]));return spi.renderMessages(nodes,map,n=>({id:n.id,role:'assistant',content:n.text}));}
function normalize(s){if(typeof s==='string')return s.split(tmp).join('[workspace]');if(Array.isArray(s))return s.map(normalize);if(s&&typeof s==='object')return Object.fromEntries(Object.entries(s).map(([k,v])=>[k,normalize(v)]));return s}
async function correctness(){
  let o=opts('parent'),loop=new spi.PenroLoop(o);
  const msg=(id,role,content,extra={})=>({id,role,content,...extra});
  const raw=[msg('intent','user','Compute old items'),msg('evidence','assistant',[{type:'text',text:'Corrected denominator 73 (not 72).'}]),msg('run','assistant','two calls',{calls:['first','second']}),msg('out2','toolResult','second output',{resultFor:'second'}),msg('out1','toolResult','first output',{resultFor:'first'}),msg('next','user','Return denominator including unit.'),msg('trail','assistant','finish')];
  const parts=loop.sync(raw.slice(0,4));const p=parts.at(-1);assert.equal(p.complete,false);
  assert.throws(()=>loop.replace([{start_id:p.id,text:'partial fold'}]));
  const whole=loop.sync(raw);assert(whole.every(n=>n.complete));assert.deepEqual(render(whole,raw),raw);
  const group=whole.find(n=>n.messages?.some(m=>m.id==='run'));assert.equal(group.id,p.id);
  assert.throws(()=>loop.at({through:'out2'}));
  const canonical=structuredClone(loop.view());assert.throws(()=>loop.sync([...raw,raw[0]]));
  assert.deepEqual(loop.view(),canonical);
  const latest=whole.find(n=>n.messages?.some(m=>m.id==='next'));
  assert.throws(()=>loop.replace([{start_id:latest.id,text:'drop current ask'}]));
  assert.deepEqual(loop.view(),canonical);
  const first=loop.replace([{start_id:whole[0].id,end_id:whole[1].id,text:'Denominator was corrected to 73; unit: items.'}]);
  const oldSummary=first.messages[0];assert.deepEqual(loop.sources(oldSummary.id),raw.slice(0,2));
  const orig=structuredClone(loop.at({commit:first.commit}));
  const second=loop.replace([{start_id:oldSummary.id,end_id:group.id,text:'73 items; two checks completed.'}]);const folded=second.messages[0];
  assert.deepEqual(loop.sources(folded.id),raw.slice(0,5));
  assert.deepEqual(loop.at({commit:first.commit}),orig);
  assert.throws(()=>loop.at({commit:'v999999'}));assert.throws(()=>loop.sources('x999999'));
  const checked=loop.view();checked[0].sources.length=0;checked.at(-1).messages[0].content='caller mutation';assert.notEqual(loop.view().at(-1).messages[0].content,'caller mutation');assert(loop.view()[0].sources.length>0);
  const mo=opts('mutable');const mi=new spi.PenroLoop(mo);const mr=[msg('editme','user',[{type:'text',text:'initial'}])];
  const beforeMutable=mi.sync(mr)[0];mr[0].content[0].text='revised-in-place';const afterMutable=mi.sync(mr)[0];assert.equal(afterMutable.messages[0].content[0].text,'revised-in-place');assert.equal(mi.sources(beforeMutable.id)[0].content[0].text,'initial');
  const expected=structuredClone(loop.view());
  const unchanged=loop.sync(structuredClone(raw));assert.deepEqual(unchanged,expected);
  const journal=readFileSync(join(o.directory,'history.jsonl'),'utf8');loop.sync(raw);assert.equal(readFileSync(join(o.directory,'history.jsonl'),'utf8'),journal);
  // Reject locally after the socket-equivalent error; retry exactly the same projection. No real provider is contacted.
  let attempts=0;const provider=async()=>{if(++attempts===1)throw Error('simulated disconnected transport');return {input:100,output:15,cached:70,cost:.01}};
  const attemptsBefore=loop.status().requests;await assert.rejects(provider(),/simulated/);assert.equal(loop.status().requests,attemptsBefore);
  const afterDrop=render(loop.sync(raw),raw);loop.recordUsage(await provider());assert.equal(loop.status().requests,attemptsBefore+1);
  assert.deepEqual(afterDrop,render(expected,raw));
  const child=loop.fork({session:'branch',directory:pathFor('branch'),workspace:tmp,point:{commit:first.commit}});
  const payload=ns=>JSON.stringify(ns.map(({commit,...n})=>n)).split(pathFor('branch')).join('%SESSION%').split(o.directory).join('%SESSION%');assert.equal(payload(child.view()),payload(orig));
  const ref=child.view()[0].text.match(/([^\s]+\/history\.txt):(\d+)-(\d+)/);assert(ref);const referenced=readFileSync(ref[1],'utf8').split('\n').slice(+ref[2]-1,+ref[3]).join('\n');assert(referenced.includes('Corrected denominator 73'));const forkEvidencePointsToChild=ref[1]===join(pathFor('branch'),'history.txt');assert.throws(()=>child.at({commit:second.commit}));
  const roundtrip=execFileSync(process.execPath,[here,root,'reopen',o.directory],{encoding:'utf8',env:{...process.env,PENRO_QA_CHILD_ROOT:tmp}});
  const reopened=JSON.parse(roundtrip);
  assert.deepEqual(reopened.ids,loop.view().map(n=>n.id));assert.deepEqual(reopened.commits,loop.history());
  const crashdir=pathFor('crashed');const crash=spawnSync(process.execPath,[here,root,'crash-after-commit',crashdir],{encoding:'utf8',env:{...process.env,PENRO_QA_CHILD_ROOT:tmp}});assert.equal(crash.signal,'SIGKILL',crash.stderr);
  const afterKill=new spi.PenroLoop({...opts('crash'),directory:crashdir});assert.equal(afterKill.history().length,1);const crNode=afterKill.view()[0];assert.equal(afterKill.sources(crNode.id)[0].content,'Exact old record 73');assert.equal(afterKill.view().at(-1).messages[0].content,'Keep this request');
  const corrupt=(name,tail)=>{const d=pathFor(name);cpSync(o.directory,d,{recursive:true});appendFileSync(join(d,'history.jsonl'),tail);
    try{const r=new spi.PenroLoop({...o,directory:d});let preserved=JSON.stringify(r.view()).split(d).join('%SESSION%')===JSON.stringify(expected).split(o.directory).join('%SESSION%')&&JSON.stringify(r.sources(folded.id))===JSON.stringify(raw.slice(0,5));
      if(!preserved)throw Error('silent state mismatch');return {behavior:'recovered',preserved};}
    catch(err){if(String(err.message)==='silent state mismatch')throw err;return {behavior:'rejected',error:err.name};}};
  // Exact, unfurled tool output with one long physical line; ASCII + CJK + combining mark + emoji.
  const lr=opts('long');const l2=new spi.PenroLoop(lr);const long=Array.from({length:12000},(_,i)=>(i%5?'row':'中é👩‍💻')+i+';').join('');
  const logs=[msg('q','user','inspect logs'),msg('cmd','assistant','tool',{calls:['huge']}),msg('out','toolResult',long,{resultFor:'huge'}),msg('q2','user','recall exact lines')];
  const lnodes=l2.sync(logs);const sum=l2.replace([{start_id:lnodes[1].id,text:'tool output archived; inspect raw before quoting values'}]).messages[1];assert.equal(l2.recover(sum.id).find(m=>m.id==='out').content,long);
  const text=readFileSync(join(lr.directory,'history.txt'),'utf8');const lines=text.split('\n');const readableLongLineRetainsAll=lines.some((l,i)=>{const m=l.match(/^@@continued (\d+)$/);return m&&lines.slice(i+1,i+1+(+m[1])).map(x=>JSON.parse(x)).join('')===long;});assert(readableLongLineRetainsAll);
  // Older log's final event was complete but lacked its last LF. Verify suffix repair by appending and reopening.
  const noLf=pathFor('oldnl');cpSync(o.directory,noLf,{recursive:true});const logNoLf=join(noLf,'history.jsonl');const last=readFileSync(logNoLf);assert.equal(last.at(-1),10);writeFileSync(logNoLf,last.subarray(0,-1));
  let legacyNoLf;try{const n=new spi.PenroLoop({...o,directory:noLf});const trace=[...raw,msg('later','assistant','after restart')];n.sync(trace);const rr=new spi.PenroLoop({...o,directory:noLf});assert(rr.view().some(x=>x.messages?.some(m=>m.id==='later')));legacyNoLf='restored_and_appendable';}catch(e){legacyNoLf='rejected_on_reopen_or_append';}
  const tail=corrupt('partial','{"kind":'),bad=corrupt('bad','not-valid-json\n');
  assert.equal(bad.behavior,'rejected'); // a complete corrupted record must not be silently accepted.
  return {readableLongLineRetainsAll,forkEvidencePointsToChild,checks:['fresh process recovers last returned commit after writer SIGKILL (not hardware power-loss)','mutating a returned view does not mutate store','same host ID with in-place nested change is observed while old raw history stays readable','long mixed Unicode line recovered verbatim through public SPI','incomplete tool group','stable group ID when completed','render equals original order','duplicate input ID rejected without published edits','latest user request preserved','version and original facts survive refolding','unknown IDs rejected','duplicate projection unchanged with no appended journal events','simulated transport failure followed by a successful retry; no duplicate usage','parent/fork views isolated','fresh process sees same committed state','corrupt complete record rejected'],tails:{validLastRecordWithoutNewline:legacyNoLf,incompleteTrailingRecord:tail,corruptCompleteRecord:bad},observable_manifest:normalize({raw:raw.map(x=>x.id),render:afterDrop.map(x=>({id:x.id,role:x.role})),commits:loop.history(),openIds:reopened.ids,first:orig.map(n=>n.id),child:child.view().map(n=>n.id),source:loop.sources(folded.id),fidelity:folded.text.split('\n')[0]})};
}
function bench(){
  const trials={};
  for (const n of (process.env.SIZES||'32,256,1024').split(',').map(Number)) for(const kind of (process.env.KINDS||'repeat,append').split(',')){
    const o=opts('n'+n+kind);const l=new spi.PenroLoop(o);const all=messages(n+warm+count+2);let raw=all.slice(0,n);let res=l.sync(raw);
    const archived=l.replace([{start_id:res[0].id,end_id:res[3].id,text:'Group 0 concluded: exclude test traffic.'}]);assert(archived.commit);
    const phases=Object.fromEntries(['sync','render','advisory','usage','total'].map(k=>[k,[]]));
    for(let i=-warm;i<count;i++){
      if(kind==='append')raw=all.slice(0,n+i+warm+1);
      if(kind==='repeat-copy')raw=structuredClone(raw);
      const t=clock();const nodes=l.sync(raw);const s=clock();const rendered=render(nodes,raw);const r=clock();
      const notice=l.buildTransientNotice(false);const a=clock();l.recordUsage({input:n*32+i+warm+10,output:100,cached:n*16});const z=clock();
      assert(rendered.length>0);if(i>=0)for(const [k,v] of [['sync',s-t],['render',r-s],['advisory',a-r],['usage',z-a],['total',z-t]])phases[k].push(v);
    }
    trials[n+'_'+kind]=Object.fromEntries(Object.entries(phases).map(([k,v])=>[k,measures(v)]));
  }
  return {scope:'Warm hosted SPI call sync→render (including host originals Map)→advisory→usage; deterministic, local tmpdir, default tokenizer, no provider/network, one fold; append grows by one message per call, repeated passes reuse same transcript.',warmup:warm,trials};
}
function lifecycle(){
  const samples=Number(process.env.LIFECYCLE_SAMPLES||15);const trials={};
  for(const n of (process.env.SIZES||'32,256,1024').split(',').map(Number)){
   const seed=opts('seed'+n),loop=new spi.PenroLoop(seed),raw=messages(n),nodes=loop.sync(raw);
   const init=loop.replace([{start_id:nodes[0].id,end_id:nodes[3].id,text:'Baseline unit: count; denominator confirmed.'}]);const initSummary=init.messages[0].id;
   let ps={reopen:[],find:[],recover:[],replace:[],fork:[]};for(let i=-1;i<samples;i++){
    const d=pathFor('action'+n+'_'+i),child=pathFor('branch'+n+'_'+i);cpSync(seed.directory,d,{recursive:true});
    const t=clock();const fresh=new spi.PenroLoop({...seed,directory:d});const a=clock();fresh.find(['denominator']);const b=clock();
    const recovered=fresh.recover(initSummary);const c=clock();const newer=fresh.replace([{start_id:initSummary,text:'Revised: denominator confirmed; unit still count.'}]);const e=clock();
    const forked=fresh.fork({session:'branch',directory:child,workspace:tmp,point:{commit:init.commit}});const f=clock();
    assert.deepEqual(recovered,raw.slice(0,4));assert.notEqual(newer.commit,init.commit);assert(forked.view().length);
    if(i>=0){for(const [k,v] of Object.entries({reopen:a-t,find:b-a,recover:c-b,replace:e-c,fork:f-e}))ps[k].push(v);}rmSync(d,{recursive:true,force:true});rmSync(child,{recursive:true,force:true});
   }
   trials[n]=Object.fromEntries(Object.entries(ps).map(([k,x])=>[k,measures(x)]));
  }
  return{scope:'Same frozen one-fold state restored per sample (untimed fixture copy), first sample discarded, warm Node process and OS caches; new SPI object, lookup, recover, second fold, fork. Different operation latencies, not additive SLA.',trials};
}
function loc(){
 const files=sourceList;
 const groups={production:files.filter(f=>/^(src|integrations)\/.*\.[cm]?[jt]sx?$/.test(f)),tests:files.filter(f=>/^tests\/.*\.[cm]?[jt]sx?$/.test(f)),scripts:files.filter(f=>/^scripts\/.*\.[cm]?[jt]sx?$/.test(f)),examples:files.filter(f=>/^examples\/.*\.[cm]?[jt]sx?$/.test(f))};
 return{definition:'Source .js/.ts/.tsx/.jsx/.mjs/.cjs variants; physical lines incl. comments/blanks; production = src/ + integrations/; tests/scripts/examples separated. Excludes lockfiles, dist, deps, generated data and untracked files. LF-delimited, includes final unterminated line.',groups:Object.fromEntries(Object.entries(groups).map(([group,names])=>{let physical=0,nonblank=0,bytes=0;for(const name of names){const b=readFileSync(join(root,name));bytes+=b.length;const lines=b.toString().split('\n');if(!lines.at(-1))lines.pop();physical+=lines.length;nonblank+=lines.filter(s=>s.trim()).length;}return[group,{files:names.length,physical,nonblank,bytes}];}))};
}
try {
 if(mode==='loc')out(loc());
 else if(mode==='cold'){
  const samples=Number(process.env.COLD_SAMPLES||12);const full=[],inside=[],policyReady=[];for(let i=0;i<samples;i++){const t=clock();const res=JSON.parse(execFileSync(process.execPath,[here,root,'cold-one'],{encoding:'utf8',env:{...process.env,PENRO_QA_CHILD_ROOT:tmp}}));full.push(clock()-t);inside.push(res.importAndFirstCallMs);policyReady.push(res.importThroughSecondCallMs);}
  out({scope:'Fresh local node process each time; subprocess measurement includes harness and process startup but filesystem page cache is not flushed. 32-message first projection; the second completed cycle is also timed to include any tokenizer or economic-policy work deferred by cold startup.',processWall:measures(full),importAndFirstCall:measures(inside),importThroughSecondCall:measures(policyReady)});
 }else{
  const start=clock();spi=await load();
  if(mode==='correctness')out(await correctness());
  else if(mode==='bench')out(bench());
  else if(mode==='lifecycle')out(lifecycle());
  else if(mode==='cacheprobe'){
   const req=createRequire(join(root,'package.json')),enc=new (req('js-tiktoken/lite').Tiktoken)(req('js-tiktoken/ranks/o200k_base'));
   const cacheTrials=[];for(const cap of [1024,8192]){const cache=new Map();let misses=0,hits=0;
    const l=new spi.PenroLoop({...opts('measure'+cap),tokenEstimator:text=>{if(cache.has(text)){hits++;return cache.get(text);}misses++;const n=enc.encode(text,[],[]).length;if(cache.size>=cap)cache.delete(cache.keys().next().value);cache.set(text,n);return n;}});
    const raw=messages(1024);const ns=l.sync(raw);l.replace([{start_id:ns[0].id,end_id:ns[3].id,text:'Group 0 concluded: exclude test traffic.'}]);
    for(let i=0;i<8;i++){l.sync(raw);l.recordUsage({input:32768,output:100,cached:16000});l.buildTransientNotice(false);}
    const a=hits,b=misses,t=clock();const notices=[];for(let i=0;i<8;i++){l.sync(raw);l.recordUsage({input:32768,output:100,cached:16000});notices.push(l.buildTransientNotice(false)?.split('\n')[0]??'none');}
    cacheTrials.push({cap,hits:hits-a,misses:misses-b,msPerIteration:(clock()-t)/8,firstNoticeLines:notices});}
   out({note:'Isolated mechanism probe, same actual o200k encoder and FIFO text-key estimator via SPI; wall times are not official before/after scores.',cacheTrials});
  }
  else if(mode==='reopen'){const path=process.argv[4];const l=new spi.PenroLoop({...opts('parent'),directory:path});process.stdout.write(JSON.stringify({ids:l.view().map(n=>n.id),commits:l.history()}));}
  else if(mode==='crash-after-commit'){const dest=process.argv[4];const l=new spi.PenroLoop({...opts('crash'),directory:dest});const raw=[{id:'r1',role:'assistant',content:'Exact old record 73'},{id:'r2',role:'user',content:'Keep this request'}];const [n]=l.sync(raw);l.replace([{start_id:n.id,text:'Archived count 73'}]);rmSync(tmp,{recursive:true,force:true});process.kill(process.pid,'SIGKILL');}
  else if(mode==='cold-one'){const l=new spi.PenroLoop(opts('cold'));const raw=messages(32);let nodes=l.sync(raw);render(nodes,raw);l.buildTransientNotice(false);l.recordUsage({input:990,output:20,cached:0});const first=clock()-start;nodes=l.sync(raw);render(nodes,raw);l.buildTransientNotice(false);l.recordUsage({input:1000,output:20,cached:950});out({importAndFirstCallMs:first,importThroughSecondCallMs:clock()-start});}
  else throw Error('Unknown mode');
 }
}finally{rmSync(tmp,{recursive:true,force:true});}
