import type { HostOptions } from '../src/spi.ts';
import { resolvePreset, type Preset } from '../src/presets.ts';
import { TieredCost, type PriceTier } from '../src/tier-pricing.ts';

type Cost = NonNullable<HostOptions['cost']>;

type PricingOptions = HostOptions & { useModelCostTiers?: boolean };

export function piTiersEnabled(options: PricingOptions, preset: Preset) {
  return !options.priceRates && options.useModelCostTiers !== false &&
    (preset === 'experimental' || (preset === 'latest' && options.useModelCostTiers === true));
}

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
// Only a frozen array of frozen rows can skip subsequent mutation checks.
const schedules = new WeakMap<PriceTier[], { rows: PriceTier[]; cost: TieredCost; immutable: boolean }>();

/** Translate Pi metadata only. The core selects rates and evaluates boundaries. */
export function piPricing(
  options: PricingOptions,
  cost?: Cost & { tiers?: PriceTier[] },
  preset = resolvePreset(options.preset),
): Cost | undefined {
  if (!cost) return options.cost;
  const enableLatest = options.useModelCostTiers === true;
  if (!piTiersEnabled(options, preset) || !Array.isArray(cost.tiers) || !valid(cost)) return cost;
  const source = cost.tiers;
  const cached = schedules.get(source);
  if (cached && cached.cost.enableLatest === enableLatest && same(cost, cached.cost) &&
      (cached.immutable || cached.rows.length === source.length && cached.rows.every((row, i) => {
        const tier = source[i];
        return row === tier || (row && tier && row.inputTokensAbove === tier.inputTokensAbove && same(row, tier));
      }))) return cached.cost;

  const rows = Array.from(source, t => t && { ...t });
  const tiers = new Map<number, PriceTier>();
  for (const tier of rows) {
    if (!valid(tier) || tier.cacheWrite === undefined || !Number.isSafeInteger(tier.inputTokensAbove) ||
        tier.inputTokensAbove < 0 || tiers.has(tier.inputTokensAbove)) continue;
    tiers.set(tier.inputTokensAbove, tier); // Pi keeps the first match on ties.
  }
  if (!tiers.size) return cost;
  const sorted = [...tiers.values()].sort((a, b) => a.inputTokensAbove - b.inputTokensAbove);
  const normalized = new TieredCost(cost, sorted, enableLatest);
  const immutable = Object.isFrozen(source) && source.every(Object.isFrozen);
  schedules.set(source, { rows, cost: normalized, immutable });
  return normalized;
}
