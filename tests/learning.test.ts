import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createPiExtension } from '../integrations/pi.ts';
import { SessionEstimators } from '../src/policy-estimators.ts';
import type { PenroLoop } from '../src/spi.ts';
import { session } from './session.ts';

for (const preset of ['latest', 'experimental'] as const) {
  test(preset + ' restores precise estimates but not request-local state', () => {
    const est = new SessionEstimators(preset);
    est.observeReuse(4);
    est.observeReuse(8, true);
    est.observeStep(1000, 8000);
    est.observeStep(2500, 8000);
    for (let i = 0; i < 40; i++) est.observeOffload(i % 3 === 0);
    est.observeCompaction({ kind: 'append', summaryTokens: 550, removedTokens: 3000 });
    est.observeCompaction({ kind: 'fold', summaryTokens: 900, removedTokens: 500 });
    const saved = est.snapshot();
    const fresh = new SessionEstimators(preset);
    assert.equal(fresh.restore({ ...saved, tau: Infinity }), false);
    assert.equal(fresh.restore({ ...saved, deltas: [] }), false);
    assert.equal(new SessionEstimators('paper-v1').restore(saved), false);
    assert.equal(fresh.restore(saved), true);
    fresh.observeStep(9999, 8000);
    assert.deepEqual(fresh.snapshot(), saved);
  });
}

test('Pi learning is opt-in; warm starts skip previously observed reads', async t => {
  const o = session(t);
  let core!: PenroLoop, command: any;
  const hooks: Record<string, Function> = {};
  const choices: string[] = [];
  const ctx = {
    cwd: o.workspace, sessionManager: { getSessionId: () => o.session },
    ui: { select: () => choices.shift() },
  };
  function start(preset: 'latest' | 'experimental' = 'latest') {
    createPiExtension({ agentDir: o.workspace, preset, onCore: c => core = c })({
      on: (name: string, hook: Function) => hooks[name] = hook,
      registerCommand: (_: string, value: unknown) => command = value,
      registerTool() {},
    });
    hooks.session_start({}, ctx);
  }
  start();
  const file = join(core.archive, 'penro-learning.json');
  const raw = [{ id: 'a', role: 'assistant', content: '',
    callContents: { a: 'read ' + JSON.stringify({ path: core.archive + '/history.txt' }) } }];
  core.sync(raw);
  core.buildTransientNotice();
  const tau = core.status().policy_tau;
  assert.ok(tau > 10);
  hooks.session_shutdown({}, ctx);
  assert.equal(existsSync(file), false);
  start();
  assert.equal(core.status().policy_tau, 10);
  core.sync(raw);
  core.buildTransientNotice();
  choices.push('Session learning: relearn', 'Back');
  await command.handler('settings', ctx);
  assert.equal(existsSync(file), false);
  choices.push('Session learning: relearn', 'Remember — reuse session estimates');
  await command.handler('settings', ctx);
  assert.ok(existsSync(file));
  for (let i = 0; i < 2; i++) {
    start();
    assert.equal(core.status().policy_tau, tau);
    core.sync(raw);
    core.buildTransientNotice();
    assert.equal(core.status().policy_tau, tau);
    assert.equal(core.status().archive_miss_count, 0);
    hooks.session_shutdown({}, ctx);
  }
  start('experimental');
  assert.equal(core.status().policy_tau, 10);
  choices.push('Session learning: remember', 'Relearn — start fresh');
  await command.handler('settings', ctx);
  assert.equal(existsSync(file), false);
});
