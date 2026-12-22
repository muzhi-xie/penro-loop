// Deterministic state-machine check. Compare equivalent traces from the frozen baseline and candidate.
import assert from 'node:assert/strict';import {createHash} from 'node:crypto';import {mkdtempSync,rmSync,mkdirSync} from 'node:fs';import {join,resolve} from 'node:path';import {tmpdir} from 'node:os';import {pathToFileURL} from 'node:url';
const root=resolve(process.argv[2]),{PenroLoop}=await import(pathToFileURL(join(root,'src/spi.ts')).href),tmp=mkdtempSync(join(tmpdir(),'penro-trace-'));
const digest=o=>createHash('sha256').update(JSON.stringify(o).split(tmp).join('%TMP%')).digest('hex');
const out={};try{for(const preset of ['paper-v1','latest','experimental'])for(const seed of [27,119,813]){
 let rng=seed;const roll=()=>((rng=(Math.imul(rng,1664525)+1013904223)>>>0)>>>0);const raw=[],trace=[],notices=[];const opts={directory:join(tmp,preset+seed),session:'seed'+seed,workspace:join(tmp,preset+seed+'-workspace'),workspaceLink:true,preset,model:'offline-fixture-unknown',usableWindow:12000};
 mkdirSync(opts.workspace);const loop=new PenroLoop(opts);let folds=0;
 for(let s=0;s<40;s++){
  const mode=roll()%7,base=s+'-'+seed;
  if(s===0||mode===1||s%8===0)raw.push({id:'u'+base,role:'user',content:'Keep criterion Q'+s+'; per record, not per row.'});
  else if(mode===3||mode===4){raw.push({id:'a'+base,role:'assistant',content:[{type:'tool_call',name:'read',arguments:{path:'source'+(s%3)+'.ts'}}],calls:['c'+base]},{id:'t'+base,role:'toolResult',content:'Observation '+s+' '+('metric values ').repeat(s%5+1),resultFor:'c'+base});}
  else raw.push({id:'a'+base,role:'assistant',content:[{type:'text',text:'Checked criterion '+s+'; value '+(roll()%1000)+'.'}]});
  const v=loop.sync(s%2===0?raw:structuredClone(raw));let latest=raw.findLast(m=>m.role==='user').id;
  if(s>=4 && s%4===0){const eligible=v.filter(n=>n.complete&&(!n.messages||n.messages.every(m=>m.id!==latest)));let choose=eligible[roll()%eligible.length];
   if(choose){const before=loop.sources(choose.id),r=loop.replace([{start_id:choose.id,...(preset==='experimental' && choose.text?{override:true}:{}),text:'Round '+s+'; recheck original record '+(before[0]?.id??'none')}]);assert.deepEqual(loop.sources(r.changes[0].replacement),before);folds++;}}
  const notice=loop.buildTransientNotice(raw.at(-1).role==='user');loop.recordUsage({input:4000+s*120,cached:3000,output:30});
  const ns=loop.view();assert(ns.some(n=>n.messages?.some(m=>m.id===latest)));
  if(s%9===8&&loop.history().length){const c=loop.history().at(-1);const at=loop.at({commit:c});assert(at.every(n=>n.id));}
  trace.push([ns.map(n=>n.id),ns.map(n=>loop.sources(n.id).map(m=>m.id)),loop.history()]);notices.push(notice??null);
 }
 out[preset+':'+seed]={steps:trace.length,folds,shape_and_sources:digest(trace),advisories:digest(notices),noticeCount:notices.filter(Boolean).length};
}}finally{rmSync(tmp,{recursive:true,force:true});}
console.log(JSON.stringify(out,null,2));
