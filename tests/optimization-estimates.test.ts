import test from 'node:test';
import assert from 'node:assert/strict';
import { markOwnedNodes, estimateNodeTokens, estimators } from '../src/measure.ts';
import type {Node} from '../src/messages.ts';
test('only immutable runtime revisions reuse token counts; public nodes and host estimators stay live', () => {
 const n: Node = {id:'r000001', messages:[{role:'user', id:'q', content:'x'}],complete:true,sources:[]};
 const original = estimateNodeTokens(n); n.messages![0].content = 'many different strings '.repeat(100);
 assert.ok(estimateNodeTokens(n) > original);
 markOwnedNodes([n]);
 const a = estimateNodeTokens(n);
 assert.equal(estimateNodeTokens(n),a);
 let count = 100;
 estimators.run(()=>count++, ()=>{ assert.equal(estimateNodeTokens(n),100); assert.equal(estimateNodeTokens(n),101); });
 assert.equal(estimateNodeTokens(n),a);
});
