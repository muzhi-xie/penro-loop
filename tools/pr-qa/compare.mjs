// Usage: node compare.mjs ./reports/baseline ./reports/candidate [optional label]
// Expected suffixes for each prefix: -bench.json -cold.json -loc.json -correctness.json
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const [a,b]=process.argv.slice(2), get=(prefix,kind)=>JSON.parse(readFileSync(prefix+'-'+kind+'.json','utf8'));
const stable=xs=>JSON.stringify(xs,(_,v)=>v&&!Array.isArray(v)&&typeof v==='object'?Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b))):v);
const [bc,cc,bt,ct,bl,cl,bcold,ccold]=['correctness','bench','loc','cold'].flatMap(k=>[get(a,k),get(b,k)]);
assert.equal(bc.node,cc.node);assert.equal(bt.warmup,ct.warmup);
assert.deepEqual(Object.keys(bt.trials).sort(),Object.keys(ct.trials).sort());
assert.equal(stable(bc.observable_manifest),stable(cc.observable_manifest),'observable semantic manifest changed');
assert.equal(cc.readableLongLineRetainsAll,true);assert.equal(cc.tails.corruptCompleteRecord.behavior,'rejected');
const stats=(x,y)=>Object.fromEntries([50,95,99].map(p=>{const q='p'+p+'_ms';return['p'+p,{baseline_ms:x[q],candidate_ms:y[q],speedup:x[q]/y[q]}]}));
const traceA=get(a,'trace'),traceB=get(b,'trace');assert.equal(stable(traceA),stable(traceB),'deterministic policy or archive trace changed');
const lifeA=get(a,'lifecycle'),lifeB=get(b,'lifecycle'),life=Object.fromEntries(Object.entries(lifeA.trials).map(([n,ops])=>[n,Object.fromEntries(Object.entries(ops).map(([k,x])=>[k,stats(x,lifeB.trials[n][k])]))]));
const copyA=get(a,'copy'),copyB=get(b,'copy'),copy=Object.fromEntries(Object.entries(copyA.trials).map(([n,ops])=>[n,stats(ops.total,copyB.trials[n].total)]));
const paths=Object.fromEntries(Object.entries(bt.trials).map(([k,ph])=>[k,Object.fromEntries(Object.entries(ph).map(([phase,x])=>{const y=ct.trials[k][phase];assert.equal(x.n,y.n);return[phase,stats(x,y)]}))]));
console.log(JSON.stringify({baseline:bt.sha,candidate:ct.sha,same_observable_manifest:true,same_provenance_and_long_text:true,unchanged_seeded_state_traces:Object.keys(traceA).length,fork_points_locally:{baseline:bc.forkEvidencePointsToChild,candidate:cc.forkEvidencePointsToChild},tails:{baseline:bc.tails,candidate:cc.tails},production_LOC:{baseline:bl.groups.production,candidate:cl.groups.production,ratio:cl.groups.production.physical/bl.groups.production.physical},local_warm_paths:paths,reconstructed_full_history_copy:copy,lifecycle:life,cold_import_first_call:stats(bcold.importAndFirstCall,ccold.importAndFirstCall),cold_import_through_second_call:stats(bcold.importThroughSecondCall,ccold.importThroughSecondCall),interpretation:'Results concern these workload distributions only. Cold starts, app/network/inference wall time and measured runtime phases are not interchangeable. Source equivalence is not proven by the bounded fixtures.'},null,2));
