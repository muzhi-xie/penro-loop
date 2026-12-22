import test from 'node:test';
import assert from 'node:assert/strict';
import { Tiktoken } from 'js-tiktoken/lite';
import ranks from 'js-tiktoken/ranks/o200k_base';
import { boundaries, findCurrent } from '../src/lookup.ts';
import { estimators } from '../src/measure.ts';
import { buildNaturalContextMap } from '../src/context-map.ts';
import { PenroLoop, renderMessages, type Node } from '../src/spi.ts';
import { session } from './session.ts';

test('find builds details only for actual matches and preserves code points and custom estimator order', () => {
  const corpus = ['A'.repeat(75)+'🐋', '🐋'.repeat(100), '𠮷🍋'+ '\ud800'.repeat(84), 'target\n  ' +
    'x'.repeat(39) + '𠮷' + '🐈'.repeat(41), '  \t   '];
  const rows = corpus.map((text,i) => ({id:'r'+i, text, complete: i !== 2, sources:[]}));
  for (const sample of corpus) {
    const points = Array.from(sample.replace(/\s+/g,' ').trim());
    assert.deepEqual(boundaries([sample]),{head:points.slice(0,40).join(''),tail:points.slice(-40).join('')});
  }
  const called: string[]=[];
  const found = estimators.run(s=>{ called.push(s); return s.length; }, () => findCurrent(rows,['absent','target'],'latest'));
  assert.deepEqual(called,corpus); assert.equal(found.length,1); assert.equal(found[0].tokens,corpus[3].length);
  assert.match(findCurrent(Array.from({length:30},(_,i)=>({...rows[0],id:'r'+i})),['A'],'latest').hint!, /20 of 30/);
  assert.throws(()=>findCurrent(Array.from({length:30},()=>rows[0]),['A'],'paper-v1'),/30 matches/);
});

test('o200k budgeted map is byte-for-byte equal to the arbitrary-estimator full-string reference', () => {
  const encoder = new Tiktoken(ranks), words=['南極', 'x.///', '🙂','é', 'e\u0301', "don't", '0.0! ', '𠮷','\u2028X', '\ud800__', 'Ⓟ/', 'αβγ!'];
  const memo = new Map<string,number>();
  for (const seed of [0,1,2]) {
    const nodes:Node[] = Array.from({length:76+seed*13},(_,i)=>({
      id:(i%3===1?'x':'r')+i.toString().padStart(6,'0'),
      complete:true, sources:[], ...(i%3===1? {text:words[(i+seed)%words.length].repeat(i%13+1)} :
        {messages:[{id:'m'+i,role:i%3===0?'user':'assistant',content:words[(i+seed)%words.length].repeat(i%13+1)}]}),
    }));
    const make = ()=>buildNaturalContextMap(nodes,12000,4000,1500,400+seed*37,undefined,true);
    const ref = estimators.run(s=>{
      let v=memo.get(s); if(v===undefined){v=encoder.encode(s,[],[]).length;memo.set(s,v);}return v;
    },make);
    assert.deepEqual(make(),ref);
  }
});

test('projection retains original host order, adjacent summaries, missing IDs, callback semantics and falsy original',()=>{
  const raw=(...ids:string[]):Node=>({id:'r',complete:true,sources:[],messages:ids.map(id=>({id,role:'user',content:''}))});
  const x:Node={id:'x',text:'summary',complete:true,sources:[]};
  const originals=new Map<string,string | undefined>([['b','B'],['a',undefined]]);
  const nodes=[x,raw('a','b'),x,x,raw('unknown'),raw('b'),x,raw('a')];
  assert.deepEqual(renderMessages(nodes,originals,()=>'-'),['-','B',undefined,'-','-','B','-',undefined]);
  const groups:string[]=[];
  renderMessages(nodes,originals,()=>'-',(value, selected,first)=>{groups.push(selected[0].id+first);return value;});
  assert.deepEqual(groups,['btrue','atrue','bfalse','afalse']);
});
test('read-only internals never expose mutable facts via SPI results; find honors a changed stable host ID',t=>{
  const core = new PenroLoop({...session(t),tokenEstimator:s=>s.length});
  const m={id:'a',role:'user',content:'before'};
  const exposed=core.sync([m]); exposed[0].messages![0].content='corrupted';
  const found=core.find(['before']); assert.equal(found.length,1);
  core.sync([{...m,content:'after'}]); assert.equal(core.find(['before']).length,0);assert.equal(core.find(['after']).length,1);
});

test('stable host ID index checks revisions exactly, including object key order and nested edits',t=>{
  const core=new PenroLoop({...session(t), tokenEstimator:s=>s.length});
  const original={id:'m',role:'assistant',content:'A'};
  const first=core.sync([original])[0].id;
  const alternate={id:'m',role:'assistant',content:'B'};
  const second=core.sync([alternate])[0].id;assert.notEqual(second,first);
  assert.equal(core.sync([{...original}])[0].id,first);
  const reordered={content:'A',role:'assistant',id:'m'};
  assert.notEqual(core.sync([reordered])[0].id,first); // durable JSON order is observable in stable IDs
  const nested={id:'m',role:'assistant',content:[{type:'text',text:'v1'}]};
  const old=core.sync([nested])[0].id; nested.content[0].text='v2';
  assert.notEqual(core.sync([nested])[0].id,old);assert.equal(core.sync([alternate])[0].id,second);
});
