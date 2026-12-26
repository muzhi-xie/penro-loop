import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { PenroLoop, lightModel, type Preset } from '../src/spi.ts';
import { PolicyController, SessionEstimators, type PolicyNode, type PolicyOptions } from '../src/policy.ts';
import { RATE_CARDS, ReplayAdapter, replayFixture } from './verify_paper_v1_invariants.ts';

const presets = ['paper-v1', 'latest', 'experimental'] as const;
const fixtures = [
  ['conversation', 112000, 'standard', [213, 9, 0, 71902, 35559, 21.34, 7.66]],
  ['coding', 240000, 'standard', [636, 16, 0, 221120, 95580, 104.75, 40]],
  ['mixed', 240000, 'discount', [151, 3, 0, 220755, 98741, 4.60, 14.09]],
] as const;

const mixedFolds: Record<Preset, number> = { 'paper-v1': 0, latest: 0, experimental: 0 };
class CheckedReplay extends ReplayAdapter {
  override onCompacted(event: Parameters<ReplayAdapter['onCompacted']>[0]) {
    if (this.name !== 'paper-v1' && event.removedSummaryCount) {
      assert.ok(event.removedSummaryTokens && event.removedSummaryTokens <= event.removedTokens);
      const mixed = event.removedSummaryTokens < event.removedTokens;
      assert.equal(event.pool === 'fold', !mixed);
      assert.equal(event.kind, 'fold');
      if (mixed) mixedFolds[this.name as Preset]++;
    }
    super.onCompacted(event);
  }
}
const rows = fixtures.flatMap(([fixture, window, card, frozen]) => presets.map(preset => {
  const { calls, compactions, nativeC, peak, avgIn, usd, tau } =
    replayFixture(new CheckedReplay(preset), fixture + '.json', window, RATE_CARDS[card].rates);
  assert.equal(nativeC, 0, fixture + ' ' + preset);
  assert.equal(calls, frozen[0]);
  if (preset === 'paper-v1')
    assert.deepEqual([calls, compactions, nativeC, peak, avgIn, usd, tau], frozen, fixture);
  return { fixture, preset, calls, compactions, nativeC, peak, avgIn, usd, tau };
}));
assert.ok(mixedFolds.latest > 0, 'Expected mixed work and summary folds in latest replay');
assert.ok(mixedFolds.experimental > 0, 'Expected mixed work and summary folds in experimental replay');
console.log('Tier 1 · Offline fixture replay, mixed folds', { latest: mixedFolds.latest, experimental: mixedFolds.experimental });
console.table(rows);

const config = { usableWindow: 128000, rates: RATE_CARDS.flat.rates };
const work: PolicyNode[] = [
  { id: 'old', kind: 'work', complete: true, tokens: 10000 },
  { id: 'now', kind: 'user', complete: true, tokens: 100 },
];

function archiveDecay(preset: Preset) {
  const est = new SessionEstimators(preset);
  // A burst during the first 50 turns, followed by 450 quiet turns.
  for (let turn = 0; turn < 500; turn++) {
    est.onUserTurn();
    est.observeCompaction({ kind: 'append', removedTokens: 10000, summaryTokens: 800 });
    if (turn < 50) {
      est.observeReuse(10, true);
      assert.equal(est.observeReuse(10, true), preset === 'experimental' ? false : undefined);
    }
    if (turn === 49) assert.ok(est.getDoneMissRate() > 0.5);
  }
  const rate = est.getDoneMissRate();
  if (preset === 'experimental') assert.ok(rate > 0 && rate < 1e-12);
  else assert.equal(rate, 3);
  return rate.toExponential(2);
}

function mixedFold(preset: Preset) {
  const policy = new PolicyController({ ...config, preset });
  const input: PolicyNode[] = [
    { id: 'a', kind: 'summary', complete: true, tokens: 500 },
    { id: 'b', kind: 'summary', complete: true, tokens: 500 },
    ...work,
  ];
  // Raw work accounts for 800 output tokens. The other 1500 expand the two summaries.
  for (let i = 0; i < 10; i++) policy.onCompacted({
    kind: 'fold', pool: 'done', removedTokens: 11000, removedSummaryCount: 2,
    removedSummaryTokens: 1000, summaryTokens: 2300,
  });
  policy.decide(input, 12000);
  const decision = policy.decide(input, 12000);
  assert.equal(decision.mode, 'done');
  assert.equal(decision.piggybackFold, preset === 'paper-v1');
  return decision.piggybackFold ? 'fold' : 'skip fold';
}

function withLoop(preset: Preset, check: (loop: PenroLoop) => string) {
  const workspace = mkdtempSync(join(process.cwd(), '.test-replay-'));
  try {
    return check(new PenroLoop({
      preset, session: 'replay', workspace, directory: join(workspace, '.penro', 'replay'),
      workspaceLink: false, tokenEstimator: text => text.length,
    }));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

function lateReread(loop: PenroLoop) {
  const saved = loop.maybeOffloadToolOutput({ toolName: 'bash', text: 'x'.repeat(50000) })!;
  for (let i = 0; i < 30; i++) loop.buildTransientNotice();
  assert.equal(loop.status().offload_q, 0.0909);
  const call = 'read ' + JSON.stringify({ path: saved.file });
  loop.sync(['first', 'again'].map(id => ({ id, role: 'assistant', content: '', callContents: { [id]: call } })));
  loop.buildTransientNotice();
  const { offload_reread_count, offload_q } = loop.status();
  assert.deepEqual([offload_reread_count, offload_q], loop.preset === 'experimental' ? [1, 0.1818] : [0, 0.0909]);
  return 'q = ' + offload_q;
}

function correction(loop: PenroLoop) {
  const [old] = loop.sync([
    { id: 'old', role: 'assistant', content: 'count is 42' },
    { id: 'tail', role: 'user', content: 'a'.repeat(110000) },
  ]);
  const before = loop.replace([{ start_id: old.id, text: 'count 41' }]).messages;
  const edit = { start_id: before[0].id, text: 'count 42' };
  if (loop.preset !== 'experimental') {
    assert.throws(() => loop.replace([{ ...edit, correction: true }]), /requires the experimental preset/);
    const after = loop.replace([edit]).messages;
    assert.equal(after.length, before.length);
    assert.match(after[0].text!, /^count 42/);
    return 'rewrite';
  }
  assert.throws(() => loop.replace([edit]), /No summary reduction/);
  const after = loop.replace([{ ...edit, correction: true }]).messages;
  assert.equal(after.length, before.length + 1);
  assert.equal(after[0].id, before[0].id);
  assert.equal(after[0].text, before[0].text);
  assert.deepEqual(after[1], before[1]);
  assert.match(after[2].text!, /Correction.*count 42/);
  return 'append';
}

function overflow(loop: PenroLoop) {
  loop.sync(Array.from({ length: 25 }, (_, i) => ({ id: String(i), role: 'assistant', content: 'item ' + i })));
  if (loop.preset === 'paper-v1') {
    assert.throws(() => loop.find(['item']), /25 matches; refine/);
    return 'reject';
  }
  const hits = loop.find(['item']);
  assert.equal(hits.length, 20);
  assert.match(hits.hint!, /20 of 25.*Narrow/);
  return '20 + hint';
}

function tuning(preset: Preset) {
  const active: PolicyNode[] = Array.from({ length: 10 }, (_, i) => ({
    id: String(i), kind: i ? 'work' : 'user', complete: true, tokens: i === 1 ? 10000 : 100,
  }));
  function first(nodes: PolicyNode[], options: PolicyOptions = {}) {
    const policy = new PolicyController({ ...config, ...options, preset });
    for (let step = 1; step <= 50; step++) if (policy.decide(nodes, 12000).shouldNotify) return step;
    assert.fail('No economic notice');
  }
  const steps = [first(active, { activeWorkHysteresis: 1.5 }), first(active),
    first(active, { activeWorkHysteresis: 3 }), first(work), first(work, lightModel)];
  assert.deepEqual(steps, preset !== 'paper-v1' ? [11, 15, 22, 2, 3] : [15, 15, 15, 2, 2]);
  return steps.join('/');
}

const scenarios: Record<string, (preset: Preset) => string> = {
  '500-turn archive miss rate': archiveDecay,
  'Mixed-fold expansion': mixedFold,
  '30-step late reread': preset => withLoop(preset, lateReread),
  '110k prefix correction': preset => withLoop(preset, correction),
  'Find overflow': preset => withLoop(preset, overflow),
  'Active / light notice steps': tuning,
};
console.table(Object.entries(scenarios).map(([scenario, run]) => ({
  scenario, 'paper-v1': run('paper-v1'), latest: run('latest'), experimental: run('experimental'),
})));
console.log('PASS · 3 fixture triples and 6 stress scenarios');
