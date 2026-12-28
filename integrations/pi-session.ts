import { PenroLoop, type ContextOptions } from '../src/spi.ts';
import { learning } from '../src/learning.ts';
import { piPricing, piTiersEnabled } from './pi-pricing.ts';
import type { Preferences } from './pi-settings.ts';
import { SessionCache } from './pi-cache.ts';

function counters(cache: SessionCache) {
  const initial = {
    compaction_count: 0, local_compaction_count: 0, native_compaction_count: 0,
    append_count: 0, fold_count: 0, delete_count: 0, compactionSavedTokens: 0,
    bash_ingress_offload_count: 0, bash_ingress_saved_tokens: 0,
  };
  const saved = cache.read() as typeof initial | undefined;
  if (!saved) return initial;
  const keys = Object.keys(initial) as (keyof typeof initial)[];
  if (!keys.every(k => Number.isSafeInteger(saved[k]) && saved[k] >= 0) ||
      saved.compaction_count !== saved.local_compaction_count + saved.native_compaction_count ||
      saved.local_compaction_count !== saved.append_count + saved.fold_count + saved.delete_count) return initial;
  for (const key of keys) initial[key] = saved[key];
  return initial;
}

// Pi owns its persisted baseline, just as DSH owns its own persisted telemetry.
// The shared SPI continues to report only events observed by this instance.
export class PiSession extends PenroLoop {
  private readonly cache: SessionCache;
  private readonly base: ReturnType<typeof counters>;

  private readonly pricingOptions: Pick<ContextOptions, 'priceRates'> & { useModelCostTiers?: boolean };
  private card: ContextOptions['cost'];
  private modelId?: string;
  private readonly estimates: SessionCache;
  private remember = false;
  private lastSnapshot = '';

  constructor(options: ContextOptions & { useModelCostTiers?: boolean }, mode?: Preferences['learning']) {
    super({ ...options, cost: piPricing(options, options.cost) });
    this.pricingOptions = { priceRates: options.priceRates, useModelCostTiers: options.useModelCostTiers };
    this.card = options.cost;
    this.modelId = options.model;
    this.cache = new SessionCache(options.directory, options.session, 'counters');
    this.base = counters(this.cache);
    this.estimates = new SessionCache(options.directory, options.session, 'learning');
    this.remember = mode === 'remember';
    if (this.remember && this.preset !== 'paper-v1') learning.get(this)!.restore(this.estimates.read());
  }

  setLearning(mode: Preferences['learning']) {
    this.remember = mode === 'remember';
    this.lastSnapshot = '';
    if (this.remember) this.saveLearning();
    else this.estimates.clear();
  }

  private saveLearning() {
    if (!this.remember || this.preset === 'paper-v1') return;
    const snapshot = learning.get(this)!.snapshot();
    const key = JSON.stringify(snapshot);
    if (key !== this.lastSnapshot && this.estimates.write(snapshot)) this.lastSnapshot = key;
  }

  override buildTransientNotice(newTurn = false) {
    const notice = super.buildTransientNotice(newTurn);
    this.saveLearning();
    return notice;
  }

  override recover(id: string) {
    const originals = super.recover(id);
    this.saveLearning();
    return originals;
  }

  // Keep the provider card in Pi, not in disabled core pricing state. A preset
  // switch can happen between host hooks, including after a direct model change.
  override setPreset(preset: Parameters<PenroLoop['setPreset']>[0]) {
    const previous = this.preset;
    super.setPreset(preset);
    if (previous === this.preset) return;
    // Estimates belong to one preset. Never carry them across a switch.
    if (this.remember) {
      this.estimates.clear();
      this.lastSnapshot = '';
    }
    // A direct model change without a new card preserves scalar pricing while
    // disabled. On reactivation explicitly clear that fallback so the core
    // resolves the current model's catalog rates and write multiplier.
    if (this.card || piTiersEnabled(this.pricingOptions, this.preset))
      super.updateModel({ cost: piPricing(this.pricingOptions, this.card, this.preset) });
  }

  override updateModel(change: Parameters<PenroLoop['updateModel']>[0]) {
    const model = 'model' in change ? change.model : this.modelId;
    const card = 'cost' in change ? change.cost : model === this.modelId ? this.card : undefined;
    const refresh = 'cost' in change || (model !== this.modelId && piTiersEnabled(this.pricingOptions, this.preset));
    super.updateModel(refresh
      ? { ...change, cost: piPricing(this.pricingOptions, card, this.preset) }
      : change);
    this.card = card;
    this.modelId = model;
  }

  private totals(live: ReturnType<PenroLoop['status']>) {
    const totals = { ...this.base };
    for (const key of Object.keys(totals) as (keyof typeof totals)[]) totals[key] += live[key];
    return totals;
  }

  override status() {
    const live = super.status();
    const totals = this.totals(live);
    const savedTokens = totals.compactionSavedTokens + totals.bash_ingress_saved_tokens;
    return { ...live, ...totals, savedTokens,
      logicalInput: live.input === undefined ? undefined : live.input + savedTokens };
  }

  override replace(...args: Parameters<PenroLoop['replace']>) {
    const result = super.replace(...args);
    this.cache.write(this.totals(super.status()));
    this.saveLearning();
    return result;
  }

  override nativeCompacted(...args: Parameters<PenroLoop['nativeCompacted']>) {
    super.nativeCompacted(...args);
    this.cache.write(this.totals(super.status()));
    this.saveLearning();
  }

  override maybeOffloadToolOutput(...args: Parameters<PenroLoop['maybeOffloadToolOutput']>) {
    const result = super.maybeOffloadToolOutput(...args);
    if (result) {
      this.cache.write(this.totals(super.status()));
      this.saveLearning();
    }
    return result;
  }
}
