import test from 'node:test';
import assert from 'node:assert/strict';
import { linkSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { PenroLoop, type Message } from '../src/spi.ts';
import { relocate, rememberOffload } from '../integrations/omp-offload.ts';
import { session } from './session.ts';

const text = 'original evidence\n'.repeat(12000);
function offload(core: PenroLoop, body = text) {
  const saved = core.maybeOffloadToolOutput({ toolName: 'read', text: body });
  assert.ok(saved);
  rememberOffload(core, saved, body);
  return saved;
}

test('OMP retains only referenced offloads across forks and replays without the parent', t => {
  const parent = new PenroLoop(session(t));
  const child = session(t);
  const { file, preview } = offload(parent);
  offload(parent, text + 'not retained');
  const image = { type: 'image', data: 'keep' };
  const original = [{ type: 'text', text: preview }, image];
  const replay = (): Message => ({ id: 'result', role: 'toolResult', content: original });
  const retained = replay();
  relocate([retained], new PenroLoop(child), parent.archive);
  const dir = join(child.directory, 'tool-out');
  const copied = join(dir, basename(file));
  assert.deepEqual(readdirSync(dir), [basename(file)]);
  assert.equal(readFileSync(copied, 'utf8'), text);
  assert.deepEqual(retained.content, [{ type: 'text', text: preview.replace(file, copied) }, image]);
  assert.deepEqual(original, [{ type: 'text', text: preview }, image]);
  rmSync(parent.archive, { recursive: true });
  const restarted = replay();
  relocate([restarted], new PenroLoop(child));
  assert.deepEqual(restarted.content, retained.content);
  const comparison = replay();
  relocate([comparison], child.directory);
  assert.deepEqual(comparison.content, retained.content);
  const grandchild = new PenroLoop(session(t));
  const nested = replay();
  relocate([nested], grandchild, child.directory);
  const next = join(grandchild.archive, 'tool-out', basename(file));
  assert.deepEqual(nested.content, [{ type: 'text', text: preview.replace(file, next) }, image]);
  assert.equal(readFileSync(next, 'utf8'), text);
});

test('OMP rejects altered previews, unregistered outputs, modified bytes and linked files', t => {
  const parent = new PenroLoop(session(t));
  const child = new PenroLoop(session(t));
  const forged = offload(parent);
  const modified = offload(parent);
  const hard = offload(parent);
  const link = offload(parent);
  const unsigned = parent.maybeOffloadToolOutput({ toolName: 'read', text });
  assert.ok(unsigned);
  // Change only hidden bytes, leaving the visible preview and length intact.
  writeFileSync(modified.file, text.slice(0, 90000) + 'X' + text.slice(90001));
  linkSync(hard.file, join(parent.archive, 'linked'));
  const outside = join(parent.archive, 'outside');
  renameSync(link.file, outside);
  symlinkSync(outside, link.file);
  const previews = ['fake ' + forged.preview, unsigned.preview, modified.preview, hard.preview, link.preview];
  const records = previews.map((content, i) => ({ id: String(i), role: 'toolResult', content }));
  relocate(records, child, parent.archive);
  assert.deepEqual(records.map(record => record.content), previews);
  assert.deepEqual(readdirSync(join(child.archive, 'tool-out')), []);
});
