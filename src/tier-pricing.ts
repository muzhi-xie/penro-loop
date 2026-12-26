import type { ModelCost, PriceRates } from './policy-types.ts';
import type { Preset } from './presets.ts';

export type PriceTier = ModelCost & { inputTokensAbove: number };
export type PriceBoundary = { threshold: number; gain: number };

// Only the base rates and provider metadata travel with a model. Never save the
// active tier or its inferred boundaries in the host's persistent options.
export class TieredCost implements ModelCost {
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite?: number;
  readonly output: number;
  readonly tiers: readonly PriceTier[];
  readonly enableLatest: boolean;

  constructor(base: ModelCost, tiers: readonly PriceTier[], enableLatest: boolean) {
    this.input = base.input;
    this.cacheRead = base.cacheRead;
    this.cacheWrite = base.cacheWrite;
    this.output = base.output;
    this.tiers = tiers;
    this.enableLatest = enableLatest;
  }

  enabled(preset: Preset) {
    return preset === 'experimental' || (preset === 'latest' && this.enableLatest);
  }
}

export type TierSchedule = { cost: TieredCost; threshold?: number; writeMultiplier?: number };
export type Recovery = { cost: TieredCost; index: number; unit: number };

/** Integrate the signed discount over [input - net, input]. An intervening
 * surcharge counts against recovery; a short discount only earns its width. */
export function recoverySavings({ cost, index, unit }: Recovery, input: number, net: number) {
  const { tiers } = cost;
  const current = (tiers[index - 1] ?? cost).cacheRead;
  const start = Math.max(0, input - net);
  let savings = 0;
  for (let i = index - 1; i >= 0 && tiers[i].inputTokensAbove > start; i--) {
    const lower = tiers[i - 1] ?? cost;
    const width = tiers[i].inputTokensAbove - Math.max(start, tiers[i - 1]?.inputTokensAbove ?? 0);
    savings += width * ((current - lower.cacheRead) / unit);
  }
  return savings;
}

/** A reduction delays crossing the next boundary by net tokens. Only the
 * rates actually encountered during that delay contribute to the benefit. */
export function forwardSavings({ cost, index, unit }: Recovery, threshold: number, net: number) {
  const { tiers } = cost;
  const current = (tiers[index - 1] ?? cost).cacheRead;
  const end = threshold + net;
  let savings = 0;
  for (let i = index; i < tiers.length && tiers[i].inputTokensAbove < end; i++) {
    const start = Math.max(threshold, tiers[i].inputTokensAbove);
    const width = Math.min(end, tiers[i + 1]?.inputTokensAbove ?? end) - start;
    if (width > 0) savings += width * ((tiers[i].cacheRead - current) / unit);
  }
  return savings;
}

export function tierPricing(schedule: TierSchedule, preset: Preset, input: number) {
  const { cost, threshold, writeMultiplier } = schedule;
  if (!cost.enabled(preset)) return;
  const tiers = cost.tiers;
  let index = 0, end = tiers.length;
  while (index < end) {
    const mid = Math.floor((index + end) / 2);
    if (input > tiers[mid].inputTokensAbove) index = mid + 1;
    else end = mid;
  }
  const current = tiers[index - 1] ?? cost;
  const rates: PriceRates = [current.input, current.cacheRead, current.output];
  // Keep the measured rates intact. In the free-read limit, take one unit of
  // relative floating-point precision, not a fixed dollar floor. Scale costs
  // and discounts together so even very small positive rates retain their ratios.
  const scale = Math.max(current.input, current.output, current.cacheWrite ?? 0) ||
    tiers.find(t => t.cacheRead > 0)?.cacheRead || 1;
  const unit = current.cacheRead || scale * Number.EPSILON || Number.MIN_VALUE;
  const accountingRates: PriceRates = [current.input / unit, 1, current.output / unit];
  const boundaries: PriceBoundary[] = [];
  let recovery: Recovery | undefined;
  if (threshold !== undefined) {
    // An override moves the advisory, not the host's billing boundary.
    // Tiers are sorted, so an equal distance favors the lower threshold.
    let nearest = 0;
    for (let i = 1; i < tiers.length; i++) {
      if (Math.abs(tiers[i].inputTokensAbove - threshold) < Math.abs(tiers[nearest].inputTokensAbove - threshold))
        nearest = i;
    }
    const gain = (tiers[nearest].cacheRead - (tiers[nearest - 1] ?? cost).cacheRead) / unit;
    if (gain > 0) boundaries.push({ threshold, gain });
  } else {
    // The nearest cheaper and dearer levels identify notices, not the amount
    // saved. A pool may span many more levels, including equal prices or dips.
    recovery = { cost, index, unit };
    for (let i = index - 1; i >= 0; i--) {
      const gain = (current.cacheRead - (tiers[i - 1] ?? cost).cacheRead) / unit;
      if (gain > 0 && tiers[i].inputTokensAbove > 0) {
        boundaries.push({ threshold: tiers[i].inputTokensAbove, gain });
        break;
      }
    }
    for (let i = index; i < tiers.length; i++) {
      const gain = (tiers[i].cacheRead - current.cacheRead) / unit;
      if (gain > 0 && tiers[i].inputTokensAbove > 0) {
        boundaries.push({ threshold: tiers[i].inputTokensAbove, gain });
        break;
      }
    }
  }
  const cacheWriteMultiplier = writeMultiplier ?? (current.cacheWrite === undefined ? 1 :
    current.cacheWrite === 0 ? 0 : current.input > 0 ? current.cacheWrite / current.input : 1);
  return { rates, accountingRates, cacheWriteMultiplier, boundaries, recovery, schedule, cliff: undefined };
}
