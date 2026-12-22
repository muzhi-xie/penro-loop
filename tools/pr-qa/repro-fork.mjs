// SPDX-License-Identifier: Apache-2.0
// Two synthetic, local reproductions for the Penro Loop candidate ebea307.
// Only run with a checkout you trust: its public SPI module is executed.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const usage = 'Usage: node repro-fork.mjs TRUSTED_CHECKOUT [--strict]';
const args = process.argv.slice(2);
const strict = args[1] === '--strict';
const knownError = 'Unresolvable archive evidence; context unchanged';
const ids = nodes => nodes.map(n => n.id);
const outcomes = [];

// XFAIL means fork() returned and view() then threw the exact known error.
// XPASS means only that this particular view opened with the expected IDs;
// it is not a general correctness claim about all content or references.
function checkView(label, child, expectedIds, extra = {}) {
  let result;
  try {
    result = child.view();
  } catch (e) {
    if (!(e instanceof Error) || e.message !== knownError) throw e;
    outcomes.push('XFAIL');
    console.log(JSON.stringify({case:label,outcome:'XFAIL',phase:'view',message:knownError,...extra}));
    return;
  }
  assert.deepEqual(ids(result), expectedIds, 'Unexpected visible IDs');
  outcomes.push('XPASS');
  console.log(JSON.stringify({case:label,outcome:'XPASS',phase:'view',...extra}));
}

function run(PenroLoop, root) {
  const options = (session, tokenEstimator) => ({
    session, directory:join(root,session), workspace:root, tokenEstimator,
  });
  const length = s => s.length;
  const prefixCase = () => {
    const p = new PenroLoop(options('parent',length));
    const g = p.sync(['A','B','C','Question'].map((id,i) => ({
      id, role:i===3 ? 'user' : 'assistant', content:id,
    })));
    const h = p.replace([{start_id:g[0].id,text:'remember A and C'},{start_id:g[2].id,text:null}]);
    const s = h.messages[0];
    assert.deepEqual(ids(h.messages),[s.id,g[1].id,g[3].id]);
    assert.equal(s.evidence?.spans?.length,2,'Expected evidence for A and C');
    const full = p.fork({...options('full',length), point:{commit:h.commit}});
    assert.deepEqual(ids(full.view()),ids(h.messages),'Full-commit control did not open');
    const prefix = p.fork({...options('prefix',length), point:{through:s.id}});
    checkView('transferred-evidence-prefix',prefix,[s.id],{fullCommitControl:'passed',parentSpans:2});
  };
  const layoutCase = () => {
    const scale = s => 4*s.length;
    const p = new PenroLoop(options('layout',scale));
    const [a] = p.sync([{id:'A',role:'assistant',content:'x'.repeat(1000)},
      {id:'Q',role:'user',content:'Question'}]);
    const h = p.replace([{start_id:a.id,text:'summary A'}]);
    const child = p.fork({...options('layout-child',scale),point:{commit:h.commit}});
    function firstHeader(session) {
      const data = readFileSync(join(root,session,'history.txt'),'utf8');
      const match = /^@@ \S+ revision=(\S+) body_lines=(\d+)$/m.exec(data);
      assert.ok(match, 'Missing readable fact header');
      return { revision:match[1], lines:Number(match[2]) };
    }
    const parentHeader = firstHeader('layout'), childHeader = firstHeader('layout-child');
    assert.equal(childHeader.revision,parentHeader.revision,'Control: compared facts must share a revision');
    checkView('custom-estimator-full-commit',child,ids(h.messages),{
      parentBodyLines:parentHeader.lines,childBodyLines:childHeader.lines,
    });
  };
  // A setup failure, changed assertion, or different exception is never an XFAIL.
  for (const [name,test] of [['transferred-evidence-prefix',prefixCase],['custom-estimator-full-commit',layoutCase]]) {
    try { test(); }
    catch {
      outcomes.push('ERROR');
      console.error(JSON.stringify({case:name,outcome:'ERROR',message:'Unexpected setup, control or assertion result; not the known failure.'}));
    }
  }
}

if (args.length===1 && args[0]==='--help') {
  console.log(usage+'\nDefault: 0 = both known failures reproduced, 3 = behavior changed. Strict: 1 = a known failure reproduced, 0 = both views opened. Both modes: 2 = usage/setup/unexpected result.');
} else if (!args[0] || args[0].startsWith('-') || args.length>2 || (args.length===2 && !strict)) {
  console.error(usage); process.exitCode=2;
} else {
  let root;
  try {
    const {PenroLoop} = await import(pathToFileURL(resolve(args[0],'src','spi.ts')).href);
    root = mkdtempSync(join(tmpdir(),'penro-qa-fork-'));
    run(PenroLoop, root);
    process.exitCode = outcomes.includes('ERROR') || outcomes.length!==2 ? 2 :
      strict ? (outcomes.includes('XFAIL') ? 1 : 0) : (outcomes.every(x=>x==='XFAIL') ? 0 : 3);
  } catch {
    console.error('Cannot load the trusted checkout or start the local fixture.'); process.exitCode=2;
  } finally {
    // Never accept an archive path to remove; root can only come from mkdtempSync.
    if (root) try { rmSync(root,{recursive:true,force:true}); }
    catch { console.error('Temporary fixture cleanup did not complete.'); process.exitCode=2; }
  }
}
