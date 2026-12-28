/**
 * Penro Loop paper-v1 Unified Expected-Value Context Policy Core (Low-Coupling 3-Layer Module)
 *
 * - Layer 1 (`inventoryContext`): pure objective topology partition, zero thresholds or estimators.
 * - Layer 2 (`PolicyController`): pure expected-value economics + physical safety valve, delegating
 *   all online adaptation and [min, max] bounds to `SessionEstimators` (`./policy-estimators.ts`).
 * - Layer 3 (`renderDecisionNotice`, `validateDeletionBoundary`): pure obedient view & multi-span guard.
 */

import { POLICY_PRIORS, SessionEstimators } from './policy-estimators.ts';
export { POLICY_PRIORS, SessionEstimators } from './policy-estimators.ts';

import { policySettings, type PolicyOptions, type RentCost } from './presets.ts';
import { forwardSavings, intervalSavings, singleTierWidth, tierPricing, type Recovery, type PriceBoundary, type TierSchedule } from './tier-pricing.ts';
import type { PriceRates } from './policy-types.ts';
export type { PriceRates } from './policy-types.ts';

export type PolicyNode = {
  id: string;
  kind: 'user' | 'work' | 'summary' | 'receipt';
  tokens: number;
  complete: boolean;
};

export type PolicyConfig = PolicyOptions & {
  usableWindow: number;
  cliff?: number;
  cliffMultiplier?: number;
  rates: PriceRates;
  cacheWriteMultiplier?: number;
  readHardCapTokens?: number;
};

// Pi-derived metadata is internal to the engine, not policy input from hosts.
type ControllerConfig = PolicyConfig & {
  model?: string;
  boundaries?: readonly PriceBoundary[];
  recovery?: Recovery;
  schedule?: TierSchedule;
  accountingRates?: PriceRates;
};

type CliffNotice = { input: number; net: number; margin: number };

export type CompactionEvent = {
  kind: 'append' | 'fold' | 'delete';
  pool?: 'done' | 'active' | 'fold';
  removedTokens: number;
  summaryTokens: number;
  removedSummaryCount: number;
  removedSummaryTokens?: number;
  compactionOutputTokens?: number;
};

export type ContextInventory = {
  completedNodes: PolicyNode[];
  activeWorkNodes: PolicyNode[];
  summaryNodes: PolicyNode[];
  completedTokens: number;
  activeTotalTokens: number;
  summaryTokens: number;
  summaryCount: number;
  postDoneNonWorkTokens: number;
  postSummarySuffixTokens: number;
};

export type PolicyDecision = {
  shouldNotify: boolean;
  mode: 'none' | 'done' | 'active' | 'fold' | 'cliff' | 'urgent';
  urgent: boolean;
  piggybackFold: boolean;
  emergencyTailRelaxed: boolean;
  tauSteps: number;
  brakingMargin: number;
  protectedCount: number;
  protectedTokens: number;
  activeOlderTokens: number;
  inventory: ContextInventory;
  removableTokens: number;
  candidateIds: string[];
  authorizedIds: string[];
  authorizedWorkIds: string[];
  authorizedSummaryIds: string[];
  foldOnlyAuthorized: boolean;
  allowedUpToId?: string;
  protectedTailStartId?: string;
  notice: string;
};

/** [Exact Price Accounting] Cache-equivalent cost of 1 compaction turn + suffix KV cache rewrite. */
export function computeFixedCompactionCost(
  rates: PriceRates,
  cacheWriteMultiplier: number,
  inputAfter: number,
  compactOutputTokens: number,
  suffixRewriteTokens: number,
): number {
  const [rIn, rCached, rOut] = rates;
  const rC = Math.max(1e-9, rCached);
  const kOut = rOut / rC;
  const kRewrite = Math.max(0, (rIn * cacheWriteMultiplier - rCached) / rC);
  return Math.max(
    1,
    Math.round(Math.max(0, inputAfter) + kOut * compactOutputTokens + kRewrite * suffixRewriteTokens),
  );
}

/** [Exact Price Accounting] Cache-equivalent cost of 1 re-read round trip (plus reloading itemTokens). */
export function computeReworkCost(
  rates: PriceRates,
  cacheWriteMultiplier: number,
  latestTokens: number,
  itemTokens = 0,
): number {
  const [rIn, rCached, rOut] = rates;
  const rC = Math.max(1e-9, rCached);
  const kOut = rOut / rC;
  const kIn = (rIn * cacheWriteMultiplier) / rC;
  const kRewrite = Math.max(0, kIn - 1);
  return Math.max(
    1,
    Math.round(
      Math.max(0, latestTokens) +
        kOut * POLICY_PRIORS.ROUNDTRIP_OUT_TOKENS +
        kRewrite * POLICY_PRIORS.ROUNDTRIP_IN_TOKENS +
        kIn * Math.max(0, itemTokens),
    ),
  );
}

export function measuredPreviewFloorBase(actualPreviewTokens: number, contentPreviewTokens?: number): number {
  return contentPreviewTokens !== undefined
    ? Math.max(actualPreviewTokens, contentPreviewTokens + POLICY_PRIORS.PREVIEW_METADATA_FLOOR_TOKENS)
    : actualPreviewTokens;
}

/** [Exact Price Accounting] Optimal bash ingress offload threshold with exact carryFactor = rIn*cw/rC + carryCalls. */
export function shouldOffloadMeasuredIngress(
  rates: PriceRates,
  cacheWriteMultiplier: number,
  latestTokens: number,
  carryCalls: number,
  totalTokens: number,
  actualPreviewTokens: number,
  qOffload: number,
  readHardCap: number,
  contentPreviewTokens?: number,
): boolean {
  const D = totalTokens - actualPreviewTokens;
  if (D <= 0) return false;
  const floorBase = measuredPreviewFloorBase(actualPreviewTokens, contentPreviewTokens);
  if (totalTokens < 2 * floorBase) return false;
  const kRt = computeReworkCost(
    rates,
    cacheWriteMultiplier,
    latestTokens,
    Math.min(totalTokens, readHardCap),
  );
  const rC = Math.max(1e-9, rates[1]);
  const carryFactor = (rates[0] * cacheWriteMultiplier) / rC + Math.max(0, carryCalls);
  return D * carryFactor > Math.max(0, Math.min(1, qOffload)) * kRt;
}

export function computeBashIngressThreshold(
  rates: PriceRates,
  cacheWriteMultiplier: number,
  latestTokens: number,
  carryCalls: number,
  previewTokens: number,
  qOffload = POLICY_PRIORS.INIT_OFFLOAD_ALPHA /
    (POLICY_PRIORS.INIT_OFFLOAD_ALPHA + POLICY_PRIORS.INIT_OFFLOAD_BETA),
  readHardCap = POLICY_PRIORS.DEFAULT_READ_HARD_CAP,
): number {
  const [rIn, rCached] = rates;
  const rC = Math.max(1e-9, rCached);
  const kRt = computeReworkCost(
    rates,
    cacheWriteMultiplier,
    latestTokens,
    POLICY_PRIORS.DEFAULT_RELOAD_SLICE_TOKENS,
  );
  const carryFactor = (rIn * cacheWriteMultiplier) / rC + Math.max(0, carryCalls);
  const raw = previewTokens + (Math.max(0, Math.min(1, qOffload)) * kRt) / Math.max(1e-9, carryFactor);
  return Math.min(readHardCap, Math.max(2 * previewTokens, Math.round(raw)));
}

// ============================================================================
// LAYER 1: PURE OBJECTIVE INVENTORY (zero thresholds, zero tail cutoffs)
// ============================================================================

export function inventoryContext(nodes: readonly PolicyNode[]): ContextInventory {
  let activeUserIdx = -1;
  for (let i = nodes.length - 1; i >= 0; i--) {
    if (nodes[i].kind === 'user') {
      activeUserIdx = i;
      break;
    }
  }

  const completedNodes: PolicyNode[] = [];
  const activeWorkNodes: PolicyNode[] = [];
  const summaryNodes: PolicyNode[] = [];
  let firstSummaryIdx = -1;
  let firstCompletedIdx = -1;

  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (!n.complete) continue;
    if (n.kind === 'summary') {
      summaryNodes.push(n);
      if (firstSummaryIdx < 0) firstSummaryIdx = i;
    } else if (n.kind === 'work') {
      if (activeUserIdx >= 0 && i < activeUserIdx) {
        completedNodes.push(n);
        if (firstCompletedIdx < 0) firstCompletedIdx = i;
      } else {
        activeWorkNodes.push(n);
      }
    }
  }

  let postSummarySuffixTokens = 0;
  if (firstSummaryIdx >= 0) {
    for (let i = firstSummaryIdx + 1; i < nodes.length; i++) {
      if (nodes[i].kind !== 'summary') postSummarySuffixTokens += nodes[i].tokens;
    }
  }

  // Kept non-work tokens (prior/active users, receipts, summaries) sitting after completedNodes[0]
  let postDoneNonWorkTokens = 0;
  const startNonWork = firstCompletedIdx >= 0 ? firstCompletedIdx + 1 : Math.max(0, activeUserIdx);
  for (let i = startNonWork; i < nodes.length; i++) {
    if (nodes[i].kind !== 'work') postDoneNonWorkTokens += nodes[i].tokens;
  }

  return {
    completedNodes,
    activeWorkNodes,
    summaryNodes,
    completedTokens: completedNodes.reduce((s, n) => s + n.tokens, 0),
    activeTotalTokens: activeWorkNodes.reduce((s, n) => s + n.tokens, 0),
    summaryTokens: summaryNodes.reduce((s, n) => s + n.tokens, 0),
    summaryCount: summaryNodes.length,
    postDoneNonWorkTokens,
    postSummarySuffixTokens,
  };
}

// ============================================================================
// LAYER 2: UNIFIED EXPECTED-VALUE DECISION CORE
// ============================================================================

export class PolicyController {
  private cfg: ControllerConfig;
  private est: SessionEstimators;
  private settings: ReturnType<typeof policySettings>;
  private rentDone = 0;
  private rentActive = 0;
  private rentSummary = 0;
  private rentMixed = 0;
  private justCompacted = false;
  private lastUrgentHeadroom?: number;
  private readonly cliffNotices = new Map<number, CliffNotice>();
  private activeSplitUnlocked = false;
  private foldAuthorized = false;
  private foldOnlyLatch = false;
  private emergencyTailStartId?: string;

  constructor(cfg: PolicyConfig) {
    this.cfg = cfg;
    this.settings = policySettings(cfg);
    this.est = new SessionEstimators(this.settings.preset);
  }

  getCarrySteps() { return this.est.getCarrySteps(); }
  registerOffload() { return this.est.registerOffload(); }
  registerReread(registeredAt?: number) { this.est.registerReread(registeredAt); }

  updateConfig(cfg: PolicyConfig): void {
    const settings = policySettings({ ...cfg, preset: cfg.preset ?? this.settings.preset });
    if (settings.preset !== this.settings.preset) throw Error('Create a new controller to switch presets');
    if (cfg.usableWindow !== this.cfg.usableWindow) this.lastUrgentHeadroom = undefined;
    if (cfg.cliff !== this.cfg.cliff) this.cliffNotices.clear();
    if (this.cliffNotices.size) this.refreshCliffCooldown(cfg, settings.lambda);
    this.settings = settings;
    this.cfg = cfg;
  }

  private refreshCliffCooldown(cfg: ControllerConfig, lambda: number) {
    const prior = this.cfg;
    const { preset } = this.settings;
    if (preset === 'paper-v1' || (preset === 'latest' && !prior.boundaries && !cfg.boundaries)) return;
    // Pi qualifies IDs for provider-specific policy defaults. Only remove the
    // leading provider for tier reminders; keep model namespaces and revisions.
    const identity = (c: ControllerConfig) => c.schedule && c.model
      ? c.model.slice(c.model.indexOf('/') + 1) : c.model;
    if (identity(cfg) !== identity(prior) || lambda !== this.settings.lambda ||
        !!cfg.schedule !== !!prior.schedule || !!cfg.boundaries !== !!prior.boundaries) {
      this.cliffNotices.clear();
      return;
    }
    if (cfg.schedule && cfg.usableWindow === prior.usableWindow && cfg.schedule.cost === prior.schedule?.cost &&
        cfg.schedule.threshold === prior.schedule.threshold &&
        cfg.schedule.writeMultiplier === prior.schedule.writeMultiplier) return;

    // Compare at the original request, not today's active tier. Replay each
    // notice once even if many steps helped pay for it. A changed share does
    // not unlock adjacent, unchanged shares of the same notice.
    const economics = (config: ControllerConfig, { input, net, margin }: CliffNotice) => {
      const prices = (config.schedule && tierPricing(config.schedule, preset, input)) ?? config;
      const { rates, cacheWriteMultiplier, recovery } = prices;
      const { usableWindow } = config;
      const back = recovery && intervalSavings(recovery, input, net, usableWindow);
      const ahead = recovery && forwardSavings(recovery, prices.boundaries ?? [], input, net, usableWindow, margin);
      const credit = (threshold: number) => {
        if (back) return (threshold < input ? back : ahead)?.credits.get(threshold);
        if (!prices.boundaries) return (config.cliffMultiplier ?? POLICY_PRIORS.DEFAULT_CLIFF_MULT) - 1;
        const gain = prices.boundaries.find(b => b.threshold === threshold)?.gain;
        return gain && gain * singleTierWidth(input, net, usableWindow, threshold);
      };
      const write = (prices.accountingRates ?? rates)[0] * (cacheWriteMultiplier ?? 1);
      // Compare the drag separately so a price drop on one side of the
      // request does not reset unrelated steps on the other side.
      const surcharge = (threshold: number) => (threshold < input ? back : ahead)?.surcharge;
      return { rates, write, credit, surcharge };
    };
    const groups = new Map<CliffNotice, number[]>();
    for (const [threshold, notice] of this.cliffNotices) {
      const group = groups.get(notice);
      if (group) group.push(threshold);
      else groups.set(notice, [threshold]);
    }
    for (const [notice, group] of groups) {
      const earlier = economics(prior, notice);
      const next = economics(cfg, notice);
      const repriced = earlier.rates.some((rate, i) => rate !== next.rates[i]) || earlier.write !== next.write;
      for (const threshold of group) {
        if (repriced || earlier.credit(threshold) !== next.credit(threshold) ||
            earlier.surcharge(threshold) !== next.surcharge(threshold)) this.cliffNotices.delete(threshold);
      }
    }
  }

  updateRates(rates: PriceRates): void {
    // Explicit scalar prices supersede the entire inferred card, including
    // its normalized accounting rates and the cliffs derived from them.
    if (rates.every((rate, i) => rate === this.cfg.rates[i])) return;
    const cfg: ControllerConfig = {
      ...this.cfg, rates, schedule: undefined, recovery: undefined, boundaries: undefined, accountingRates: undefined,
    };
    this.updateConfig(cfg);
  }

  getCompactOut(): number {
    return this.est.getCompactOut();
  }
  getActiveRent(): number {
    return this.rentActive;
  }
  getReuseTau(): number {
    return this.est.getTau();
  }
  getOffloadPrior(): number {
    return this.est.getOffloadPrior();
  }
  getSummaryRatio(): number {
    return this.est.getSummaryRatio();
  }

  onUserTurn(): void {
    this.est.onUserTurn();
    this.foldOnlyLatch = false;
    this.rentActive = 0;
    this.activeSplitUnlocked = false;
    this.emergencyTailStartId = undefined;
    this.cliffNotices.clear();
  }

  onReuseObserved(distanceSteps: number, isArchiveMiss = false) {
    return this.est.observeReuse(distanceSteps, isArchiveMiss);
  }

  onOffloadOutcome(reread: boolean): void {
    this.est.observeOffload(reread);
  }

  onCompacted(ev: CompactionEvent | (Omit<CompactionEvent, 'kind'> & { kind: 'native' })): void {
    this.justCompacted = true;
    const reset =
      ev.kind === 'native' || (ev.kind === 'append' && ev.removedTokens === 0 && ev.summaryTokens === 0);
    if (ev.kind !== 'native') this.est.observeCompaction(ev);
    else this.est.observeCompaction({ kind: 'append', removedTokens: 0, summaryTokens: 0 });
    if (reset || ev.removedSummaryCount > 0 || ev.kind === 'fold' || ev.pool === 'fold') {
      this.rentSummary = this.rentMixed = 0;
      this.foldAuthorized = false;
      this.foldOnlyLatch = false;
    }
    if (ev.pool !== 'fold' && !(ev.kind === 'fold' && !ev.pool)) {
      if (ev.pool === 'done') {
        this.rentDone = 0;
      } else {
        this.rentDone = 0;
        this.rentActive = 0;
        this.activeSplitUnlocked = false;
        this.emergencyTailStartId = undefined;
      }
    }
    this.lastUrgentHeadroom = undefined;
    this.cliffNotices.clear();
  }

  decide(nodes: readonly PolicyNode[], latestTokens: number): PolicyDecision {
    const postCompactionCooldown = this.justCompacted;
    this.justCompacted = false;
    const readHardCap = this.cfg.readHardCapTokens ?? POLICY_PRIORS.DEFAULT_READ_HARD_CAP;
    const cw = this.cfg.cacheWriteMultiplier ?? 1;
    this.est.observeStep(latestTokens, readHardCap);

    const inv = inventoryContext(nodes);
    const tau = this.est.getTau();
    const { gMean, gP90, gMax } = this.est.getStepStats();
    const brakingMargin = this.est.getBrakingMargin(this.cfg.usableWindow, readHardCap);

    // --- 1. Emergent Protection via Global Prefix Optimum k* = argmax(tau*D(k) - E_rework(k)) ---
    const boundaries = this.settings.preset === 'paper-v1' ? undefined : this.cfg.boundaries;
    const adaptivePricing = this.settings.preset === 'experimental' || !!boundaries;
    const rates = (boundaries && this.cfg.accountingRates) ?? this.cfg.rates;
    const [rInRate, rCachedRate, rOutRate] = rates;
    const rCEff = Math.max(1e-9, rCachedRate);
    const kInReload = (rInRate * cw) / rCEff;
    const kRewriteRate = Math.max(0, kInReload - 1);

    const nAct = inv.activeWorkNodes.length;
    let bestK = 0;
    let bestVal = 0;
    let expectedReworkActive = 0;
    let cumD = 0;
    let cumQ = 0;
    let cumReload = 0;
    for (let k = 1; k <= nAct - 1; k++) {
      const node = inv.activeWorkNodes[k - 1];
      const stepsAgo = nAct - k; // 1 for immediately preceding step
      const q = Math.exp(-stepsAgo / tau);
      const reloadTok = Math.min(node.tokens, readHardCap);
      cumD += node.tokens;
      cumQ += q;
      cumReload += q * reloadTok;
      const kRtBase = computeReworkCost(rates, cw, Math.max(0, latestTokens - cumD), 0);
      const eRework = Math.min(1, cumQ) * kRtBase + (kInReload + tau) * cumReload;
      const netCumD = cumD * (1 - this.est.getSummaryRatio());
      const val = tau * netCumD - eRework;
      if (val > bestVal) {
        bestVal = val;
        bestK = k;
        expectedReworkActive = eRework;
      }
    }
    const activeOlderNodes = inv.activeWorkNodes.slice(0, bestK);
    const protectedNodes = inv.activeWorkNodes.slice(bestK);
    const activeOlderTokens = activeOlderNodes.reduce((s, n) => s + n.tokens, 0);
    const protectedTokens = protectedNodes.reduce((s, n) => s + n.tokens, 0);

    // --- 2. Pure Expected-Value Economic Triggers ---
    const netDone = Math.max(0, inv.completedTokens - this.est.expectedSummaryOut(inv.completedTokens));
    const netActiveOnly = Math.max(0, activeOlderTokens - this.est.expectedSummaryOut(activeOlderTokens));
    const doneAndOlderTokens = inv.completedTokens + activeOlderTokens;
    const netDoneAndOlder = Math.max(0, doneAndOlderTokens - this.est.expectedSummaryOut(doneAndOlderTokens));
    const foldOut = this.est.expectedFoldOut(inv.summaryTokens);
    const { preset, lambda, rentCost } = this.settings;
    const netFold = inv.summaryTokens - foldOut;
    const incrementalOut = preset !== 'paper-v1'
      ? this.est.expectedFoldOut(inv.summaryTokens, true)
      : Math.max(0, foldOut - this.est.getCompactOut());
    const mixedNet = preset !== 'paper-v1' ? inv.summaryTokens - incrementalOut : netFold;
    const rent = (pool: Parameters<RentCost>[0]['pool'], savedTokens: number) => {
      if (savedTokens <= 0) return 0;
      if (!rentCost) return savedTokens;
      const value = rentCost({ pool, inputTokens: latestTokens, savedTokens, usableWindow: this.cfg.usableWindow });
      if (!Number.isFinite(value) || value < 0) throw Error('Invalid rentCost result');
      return value;
    };
    const doneRent = rent('done', netDone);
    const activeRent = rent('active', netActiveOnly);
    const foldRent = rent('fold', netFold);
    const mixedRent = mixedNet === netFold ? foldRent : rent('fold', mixedNet);

    this.rentDone += doneRent;
    this.rentActive += activeRent;
    if (inv.summaryCount >= 2) {
      this.rentSummary += foldRent;
      this.rentMixed += mixedRent;
    } else {
      this.rentSummary = this.rentMixed = 0;
      this.foldAuthorized = false;
      this.foldOnlyLatch = false;
    }

    const compactOut = this.est.getCompactOut();
    const suffixDone = POLICY_PRIORS.SUFFIX_TEXT_TOKENS + inv.postDoneNonWorkTokens + inv.activeTotalTokens;
    // An active selection also removes completed work. Its rewritten suffix
    // then starts before the retained users, receipts and summaries.
    const retained = adaptivePricing && inv.completedTokens > 0 && activeOlderTokens > 0
      ? inv.postDoneNonWorkTokens : 0;
    const suffixActive = POLICY_PRIORS.SUFFIX_TEXT_TOKENS + protectedTokens + retained;
    const cFixDone = computeFixedCompactionCost(rates, cw, latestTokens, compactOut, suffixDone);
    const cFixActiveAll = computeFixedCompactionCost(
      rates,
      cw,
      latestTokens,
      compactOut,
      suffixActive,
    );
    const cFixFold = lambda * computeFixedCompactionCost(
      rates,
      cw,
      latestTokens,
      foldOut,
      POLICY_PRIORS.SUFFIX_TEXT_TOKENS + inv.postSummarySuffixTokens,
    );

    const maxPaybackCalls = Math.max(
      POLICY_PRIORS.MIN_PAYBACK_CALLS,
      Math.round(POLICY_PRIORS.PAYBACK_TAU_MULT * tau),
    );
    const activeTotalCost = lambda * (cFixActiveAll + Math.round(expectedReworkActive));
    const doneMissRate = this.est.getDoneMissRate();
    const expectedReworkDone =
      doneMissRate > 0
        ? Math.round(
            doneMissRate *
              computeReworkCost(
                rates,
                cw,
                Math.max(0, latestTokens - inv.completedTokens),
                POLICY_PRIORS.DEFAULT_RELOAD_SLICE_TOKENS,
              ),
          )
        : 0;
    const doneTotalCost = lambda * (cFixDone + expectedReworkDone);
    const donePaybackCalls = Math.max(
      POLICY_PRIORS.MIN_PAYBACK_CALLS,
      Math.round(POLICY_PRIORS.PAYBACK_TAU_MULT * this.est.getDonePaybackTau()),
    );
    const combinedRent = rentCost ? activeRent + doneRent : netDoneAndOlder;
    const doneDue =
      !postCompactionCooldown &&
      netDone > 0 &&
      this.rentDone >= doneTotalCost &&
      doneRent * donePaybackCalls >= doneTotalCost;
    const activeDue =
      !postCompactionCooldown &&
      activeOlderTokens > 0 &&
      netDoneAndOlder > 0 &&
      this.rentActive >= this.settings.activeWorkHysteresis * activeTotalCost &&
      combinedRent * maxPaybackCalls >= activeTotalCost;
    const foldDue =
      !postCompactionCooldown &&
      inv.summaryCount >= 2 &&
      netFold > 0 &&
      this.rentSummary >= cFixFold &&
      foldRent * maxPaybackCalls >= cFixFold;

    const canPiggyback = (deletedWorkTokens: number, workSuffixWithText: number) => {
      if (inv.summaryCount < 2 || mixedNet <= 0) return false;
      const workNodeSuffix = Math.max(0, workSuffixWithText - POLICY_PRIORS.SUFFIX_TEXT_TOKENS);
      const extraRewrite = Math.max(0, inv.postSummarySuffixTokens - deletedWorkTokens - workNodeSuffix);
      const deltaCost = Math.round(
        (rOutRate / rCEff) * incrementalOut + kRewriteRate * extraRewrite,
      );
      return this.rentMixed >= lambda * Math.max(1, deltaCost);
    };

    // --- 3. Physical Hard-Window Valve vs Economic Pricing-Cliff Valve ---
    const hardHeadroom = this.cfg.usableWindow - latestTokens;
    const hardUrgent =
      hardHeadroom <= brakingMargin &&
      (this.lastUrgentHeadroom === undefined ||
        hardHeadroom <=
          this.lastUrgentHeadroom - Math.max(POLICY_PRIORS.USER_TURN_PADDING, Math.round(gP90)) ||
        hardHeadroom <= gMax + POLICY_PRIORS.USER_TURN_PADDING);

    let pricingBoundary: number | undefined;

    let mode: PolicyDecision['mode'] = 'none';
    let selected: PolicyNode[] = [];
    let protectedTailStartId: string | undefined = protectedNodes[0]?.id;
    let piggybackFold = false;
    let emergencyTailRelaxed = false;

    if (hardUrgent) {
      const neededRelief = Math.max(
        gP90,
        latestTokens - (this.cfg.usableWindow - brakingMargin) + POLICY_PRIORS.USER_TURN_PADDING,
      );
      if (netDone >= neededRelief) {
        mode = 'urgent';
        selected = inv.completedNodes;
        protectedTailStartId = activeOlderNodes[0]?.id ?? protectedNodes[0]?.id;
        this.rentDone = 0;
      } else if (netDoneAndOlder >= neededRelief) {
        mode = 'urgent';
        this.activeSplitUnlocked = true;
        selected = [...inv.completedNodes, ...activeOlderNodes];
        protectedTailStartId = protectedNodes[0]?.id;
        this.rentDone = 0;
        this.rentActive = 0;
      } else if (netDoneAndOlder > 0 && inv.summaryCount >= 2 && netDoneAndOlder + mixedNet >= neededRelief) {
        // Combine unprotected work + summary fold BEFORE relaxing working-memory protection!
        mode = 'urgent';
        if (activeOlderTokens > 0) this.activeSplitUnlocked = true;
        selected = [...inv.completedNodes, ...activeOlderNodes];
        protectedTailStartId = protectedNodes[0]?.id;
        piggybackFold = true;
        this.foldAuthorized = true;
        this.foldOnlyLatch = false;
        this.rentDone = 0;
        this.rentActive = 0;
        this.rentSummary = this.rentMixed = 0;
      } else {
        let emergencyPool: PolicyNode[] | undefined;
        let emergencyTailStart: string | undefined;
        let emergencyNet = 0;
        if (protectedNodes.length > 1) {
          const pool = [...inv.completedNodes, ...activeOlderNodes];
          let gross = doneAndOlderTokens;
          let peel = 0;
          while (
            peel < protectedNodes.length - 1 &&
            gross - this.est.expectedSummaryOut(gross) < neededRelief
          ) {
            pool.push(protectedNodes[peel]);
            gross += protectedNodes[peel].tokens;
            peel++;
          }
          const net = Math.max(0, gross - this.est.expectedSummaryOut(gross));
          if (net > 0) {
            emergencyPool = pool;
            emergencyTailStart = protectedNodes[peel]?.id;
            emergencyNet = net;
          }
        }
        if (
          inv.summaryCount >= 2 &&
          netFold >= neededRelief &&
          netFold > Math.max(emergencyNet, netDoneAndOlder)
        ) {
          mode = 'fold';
          selected = inv.summaryNodes;
          this.foldAuthorized = true;
          this.rentSummary = this.rentMixed = 0;
        } else if (emergencyPool && emergencyNet > netDoneAndOlder) {
          mode = 'urgent';
          emergencyTailRelaxed = true;
          this.activeSplitUnlocked = true;
          this.emergencyTailStartId = emergencyTailStart;
          selected = emergencyPool;
          protectedTailStartId = emergencyTailStart;
          this.rentDone = 0;
          this.rentActive = 0;
          if (emergencyNet < neededRelief && inv.summaryCount >= 2 && mixedNet > 0) {
            piggybackFold = true;
            this.foldAuthorized = true;
            this.rentSummary = this.rentMixed = 0;
          }
        } else if (netDoneAndOlder > 0) {
          mode = 'urgent';
          if (activeOlderTokens > 0) this.activeSplitUnlocked = true;
          selected = [...inv.completedNodes, ...activeOlderNodes];
          protectedTailStartId = protectedNodes[0]?.id;
          this.rentDone = 0;
          this.rentActive = 0;
          if (netDoneAndOlder < neededRelief && inv.summaryCount >= 2 && mixedNet > 0) {
            piggybackFold = true;
            this.foldAuthorized = true;
            this.rentSummary = this.rentMixed = 0;
          }
        } else if (inv.summaryCount >= 2 && netFold > 0) {
          mode = 'fold';
          selected = inv.summaryNodes;
          this.foldAuthorized = true;
          this.rentSummary = this.rentMixed = 0;
        }
      }
      if (mode !== 'none') this.lastUrgentHeadroom = hardHeadroom;
    }

    if (mode === 'none' && (boundaries?.length || this.cfg.cliff !== undefined)) {
      const candidates = boundaries ?? [{
        threshold: this.cfg.cliff!, gain: (this.cfg.cliffMultiplier ?? POLICY_PRIORS.DEFAULT_CLIFF_MULT) - 1,
      }];
      const cooling = (threshold: number) => {
        const last = this.cliffNotices.get(threshold);
        return last && latestTokens - last.input < Math.max(POLICY_PRIORS.USER_TURN_PADDING, Math.round(gP90));
      };
      const tryCliff = (net: number, cost: number) => {
        if (boundaries) net = Math.min(net, latestTokens);
        if (net <= 0) return false;
        const recovery = boundaries && this.cfg.recovery;
        const window = this.cfg.usableWindow;
        if (recovery) {
          if (latestTokens > window) return false;
          const notice = { input: latestTokens, net, margin: brakingMargin };
          const contributors: number[] = [];
          const available = ({ credits, surcharge }: ReturnType<typeof intervalSavings>) => {
            let total = -surcharge;
            for (const [boundary, credit] of credits) {
              if (cooling(boundary)) continue;
              contributors.push(boundary);
              total += credit;
            }
            return total;
          };
          const pays = (area: number) => (area / Math.max(1, gMean)) * latestTokens >= cost;
          const back = available(intervalSavings(recovery, latestTokens, net, window));
          const firstForward = contributors.length;
          const ahead = available(forwardSavings(recovery, candidates, latestTokens, net, window, brakingMargin));
          // One action can both recover and delay. Cool all contributing
          // steps together even when recovery could pay for it on its own.
          // Delaying a short increase can also delay a much larger price
          // drop. That loss is part of the same action, even after crossing.
          if (!pays(back + ahead)) return false;
          const selected = contributors[pays(back) ? 0 : firstForward];
          if (selected === undefined || selected - latestTokens > brakingMargin) return false;
          pricingBoundary = selected;
          if (ahead <= 0) contributors.length = firstForward;
          for (const boundary of contributors) this.cliffNotices.set(boundary, notice);
          return true;
        }
        for (const { threshold, gain } of candidates) {
          const headroom = threshold - latestTokens;
          if (threshold >= window || gain <= 0 || headroom > brakingMargin || cooling(threshold)) continue;
          const saved = boundaries ? singleTierWidth(latestTokens, net, window, threshold)
            : Math.max(0, Math.min(net, threshold - (latestTokens - net)));
          const benefit = (saved / Math.max(1, gMean)) * (latestTokens * gain);
          if (saved > 0 && benefit >= cost) {
            this.cliffNotices.set(threshold, { input: latestTokens, net, margin: brakingMargin });
            if (boundaries) pricingBoundary = threshold;
            return true;
          }
        }
        return false;
      };
      if (tryCliff(netDone, lambda * cFixDone)) {
        mode = 'cliff';
        selected = inv.completedNodes;
        protectedTailStartId = activeOlderNodes[0]?.id ?? protectedNodes[0]?.id;
        this.rentDone = 0;
      } else if ((!adaptivePricing || activeOlderTokens > 0) && tryCliff(netDoneAndOlder, activeTotalCost)) {
        mode = 'cliff';
        this.activeSplitUnlocked = true;
        selected = [...inv.completedNodes, ...activeOlderNodes];
        protectedTailStartId = protectedNodes[0]?.id;
        this.rentDone = 0;
        this.rentActive = 0;
      } else if (inv.summaryCount >= 2 && tryCliff(netFold, cFixFold)) {
        mode = 'fold';
        selected = inv.summaryNodes;
        this.foldAuthorized = true;
        this.rentSummary = this.rentMixed = 0;
      }
    }

    if (mode === 'none') {
      if (doneDue) {
        mode = 'done';
        selected = inv.completedNodes;
        protectedTailStartId = activeOlderNodes[0]?.id ?? protectedNodes[0]?.id;
        this.rentDone = 0;
        if (canPiggyback(inv.completedTokens, suffixDone)) {
          piggybackFold = true;
          this.foldAuthorized = true;
          this.rentSummary = this.rentMixed = 0;
        }
      } else if (
        activeDue ||
        (this.activeSplitUnlocked &&
          !postCompactionCooldown &&
          activeOlderTokens > 0 &&
          netDoneAndOlder > 0 &&
          this.rentActive >= activeTotalCost &&
          combinedRent * maxPaybackCalls >= activeTotalCost)
      ) {
        mode = 'active';
        this.activeSplitUnlocked = true;
        selected = [...inv.completedNodes, ...activeOlderNodes];
        protectedTailStartId = protectedNodes[0]?.id;
        this.rentDone = 0;
        this.rentActive = 0;
        if (canPiggyback(doneAndOlderTokens, suffixActive)) {
          piggybackFold = true;
          this.foldAuthorized = true;
          this.rentSummary = this.rentMixed = 0;
        }
      } else if (foldDue) {
        mode = 'fold';
        selected = inv.summaryNodes;
        this.foldAuthorized = true;
        this.rentSummary = this.rentMixed = 0;
      }
    }

    const removableTokens = selected.reduce((s, n) => s + n.tokens, 0);
    const shouldNotify = mode !== 'none' && selected.length > 0 && removableTokens > 0;
    const candidateIds = shouldNotify ? selected.map((n) => n.id) : [];

    const stateTailStartId = this.activeSplitUnlocked
      ? (this.emergencyTailStartId ?? protectedNodes[0]?.id)
      : (activeOlderNodes[0]?.id ?? protectedNodes[0]?.id);
    const effectiveTailStartId = shouldNotify && mode !== 'fold' ? protectedTailStartId : stateTailStartId;
    const authorizedWorkNodes = this.activeSplitUnlocked
      ? [
          ...inv.completedNodes,
          ...activeOlderNodes,
          ...(this.emergencyTailStartId
            ? protectedNodes.slice(
                0,
                Math.max(
                  0,
                  protectedNodes.findIndex((n) => n.id === this.emergencyTailStartId),
                ),
              )
            : []),
        ]
      : inv.completedNodes;
    if (mode === 'fold') this.foldOnlyLatch = true;
    else if (mode !== 'none') this.foldOnlyLatch = false;

    const authorizedWorkIds = this.foldOnlyLatch ? [] : authorizedWorkNodes.map((n) => n.id);
    const authorizedSummaryIds =
      this.foldAuthorized && inv.summaryCount >= 2 ? inv.summaryNodes.map((n) => n.id) : [];
    const authorizedIds =
      mode === 'fold' || this.foldOnlyLatch
        ? authorizedSummaryIds
        : [...authorizedSummaryIds, ...authorizedWorkIds];
    const allowedUpToId = shouldNotify
      ? candidateIds[candidateIds.length - 1]
      : authorizedIds[authorizedIds.length - 1];

    const decision: PolicyDecision & { pricingBoundary?: number } = {
      shouldNotify,
      ...(pricingBoundary !== undefined ? { pricingBoundary } : {}),
      mode: shouldNotify ? mode : 'none',
      urgent: shouldNotify && hardUrgent,
      piggybackFold: shouldNotify && piggybackFold,
      emergencyTailRelaxed,
      tauSteps: +tau.toFixed(2),
      brakingMargin,
      protectedCount: protectedNodes.length,
      protectedTokens,
      activeOlderTokens,
      inventory: inv,
      removableTokens: shouldNotify ? removableTokens : 0,
      candidateIds,
      authorizedIds,
      authorizedWorkIds,
      authorizedSummaryIds,
      foldOnlyAuthorized: mode === 'fold' || this.foldOnlyLatch,
      allowedUpToId,
      protectedTailStartId: effectiveTailStartId,
      notice: '',
    };
    decision.notice = renderDecisionNotice(decision);
    return decision;
  }
}

// ============================================================================
// LAYER 3: PURE OBEDIENT VIEW & MULTI-SPAN CONTIGUOUS GUARD
// ============================================================================

export function renderDecisionNotice(decision: PolicyDecision): string {
  if (!decision.shouldNotify) return '';
  const k = (decision.removableTokens / 1000).toFixed(1);
  if (decision.mode === 'fold') {
    return `[Penro Loop] ${decision.inventory.summaryCount} summaries (${k}K) eligible to fold.`;
  }
  const extra = decision.piggybackFold
    ? ` (+ piggyback fold ${decision.inventory.summaryCount} summaries)`
    : '';
  return `[Penro Loop] ${decision.mode}: ${decision.candidateIds.length} nodes (${k}K) eligible up to ${decision.allowedUpToId}${extra}.`;
}

function isContiguousSubsequence(allowed: readonly string[], requested: readonly string[]): boolean {
  if (requested.length === 0) return true;
  const indexOf = new Map(allowed.map((id, i) => [id, i]));
  const indices: number[] = [];
  for (const id of requested) {
    const idx = indexOf.get(id);
    if (idx === undefined) return false;
    indices.push(idx);
  }
  indices.sort((a, b) => a - b);
  for (let i = 1; i < indices.length; i++) {
    if (indices[i] !== indices[i - 1] + 1) return false;
  }
  return true;
}

/** Validates contiguous work slice, contiguous summary slice, or valid piggyback (summary slice + work slice). */
export function validateDeletionBoundary(decision: PolicyDecision, requestedIds: readonly string[]): boolean {
  if (requestedIds.length === 0 || decision.authorizedIds.length === 0) return false;
  const allowedSummary = decision.authorizedSummaryIds;
  const allowedWork =
    decision.mode === 'fold' || decision.foldOnlyAuthorized ? [] : decision.authorizedWorkIds;
  const sumSet = new Set(allowedSummary);
  const workSet = new Set(allowedWork);
  const reqSum: string[] = [];
  const reqWork: string[] = [];
  for (const id of requestedIds) {
    if (sumSet.has(id)) reqSum.push(id);
    else if (workSet.has(id)) reqWork.push(id);
    else return false;
  }
  return isContiguousSubsequence(allowedSummary, reqSum) && isContiguousSubsequence(allowedWork, reqWork);
}
