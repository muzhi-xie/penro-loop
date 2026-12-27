import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PenroLoop, sessionDirectory } from '../src/spi.ts';
import { createPiExtension } from '../integrations/pi.ts';
import { PiSession } from '../integrations/pi-session.ts';
import { defaults } from '../integrations/pi-settings.ts';
import { noticeKind, refresh, runCommand, type PiDisplay } from '../integrations/pi-ui.ts';
import { findResult } from '../integrations/pi-tools.ts';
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

test('status, footer and panel keep host totals when the session is reopened', t => {
  const o = session(t);
  const first = new PiSession(o);
  first.recordUsage({ input: 32000, output: 20, cost: 0.5 });
  const prior = first.status();
  const core = new PiSession(o);
  core.recordUsage({ input: 2000, output: 10, cost: 0.25 });
  const display: PiDisplay = {
    prefs: defaults, panel: false, noticeKind: '', action: '',
    status(current) {
      const live = current.status();
      return {
        ...live,
        requests: prior.requests + live.requests,
        reportedCost: prior.reportedCost + live.reportedCost,
        peakInput: Math.max(prior.peakInput!, live.peakInput!),
      };
    },
  };
  let footer = '', panel: string[] = [];
  const ctx = {
    model: { contextWindow: 64000 },
    ui: {
      setStatus(_: string, text: string) { footer = text; },
      setWidget(_: string, lines: string[]) { panel = lines; },
    },
  };
  const status = runCommand('status', {}, core, display, 'usage');
  const stats = JSON.parse(status.slice('Penro Loop '.length));
  assert.equal(stats.reportedCost, 0.75);
  assert.equal(stats.requests, 2);
  assert.equal(stats.peakInput, 32000);
  runCommand('panel on', ctx, core, display, 'usage');
  assert.match(footer, /2K\/64K \(peak 32K\)/);
  assert.match(panel[0], /active 2K\/64K · peak 32K/);
  assert.match(panel[2], /reqs 2/);
});

test('a hidden display skips statistics and the footer alone never reads history', t => {
  const core = new PiSession(session(t));
  const status = t.mock.method(core, 'status');
  const view = t.mock.method(core, 'view');
  const display: PiDisplay = { status: c => c.status(), prefs: defaults, panel: false, noticeKind: '', action: '' };
  refresh({}, core, display);
  assert.equal(status.mock.callCount(), 0);
  const updates: string[] = [];
  const ui = {
    setStatus: (_: string, text: string) => updates.push(text),
    setWidget: () => assert.fail('panel is disabled'),
  };
  refresh({ ui }, core, display);
  assert.match(updates[0], /Penro/);
  assert.equal(status.mock.callCount(), 1);
  assert.equal(view.mock.callCount(), 0);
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

test('oversized cache file is ignored cleanly and Pi adapter preserves counters across reload, preset switch, and fork', async t => {
  const o = session(t);
  const oversized = join(o.directory, 'penro-counters.json');
  mkdirSync(o.directory, { recursive: true });
  // Valid JSON exceeding the 64 KiB cap (would otherwise parse cleanly if the size guard were absent)
  const validCounters = {
    compaction_count: 5, local_compaction_count: 5, native_compaction_count: 0,
    append_count: 5, fold_count: 0, delete_count: 0, compactionSavedTokens: 1000,
    bash_ingress_offload_count: 0, bash_ingress_saved_tokens: 0,
  };
  writeFileSync(
    oversized,
    JSON.stringify({ version: 1, session: o.session, value: validCounters, pad: ' '.repeat(70 * 1024) }),
  );
  assert.equal(new PiSession(o).status().compaction_count, 0);

  let id = 'parent', core!: PenroLoop, cmd!: Function;
  const hooks: Record<string, Function> = {};
  const messages: any[] = [
    { role: 'user', content: 'start' },
    { role: 'assistant', content: 'long reply '.repeat(200) },
    { role: 'user', content: 'next' },
  ];
  const entries = messages.map((m, i) => ({ sourceEntry: { id: 'e' + i }, messages: [m] }));
  const ctx = {
    cwd: o.workspace,
    sessionManager: {
      getSessionId: () => id,
      getBranch: () => entries.map(e => e.sourceEntry),
      buildSessionProjection: () => ({ entries, messages }),
    },
  };
  const open = () => {
    createPiExtension({ agentDir: o.workspace, onCore: c => core = c, tokenEstimator: s => s.length })({
      on: (name: string, fn: Function) => hooks[name] = fn,
      registerTool() {},
      registerCommand: (_: string, def: any) => cmd = def.handler,
    });
    hooks.session_start({}, ctx);
  };
  open();
  hooks.context({ messages }, ctx);
  core.replace([{ start_id: core.view()[0].id, text: 'compact' }]);
  assert.ok(core.maybeOffloadToolOutput({ toolName: 'bash', text: 'z'.repeat(50000) }));
  const before = core.status();
  assert.equal(before.local_compaction_count, 1);
  assert.equal(before.bash_ingress_offload_count, 1);

  // Reload and switch presets: totals persist without double-counting
  open();
  hooks.context({ messages }, ctx);
  for (const preset of ['paper-v1', 'experimental', 'latest']) {
    await cmd('preset ' + preset, ctx);
    assert.equal(core.status().local_compaction_count, 1);
    assert.equal(core.status().bash_ingress_offload_count, 1);
    assert.equal(core.status().savedTokens, before.savedTokens);
  }

  // Fork to child starts child totals at 0; returning to parent preserves parent totals
  const parentFile = join(o.workspace, 'parent.jsonl');
  writeFileSync(parentFile, JSON.stringify({ type: 'session', id }) + '\n');
  id = 'child';
  hooks.session_start({ reason: 'fork', previousSessionFile: parentFile }, ctx);
  assert.equal(core.status().local_compaction_count, 0);
  assert.equal(core.status().savedTokens, 0);
  id = 'parent';
  hooks.session_start({}, ctx);
  assert.equal(core.status().local_compaction_count, 1);
  assert.equal(core.status().savedTokens, before.savedTokens);
});

test('Pi notice classification and lookup self_id follow core header and open tail semantics', t => {
  assert.equal(noticeKind(undefined), '');
  assert.equal(
    noticeKind('<penro_notice>\nContext space is low (~3.0K before host automatic compaction): compress obsolete completed work now.\n</penro_notice>'),
    'urgent',
  );
  assert.equal(
    noticeKind('<penro_notice>\nContext cleanup is worthwhile now: compress clearly obsolete work blocks.\nCurrent context map (in order; K = thousand tokens):\nr000001  user  1.0K  urgent fix needed\n</penro_notice>'),
    'notice',
  );

  // Reused tool call ID resolves the active incomplete tail group rather than an earlier completed group,
  // and excludes calls that already received a tool result in a parallel batch.
  const core = new PenroLoop(session(t));
  core.sync([
    { id: 'u1', role: 'user', content: 'early work' },
    { id: 'a1', role: 'assistant', content: 'old step', calls: ['dup-id'] },
    { id: 't1', role: 'tool', content: 'old result', resultFor: 'dup-id' },
    { id: 'u2', role: 'user', content: 'current work' },
    { id: 'a2', role: 'assistant', content: 'parallel calls', calls: ['dup-id', 'done-id'] },
    { id: 't2', role: 'tool', content: 'done result', resultFor: 'done-id' },
  ]);
  const tailId = core.view().at(-1)!.id;
  const openLookup = findResult(core, 'dup-id', ['early work']);
  assert.equal(openLookup.details.self_id, tailId);
  assert.match(openLookup.content[0].text, new RegExp(`^self_id: ${tailId}\\n`));
  assert.equal(findResult(core, 'done-id', ['early work']).details.self_id, undefined);
});
