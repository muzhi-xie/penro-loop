import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { PolicyController } from '../src/context-policy.ts';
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

function decide(core: PenroLoop, input: number, done: number) {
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
  policy.updateConfig({ ...injected, model: 'new' });
  assert.equal(policy.decide(completed, 100000).mode, 'none');
  policy.updateConfig({ ...cfg, boundaries: [], cliff: 100000 });
  const scalar = policy.decide(completed, 100000);
  assert.equal(scalar.mode, 'cliff');
  assert.ok(!('pricingBoundary' in scalar));
});

test('a cliff cannot retry completed work at the cheaper active-only rewrite cost', t => {
  // 220,630 saved vs 429,401 including the retained user (189,401 without).
  for (const preset of ['paper-v1', 'latest', 'experimental'] as const) {
    const policy = new PolicyController({ preset, usableWindow: 128000, rates: [4, 0.2, 15],
      cacheWriteMultiplier: 1.25, cliff: 100000, cliffMultiplier: 1.5 });
    assert.equal(policy.decide(completed, 100001).mode, preset === 'experimental' ? 'none' : 'cliff');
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

test('zero-write and tiny tier prices preserve economics across currency scales', t => {
  for (const scale of [1, 1e-10, 1e-20]) {
    for (const read of [0, 0.1]) {
      const card = { input: 2 * scale, output: 10 * scale, cacheRead: read * scale, cacheWrite: 0,
        tiers: [{ inputTokensAbove: 100000, input: 4 * scale, output: 15 * scale, cacheRead: 0.2 * scale, cacheWrite: 0 }] };
      const f = fixture(t, {}, card);
      f.core.recordUsage({ input: 100000, output: 1 });
      assert.equal(f.config().cacheWriteMultiplier, 0);
      assert.equal(decide(f.core, 100000, 10000).mode, 'cliff');
      f.core.recordUsage({ input: 100001, output: 1 });
      assert.equal(f.config().cacheWriteMultiplier, 0);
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

test('a real combined cliff candidate still pays to rewrite the retained user', () => {
  for (const tokens of [4000, 12000]) {
    const policy = new PolicyController({ preset: 'experimental', usableWindow: 128000,
      rates: [4, 0.2, 15], cacheWriteMultiplier: 1.25, cliff: 100000, cliffMultiplier: 1.5 });
    const result = policy.decide([...completed, { kind: 'work', id: 'older', tokens, complete: true },
      ...Array.from({ length: 24 }, (_, i) => ({ kind: 'work' as const, id: 'tail' + i, tokens: 100, complete: true })),
    ], 100001);
    assert.equal(result.activeOlderTokens, tokens);
    assert.equal(result.mode, tokens === 4000 ? 'none' : 'cliff');
  }
});
