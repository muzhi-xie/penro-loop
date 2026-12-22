import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readable, recoverBody } from '../src/structure-view.ts';
import { PenroLoop } from '../src/spi.ts';
import { session } from './session.ts';

test('round-trip literal and generated layout markers without interpreting the source', () => {
  for (const text of ['@@json-layout []\n[ "a", "b" ]', '@@json-layout invalid\nordinary',
    '@@continued literal\nordinary', '["hello",' + ' '.repeat(8000) + '"world"]',
    '𠮷文🙂ab'.repeat(2000), 'a\n@@continued 2\n"a"\n"b"']) {
    assert.equal(recoverBody(readable(text)), text);
  }
});

test('restart repairs a torn derived projection, preserving all earlier line positions', t => {
  const opts = session(t);
  const messages = [{id:'a',role:'user',content:'before'}, {id:'b',role:'assistant',content:'first\nsecond\n末尾'}];
  new PenroLoop(opts).sync(messages);
  const file = join(opts.directory, 'history.txt'), original = readFileSync(file);
  const secondHeader = original.indexOf('@@ r000002');
  assert.ok(secondHeader > 0);
  for (const cut of [secondHeader, secondHeader+4, original.indexOf('first\n')+6, original.length-3, original.length-1]) {
    writeFileSync(file, original.subarray(0,cut));
    new PenroLoop(opts).sync(messages);
    assert.deepEqual(readFileSync(file), original, 'cut at byte ' + cut);
  }
});
