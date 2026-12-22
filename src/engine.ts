import { failedCalls, readTargets } from './read-targets.ts';
import { policySettings, type PresetInput } from './presets.ts';
import type { Node } from './messages.ts';
import type { EngineOptions, CompactionCommitEvent, SafetyValveState } from './policy-types.ts';
import { resolveDefaultActiveWorkHysteresis, resolveDefaultLambda, resolvePriceRates } from './policy-types.ts';
import { tierPricing, type TierSchedule } from './tier-pricing.ts';
import { estimateNodeTokens } from './measure.ts';
import { isReceiptContent } from './context-map.ts';
import { buildNaturalContextMap, renderContextNotice } from './context-map.ts';
import {
  PolicyController,
  computeBashIngressThreshold,
  shouldOffloadMeasuredIngress,
  type PolicyDecision,
  type PolicyNode,
} from './context-policy.ts';
import { POLICY_PRIORS } from './policy-estimators.ts';

const MAX_TRACKED_OFFLOADS = 256;
const FILE_REF_RE = /[A-Za-z0-9_./-]+\.(?:js|jsx|ts|tsx|py|c|h|json|md|csv|txt)/g;
const TOOL_OUT_RE = /(?:^|[\s"'=:\\/])(tool-out\/[^/\s"'\\\]}),;|&<>`]+)/g;
function normalizeToolOutKey(raw: string): string | null {
  return (
    raw
      .replaceAll('\\', '/')
      .matchAll(TOOL_OUT_RE)
      .next()
      .value?.[1].replace(/[.:]+$/, '') ?? null
  );
}
function toPolicyNodes(nodes: readonly Node[]): PolicyNode[] {
  const out: PolicyNode[] = [];
  for (const node of nodes) {
    if (!/^[rx]/.test(node.id)) continue;
    const tokens = Math.max(1, estimateNodeTokens(node));
    if (node.id.startsWith('x')) {
      out.push({ id: node.id, kind: 'summary', tokens, complete: node.complete });
      continue;
    }
    const msgs = node.messages ?? [];
    if (msgs.length && msgs.every((m) => isReceiptContent(m.content))) {
      out.push({ id: node.id, kind: 'receipt', tokens, complete: node.complete });
      continue;
    }
    const isUser = msgs.some((m) => m.role === 'user' && !isReceiptContent(m.content));
    out.push({ id: node.id, kind: isUser ? 'user' : 'work', tokens, complete: node.complete });
  }
  return out;
}

// Internal adapter access only; keep the public host contract unchanged.
export const learning = new WeakMap<object, Pick<UnifiedExpectedValueEngine, 'snapshot' | 'restore'>>();

export class UnifiedExpectedValueEngine {
  private readonly options: EngineOptions & { unified: { tierSchedule?: TierSchedule } };
  private settings: ReturnType<typeof policySettings>;
  private nodesProvider?: () => readonly Node[];
  private policy?: PolicyController;
  private policyModel?: string;
  private seenNodeIds = new Set<string>();
  private fileLastSeenStep = new Map<string, number>();
  private reuseStepCounter = 0;
  private workingStepCounter = 0;
  private pendingOffloads = new Map<string, { createdStep: number; registeredAt?: number }>();
  private resolvedOffloads = new Set<string>();
  private archiveMissCount = 0;
  private offloadRereadCount = 0;
  private activeSafetyValve: SafetyValveState = this.defaultSafetyValve();
  private lastVisibleTokens = 0;
  private lastPools = new Map<string, NonNullable<CompactionCommitEvent['pool']>>();
  private lastDecisionRemovableTokens = 0;
  private bashIngressOffloadCount = 0;
  private bashIngressSavedTokens = 0;
  private lastOutputTokens?: number;
  private compactionCount = 0;
  private localCompactionCount = 0;
  private nativeCompactionCount = 0;
  private appendCount = 0;
  private foldCount = 0;
  private deleteCount = 0;
  baseline?: number;
  latest?: number;
  request?: number;
  model?: string;
  band = 0;
  constructor(options: EngineOptions) {
    this.options = { ...options };
    this.model = options.model;
    this.settings = policySettings(
      options,
      resolveDefaultLambda(this.model),
      resolveDefaultActiveWorkHysteresis(this.model),
    );
    this.activeSafetyValve = this.defaultSafetyValve();
  }
  get preset() { return this.settings.preset; }

  setPreset(preset: PresetInput) {
    const next = policySettings(
      { ...this.options, preset },
      resolveDefaultLambda(this.model),
      resolveDefaultActiveWorkHysteresis(this.model),
    );
    if (next.preset === this.preset) return;
    this.settings = next;
    this.policy = undefined;
    this.lastPools.clear();
    this.lastVisibleTokens = this.lastDecisionRemovableTokens = 0;
    this.pendingOffloads.clear();
    this.resolvedOffloads.clear();
    this.fileLastSeenStep.clear();
    this.seenNodeIds.clear();
    this.workingStepCounter = this.reuseStepCounter = 0;
    this.lastOutputTokens = undefined;
    this.markExistingNodes();
  }
  snapshot() {
    return { preset: this.preset, estimates: this.ensurePolicy().snapshot() };
  }
  restore(value: unknown) {
    const saved = value as ReturnType<UnifiedExpectedValueEngine['snapshot']>;
    if (saved?.preset === this.preset && this.ensurePolicy().restore(saved.estimates)) this.markExistingNodes();
  }
  private markExistingNodes() {
    // Completed calls predate the switch or warm start. Do not learn them a second time.
    for (const node of this.nodesProvider?.() ?? [])
      if (node.complete && node.id.startsWith('r')) this.seenNodeIds.add(node.id);
  }
  private pricing() {
    const u = this.options.unified;
    const tier = u.tierSchedule && tierPricing(u.tierSchedule, this.preset, this.latest ?? 0);
    return tier ?? {
      cliff: u.pricingCliffTokens,
      accountingRates: undefined,
      rates: resolvePriceRates(this.model, u.priceRates),
      cacheWriteMultiplier: u.cacheWriteMultiplier ?? 1,
    };
  }
  private policyConfig() {
    return { ...this.settings, model: this.model, usableWindow: this.options.window, ...this.pricing() };
  }
  updateModel(model: string | undefined, settings: Pick<EngineOptions, 'window' | 'unified'>) {
    this.model = model;
    this.options.window = settings.window;
    this.options.unified = settings.unified;
    this.settings = policySettings(
      { ...this.options, preset: this.preset },
      resolveDefaultLambda(model),
      resolveDefaultActiveWorkHysteresis(model),
    );
    this.policy?.updateConfig(this.policyConfig());
    this.policyModel = model;
  }
  private ensurePolicy(): PolicyController {
    if (!this.policy) this.policy = new PolicyController(this.policyConfig());
    else if (this.model !== this.policyModel) this.policy.updateConfig(this.policyConfig());
    this.policyModel = this.model;
    return this.policy;
  }
  private resolveExpiredOffloads(policy: PolicyController, forceAll = false) {
    if (this.preset === 'experimental' || !this.pendingOffloads.size) return;
    const horizon = Math.round(policy.getReuseTau());
    for (const [relPath, { createdStep }] of [...this.pendingOffloads.entries()]) {
      if (forceAll || this.workingStepCounter - createdStep >= horizon) {
        this.pendingOffloads.delete(relPath);
        if (!this.resolvedOffloads.has(relPath)) {
          this.resolvedOffloads.add(relPath);
          policy.onOffloadOutcome(false);
        }
      }
    }
  }
  private observeNodeReuses(nodes: readonly Node[], policy: PolicyController) {
    const ARCHIVE_REF_RE = /(?:^|[\s"'=:\\/])\.penro\/(?:[^/\s"']+\/)?(?:history\.txt|catalog\/)/;
    for (const node of nodes) {
      if (!node.complete || !node.id.startsWith('r') || this.seenNodeIds.has(node.id)) continue;
      this.seenNodeIds.add(node.id);
      this.reuseStepCounter++;
      let isArchiveMiss = false;
      const filePaths = new Set<string>();
      const readToolOuts = new Set<string>();
      const collectToolOuts = (text: string) => {
        for (const match of text.matchAll(TOOL_OUT_RE)) {
          const key = normalizeToolOutKey(match[0]);
          if (key) readToolOuts.add(key);
        }
      };
      const failed = this.preset !== 'paper-v1' ? failedCalls(node.messages ?? []) : undefined;
      for (const msg of node.messages ?? []) {
        for (const [id, rawCall] of Object.entries(msg.callContents ?? {})) {
          if (failed?.has(id)) continue;
          const sep = rawCall.indexOf(' ');
          const tool = sep >= 0 ? rawCall.slice(0, sep) : rawCall;
          const argStr = sep >= 0 ? rawCall.slice(sep + 1) : '';
          const root = this.options.archiveRoot;
          const posixArg = argStr.replace(/\\+/g, '/');
          const posixRoot = root?.replace(/\\+/g, '/');
          const normalized = posixRoot ? posixArg.replaceAll(posixRoot + '/', '.penro/') : posixArg;
          if (this.preset !== 'paper-v1') {
            for (const target of readTargets(tool, argStr, root)) {
              if (!target.startsWith('tool-out/')) isArchiveMiss = true;
              else readToolOuts.add(target);
            }
          } else if (tool === 'penro_context') {
            try {
              const parsed = JSON.parse(argStr);
              const op =
                parsed?.action ?? parsed?.op ?? parsed?.command ?? (parsed?.changes ? 'replace' : '');
              if (op === 'read') isArchiveMiss = true;
            } catch {
              if (/"(?:action|op|command)"\s*:\s*"read"/.test(argStr)) isArchiveMiss = true;
            }
          } else {
            if (ARCHIVE_REF_RE.test(normalized)) isArchiveMiss = true;
            collectToolOuts(normalized);
          }
          if (tool === 'penro_context') continue;
          for (const path of normalized.match(FILE_REF_RE) ?? []) {
            if (this.preset !== 'paper-v1' && /(?:^|\/)tool-out\//.test(path)) continue;
            if (!/(?:^|\/)\.penro\//.test(path)) filePaths.add(path);
          }
        }
      }
      if (isArchiveMiss) {
        this.recordArchiveMiss(policy);
      }
      for (const rel of readToolOuts) this.recordReread(rel, policy);
      for (const path of filePaths) {
        const prev = this.fileLastSeenStep.get(path);
        if (prev !== undefined) {
          const distance = this.reuseStepCounter - prev;
          policy.onReuseObserved(distance, false);
        }
        this.fileLastSeenStep.set(path, this.reuseStepCounter);
      }
    }
  }
  private recordReread(rel: string, policy: PolicyController) {
    const pending = this.pendingOffloads.get(rel);
    if (!pending) return false;
    this.resolvedOffloads.add(rel);
    this.pendingOffloads.delete(rel);
    this.offloadRereadCount++;
    if (this.preset === 'experimental') {
      if (this.resolvedOffloads.size > MAX_TRACKED_OFFLOADS)
        this.resolvedOffloads.delete(this.resolvedOffloads.values().next().value!);
      policy.registerReread(pending.registeredAt);
    } else policy.onOffloadOutcome(true);
    return true;
  }
  recordArchiveMiss(policy = this.ensurePolicy()) {
    if (policy.onReuseObserved(policy.getReuseTau(), true) !== false) this.archiveMissCount++;
  }
  setActiveNodesProvider(fn: () => readonly Node[]) {
    this.nodesProvider = fn;
  }
  private defaultSafetyValve(): SafetyValveState {
    return { active: true, advisoryOnly: true, allowFold: true };
  }
  userTurn() {
    this.fileLastSeenStep.clear();
    const policy = this.ensurePolicy();
    this.resolveExpiredOffloads(policy, true);
    policy.onUserTurn();
    this.activeSafetyValve = this.defaultSafetyValve();
  }
  getSafetyValve() {
    return { ...this.activeSafetyValve };
  }
  input(n: number, request?: number, _cachedTokens?: number | null, outputTokens?: number | null) {
    this.lastOutputTokens =
      typeof outputTokens === 'number' && Number.isFinite(outputTokens) && outputTokens > 0
        ? Math.round(outputTokens)
        : undefined;
    if (!Number.isFinite(n) || n < 0) return;
    this.baseline ??= n;
    this.latest = n;
    if (this.options.unified.tierSchedule) this.policy?.updateConfig(this.policyConfig());
    if (request !== undefined) this.request = request;
  }
  compacted(event?: number | CompactionCommitEvent) {
    this.compactionCount++;
    if (typeof event === 'object' && event.kind === 'native') {
      this.nativeCompactionCount++;
      this.ensurePolicy().onCompacted({
        kind: 'append',
        removedTokens: 0,
        summaryTokens: 0,
        removedSummaryCount: 0,
      });
    } else {
      this.localCompactionCount++;
      this.observeLocalCommit(
        typeof event === 'object' && event.kind !== 'native' ? event.kind : 'append',
        event,
      );
    }
    this.lastOutputTokens = undefined;
    this.lastDecisionRemovableTokens = 0;
    this.lastVisibleTokens = 0;
    this.baseline = undefined;
    this.band = 0;
    this.activeSafetyValve = this.defaultSafetyValve();
  }
  private observeLocalCommit(
    kind: Exclude<CompactionCommitEvent['kind'], 'native'>,
    event?: number | CompactionCommitEvent,
  ) {
    const commit = typeof event === 'object' ? event : undefined;
    const observedOut =
      commit?.compactionOutputTokens && commit.compactionOutputTokens > 0
        ? commit.compactionOutputTokens
        : this.lastOutputTokens;
    if (commit?.kind === 'append') this.appendCount++;
    if (commit?.kind === 'fold') this.foldCount++;
    if (commit?.kind === 'delete') this.deleteCount++;
    const sumTok =
      commit?.newSummaryTokens.reduce((total, size) => total + size, 0) ??
      (typeof event === 'number' ? event : 0);
    const afterVisible =
      this.nodesProvider && this.lastVisibleTokens > 0 && commit?.removedTokens === undefined
        ? toPolicyNodes(this.nodesProvider()).reduce((total, node) => total + node.tokens, 0)
        : undefined;
    const delta =
      afterVisible !== undefined ? Math.max(0, this.lastVisibleTokens - afterVisible + sumTok) : 0;
    const removedTokens = commit?.removedTokens ?? (delta || this.lastDecisionRemovableTokens);
    let pool = commit?.pool;
    if (!pool && commit && this.nodesProvider) {
      const remaining = new Set(this.nodesProvider().map((node) => node.id));
      const removed = [...this.lastPools]
        .filter(([id]) => !remaining.has(id))
        .map(([, priorPool]) => priorPool);
      if (removed.length && removed.length === commit.removedNodeCount)
        pool = removed.includes('active') ? 'active' : removed.includes('done') ? 'done' : 'fold';
    }
    this.lastPools.clear();
    pool ??= kind === 'fold' ? 'fold' : 'active';
    this.ensurePolicy().onCompacted({
      kind,
      pool,
      removedTokens,
      removedSummaryTokens: commit?.removedSummaryTokens ??
        (commit && commit.removedNodeCount > 0 ? removedTokens * commit.removedSummaryCount / commit.removedNodeCount : undefined),
      summaryTokens: sumTok,
      removedSummaryCount: commit?.removedSummaryCount ?? 0,
      compactionOutputTokens: observedOut,
    });
  }

  getBashIngressThresholdTokens(qPrior?: number) {
    const policy = this.ensurePolicy();
    const { rates, accountingRates, cacheWriteMultiplier } = this.pricing();
    const carry = policy.getCarrySteps();
    return computeBashIngressThreshold(
      accountingRates ?? rates,
      cacheWriteMultiplier,
      this.latest ?? 0,
      carry,
      POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS,
      qPrior ?? policy.getOffloadPrior(),
    );
  }
  shouldOffloadBashIngress(totalTokens: number, actualPreviewTokens: number, contentPreviewTokens?: number) {
    const policy = this.ensurePolicy();
    const { rates, accountingRates, cacheWriteMultiplier } = this.pricing();
    return shouldOffloadMeasuredIngress(
      accountingRates ?? rates,
      cacheWriteMultiplier,
      this.latest ?? 0,
      policy.getCarrySteps(),
      totalTokens,
      actualPreviewTokens,
      policy.getOffloadPrior(),
      POLICY_PRIORS.DEFAULT_READ_HARD_CAP,
      contentPreviewTokens,
    );
  }
  recordBashIngressOffload(savedTokens: number, relPath?: string) {
    this.bashIngressOffloadCount++;
    this.bashIngressSavedTokens += Math.max(0, Math.round(savedTokens));
    const key = normalizeToolOutKey(relPath ?? '');
    if (key && !this.resolvedOffloads.has(key)) {
      if (this.preset === 'experimental') {
        if (this.pendingOffloads.has(key)) return;
        // Eviction leaves the already recorded trial unchanged.
        if (this.pendingOffloads.size >= MAX_TRACKED_OFFLOADS)
          this.pendingOffloads.delete(this.pendingOffloads.keys().next().value!);
      }
      this.pendingOffloads.set(key, {
        createdStep: this.workingStepCounter,
        registeredAt: this.preset === 'experimental' ? this.ensurePolicy().registerOffload() : undefined,
      });
    }
  }
  onlineStats() {
    const policy = this.ensurePolicy();
    return {
      policy_core: this.preset,
      ...(this.preset === 'experimental' ? { carry_steps: policy.getCarrySteps() } : {}),
      ...(this.preset !== 'paper-v1' ? { lambda: this.settings.lambda } : {}),
      policy_tau: Number(policy.getReuseTau().toFixed(2)),
      offload_q: Number(policy.getOffloadPrior().toFixed(4)),
      active_rent: policy.getActiveRent(),
      ewma_compact_out: policy.getCompactOut(),
      ewma_summary_ratio: policy.getSummaryRatio(),
      compaction_count: this.compactionCount,
      local_compaction_count: this.localCompactionCount,
      native_compaction_count: this.nativeCompactionCount,
      append_count: this.appendCount,
      fold_count: this.foldCount,
      delete_count: this.deleteCount,
      archive_miss_count: this.archiveMissCount,
      offload_reread_count: this.offloadRereadCount,
      bash_ingress_offload_count: this.bashIngressOffloadCount,
      bash_ingress_saved_tokens: this.bashIngressSavedTokens,
    };
  }
  buildTransientNotice() {
    this.lastOutputTokens = undefined;
    this.workingStepCounter++;
    const policy = this.ensurePolicy(),
      nodes = this.nodesProvider?.();
    if (nodes) this.observeNodeReuses(nodes, policy);
    this.resolveExpiredOffloads(policy);
    const singleStageSplitMin = Math.max(12000, Math.round(0.2 * this.options.window));
    const minTailTokens = Math.max(4000, Math.round(0.08 * this.options.window));
    const mapTokenBudget = Math.min(900, Math.max(400, Math.round(0.008 * this.options.window)));
    if (!nodes || this.baseline === undefined || this.latest === undefined) return;
    const policyNodes = toPolicyNodes(nodes);
    this.lastVisibleTokens = policyNodes.reduce((s, n) => s + n.tokens, 0);
    const decision: PolicyDecision & { pricingBoundary?: number } = policy.decide(policyNodes, this.latest);
    this.lastPools.clear();
    for (const node of decision.inventory.activeWorkNodes) this.lastPools.set(node.id, 'active');
    for (const node of decision.inventory.completedNodes) this.lastPools.set(node.id, 'done');
    for (const node of decision.inventory.summaryNodes) this.lastPools.set(node.id, 'fold');
    if (decision.removableTokens > 0) this.lastDecisionRemovableTokens = decision.removableTokens;
    const foldOnly = decision.foldOnlyAuthorized;
    if (!decision.shouldNotify) return;
    const map = buildNaturalContextMap(
      nodes,
      singleStageSplitMin,
      minTailTokens,
      policy.getCompactOut(),
      mapTokenBudget,
      decision.protectedTailStartId,
      true,
    );
    const cliff = decision.pricingBoundary ?? this.options.unified.pricingCliffTokens;
    const headroom =
      cliff !== undefined && decision.mode === 'cliff'
        ? cliff - this.latest
        : this.options.window - this.latest;
    const noticeDecision = {
      urgent: decision.urgent || decision.mode === 'cliff',
      headroom,
      foldOnly,
      foldDue: foldOnly || decision.piggybackFold,
      targetNetK: Math.max(1, Math.round(decision.removableTokens / 1000)),
      pricingLimited: decision.mode === 'cliff',
    };
    const text = renderContextNotice(noticeDecision, map, this.options.unified);
    return text;
  }
}
