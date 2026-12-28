import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPiExtension } from '../integrations/pi.ts';
import { loadPreferences, settings } from '../integrations/pi-settings.ts';
import { learning } from '../src/learning.ts';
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

function prefsFile(workspace: string, learningMode: 'relearn' | 'remember') {
  const file = join(workspace, 'penro-loop.json');
  writeFileSync(file, JSON.stringify({ footer: ['preset', 'input'], tight: false, learning: learningMode }));
  return file;
}

test('Restore footer defaults keeps the session learning choice', async t => {
  const o = session(t);
  const file = prefsFile(o.workspace, 'remember');
  const choices = ['Footer', 'Restore footer defaults'];
  await settings({ ui: { select: () => choices.shift() } } as any, file,
    { preset: 'latest', setPreset() {} }, () => {});
  const saved = loadPreferences(file);
  assert.equal(saved.learning, 'remember');
  assert.equal(saved.footer.length > 2, true);
});

test('Remember keeps estimates per /tree branch archive, never across incompatible branches', t => {
  const o = session(t);
  prefsFile(o.workspace, 'remember');
  const common = { sourceEntry: { id: 'e0' }, messages: [{ role: 'user', content: 'common A' }] };
  const branchA = [common,
    { sourceEntry: { id: 'e1' }, messages: [{ role: 'assistant', content: 'old branch reply' }] },
    { sourceEntry: { id: 'e2' }, messages: [{ role: 'user', content: 'old branch follow-up' }] }];
  const branchB = [common, { sourceEntry: { id: 'e3' }, messages: [{ role: 'user', content: 'new branch D' }] }];
  let entries = branchA;
  const ctx = {
    cwd: o.workspace,
    sessionManager: {
      getSessionId: () => 'tree-learning',
      buildSessionProjection: () => ({ entries, messages: entries.flatMap(e => e.messages) }),
    },
  };
  const hooks: Record<string, Function> = {};
  let core!: PenroLoop;
  createPiExtension({ agentDir: o.workspace, onCore: c => core = c })({
    on: (name: string, fn: Function) => hooks[name] = fn, registerTool() {}, registerCommand() {},
  });
  const send = () => hooks.context({ messages: entries.flatMap(e => e.messages) }, ctx);

  hooks.session_start({}, ctx);
  send();
  const archiveA = core.archive;
  const engine = learning.get(core)!;
  const { preset, estimates } = engine.snapshot();
  engine.restore({ preset, estimates: { ...estimates, tau: 30, baseTau: 30 } });
  core.buildTransientNotice();
  assert.equal(core.status().policy_tau, 30);
  assert.ok(existsSync(join(archiveA, 'penro-learning.json')));

  entries = branchB;
  hooks.session_tree({}, ctx);
  send();
  assert.notEqual(core.archive, archiveA);
  assert.equal(core.status().policy_tau, 10, 'an incompatible branch must start cold');

  entries = branchA;
  hooks.session_tree({}, ctx);
  send();
  assert.equal(core.archive, archiveA);
  assert.equal(core.status().policy_tau, 30, 'returning restores the original branch estimates');
});
