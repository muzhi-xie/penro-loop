import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isPrefixBoundOpenAIModel,
  normalizeModelId,
  resolveDefaultActiveWorkHysteresis,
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

test('GPT-6.2+ models default activeWorkHysteresis to 4 on latest/experimental while paper-v1 and other models stay at 2', (t) => {
  for (const model of [
    'gpt-6.2-sol',
    'gpt-6.2-astra',
    'gpt-6.3-astra',
    'openai/gpt-6.2-sol-2026-12-01',
    'openai-codex/gpt-6.3-astra[1m]',
    'azure/chat:gpt-6.2-sol',
    'gpt-6.2-sol-healthcare',
    'gpt-6.2.1-sol',
    'gpt-6.10-sol',
    'gpt-6.2:extended',
    'gpt-7',
    'gpt-7-sol',
    'gpt-7.0-mini',
  ]) {
    assert.equal(isPrefixBoundOpenAIModel(model), true, model);
    assert.equal(resolveDefaultActiveWorkHysteresis(model), 4, model);
  }
  for (const model of [
    'gpt-6-sol',
    'gpt-6.0-sol',
    'gpt-6.1-sol',
    'gpt-6.1.9-sol',
    'gpt-5.4',
    'gpt-4o',
    'gpt-62b',
    'gpt-6.2b',
    'gpt-7.1b',
    'gpt-7.foo',
    'foo:gpt-6.2-sol',
    'deepseek/gpt-6.2-sol',
    'anthropic/gpt-6.2-sol',
    'openrouter/openai/gpt-6.2-sol',
    'my-gpt-6.2-wrapper',
    'deepseek-v4.1-flash',
    'claude-opus-4-7',
    'gemini-2.5-pro',
    '',
    undefined,
  ]) {
    assert.equal(isPrefixBoundOpenAIModel(model), false, String(model));
    assert.equal(resolveDefaultActiveWorkHysteresis(model), 2, String(model));
  }

  // Default rate resolution and paper-v1 economics remain completely unchanged when host pricing is absent
  assert.deepEqual(resolvePriceRates('gpt-6.2-sol'), [10, 1, 50]);
  assert.deepEqual(resolvePriceRates('gpt-6.3-astra'), [10, 1, 50]);
  assert.equal(resolvePricingCliff('gpt-6.2-sol'), undefined);
  function firstDoneNoticeStep(model: string, preset: 'latest' | 'paper-v1') {
    const loop = new PenroLoop({
      ...session(t),
      model,
      preset,
      usableWindow: 128000,
      tokenEstimator: (s) => s.length,
    });
    loop.sync([
      { id: 'u0', role: 'user', content: 'start' },
      { id: 'a0', role: 'assistant', content: 'w'.repeat(20000) },
      { id: 'u1', role: 'user', content: 'next task' },
    ]);
    loop.recordUsage({ input: 24000, output: 100 });
    for (let step = 1; step <= 40; step++) {
      if (loop.buildTransientNotice(false)) return step;
    }
    return Infinity;
  }
  assert.equal(firstDoneNoticeStep('gpt-6.2-sol', 'paper-v1'), firstDoneNoticeStep('unknown-model', 'paper-v1'));
  assert.equal(firstDoneNoticeStep('gpt-6.2-sol', 'latest'), firstDoneNoticeStep('unknown-model', 'latest'));

  const effectiveHysteresis = (loop: PenroLoop) => (loop as any).engine.settings.activeWorkHysteresis;
  const latest62 = new PenroLoop({ ...session(t), model: 'gpt-6.2-sol' });
  assert.equal(effectiveHysteresis(latest62), 4);
  assert.equal('active_work_hysteresis' in latest62.status(), false, 'public status() shape must stay unchanged');
  const exp63 = new PenroLoop({ ...session(t), model: 'gpt-6.3-astra', preset: 'experimental' });
  assert.equal(effectiveHysteresis(exp63), 4);

  // Explicit activeWorkHysteresis overrides model defaults and survives updateModel
  const override = new PenroLoop({ ...session(t), model: 'gpt-6.2-sol', activeWorkHysteresis: 2.5 });
  assert.equal(effectiveHysteresis(override), 2.5);
  override.updateModel({ model: 'gpt-5.4' });
  assert.equal(effectiveHysteresis(override), 2.5);

  // Dynamic model switching updates effective hysteresis without clobbering defaults
  latest62.updateModel({ model: 'gpt-5.4' });
  assert.equal(effectiveHysteresis(latest62), 2);
  latest62.updateModel({ model: 'gpt-6.3-astra' });
  assert.equal(effectiveHysteresis(latest62), 4);
  latest62.updateModel({ model: 'claude-opus-4-7' });
  assert.equal(effectiveHysteresis(latest62), 2);

  // Frozen paper-v1 never changes even on GPT-6.2+ or after fork/setPreset
  const paper62 = new PenroLoop({ ...session(t), model: 'gpt-6.2-sol', preset: 'paper-v1' });
  assert.equal(effectiveHysteresis(paper62), 2);
  paper62.setPreset('latest');
  assert.equal(effectiveHysteresis(paper62), 4);
  paper62.setPreset('paper-v1');
  assert.equal(effectiveHysteresis(paper62), 2);

  // Behavioral check across realistic pricing cards and multi-scale windows (128K, 272K, 1M)
  function firstActiveNoticeStep(
    model: string,
    preset: 'latest' | 'paper-v1',
    usableWindow: number,
    priceRates: [number, number, number],
    workSize: number,
  ) {
    const loop = new PenroLoop({
      ...session(t),
      model,
      preset,
      usableWindow,
      priceRates,
      tokenEstimator: (s) => s.length,
    });
    const msgs = Array.from({ length: 10 }, (_, i) => ({
      id: String(i),
      role: i === 0 ? 'user' : 'assistant',
      content: i === 1 ? 'w'.repeat(workSize) : 'x'.repeat(100),
    }));
    loop.sync(msgs);
    loop.recordUsage({ input: workSize + 2000, output: 100 });
    for (let step = 1; step <= 80; step++) {
      if (loop.buildTransientNotice(false)) return step;
    }
    return Infinity;
  }
  for (const [window, rates, workSize] of [
    [128000, [1, 1, 1] as [number, number, number], 10000],
    [272000, [2, 0.1, 10] as [number, number, number], 60000],
    [1000000, [8, 0.4, 40] as [number, number, number], 80000],
  ] as const) {
    const step54 = firstActiveNoticeStep('gpt-5.4', 'latest', window, rates, workSize);
    const step62Latest = firstActiveNoticeStep('gpt-6.2-sol', 'latest', window, rates, workSize);
    const step62Paper = firstActiveNoticeStep('gpt-6.2-sol', 'paper-v1', window, rates, workSize);
    assert.ok(Number.isFinite(step54) && Number.isFinite(step62Latest), `Expected finite steps at window=${window}`);
    assert.equal(step62Paper, step54);
    assert.ok(
      step62Latest > step54,
      `Expected gpt-6.2-sol (${step62Latest}) to defer active notice past gpt-5.4 (${step54}) at window=${window}`,
    );
  }

  // Urgent window braking remains immediate on GPT-6.2+
  const urgentLoop = new PenroLoop({
    ...session(t),
    model: 'gpt-6.2-sol',
    usableWindow: 64000,
    tokenEstimator: (s) => s.length,
  });
  urgentLoop.sync([
    { id: 'u0', role: 'user', content: 'start' },
    { id: 'a0', role: 'assistant', content: 'b'.repeat(40000) },
    { id: 'u1', role: 'user', content: 'next' },
  ]);
  urgentLoop.recordUsage({ input: 63000, output: 100 });
  assert.match(urgentLoop.buildTransientNotice(false) ?? '', /Context space is low/i);
});
