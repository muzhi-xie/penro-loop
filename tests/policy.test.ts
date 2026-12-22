import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeModelId,
  resolveDefaultLambda,
  resolvePriceRates,
  resolvePricingCliff,
  SessionEstimators,
  PolicyController,
} from '../src/policy.ts';
import { PenroLoop } from '../src/spi.ts';
import { session } from './session.ts';

test('rate priority and public defaults', () => {
  const cost = { input: 4, cacheRead: 1, output: 12 };
  assert.deepEqual(resolvePriceRates('gpt-5.4-mini', [5, 2, 8], cost), [5, 2, 8]);
  assert.deepEqual(resolvePriceRates('gpt-5.4-mini', undefined, cost), [4, 1, 12]);
  assert.deepEqual(resolvePriceRates('gpt-5.4-mini'), [0.75, 0.075, 4.5]);
  assert.deepEqual(resolvePriceRates('claude-sonnet-4-5-20250929'), [3, 0.3, 15]);
  assert.deepEqual(resolvePriceRates('gemini-2.5-flash-lite'), [0.1, 0.01, 0.4]);
  assert.deepEqual(resolvePriceRates('deepseek-flash'), [0.15, 0.003, 0.6]);
  assert.deepEqual(resolvePriceRates('unknown'), [10, 1, 50]);
  assert.equal(normalizeModelId('provider/DeepSeek-V4.1-Flash-1017'), 'deepseek-v4.1-flash');
  assert.equal(normalizeModelId('DeepSeek-V4.1-Flash-1214[1m]'), 'deepseek-v4.1-flash');
  assert.equal(resolveDefaultLambda('DeepSeek-V4.1-Flash-1214'), 2);
  assert.equal(resolveDefaultLambda('DeepSeek-V4.1-Flash-1214[1m]'), 2);
  assert.equal(resolveDefaultLambda('deepseek-flash'), 2);
  assert.equal(resolveDefaultLambda('provider/DeepSeek-V5-Flash-Preview'), 2);
  assert.equal(resolveDefaultLambda('deepseek-v4-pro'), 1);
  assert.equal(resolveDefaultLambda('gemini-2.5-flash'), 1);
  assert.equal(resolveDefaultLambda('gpt-5.4'), 1);
  assert.equal(normalizeModelId('google/Gemini-2.5-Pro-2025-06-17'), 'gemini-2.5-pro');
  assert.equal(normalizeModelId('google/gemini-2.5-pro-preview-05-06'), 'gemini-2.5-pro');
  assert.equal(normalizeModelId('gemini-2.5-pro-exp-03-25'), 'gemini-2.5-pro');
  assert.equal(normalizeModelId('claude-sonnet-4-5-20250929'), 'claude-sonnet-4-5');
  assert.equal(normalizeModelId('provider/Custom-Model-0415'), 'custom-model');
  // Non-date four-digit suffixes and unknown variants must not be stripped.
  assert.equal(normalizeModelId('llama-3-8b-8192'), 'llama-3-8b-8192');
  assert.equal(normalizeModelId('command-r-08-2024'), 'command-r-08-2024');
  assert.equal(normalizeModelId('custom-model-1332'), 'custom-model-1332');
  assert.equal(normalizeModelId('gpt-5.4-nano'), 'gpt-5.4-nano');
  assert.deepEqual(resolvePriceRates('provider/deepseek-v4.1-flash-1017'), [0.15, 0.003, 0.6]);
  assert.deepEqual(resolvePriceRates('deepseek-v4.1-flash-2025-10-17'), [0.15, 0.003, 0.6]);
  assert.deepEqual(resolvePriceRates('google/gemini-2.5-pro-preview-05-06'), [1.25, 0.125, 10]);
  assert.equal(resolvePricingCliff('google/gemini-2.5-pro-preview-05-06'), 200000);
  assert.equal(resolvePricingCliff('google/gemini-2.5-pro-0617'), 200000);
  assert.equal(resolvePricingCliff('gpt-5.4'), undefined);
  assert.deepEqual(resolvePriceRates('gpt-5.4-nano'), [10, 1, 50]);
  assert.deepEqual(resolvePriceRates('claude-sonnet-4-5'), [3, 0.3, 15]);
});
test('cold start, outlier bounds, braking margin', () => {
  const e = new SessionEstimators();
  assert.deepEqual(
    [e.getTau(), e.getOffloadPrior(), e.getCompactOut(), e.getSummaryRatio(), e.getFoldRatio()],
    [10, 0.1, 1000, 0.08, 0.4],
  );
  for (let i = 0; i < 100; i++) {
    const prior = e.getTau();
    e.observeReuse(10000);
    assert.ok(e.getTau() - prior <= 8);
    e.observeOffload(true);
  }
  assert.equal(e.getTau(), 40);
  assert.ok(e.getOffloadPrior() <= 0.85);
  const controller = new PolicyController({ usableWindow: 64000, rates: [10, 1, 50] });
  assert.ok(controller.decide([], 63000).brakingMargin > 0);
});
test('local estimates drive maps, only actual usage drives global length and cost', (t) => {
  const loop = new PenroLoop({ ...session(t), usableWindow: 64000, tokenEstimator: (s) => s.length });
  const nodes = loop.sync(
    ['a', 'b'.repeat(40000), 'c'].map((content, i) => ({
      id: String(i),
      content,
      role: i === 1 ? 'assistant' : 'user',
    })),
  );
  assert.equal(loop.find(['bbb'])[0].tokens, 40000);
  assert.equal(loop.buildTransientNotice(), undefined);
  loop.recordUsage({ input: 63000, cached: 123, output: 39, cost: 0.22 });
  assert.match(loop.buildTransientNotice()!, /<penro_notice>[\s\S]*Current context map/);
  assert.deepEqual(loop.view(), nodes);
  assert.equal(loop.status().reportedCost, 0.22);
  assert.equal(loop.status().input, 63000);
  assert.throws(() => loop.recordUsage({ input: 1, cached: 2, output: 0 }));
});

test('DeepSeek Flash defaults to lambda=2 on latest/experimental while paper-v1 stays frozen at 1', (t) => {
  const dsLatest = new PenroLoop({ ...session(t), model: 'DeepSeek-V4.1-Flash-1214[1m]' });
  assert.equal(dsLatest.status().lambda, 2);

  // Explicit lambda/conservatism still overrides the model default
  const dsOverride = new PenroLoop({ ...session(t), model: 'DeepSeek-V4.1-Flash-1214', lambda: 1 });
  assert.equal(dsOverride.status().lambda, 1);

  // Frozen paper-v1 never changes
  const dsPaper = new PenroLoop({ ...session(t), model: 'DeepSeek-V4.1-Flash-1214', preset: 'paper-v1' });
  assert.equal(dsPaper.status().lambda, undefined);

  // Switching models via updateModel updates the default lambda dynamically
  dsLatest.updateModel({ model: 'gpt-5.4' });
  assert.equal(dsLatest.status().lambda, 1);
  dsLatest.updateModel({ model: 'deepseek-flash' });
  assert.equal(dsLatest.status().lambda, 2);
});
