import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { PolicyController, type PolicyDecision } from '../src/context-policy.ts';
import { intervalSavings, TieredCost } from '../src/tier-pricing.ts';
import { piPricing } from '../integrations/pi-pricing.ts';
import { createPiExtension, type PiOptions } from '../integrations/pi.ts';
import type { PenroLoop } from '../src/spi.ts';
import { session } from './session.ts';

const base = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 };
const long = { inputTokensAbove: 272000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 };

function fixture(t: TestContext, options: PiOptions = {}, cost: unknown = { ...base, tiers: [long] }) {
  const o = session(t);
  let core!: PenroLoop;
  const hooks: Record<string, Function> = {};
  const ctx = { cwd: o.workspace, sessionManager: { getSessionId: () => o.session },
    model: { id: 'test', contextWindow: 500000, cost } };
  createPiExtension({ preset: 'experimental', agentDir: o.workspace, ...options, onCore: c => core = c })({
    on: (name: string, fn: Function) => hooks[name] = fn, registerTool() {},
  });
  hooks.session_start({}, ctx);
  const config = () => {
    hooks.before_agent_start({ systemPrompt: '' }, ctx);
    core.status();
    return core['engine']['policy']!['cfg'];
  };
  return { config, ctx, hooks, core };
}

test('Pi applies the whole-request tier strictly above the threshold, including cached input', t => {
  const { config, ctx, hooks, core } = fixture(t);
  assert.deepEqual(config().boundaries, [{ threshold: 272000, gain: 1 }]);
  const send = (input: number) => hooks.message_end({ message: { role: 'assistant', content: 'ok',
    usage: { input, cacheRead: 200000, cacheWrite: 2000, output: 100, cost: { total: 3 } } } }, ctx);
  send(70000);
  assert.deepEqual(config().rates, [2, 0.1, 10]);
  send(70001);
  assert.deepEqual(config().rates, [4, 0.2, 15]);
  assert.deepEqual(config().boundaries, [{ threshold: 272000, gain: 0.5 }]);
  assert.equal(core.status().reportedCost, 6);
  send(1);
  assert.deepEqual(config().rates, [2, 0.1, 10]);
  send(70001);
  ctx.sessionManager.getSessionId = () => 'other';
  hooks.session_start({}, ctx);
  assert.deepEqual(config().rates, [2, 0.1, 10]);
});

test('Pi honors unsorted tiers, rejects malformed rows, and clears derived settings', t => {
  const upper = { ...long, inputTokensAbove: 350000, input: 8, cacheRead: 0.5, cacheWrite: 12 };
  const tiers = Object.freeze([upper, null, { ...long, inputTokensAbove: 10, cacheRead: -1 },
    { ...long, inputTokensAbove: 20, cacheWrite: -1 }, long, { ...long, inputTokensAbove: 1.5 }]);
  const { config, ctx, core, hooks } = fixture(t, {}, { ...base, tiers });
  assert.deepEqual(config().boundaries, [{ threshold: 272000, gain: 1 }]);
  core.recordUsage({ input: 350000, output: 1 });
  assert.deepEqual(config().rates, [4, 0.2, 15]);
  const adjacent = config().boundaries!;
  assert.deepEqual(adjacent.map(b => b.threshold), [272000, 350000]);
  assert.equal(adjacent[0].gain, 0.5);
  assert.ok(Math.abs(adjacent[1].gain - 1.5) < 1e-12);
  core.recordUsage({ input: 350001, output: 1 });
  assert.deepEqual(config().rates, [8, 0.5, 15]);
  assert.equal(config().cacheWriteMultiplier, 1.5);
  assert.deepEqual(config().boundaries, [{ threshold: 350000, gain: 0.6 }]);
  hooks.model_select({ model: { ...ctx.model, cost: base } }, ctx);
  assert.equal(core['engine']['policy']!['cfg'].cliff, undefined);
  assert.equal(core['engine']['policy']!['cfg'].boundaries, undefined);
  ctx.model.id = 'gemini-2.5-pro'; // normally has a catalog cliff
  ctx.model.cost = { ...base, tiers: [{ ...long, cacheRead: 0.05 }] };
  assert.equal(config().cliff, undefined);
  assert.deepEqual(config().boundaries, []);
  assert.deepEqual(config().rates, [4, 0.05, 15]);
  ctx.model.cost = base;
  assert.equal(config().cliff, 200000);
  assert.deepEqual(config().rates, [2, 0.1, 10]);
});

test('Pi pricing respects preset boundaries and explicit overrides', t => {
  const plain = fixture(t, { preset: 'latest' });
  plain.core.recordUsage({ input: 300000, output: 1 });
  assert.deepEqual(plain.config().rates, [2, 0.1, 10]);
  plain.core.setPreset('experimental');
  assert.deepEqual(plain.config().rates, [4, 0.2, 15]);
  plain.core.setPreset('paper-v1');
  assert.equal(plain.config().cliff, undefined);
  assert.deepEqual(plain.config().rates, [2, 0.1, 10]);
  const opted = fixture(t, { preset: 'latest', useModelCostTiers: true, pricingCliffTokens: 123456, cacheWriteMultiplier: 3 });
  opted.core.recordUsage({ input: 300000, output: 1 });
  assert.deepEqual(opted.config().rates, [4, 0.2, 15]);
  assert.deepEqual(opted.config().boundaries, [{ threshold: 123456, gain: 0.5 }]);
  assert.equal(opted.config().cacheWriteMultiplier, 3);
  const explicit = fixture(t, { priceRates: [5, 1, 10] });
  assert.deepEqual(explicit.config().rates, [5, 1, 10]);
  assert.equal(explicit.config().cliff, undefined);
});

function decide(core: PenroLoop, input: number, done: number): PolicyDecision & { pricingBoundary?: number } {
  core.status();
  return core['engine']['policy']!.decide([
    { id: 'work', kind: 'work', tokens: done, complete: true },
    { id: 'user', kind: 'user', tokens: 100, complete: true },
  ], input);
}

const multi = {
  input: 0.195, output: 0.975, cacheRead: 0.039, cacheWrite: 0.24375,
  tiers: [
    { inputTokensAbove: 32000, input: 0.325, output: 1.625, cacheRead: 0.065, cacheWrite: 0.40625 },
    { inputTokensAbove: 128000, input: 0.52, output: 2.6, cacheRead: 0.104, cacheWrite: 0.65 },
  ],
};

test('recovery uses upper-tier units: 219971 saved cannot pay the 363801 cost', t => {
  const f = fixture(t);
  f.core.recordUsage({ input: 272001, output: 1 });
  f.config();
  assert.equal(decide(f.core, 272001, 2200).mode, 'none');
});

test('recovery stops when the uncompacted request reaches the usable window', t => {
  for (const pricingCliffTokens of [undefined, 272000]) {
    const f = fixture(t, { reserveTokens: 16384, pricingCliffTokens });
    f.ctx.model.contextWindow = 400000;
    const input = 368000;
    f.core.recordUsage({ input, output: 1 });
    assert.equal(f.config().usableWindow, 383616);
    const policy = f.core['engine']['policy']!;
    for (let i = 20; i > 0; i--) policy.decide([], input - i * 2800);
    const work = [
      { id: 'done', kind: 'work', tokens: 150000, complete: true },
      { id: 'user', kind: 'user', tokens: 40000, complete: true },
    ] as const;
    // Of the 49,500 tokens below the cliff only 15,616 fit before the hard limit.
    // At 2,800 tokens/step that saves 1,026,194 vs 1,417,400 to compact.
    const result = policy.decide(work, input);
    assert.ok(result.brakingMargin < 15616);
    assert.equal(result.mode, 'none');
    f.ctx.model.contextWindow = 500000;
    f.config();
    assert.equal(policy.decide(work, input).mode, 'cliff');
  }
});

test('resizing the window refreshes only a truncated recovery, including an offset manual cliff', t => {
  for (const usableWindow of [128000, 256000, 500000, 1000000]) {
    const input = usableWindow - 15000;
    for (const pricingCliffTokens of [undefined, input - 100]) {
      for (const done of [10000, 25000]) {
        const f = fixture(t, { usableWindow, pricingCliffTokens }, { ...base, tiers: [
          { ...long, inputTokensAbove: input - 1 },
        ] });
        f.core.recordUsage({ input, output: 1 });
        assert.equal(decide(f.core, input, done).mode, 'cliff');
        f.core.updateModel({ usableWindow: usableWindow + 100000 });
        assert.equal(decide(f.core, input, done).mode, done === 25000 ? 'cliff' : 'none');
      }
    }
  }
});

test('a distant next tier does not hide profitable recovery at 32k', t => {
  const f = fixture(t, {}, multi);
  f.core.recordUsage({ input: 32001, output: 1 });
  f.config();
  const result = decide(f.core, 32001, 10000);
  assert.equal(result.mode, 'cliff');
  assert.equal(result.pricingBoundary, 32000);
});

test('direct preset changes discard inferred prices before any Pi hook', t => {
  const f = fixture(t);
  f.core.recordUsage({ input: 300000, output: 1 });
  f.config();
  f.core.setPreset('paper-v1');
  f.core.status();
  const cfg = f.core['engine']['policy']!['cfg'];
  assert.deepEqual(cfg.rates, [2, 0.1, 10]);
  assert.equal(cfg.cliff, undefined);
  assert.equal(cfg.boundaries, undefined);
  f.core.setPreset('experimental');
  f.core.status();
  assert.deepEqual(f.core['engine']['policy']!['cfg'].rates, [4, 0.2, 15]);
});

test('direct model changes do not inherit inferred cliffs or prices', t => {
  const f = fixture(t);
  f.core.recordUsage({ input: 300000, output: 1 });
  f.config();
  f.core.updateModel({ model: 'gpt-4o' });
  const cfg = f.core['engine']['policy']!['cfg'];
  assert.equal(cfg.cliff, undefined);
  assert.equal(cfg.boundaries, undefined);
  assert.deepEqual(cfg.rates, [2.5, 1.25, 10]);
});

test('zero cache prices still select request-wide rates', t => {
  const f = fixture(t, {}, { ...base, cacheRead: 0, cacheWrite: 0,
    tiers: [{ ...long, cacheRead: 0, cacheWrite: 0 }] });
  f.core.recordUsage({ input: 300000, output: 1 });
  assert.deepEqual(f.config().rates, [4, 0, 15]);
  assert.equal(f.config().cliff, undefined);
  assert.deepEqual(f.config().boundaries, []);
  assert.ok(Number.isFinite(f.core['engine'].getBashIngressThresholdTokens()));
});

test('explicit threshold retains the matching non-2x rate difference', t => {
  const f = fixture(t, { pricingCliffTokens: 32000 }, multi);
  f.core.recordUsage({ input: 32001, output: 1 });
  f.config();
  // A 2x default would pay for this fold; the actual 0.039 -> 0.065 jump does not.
  assert.equal(decide(f.core, 32001, 6000).mode, 'none');
  assert.ok(Math.abs(f.config().boundaries![0].gain - 0.4) < 1e-12);
});

test('an offset manual cliff keeps the nearest actual jump, not an assumed doubling', t => {
  const f = fixture(t, { pricingCliffTokens: 127000 }, multi);
  f.core.recordUsage({ input: 126999, output: 1 });
  const cfg = f.config();
  assert.equal(cfg.boundaries?.length, 1);
  assert.equal(cfg.boundaries[0].threshold, 127000);
  assert.ok(Math.abs(cfg.boundaries[0].gain - 0.6) < 1e-12);
  // The threshold moves the advisory, not the request's rate table.
  f.core.recordUsage({ input: 127001, output: 1 });
  assert.deepEqual(f.config().rates, [0.325, 0.065, 1.625]);
});

test('the next increase remains eligible when recovery is out of reach', t => {
  const f = fixture(t, {}, multi);
  f.core.recordUsage({ input: 127999, output: 1 });
  const result = decide(f.core, 127999, 10000);
  assert.equal(result.mode, 'cliff');
  assert.equal(result.pricingBoundary, 128000);
});

test('a smaller recovery gain still triggers when the removable work pays for it', t => {
  const f = fixture(t);
  f.core.recordUsage({ input: 272001, output: 1 });
  const result = decide(f.core, 272001, 4000);
  assert.equal(result.mode, 'cliff');
  assert.equal(result.pricingBoundary, 272000);
});

test('disabled tiers keep scalar model-switch rates, offload threshold and cleanup timing', t => {
  const cost = { ...base, tiers: [long] };
  for (const preset of ['paper-v1', 'latest'] as const) {
    const options = { preset, useModelCostTiers: preset === 'paper-v1' ? true : undefined };
    assert.equal(piPricing(options, cost), cost);
    for (const initial of [preset, 'experimental'] as const) {
      const { core } = fixture(t, { preset: initial }, cost);
      core.recordUsage({ input: 100000, output: 1 });
      core.setPreset(preset);
      core.updateModel({ model: 'gpt-4o' });
      assert.equal(core['engine'].getBashIngressThresholdTokens(), 1300);
      const cfg = core['engine']['policy']!['cfg'];
      assert.deepEqual(cfg.rates, [2, 0.1, 10]);
      assert.equal(cfg.boundaries, undefined);
      for (let step = 1; step <= 24; step++)
        assert.equal(decide(core, 100000, 10000).mode, step === 24 ? 'done' : 'none');
      core.setPreset('experimental');
      core.status();
      assert.equal(core['engine']['policy']!['cfg'].boundaries, undefined);
    }
  }
});

const completed = [
  { id: 'done', kind: 'work', tokens: 6000, complete: true },
  { id: 'user', kind: 'user', tokens: 10000, complete: true },
] as const;

test('paper-v1 ignores tier boundaries at construction and refresh, retaining its scalar cliff', () => {
  const cfg = { preset: 'paper-v1' as const, usableWindow: 128000, rates: [2, 0.1, 10] as [number, number, number] };
  const injected = { ...cfg, boundaries: [{ threshold: 100000, gain: 10 }] };
  const policy = new PolicyController(injected);
  assert.equal(policy.decide(completed, 100000).mode, 'none');
  const refreshed = { ...injected, model: 'new' };
  policy.updateConfig(refreshed);
  assert.equal(policy.decide(completed, 100000).mode, 'none');
  const withCliff = { ...cfg, boundaries: [], cliff: 100000 };
  policy.updateConfig(withCliff);
  const scalar = policy.decide(completed, 100000);
  assert.equal(scalar.mode, 'cliff');
  assert.ok(!('pricingBoundary' in scalar));
});

test('only tiered cliffs prevent retrying completed work at the cheaper active-only cost', t => {
  // 220,630 saved vs 429,401 including the retained user (189,401 without).
  for (const preset of ['paper-v1', 'latest', 'experimental'] as const) {
    const policy = new PolicyController({ preset, usableWindow: 128000, rates: [4, 0.2, 15],
      cacheWriteMultiplier: 1.25, cliff: 100000, cliffMultiplier: 1.5 });
    const result = policy.decide(completed, 100001);
    assert.equal(result.activeOlderTokens, 0);
    assert.equal(result.mode, 'cliff'); // Scalar policy keeps the original combined candidate.
  }
  for (const preset of ['experimental', 'latest'] as const) {
    const f = fixture(t, { preset, useModelCostTiers: true }, { ...base, tiers: [{ ...long, inputTokensAbove: 100000 }] });
    f.core.recordUsage({ input: 100001, output: 1 });
    f.config();
    const result = f.core['engine']['policy']!.decide(completed, 100001);
    assert.equal(result.activeOlderTokens, 0);
    assert.equal(result.mode, 'none');
  }
});

test('experimental Pi opt-out keeps scalar cliff retries and cooldown across repricing', t => {
  const f = fixture(t, { useModelCostTiers: false, pricingCliffTokens: 100000 });
  f.core.recordUsage({ input: 100001, output: 1 });
  assert.equal(f.config().boundaries, undefined);
  const policy = f.core['engine']['policy']!;
  assert.equal(policy.decide(completed, 100001).mode, 'cliff');
  f.ctx.model.cost = { ...base, output: 9, tiers: [long] };
  assert.deepEqual(f.config().rates, [2, 0.1, 9]);
  assert.equal(policy.decide(completed, 100001).mode, 'none');
});

test('tier cooldown follows model identity and economics, not provider object identity', t => {
  for (const usableWindow of [128000, 256000, 500000, 1000000]) {
    const card = (cacheRead: number) => ({ ...base, tiers: [{ ...long, inputTokensAbove: 100000, cacheRead }] });
    const f = fixture(t, { usableWindow }, card(0.2));
    Object.assign(f.ctx.model, { provider: 'A' });
    f.core.recordUsage({ input: 99999, output: 1 });
    const mode = () => { f.config(); return decide(f.core, 99999, 6000).mode; };
    assert.equal(mode(), 'cliff');
    Object.assign(f.ctx.model, { provider: 'B', cost: card(0.2) });
    assert.equal(mode(), 'none');
    f.ctx.model.cost = card(0.4);
    assert.equal(mode(), 'cliff');
    assert.equal(mode(), 'none');
    f.ctx.model.id = 'namespace/test';
    assert.equal(mode(), 'cliff');
    f.ctx.model.id = 'different-model';
    assert.equal(mode(), 'cliff');
    assert.equal(mode(), 'none');
  }
});

test('recovery integrates all reachable prices, including narrow discounts and surcharges', t => {
  const recover = (cacheRead: number, levels: number[][], input = 100001, done = 15000) => {
    const tiers = levels.map(([inputTokensAbove, cacheRead]) => ({ ...long, inputTokensAbove, cacheRead }));
    const f = fixture(t, {}, { ...base, cacheRead, tiers });
    f.core.recordUsage({ input, output: 1 });
    return decide(f.core, input, done);
  };
  const redundant = recover(0.1, [[95000, 0.2], [100000, 0.2]]);
  assert.equal(redundant.mode, 'cliff');
  assert.equal(redundant.pricingBoundary, 95000);
  assert.equal(recover(0.2, [[99999, 0.1], [100000, 0.2]]).mode, 'none');
  assert.equal(recover(0.2, [[90000, 0.1], [100000, 0.2]]).mode, 'cliff');
  assert.equal(recover(0.2, [[99999, 0.1], [100000, 0.2]], 100000).mode, 'none');
  // A small immediate rise cannot pay alone; the deeper discount makes it worthwhile.
  assert.equal(recover(0.1, [[95000, 0.199], [100000, 0.2]]).mode, 'cliff');
  // The same deep discount is cancelled by a surcharge over the next 5K.
  assert.equal(recover(0.1, [[95000, 0.4], [100000, 0.2]]).mode, 'none');
});

test('forward savings account for short spikes and later increases within the delay', t => {
  const forward = (first: number, next: number) => {
    const f = fixture(t, {}, { ...base, tiers: [
      { ...long, inputTokensAbove: 100000, cacheRead: first },
      { ...long, inputTokensAbove: 100001, cacheRead: next },
    ] });
    f.core.recordUsage({ input: 100000, output: 1 });
    return decide(f.core, 100000, 10000).mode;
  };
  assert.equal(forward(0.2, 0.1), 'none');
  assert.equal(forward(0.1001, 0.2), 'cliff');
});

test('crossing a tier is not repricing; another tier cannot reuse cooled savings', t => {
  const card = { ...base, tiers: [{ ...long, inputTokensAbove: 100000 }] };
  for (const input of [100000, 100001]) {
    const tiers = input === 100000 ? card.tiers : [...card.tiers,
      { ...long, inputTokensAbove: 100010, cacheRead: 0.200001 }];
    const f = fixture(t, {}, { ...card, tiers });
    f.core.recordUsage({ input, output: 1 });
    assert.equal(decide(f.core, input, 10000).mode, 'cliff');
    f.ctx.model.cost = structuredClone({ ...card, tiers });
    f.core.recordUsage({ input: 100001, output: 1 });
    f.config();
    assert.equal(decide(f.core, 100001, 10000).mode, 'none');
  }
});

test('activating experimental directly uses the current card before another Pi hook', t => {
  for (const preset of ['latest', 'paper-v1'] as const) {
    const { core } = fixture(t, { preset });
    core.recordUsage({ input: 272001, output: 1 });
    core.setPreset('experimental');
    core.status();
    assert.deepEqual(core['engine']['policy']!['cfg'].rates, [4, 0.2, 15]);
  }
});

test('recovery cooldown includes deeper prices but ignores unrelated changes', t => {
  const card = (lower: number, far: number) => ({ ...base, cacheRead: lower, tiers: [
    { ...long, inputTokensAbove: 95000, cacheRead: 0.199 },
    { ...long, inputTokensAbove: 100000 }, { ...long, cacheRead: far },
  ] });
  const f = fixture(t, {}, card(0.1, 0.5));
  f.core.recordUsage({ input: 100001, output: 1 });
  const mode = () => { f.config(); return decide(f.core, 100001, 15000).mode; };
  assert.equal(mode(), 'cliff');
  f.ctx.model.cost = card(0.1, 0.6);
  assert.equal(mode(), 'none');
  f.ctx.model.cost = card(0.05, 0.6);
  assert.equal(mode(), 'cliff');
});

test('repricing an intervening surcharge refreshes recovery even if the gross discount is unchanged', t => {
  const card = (read: number) => ({ ...base, tiers: [
    { ...long, inputTokensAbove: 99500, cacheRead: read },
    { ...long, inputTokensAbove: 100000 },
  ] });
  const f = fixture(t, {}, card(0.5));
  f.core.recordUsage({ input: 100001, output: 1 });
  const mode = () => { f.config(); return decide(f.core, 100001, 10000).mode; };
  assert.equal(mode(), 'cliff');
  assert.equal(mode(), 'none');
  f.ctx.model.cost = card(0.22);
  assert.equal(mode(), 'cliff');
});

test('a recoverable increase cannot hide the cost of delaying a steep price drop', t => {
  for (const [read, expected] of [[0, 'none'], [0.199, 'cliff']] as const) {
    const f = fixture(t, {}, { ...base, tiers: [
      { ...long, inputTokensAbove: 100000 },
      { ...long, inputTokensAbove: 100010, cacheRead: 0.21 },
      { ...long, inputTokensAbove: 100011, cacheRead: read },
    ] });
    f.core.recordUsage({ input: 100001, output: 1 });
    assert.equal(decide(f.core, 100001, 10000).mode, expected);
  }
});

test('an immediate drop offsets recovery even without a preceding forward increase', t => {
  for (const [read, expected] of [[0, 'none'], [0.199, 'cliff']] as const) {
    const f = fixture(t, {}, { ...base, tiers: [
      { ...long, inputTokensAbove: 100000 },
      { ...long, inputTokensAbove: 100010, cacheRead: read },
    ] });
    f.core.recordUsage({ input: 100001, output: 1 });
    assert.equal(decide(f.core, 100001, 10000).mode, expected);
  }
});

test('a new dip before a future rise changes its delay and cooldown, but is never a notice', t => {
  const rise = { ...long, inputTokensAbove: 102000 };
  const f = fixture(t, {}, { ...base, tiers: [rise] });
  f.core.recordUsage({ input: 100000, output: 1 });
  const run = () => { f.config(); return decide(f.core, 100000, 10000); };
  assert.equal(run().pricingBoundary, 102000);
  f.ctx.model.cost = { ...base, tiers: [{ ...base, inputTokensAbove: 100010, cacheRead: 0.09 }, rise] };
  assert.equal(run().pricingBoundary, 102000);
  assert.equal(run().mode, 'none');
});

test('a brief dip cannot truncate a later eligible rise or its cooldown replay', t => {
  const card = (read: number) => ({ ...base, tiers: [
    { ...base, inputTokensAbove: 100010, cacheRead: read },
    { ...long, inputTokensAbove: 110000 },
  ] });
  const f = fixture(t, {}, card(0.099));
  f.core.recordUsage({ input: 100000, output: 1 });
  const run = () => { f.config(); return decide(f.core, 100000, 6000); };
  assert.equal(run().pricingBoundary, 110000); // The rise is farther from the dip than the removable pool.
  assert.equal(run().mode, 'none');
  f.ctx.model.cost = card(0);
  assert.equal(run().mode, 'none'); // The delayed discount now offsets the rise.
  f.ctx.model.cost = card(0.098);
  assert.equal(run().pricingBoundary, 110000);
});

test('zero or omitted cache-write prices charge ordinary input for tier cache misses', t => {
  for (const write of [{ cacheWrite: 0 }, {}]) {
    const card = { input: 2, cacheRead: 0.1, output: 10, ...write,
      tiers: [{ inputTokensAbove: 272000, input: 4, cacheRead: 0.2, output: 15, ...write }] };
    const f = fixture(t, { usableWindow: 400000 }, card);
    f.core.recordUsage({ input: 272000, output: 1 });
    assert.deepEqual(f.config().boundaries, [{ threshold: 272000, gain: 1 }]);
    const policy = f.core['engine']['policy']!;
    const decideWith = (tokens: number) => policy.decide([{ ...completed[0], tokens }, completed[1]], 272000);
    // ~400K in savings beats 372K without a rewrite, but not 573,400 with the retained user.
    assert.equal(decideWith(2000).mode, 'none');
    assert.equal(decideWith(3000).mode, 'cliff');
    assert.equal(f.config().cacheWriteMultiplier, 1);
    f.core.recordUsage({ input: 272001, output: 1 });
    assert.deepEqual(f.config().rates, [4, 0.2, 15]);
    assert.equal(f.config().cacheWriteMultiplier, 1);
  }
});

test('zero-write and tiny tier prices preserve economics across currency scales', t => {
  for (const scale of [1, 1e-10, 1e-20]) {
    for (const read of [0, 0.1]) {
      const card = { input: 2 * scale, output: 10 * scale, cacheRead: read * scale, cacheWrite: 0,
        tiers: [{ inputTokensAbove: 100000, input: 4 * scale, output: 15 * scale, cacheRead: 0.2 * scale, cacheWrite: 0 }] };
      const f = fixture(t, {}, card);
      f.core.recordUsage({ input: 100000, output: 1 });
      assert.equal(f.config().cacheWriteMultiplier, 1);
      assert.equal(decide(f.core, 100000, 10000).mode, 'cliff');
      f.core.recordUsage({ input: 100001, output: 1 });
      assert.equal(f.config().cacheWriteMultiplier, 1);
      assert.equal(f.config().boundaries![0].gain, read === 0 ? 1 : 0.5);
      assert.equal(decide(f.core, 100001, 10000).mode, 'none'); // same boundary, still cooling
      const fresh = fixture(t, {}, card);
      fresh.core.recordUsage({ input: 100001, output: 1 });
      assert.equal(decide(fresh.core, 100001, 10000).mode, 'cliff');
    }
  }
});

test('Pi reuses a normalized schedule but detects in-place changes to mutable provider cards', () => {
  const options = { preset: 'experimental' as const };
  const cost = { ...base, tiers: Array.from({ length: 256 }, (_, i) => ({ ...long, inputTokensAbove: 256 - i })) };
  const first = piPricing(options, cost);
  assert.equal(piPricing(options, cost), first);
  cost.tiers[100].cacheRead = 0.4;
  const repriced = piPricing(options, cost);
  assert.notEqual(repriced, first);
  assert.equal(piPricing(options, cost), repriced);
  cost.output++;
  assert.notEqual(piPricing(options, cost), repriced);
});

function withOlderWork(tokens: number) {
  return [...completed, { kind: 'work' as const, id: 'older', tokens, complete: true },
    ...Array.from({ length: 24 }, (_, i) => ({ kind: 'work' as const, id: 'tail' + i, tokens: 100, complete: true })),
  ];
}

test('only tiered combined cliff candidates add the retained user to the rewrite cost', t => {
  for (const tokens of [4000, 12000]) {
    const nodes = withOlderWork(tokens);
    const scalar = new PolicyController({ preset: 'experimental', usableWindow: 128000,
      rates: [4, 0.2, 15], cacheWriteMultiplier: 1.25, cliff: 100000, cliffMultiplier: 1.5 });
    const original = scalar.decide(nodes, 100001);
    assert.equal(original.activeOlderTokens, tokens);
    assert.equal(original.mode, 'cliff');
    const f = fixture(t, { usableWindow: 128000 }, { ...base, tiers: [{ ...long, inputTokensAbove: 100000 }] });
    f.core.recordUsage({ input: 100001, output: 1 });
    f.config();
    const result = f.core['engine']['policy']!.decide(nodes, 100001);
    assert.equal(result.activeOlderTokens, tokens);
    assert.equal(result.mode, tokens === 4000 ? 'none' : 'cliff');
  }
});

test('the delay ends at the usable window, including on cooldown refresh', t => {
  for (const usableWindow of [128000, 256000, 500000, 1000000]) {
    const input = usableWindow - 12001; // just outside the hard valve, W - 2 is inside braking distance
    const card = (near: number, unreachable: number) => ({ ...base, tiers: [
      { ...long, inputTokensAbove: usableWindow - 2, cacheRead: near },
      { ...long, inputTokensAbove: usableWindow, cacheRead: unreachable },
    ] });
    const f = fixture(t, { usableWindow }, card(0.10001, 0.2));
    f.core.recordUsage({ input, output: 1 });
    assert.equal(decide(f.core, input, 10000).mode, 'none');
    const reachable = { ...long, inputTokensAbove: usableWindow - 5000 };
    f.ctx.model.cost = { ...base, tiers: [reachable, ...card(0.2, 0.3).tiers] };
    f.config();
    assert.equal(decide(f.core, input, 10000).mode, 'cliff');
    f.ctx.model.cost = { ...base, tiers: [reachable, ...card(0.2, 0.4).tiers] };
    f.config();
    assert.equal(decide(f.core, input, 10000).mode, 'none');
  }
});

test('a nearby price step cannot spend another step’s cooling savings in either direction', t => {
  for (const [first, second, middle, upper] of [
    [100001, 100011, 0.2, 0.200001], // recovery across two steps
    [100000, 100001, 0.100001, 0.2], // forward across two steps
    [100001, 100001, 0.2, 0.4], // simultaneous profitable recovery and delay
  ]) {
    const f = fixture(t, {}, { ...base, tiers: [
      { ...long, inputTokensAbove: 100000, cacheRead: middle },
      { ...long, inputTokensAbove: 100010, cacheRead: upper },
    ] });
    const mode = (input: number) => {
      f.core.recordUsage({ input, output: 1 });
      return decide(f.core, input, 10000).mode;
    };
    assert.equal(mode(first), 'cliff');
    assert.equal(mode(second), 'none');
    assert.equal(mode(second + 2100), 'cliff');
  }
});

test('direct switches while disabled use the new model catalog on tier reactivation', t => {
  for (const preset of ['paper-v1', 'latest'] as const) {
    for (const initial of [preset, 'experimental'] as const) {
      const { core } = fixture(t, { preset: initial });
      core.setPreset(preset);
      core.updateModel({ model: 'gpt-4o' });
      core.updateModel({ usableWindow: 128000 });
      core.setPreset('experimental');
      core.status();
      const cfg = core['engine']['policy']!['cfg'];
      assert.deepEqual(cfg.rates, [2.5, 1.25, 10]);
      assert.equal(cfg.cacheWriteMultiplier, 1);
      assert.equal(cfg.boundaries, undefined);
    }
  }
});

test('a new adjacent step can only earn its own incremental discount', t => {
  for (const next of [0.200001, 0.4]) {
    const first = { ...long, inputTokensAbove: 100000 };
    const f = fixture(t, {}, { ...base, tiers: [first] });
    f.core.recordUsage({ input: 100001, output: 1 });
    assert.equal(decide(f.core, 100001, 10000).mode, 'cliff');
    // Split identical-price intervals on each side and introduce a new rise.
    f.ctx.model.cost = { ...base, tiers: [
      { ...base, inputTokensAbove: 95000 }, first, { ...first, inputTokensAbove: 100005 },
      { ...first, cacheRead: next, inputTokensAbove: 100010 },
    ] };
    f.core.recordUsage({ input: 100011, output: 1 });
    f.config();
    assert.equal(decide(f.core, 100011, 10000).mode, next === 0.4 ? 'cliff' : 'none');
  }
});

test('interval credits match individual token and price-level crossings on irregular cards', () => {
  let seed = 7919;
  const random = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(n * seed / 2 ** 32);
  };
  for (let trial = 0; trial < 500; trial++) {
    const window = 10 + random(60), input = 1 + random(window), net = 1 + random(window);
    const rates = [random(6)];
    const tiers = [];
    for (let token = 1; token <= window + 10; token++) {
      if (random(3) === 0) tiers.push({ ...long, input: 6, inputTokensAbove: token - 1, cacheRead: random(6) });
      rates.push(tiers.at(-1)?.cacheRead ?? rates[0]);
    }
    const cost = new TieredCost({ ...base, input: 6, cacheRead: rates[0] }, tiers, false);
    const index = tiers.filter(t => t.inputTokensAbove < input).length;
    const next = tiers.slice(index).find(t => t.cacheRead > rates[input])?.inputTokensAbove;
    const change = tiers.slice(index).find(t => t.cacheRead !== rates[input])?.inputTokensAbove;
    const check = (limit: number, forward?: number) => {
      const { credits, surcharge } = intervalSavings({ cost, index, unit: 1 }, input, net, limit, forward);
      const expected = new Map<number, number>();
      let loss = 0;
      const first = forward ?? Math.max(0, input - net);
      const end = forward === undefined ? input : Math.min(limit, forward + net);
      // The two requests grow in lockstep. Stop when the uncompacted one fills up.
      for (let x = first + 1; x <= end && input + (x - first) <= limit; x++) {
        // For each unit of price difference walk back to the last crossing
        // of that price level. No interval arithmetic in the reference.
        const gain = (forward === undefined ? -1 : 1) * (rates[x] - rates[input]);
        if (gain < 0) loss -= gain;
        for (let step = 1; step <= gain; step++) {
          let boundary = x;
          if (forward === undefined) {
            while (rates[boundary + 1] <= rates[input] - step) boundary++;
          } else {
            while (rates[boundary] >= rates[input] + step) boundary--;
          }
          expected.set(boundary, (expected.get(boundary) ?? 0) + 1);
        }
      }
      assert.deepEqual(credits, expected, 'credits in trial ' + trial);
      assert.equal(surcharge, loss, 'surcharge in trial ' + trial);
    };
    check(window + input); // full recovery interval
    check(window);
    if (next !== undefined) check(window, next);
    if (change !== undefined && change !== next) check(window, change);
  }
});

test('active rent also pays to rewrite retained users when tiers are enabled', t => {
  const nodes = withOlderWork(12000);
  const card = { ...base, tiers: [{ ...long, inputTokensAbove: 50000 }] };
  for (const preset of ['latest', 'experimental'] as const) {
    for (const [cost, useModelCostTiers, tiered] of [
      [card, false, false], [card, true, true], [base, true, false],
    ] as const) {
      const f = fixture(t, { preset, useModelCostTiers, activeWorkHysteresis: 1,
        rentCost: ({ pool }) => pool === 'active' ? 400000 : 0 }, cost);
      f.core.recordUsage({ input: 100001, output: 1 });
      assert.equal(!!f.config().boundaries, tiered);
      const policy = f.core['engine']['policy']!;
      assert.equal(policy.decide(nodes, 100001).mode, tiered ? 'none' : 'active');
      assert.equal(policy.decide(nodes, 100001).mode, 'active');
    }
  }
});

test('free input does not imply a free cache fill', t => {
  for (const scale of [1, 1e-20]) {
    for (const write of [0, 10]) {
      const f = fixture(t, {}, { input: 0, cacheRead: 0, cacheWrite: write * scale, output: 0,
        tiers: [{ ...long, inputTokensAbove: 100000, cacheRead: 0.1 * scale }] });
      f.core.recordUsage({ input: 100000, output: 1 });
      assert.deepEqual(f.config().rates, [0, 0, 0]);
      assert.equal(f.core['engine']['policy']!.decide(completed, 100000).mode, write ? 'none' : 'cliff');
    }
  }
});

test('explicit controller rates supersede tier accounting and derived cliffs', t => {
  const f = fixture(t);
  f.core.recordUsage({ input: 272000, output: 1 });
  f.config();
  const policy = f.core['engine']['policy']!;
  policy.updateRates([2, 0.1, 10]);
  assert.deepEqual(policy['cfg'].boundaries, [{ threshold: 272000, gain: 1 }]);
  policy.updateRates([10, 1, 50]);
  assert.deepEqual(policy['cfg'].rates, [10, 1, 50]);
  assert.equal(policy['cfg'].accountingRates, undefined);
  assert.equal(decide(f.core, 272000, 10000).mode, 'none');
});

test('only deeply immutable tier arrays skip row validation on cache hits', () => {
  const options = { preset: 'experimental' as const };
  const row = { ...long };
  const mutable = { ...base, tiers: [row] };
  Object.freeze(mutable.tiers);
  const first = piPricing(options, mutable);
  row.cacheRead *= 2;
  assert.notEqual(piPricing(options, mutable), first);
  let reads = 0;
  const tiers = [new Proxy(Object.freeze({ ...long }), {
    get(target, prop, receiver) { reads++; return Reflect.get(target, prop, receiver); },
  })];
  Object.freeze(tiers);
  const cached = piPricing(options, { ...base, tiers });
  reads = 0;
  assert.equal(piPricing(options, { ...base, tiers }), cached);
  assert.equal(reads, 0);
});


test('simultaneous recovery and delay can pay together but cannot be spent twice', t => {
  for (const [lower, upper] of [[0.1, 0.13], [0.13, 0.16], [0.1, 0.16]]) {
    const f = fixture(t, {}, { ...base, cacheRead: lower, tiers: [
      { ...long, inputTokensAbove: 100000, cacheRead: 0.13 },
      { ...long, inputTokensAbove: 100010, cacheRead: upper },
    ] });
    f.core.recordUsage({ input: 100001, output: 1 });
    const result = decide(f.core, 100001, 10000);
    assert.equal(result.mode, lower === 0.1 && upper === 0.16 ? 'cliff' : 'none');
    assert.equal(decide(f.core, 100001, 10000).mode, 'none');
  }
});

test('resizing the usable window reprices only a delay whose reachable width changes', t => {
  for (const threshold of [110000, 122000]) {
    const f = fixture(t, { usableWindow: 128000 }, { ...base, tiers: [{ ...long, inputTokensAbove: threshold }] });
    f.core.recordUsage({ input: 110000, output: 1 });
    assert.equal(decide(f.core, 110000, 10000).mode, 'cliff');
    f.core.updateModel({ usableWindow: 256000 });
    assert.equal(decide(f.core, 110000, 10000).mode, threshold === 122000 ? 'cliff' : 'none');
  }
});
