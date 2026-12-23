import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PenroLoop, sessionDirectory } from '../src/spi.ts';
import { PiSession } from '../integrations/pi-session.ts';
import { session } from './session.ts';

test('session totals continue after reopen without replaying usage or edits', t => {
  const o = { ...session(t), tokenEstimator: (s: string) => s.length };
  const first = new PiSession(o);
  first.sync([{ id: 'old', role: 'assistant', content: 'long answer'.repeat(100) },
    { id: 'new', role: 'user', content: 'next' }]);
  first.replace([{ start_id: first.view()[0].id, text: 'summary' }]);
  first.replace([{ start_id: first.view()[0].id, text: 'short' }]);
  first.recordUsage({ input: 1000, output: 20 });
  first.nativeCompacted();
  assert.ok(first.maybeOffloadToolOutput({ toolName: 'bash', text: 'a'.repeat(50000) }));
  const before = first.status();
  assert.ok(before.compactionSavedTokens > 0 && before.bash_ingress_saved_tokens > 0);
  // DSH and other SPI consumers own their own baselines.
  assert.equal(new PenroLoop(o).status().compaction_count, 0);
  const next = new PiSession(o);
  const after = next.status();
  assert.equal(after.compaction_count, 3);
  assert.equal(after.local_compaction_count, 2);
  assert.equal(after.append_count, 1);
  assert.equal(after.fold_count, 1);
  assert.equal(after.native_compaction_count, 1);
  assert.equal(after.bash_ingress_offload_count, 1);
  assert.equal(after.savedTokens, before.savedTokens);
  assert.equal(after.requests, 0);
  next.nativeCompacted();
  assert.equal(new PiSession(o).status().native_compaction_count, 2);
  const file = join(o.directory, 'penro-counters.json');
  writeFileSync(file, '{');
  const cold = new PiSession(o);
  assert.equal(cold.status().compaction_count, 0);
  assert.equal(cold.view()[0].text, first.view()[0].text);
});

test('parent and child sessions sharing an agent directory keep separate totals', t => {
  const { workspace } = session(t);
  const open = (session: string) => new PiSession({
    workspace, session, directory: sessionDirectory(join(workspace, 'agent'), session),
  });
  const parent = open('parent');
  parent.nativeCompacted();
  const child = open('child');
  assert.equal(child.status().native_compaction_count, 0);
  child.nativeCompacted();
  parent.nativeCompacted();
  assert.equal(open('parent').status().native_compaction_count, 2);
  assert.equal(open('child').status().native_compaction_count, 1);
});

test('a failed cache write does not fail the committed operation', t => {
  const o = session(t);
  const core = new PiSession(o);
  mkdirSync(join(o.directory, 'penro-counters.json'));
  core.nativeCompacted();
  assert.equal(core.status().native_compaction_count, 1);
});
