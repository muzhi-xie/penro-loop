// Both arguments are independent repo checkouts. Subprocesses never open the same session concurrently.
import assert from 'node:assert/strict';import {mkdtempSync,rmSync} from 'node:fs';import {join,resolve} from 'node:path';import {tmpdir} from 'node:os';import {execFileSync} from 'node:child_process';import {fileURLToPath,pathToFileURL} from 'node:url';
const [from,to,role,work,commit,id]=process.argv.slice(2),self=fileURLToPath(import.meta.url);
if(!from||!to|| (role && (!['write-old','continue-new','reopen-new'].includes(role)||process.env.PENRO_QA_UPGRADE_WORK!==work))) throw Error('Usage: node upgrade.mjs BASELINE CANDIDATE');
const raw=[{id:'intent',role:'user',content:'Do not round estimates.'},{id:'evidence',role:'assistant',content:[{type:'text',text:'Verified value: 12.75 days.'}]},{id:'next',role:'user',content:'Retain units for follow-up.'}];
function rawState(nodes){return nodes.map(n=>({id:n.id,originals:n.messages?.map(m=>m.id),summary:n.text?.split('\n')[0]}));}
if(!role){
 const tmp=mkdtempSync(join(tmpdir(),'penro-upgrade-'));try{const run=(r,...args)=>JSON.parse(execFileSync(process.execPath,[self,from,to,r,tmp,...args],{encoding:'utf8',env:{...process.env,PENRO_QA_UPGRADE_WORK:tmp}}));
  const before=run('write-old');const upgraded=run('continue-new',before.commit,before.id);const reopened=run('reopen-new',upgraded.commit,before.id);assert.deepEqual(before.state,upgraded.oldState);assert.equal(reopened.facts[0].content[0].text,'Verified value: 12.75 days.');assert.equal(reopened.state.at(-1).originals[0],'more');console.log(JSON.stringify({exactOriginalsRecovered:true,visibleOldSnapshotStable:true,newFoldSurvivesSecondProcess:true,oldState:before.state,commits:reopened.history},null,2));
 } finally {rmSync(tmp,{recursive:true,force:true})}
} else {
 const root=resolve(role==='write-old'?from:to),{PenroLoop}=await import(pathToFileURL(join(root,'src','spi.ts')).href),loop=new PenroLoop({session:'legacy',workspace:work,directory:join(work,'data'),workspaceLink:true});
 if(role==='write-old'){const ns=loop.sync(raw);const result=loop.replace([{start_id:ns[1].id,text:'Unit = days; look up exact value before using.'}]);console.log(JSON.stringify({state:rawState(loop.at({commit:result.commit})),commit:result.commit,id:result.messages[1].id}));}
 if(role==='continue-new'){const oldState=rawState(loop.at({commit}));assert.deepEqual(loop.sources(id),[raw[1]]);loop.sync([...raw,{id:'more',role:'assistant',content:'Follow-up completed.'}]);const result=loop.replace([{start_id:id,text:'Validated: 12.75 days; do not round.'}]);console.log(JSON.stringify({oldState,commit:result.commit}));}
 if(role==='reopen-new'){const state=rawState(loop.at({commit}));console.log(JSON.stringify({state,history:loop.history(),facts:loop.sources(id)}));}
}
