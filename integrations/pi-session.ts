import { PenroLoop, type ContextOptions } from '../src/spi.ts';
import { learning } from '../src/engine.ts';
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

  private readonly estimates: SessionCache;
  private remember = false;
  private lastSnapshot = '';

  constructor(options: ContextOptions, mode?: Preferences['learning']) {
    super(options);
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

  override setPreset(...args: Parameters<PenroLoop['setPreset']>) {
    const previous = this.preset;
    super.setPreset(...args);
    if (this.remember && previous !== this.preset) {
      this.estimates.clear();
      this.lastSnapshot = '';
    }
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
