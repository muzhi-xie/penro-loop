import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { atomicWritePrivate, JournalFile } from '../src/journal-io.ts';
import { Runtime } from '../src/runtime.ts';
import { session } from './session.ts';

test('a complete JSON record spanning multiple chunks and a split Unicode codepoint survives; torn tail does not', t => {
  const { workspace } = session(t);
  const path = join(workspace, 'history.jsonl');
  const expected = { value: 'a'.repeat(65524) + '🚲'.repeat(33333) };
  const line = JSON.stringify(expected);
  writeFileSync(path, line + '\n{"tor');
  const events: unknown[] = [];
  const j = new JournalFile(path);
  j.replay(v => events.push(v)); j.append({ second: true });
  assert.deepEqual(events, [expected]);
  assert.equal(readFileSync(path, 'utf8'), line + '\n{"second":true}\n');
  writeFileSync(path, line);
  new JournalFile(path).replay(v => assert.deepEqual(v, expected));
  assert.equal(readFileSync(path, 'utf8'), line + '\n');
});

test('invalid complete line rejects without modifying archive or later tail', t => {
  const {workspace} = session(t), path = join(workspace,'history.jsonl');
  const body = '{"ok":1}\n{broken}\n{"tail"'; writeFileSync(path,body);
  assert.throws(() => new JournalFile(path).replay(() => {}), /Invalid complete journal record/);
  assert.equal(readFileSync(path,'utf8'), body);
});

test('stale writers cannot append or rewind projection; concurrent live owner fails fast', t => {
  const {workspace}=session(t), path=join(workspace,'history.jsonl'), active=join(workspace,'active.json');
  const a = new JournalFile(path), b = new JournalFile(path);
  a.replay(()=>{}); b.replay(()=>{}); a.append({a:1}); a.publishDerived(active, 'one');
  assert.throws(()=>b.publishDerived(active,'stale'), /another writer/);
  assert.throws(()=>b.append({b:1}), /another writer/);
  assert.equal(readFileSync(active,'utf8'),'one');
  const db = new DatabaseSync(join(workspace,'.penro-writer.sqlite'));
  try { db.exec('BEGIN IMMEDIATE'); assert.throws(()=>a.append({c:1}),/writer lock/); }
  finally { db.close(); }
  a.append({c:2});
  assert.equal(readFileSync(path,'utf8'),'{"a":1}\n{"c":2}\n');
});

test('process exit releases OS lock, and the next writer can restore a torn tail', t => {
  const {workspace}=session(t), path=join(workspace,'history.jsonl'), lock=join(workspace,'.penro-writer.sqlite');
  const a=new JournalFile(path); a.replay(()=>{}); a.append({ack:true});
  const code = "const db=new(require('node:sqlite').DatabaseSync)(process.argv[1]);db.exec('BEGIN IMMEDIATE');require('node:fs').appendFileSync(process.argv[2],'{partial');process.exit(0);";
  execFileSync(process.execPath,['-e',code,lock,path]);
  const events:unknown[]=[]; const b=new JournalFile(path); b.replay(v=>events.push(v));
  assert.deepEqual(events,[{ack:true}]); b.append({after:true});
});

test('atomic projection replacement and re-open repair stale manifest', t => {
  const opts=session(t);const original=new Runtime(opts.session,opts.directory,opts.workspace);
  original.sync([{id:'one',role:'user',content:'original'}]);
  const path=join(opts.directory,'active.json'), json=readFileSync(path,'utf8');
  atomicWritePrivate(path,'{}'); new Runtime(opts.session,opts.directory,opts.workspace);
  assert.equal(readFileSync(path,'utf8'),json); assert.ok(existsSync(path));
});

test('local sync does not change a caller-visible view after stale data rejection', t=>{
  const opts=session(t), a=new Runtime(opts.session,opts.directory,opts.workspace);
  a.sync([{id:'a',role:'user',content:'A'}]);
  const b=new Runtime(opts.session,opts.directory,opts.workspace);
  a.sync([{id:'a',role:'user',content:'A'},{id:'b',role:'user',content:'B'}]);
  const before=b.view();
  assert.throws(()=>b.sync([{id:'c',role:'user',content:'C'}]), /another writer/);
  assert.deepEqual(b.view(),before);
  // Losing worker must reopen, not continue from private staged state.
  const recovered=new Runtime(opts.session,opts.directory,opts.workspace);
  assert.deepEqual(recovered.view(),a.view());
  appendFileSync(join(opts.directory,'history.jsonl'), '{"partial');
  assert.deepEqual(new Runtime(opts.session,opts.directory,opts.workspace).view(), a.view());
});

test('each torn prefix of a multi-event transaction yields no partial batch', t => {
  const {workspace} = session(t), file=join(workspace,'history.jsonl');
  const journal=new JournalFile(file); journal.replay(()=>{}); journal.appendMany([{fact:1},{reference:1},{live:1}]);
  const batch=readFileSync(file, 'utf8');
  for(let n=1;n<batch.length-1;n++) {
    writeFileSync(file,batch.slice(0,n));const seen:unknown[]=[];
    new JournalFile(file).replay(e=>seen.push(e)); assert.deepEqual(seen,[]);
  }
  writeFileSync(file,batch);const seen:unknown[]=[]; new JournalFile(file).replay(e=>seen.push(e));
  assert.deepEqual(seen,[{fact:1},{reference:1},{live:1}]);
});

test('reopen fails closed on a complete record with a lost dependency', t => {
  const o = session(t);
  const r = new Runtime(o.session, o.directory, o.workspace);
  r.sync([{id:'note',role:'user',content:'one'}]);
  const path = join(o.directory,'history.jsonl'), prefix = readFileSync(path,'utf8');
  const damaged = [
    {kind:'original', id:'r000001', key:'absent'},
    {kind:'version',value:{id:'v000002',parent:'missing',meta:{session:'one',edits:[],base:[]},refs:{}}},
    {kind:'version',value:{id:'v000002',meta:{session:'one',edits:[],base:[]},refs:{r000001:'absent'}}},
  ];
  for (const item of damaged) {
    const file=prefix+JSON.stringify(item)+'\n'; writeFileSync(path,file);
    assert.throws(()=>new Runtime(o.session,o.directory,o.workspace), /Invalid (original fact|saved version) reference/);
    assert.equal(readFileSync(path,'utf8'),file);
  }
});
