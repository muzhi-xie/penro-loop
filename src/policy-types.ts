import { DEFAULT_ACTIVE_WORK_HYSTERESIS, type PolicyOptions } from './presets.ts';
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
  model?: string;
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

export type ModelCard = {
  rates: PriceRates;
  pricingCliffTokens?: number;
  defaultLambda?: number;
  defaultActiveWorkHysteresis?: number;
};

/** Default active-work hysteresis for GPT-6.2+ models whose encrypted reasoning binds to the exact prompt prefix. */
export const PREFIX_BOUND_OPENAI_ACTIVE_WORK_HYSTERESIS = 4;

/** Built-in reference cards: standard USD per million text tokens [input, cache read, output].
 * Host-supplied priceRates or cost always take precedence.
 * DeepSeek uses off-peak rates. Pass actual host prices for unlisted models or other tiers.
 * https://developers.openai.com/api/docs/pricing
 * https://platform.claude.com/docs/en/about-claude/pricing
 * https://ai.google.dev/gemini-api/docs/pricing
 * https://api-docs.deepseek.com/quick_start/pricing
 */
const MODEL_CATALOG: Record<string, ModelCard> = {
  'gpt-5.4': { rates: [2.5, 0.25, 15] },
  'claude-opus-4-6': { rates: [5, 0.5, 25] },
  'claude-opus-4-7': { rates: [5, 0.5, 25] },
  'gpt-5.4-mini': { rates: [0.75, 0.075, 4.5] },
  'gpt-4.1-mini': { rates: [0.4, 0.1, 1.6] },
  'gpt-4o': { rates: [2.5, 1.25, 10] },
  'claude-sonnet-4-5': { rates: [3, 0.3, 15] },
  'claude-sonnet-4-6': { rates: [3, 0.3, 15] },
  'gemini-2.5-flash-lite': { rates: [0.1, 0.01, 0.4] },
  'gemini-2.5-flash': { rates: [0.3, 0.03, 2.5] },
  'gemini-2.5-pro': { rates: [1.25, 0.125, 10], pricingCliffTokens: 200000 },
  'deepseek-flash': { rates: [0.15, 0.003, 0.6], defaultLambda: 2 },
  'deepseek-v4-flash': { rates: [0.15, 0.003, 0.6], defaultLambda: 2 },
  'deepseek-v4.1-flash': { rates: [0.15, 0.003, 0.6], defaultLambda: 2 },
  'deepseek-v4-pro': { rates: [0.66, 0.022, 1.98] },
};

// Strict calendar/preview snapshot suffixes: YYYY-MM-DD, YYYYMMDD, preview/exp-MM-DD, or MMDD.
const SNAPSHOT_SUFFIX =
  /-(?:20\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])|20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])|(?:preview|exp)-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])|(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))$/;

export type ModelCost = { input: number; cacheRead: number; output: number; cacheWrite?: number };
export function qualifyModelId(provider?: string, id?: string): string | undefined {
  const trimmedId = id?.trim();
  if (!trimmedId) return undefined;
  const trimmedProvider = provider?.trim();
  if (!trimmedProvider) return trimmedId;
  return trimmedId.toLowerCase().startsWith(trimmedProvider.toLowerCase() + '/')
    ? trimmedId
    : `${trimmedProvider}/${trimmedId}`;
}
export function normalizeModelId(model?: string): string {
  const bare = (model?.toLowerCase().split('/').at(-1) ?? '').replace(/\[[0-9]+[km]\]$/, '');
  if (!bare || Object.hasOwn(MODEL_CATALOG, bare)) return bare;
  return bare.replace(SNAPSHOT_SUFFIX, '');
}
const ALLOWED_OPENAI_PROVIDERS = new Set([
  'openai',
  'openai-codex',
  'azure',
  'azure-openai',
  'azure-openai-responses',
]);
const GPT_VERSION_RE = /^(?:chat:)?gpt-(\d+)(?:\.(\d+))?(?:\.(\d+))?(?=$|[-:])/;

function parseNormalizedModel(model?: string): { provider?: string; key: string } {
  const trimmed = model?.trim().toLowerCase() ?? '';
  if (!trimmed) return { key: '' };
  const slash = trimmed.lastIndexOf('/');
  const provider = slash >= 0 ? trimmed.slice(0, slash) : undefined;
  const bare = (slash >= 0 ? trimmed.slice(slash + 1) : trimmed).replace(/\[[0-9]+[km]\]$/, '');
  const key = !bare || Object.hasOwn(MODEL_CATALOG, bare) ? bare : bare.replace(SNAPSHOT_SUFFIX, '');
  return { provider, key };
}

function isPrefixBoundParsed(provider: string | undefined, key: string): boolean {
  if (provider !== undefined && !ALLOWED_OPENAI_PROVIDERS.has(provider)) return false;
  const match = GPT_VERSION_RE.exec(key);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = match[2] !== undefined ? Number(match[2]) : 0;
  return major > 6 || (major === 6 && minor >= 2);
}

/** True for OpenAI GPT-6.2+ models that enforce prefix-bound reasoning verification. */
export function isPrefixBoundOpenAIModel(model?: string): boolean {
  const { provider, key } = parseNormalizedModel(model);
  return isPrefixBoundParsed(provider, key);
}

export function resolveDefaultLambda(model?: string): number {
  const key = normalizeModelId(model);
  if (Object.hasOwn(MODEL_CATALOG, key) && MODEL_CATALOG[key].defaultLambda !== undefined) {
    return MODEL_CATALOG[key].defaultLambda!;
  }
  return key.includes('deepseek') && key.includes('flash') ? 2 : 1;
}
export function resolveDefaultActiveWorkHysteresis(model?: string): number {
  const { provider, key } = parseNormalizedModel(model);
  if (
    (provider === undefined || ALLOWED_OPENAI_PROVIDERS.has(provider)) &&
    Object.hasOwn(MODEL_CATALOG, key) &&
    MODEL_CATALOG[key].defaultActiveWorkHysteresis !== undefined
  ) {
    return MODEL_CATALOG[key].defaultActiveWorkHysteresis!;
  }
  return isPrefixBoundParsed(provider, key)
    ? PREFIX_BOUND_OPENAI_ACTIVE_WORK_HYSTERESIS
    : DEFAULT_ACTIVE_WORK_HYSTERESIS;
}
export function resolvePricingCliff(model?: string): number | undefined {
  const key = normalizeModelId(model);
  return Object.hasOwn(MODEL_CATALOG, key) ? MODEL_CATALOG[key].pricingCliffTokens : undefined;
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
  return Object.hasOwn(MODEL_CATALOG, key) ? [...MODEL_CATALOG[key].rates] : [10, 1, 50];
}
