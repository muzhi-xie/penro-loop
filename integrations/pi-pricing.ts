import type { HostOptions } from '../src/spi.ts';
import { resolvePreset } from '../src/presets.ts';
import { TieredCost, type PriceTier } from '../src/tier-pricing.ts';

type Cost = NonNullable<HostOptions['cost']>;

function valid(cost: Cost) {
  return cost && Number.isFinite(cost.input) && Number.isFinite(cost.output) && cost.output >= 0 &&
    Number.isFinite(cost.cacheRead) && cost.cacheRead >= 0 && cost.input >= cost.cacheRead &&
    (cost.cacheWrite === undefined || (Number.isFinite(cost.cacheWrite) && cost.cacheWrite >= 0));
}

function same(a: Cost, b: Cost) {
  return a.input === b.input && a.output === b.output && a.cacheRead === b.cacheRead && a.cacheWrite === b.cacheWrite;
}

// Pi can reuse mutable price cards across hooks. Snapshot the rows so in-place
// provider refreshes invalidate the cache without rebuilding a Map and sorting.
const schedules = new WeakMap<PriceTier[], { rows: PriceTier[]; cost: TieredCost }>();

/** Translate Pi metadata only. The core selects rates and evaluates boundaries. */
export function piPricing(
  options: HostOptions & { useModelCostTiers?: boolean },
  cost?: Cost & { tiers?: PriceTier[] },
  preset = resolvePreset(options.preset),
): Cost | undefined {
  if (!cost) return options.cost;
  const enableLatest = options.useModelCostTiers === true;
  if (preset === 'paper-v1' || (preset === 'latest' && !enableLatest) || options.priceRates ||
      options.useModelCostTiers === false || !Array.isArray(cost.tiers) || !valid(cost)) return cost;
  const cached = schedules.get(cost.tiers);
  if (cached && cached.cost.enableLatest === enableLatest && same(cost, cached.cost) &&
      cached.rows.length === cost.tiers.length && cached.rows.every((row, i) => {
        const tier = cost.tiers![i];
        return row === tier || (row && tier && row.inputTokensAbove === tier.inputTokensAbove && same(row, tier));
      })) return cached.cost;

  const rows = Array.from(cost.tiers, t => t && { ...t });
  const tiers = new Map<number, PriceTier>();
  for (const tier of rows) {
    if (!valid(tier) || tier.cacheWrite === undefined || !Number.isSafeInteger(tier.inputTokensAbove) ||
        tier.inputTokensAbove < 0 || tiers.has(tier.inputTokensAbove)) continue;
    tiers.set(tier.inputTokensAbove, tier); // Pi keeps the first match on ties.
  }
  if (!tiers.size) return cost;
  const sorted = [...tiers.values()].sort((a, b) => a.inputTokensAbove - b.inputTokensAbove);
  const normalized = new TieredCost(cost, sorted, enableLatest);
  schedules.set(cost.tiers, { rows, cost: normalized });
  return normalized;
}
