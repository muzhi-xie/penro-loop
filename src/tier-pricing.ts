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

// After compaction, growth starts at input - net, but the comparison ends
// when the *uncompacted* request fills the window. Keep the original starting
// point: shortening net instead would sample the wrong tiers.
export function singleTierWidth(input: number, net: number, window: number, threshold: number) {
  const compacted = Math.max(0, input - net);
  const start = Math.max(0, threshold - input);
  const end = Math.min(window - input, threshold - compacted);
  return Math.max(0, end - start);
}

// A price increase can pay in both directions: delaying it before the
// crossing, or returning to cheaper input afterwards. Attribute each layer
// of the discount to the step that introduced it, not to the nearest cliff.
export function intervalSavings(
  { cost, index, unit }: Recovery, input: number, net: number, window: number, forward?: number,
) {
  const { tiers } = cost;
  const current = (tiers[index - 1] ?? cost).cacheRead;
  const direction = forward === undefined ? -1 : 1;
  const end = forward === undefined ? Math.max(0, input - net) : Math.min(window, forward + net);
  const credits = new Map<number, number>();
  const layers: { threshold: number; bottom: number; top: number }[] = [];
  let surcharge = 0;
  if (input >= window || net <= 0) return { credits, surcharge };

  // Measure a layer by the difference in reachable widths at its two ends.
  // A step outside the horizon may still set the price inside it.
  const remaining = (at: number) => forward === undefined
    ? singleTierWidth(input, net, window, at) : Math.max(0, end - at);

  // A dip cancels the most recent layers first. Close just the part that
  // disappears, at its actual width. Each layer is pushed/popped at most once.
  const close = (at: number, height: number) => {
    while (layers.length) {
      const layer = layers[layers.length - 1];
      if (layer.top <= height) break;
      const bottom = Math.max(height, layer.bottom);
      const width = remaining(layer.threshold) - remaining(at);
      if (width > 0) {
        const area = width * ((layer.top - bottom) / unit);
        credits.set(layer.threshold, credits.get(layer.threshold)! + area);
      }
      layer.top = bottom;
      if (bottom > layer.bottom) break;
      // Keep traversal order, but never notify or cool an unreachable layer.
      if (credits.get(layer.threshold) === 0) credits.delete(layer.threshold);
      layers.pop();
    }
  };
  for (let i = direction > 0 ? index : index - 1; i >= 0 && i < tiers.length; i += direction) {
    const threshold = tiers[i].inputTokensAbove;
    if (direction * (end - threshold) <= 0) break;
    if (forward !== undefined && threshold < forward) continue;
    const rate = direction > 0 ? tiers[i] : tiers[i - 1] ?? cost;
    const gain = direction * (rate.cacheRead - current);
    close(threshold, Math.max(0, gain));
    const bottom = layers.at(-1)?.top ?? 0;
    if (gain > bottom) {
      layers.push({ threshold, bottom, top: gain });
      credits.set(threshold, 0);
    } else if (gain < 0) {
      // Never discard an intervening surcharge, even if a gain is cooling.
      const next = tiers[i + direction]?.inputTokensAbove ?? end;
      const width = remaining(threshold) - remaining(next);
      if (width > 0) surcharge += width * (-gain / unit);
    }
  }
  close(end, 0);
  return { credits, surcharge };
}

// A dip and a subsequent rise can both be within braking distance but farther
// apart than the removable pool. Give each its own delay, without charging
// the dip again once the rise starts. A discount alone cannot earn a notice.
export function forwardSavings(
  recovery: Recovery, boundaries: readonly PriceBoundary[], input: number, net: number, window: number, margin: number,
) {
  const eligible = boundaries.filter(b => b.threshold >= input && b.threshold < window && b.threshold - input <= margin);
  const rise = eligible.find(b => b.gain > 0);
  const dip = eligible.find(b => b.gain < 0);
  const savings = rise ? intervalSavings(recovery, input, net, window, rise.threshold)
    : { credits: new Map<number, number>(), surcharge: 0 };
  if (dip) savings.surcharge += intervalSavings(recovery, input, net, rise?.threshold ?? window, dip.threshold).surcharge;
  return savings;
}

// Zero or absent cache-write pricing means a miss costs ordinary input.
export function defaultWriteMultiplier(cost?: ModelCost) {
  return cost?.cacheWrite && cost.input > 0 ? cost.cacheWrite / cost.input : 1;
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
  // A write price cannot always be represented as a multiple of input
  // (e.g. free input with a paid cache fill). Keep measured rates unchanged.
  const writeBase = current.input || (writeMultiplier === undefined ? current.cacheWrite ?? 0 : 0);
  const accountingRates: PriceRates = [writeBase / unit, 1, current.output / unit];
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
    // Keep the nearest cheaper level behind us, and the first rise ahead
    // together with any preceding drop.
    recovery = { cost, index, unit };
    for (let i = index - 1; i >= 0; i--) {
      const gain = (current.cacheRead - (tiers[i - 1] ?? cost).cacheRead) / unit;
      if (gain > 0 && tiers[i].inputTokensAbove > 0) {
        boundaries.push({ threshold: tiers[i].inputTokensAbove, gain });
        break;
      }
    }
    let foundDip = false;
    for (let i = index; i < tiers.length; i++) {
      const gain = (tiers[i].cacheRead - current.cacheRead) / unit;
      if (gain === 0 || (gain < 0 && foundDip) || tiers[i].inputTokensAbove <= 0) continue;
      boundaries.push({ threshold: tiers[i].inputTokensAbove, gain });
      if (gain > 0) break;
      foundDip = true;
    }
  }
  const cacheWriteMultiplier = writeMultiplier ?? defaultWriteMultiplier(current);
  return { rates, accountingRates, cacheWriteMultiplier, boundaries, recovery, schedule, cliff: undefined };
}
