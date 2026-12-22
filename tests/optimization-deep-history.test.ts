import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceMessages, type State } from '../src/messages.ts';
import { retainedState } from '../src/history.ts';
test('deep version chains retain source order and shared evidence without recursive stack limits', () => {
  const state: State={session:'deep',nextId:1,edits:[],base:[],nodes:{}};
  for (const id of ['a','b']) state.nodes[id]={id,complete:true,sources:[],messages:[{id,role:'user',content:id}]};
  let prev='a';
  for(let i=0;i<18000;i++){const id='x'+i;state.nodes[id]={id,complete:true,text:'layer',sources:[prev]};prev=id;}
  state.nodes.top={id:'top',complete:true,text:'root',sources:[prev,'b',prev]};state.base=['top'];
  assert.deepEqual(sourceMessages(state,'top').map(x=>x.id),['a','b','a']);
  assert.equal(Object.keys(retainedState(state).nodes).length,18003);
});
