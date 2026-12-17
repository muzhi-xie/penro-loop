import type { PolicyOptions } from './presets.ts';
export type PriceRates = [number, number, number]; // [uncachedIn, cachedIn, output] per 1M
export type CompactionCommitEvent = {
  kind: 'append' | 'fold' | 'delete' | 'native';
  newSummaryTokens: number[];
  removedSummaryCount: number;
  removedNodeCount: number;
  removedSummaryTokens?: number;
  removedTokens?: number;
  pool?: 'fold' | 'done' | 'active';
  compactionOutputTokens?: number;
  logicalRewriteTokens?: number;
};

export type EngineOptions = PolicyOptions & {
  archiveRoot?: string;
  window: number;
  unified: {
    priceRates?: PriceRates;
    pricingCliffTokens?: number;
    cacheWriteMultiplier?: number;
    showTargetK?: boolean;
  };
};
export type SafetyValveState = { active: boolean; advisoryOnly: boolean; allowFold: boolean };

/** Standard USD per million text tokens [input, cache read, output].
 * DeepSeek uses off-peak rates. Pass actual host prices for other tiers.
 * https://developers.openai.com/api/docs/pricing
 * https://platform.claude.com/docs/en/about-claude/pricing
 * https://ai.google.dev/gemini-api/docs/pricing
 * https://api-docs.deepseek.com/quick_start/pricing
 */
const rates: Record<string, PriceRates> = {
  'gpt-5.4': [2.5, 0.25, 15],
  'claude-opus-4-6': [5, 0.5, 25],
  'claude-opus-4-7': [5, 0.5, 25],
  'gpt-5.4-mini': [0.75, 0.075, 4.5],
  'gpt-4.1-mini': [0.4, 0.1, 1.6],
  'gpt-4o': [2.5, 1.25, 10],
  'claude-sonnet-4-5': [3, 0.3, 15],
  'claude-sonnet-4-6': [3, 0.3, 15],
  'gemini-2.5-flash-lite': [0.1, 0.01, 0.4],
  'gemini-2.5-flash': [0.3, 0.03, 2.5],
  'gemini-2.5-pro': [1.25, 0.125, 10],
  'deepseek-flash': [0.15, 0.003, 0.6],
  'deepseek-v4-flash': [0.15, 0.003, 0.6],
  'deepseek-v4.1-flash': [0.15, 0.003, 0.6],
  'deepseek-v4-pro': [0.66, 0.022, 1.98],
};
export type ModelCost = { input: number; cacheRead: number; output: number; cacheWrite?: number };
export function normalizeModelId(model?: string): string {
  return (
    model
      ?.toLowerCase()
      .split('/')
      .at(-1)
      // Strip common release snapshots: YYYY-MM-DD, YYYYMMDD, or MMDD (e.g. -1017).
      ?.replace(/-(?:\d{4}-?\d{2}-?\d{2}|\d{4})$/, '') ?? ''
  );
}
export function resolvePriceRates(model?: string, explicit?: PriceRates, cost?: ModelCost): PriceRates {
  const valid = (p: PriceRates) =>
    p.length === 3 && p.every((n) => Number.isFinite(n) && n >= 0) && p[1] > 0 && p[0] >= p[1];
  if (explicit) {
    if (!valid(explicit)) throw Error('Invalid priceRates');
    return [...explicit];
  }
  if (cost) {
    const host: PriceRates = [cost.input, cost.cacheRead, cost.output];
    if (valid(host)) return host;
  }
  const key = normalizeModelId(model);
  return Object.hasOwn(rates, key) ? [...rates[key]] : [10, 1, 50];
}
