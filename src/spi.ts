import { fidelityContract, policySettings, type PolicyOptions, type PresetInput } from './presets.ts';
export { lightModel, resolvePreset, type Preset, type PresetInput, type RentCost } from './presets.ts';
import { resolve } from 'node:path';
import { borrowPolicyView, Runtime } from './runtime.ts';
import type { ContentBlock, Message, MessageContent, Node } from './messages.ts';
import type { HistoryPoint } from './history.ts';
import { bindArchive, replaceRanges, type Replacement } from './archive.ts';
import { stagedReplacements, type PendingAdoption } from './staging.ts';
import { snapshotChangeInputs } from './tool.ts';
import { refreshOrganization, currentRows } from './readable.ts';
import { searchCurrent } from './lookup.ts';
import { replacementReceipt } from './prompts.ts';
import { estimateNodeTokens, estimateTextTokens, estimators, type TokenEstimator } from './measure.ts';
import { UnifiedExpectedValueEngine } from './engine.ts';
import { learning } from './learning.ts';
import { defaultWriteMultiplier, TieredCost } from './tier-pricing.ts';
import { resolvePriceRates, resolvePricingCliff, type ModelCost, type PriceRates } from './policy-types.ts';
import { isReceiptContent } from './context-map.ts';
import { offload, type ToolOutput } from './offload.ts';
export type { ContentBlock, Message, MessageContent, Node, Replacement, ToolOutput, HistoryPoint, TokenEstimator };

export interface HostOptions extends PolicyOptions {
  fidelityContract?: boolean;
  /** Usable input after reserving the host's output budget. */
  usableWindow?: number;
  model?: string;
  cost?: ModelCost;
  priceRates?: PriceRates;
  pricingCliffTokens?: number;
  cacheWriteMultiplier?: number;
  tokenEstimator?: TokenEstimator;
  workspaceLink?: boolean;
}
export interface ContextOptions extends HostOptions {
  /** One persistent directory and one writer per session. */
  session: string;
  directory: string;
  workspace: string;
}
/** input includes cached tokens. cost is the provider's total USD for this request. */
export interface Usage {
  input: number;
  output: number;
  cached?: number;
  cost?: number;
}
export function sessionDirectory(agentDir: string, session: string, storageRoot?: string) {
  if (!session || /[\\/]/.test(session) || session === '.' || session === '..')
    throw Error('Invalid session ID');
  return resolve(agentDir, storageRoot ?? '.penro', session);
}

function modelSettings(options: HostOptions) {
  const window = options.usableWindow ?? 112000;
  if (!Number.isSafeInteger(window) || window <= 0) throw Error('Invalid usable window');
  const rates = resolvePriceRates(options.model, options.priceRates, options.cost);
  const pricingCliffTokens = options.pricingCliffTokens ?? resolvePricingCliff(options.model);
  const tierSchedule = options.cost instanceof TieredCost && !options.priceRates
    ? { cost: options.cost, threshold: options.pricingCliffTokens, writeMultiplier: options.cacheWriteMultiplier }
    : undefined;
  const cacheWriteMultiplier = options.cacheWriteMultiplier ?? defaultWriteMultiplier(options.cost);
  if (
    !Number.isFinite(cacheWriteMultiplier) ||
    cacheWriteMultiplier <= 0 ||
    (pricingCliffTokens !== undefined &&
      (!Number.isSafeInteger(pricingCliffTokens) || pricingCliffTokens <= 0))
  )
    throw Error('Invalid pricing configuration');
  return { window, unified: { priceRates: rates, pricingCliffTokens, tierSchedule, cacheWriteMultiplier } };
}

export class PenroLoop {
  private readonly runtime: Runtime;
  private readonly options: ContextOptions;
  private readonly engine: UnifiedExpectedValueEngine;
  readonly archive: string;
  private billed = 0;
  private requests = 0;
  private peakInput = 0;
  private cachedInputTotal = 0;
  private cachedHitTotal = 0;
  private lastCached: number | undefined;
  private compactionSavedTokens = 0;
  constructor(options: ContextOptions) {
    this.options = { ...options, preset: policySettings(options).preset };
    const settings = modelSettings(options);
    this.runtime = new Runtime(options.session, options.directory, options.workspace);
    this.archive = bindArchive(this.runtime.storage.directory, options.workspace, options.workspaceLink);
    this.engine = new UnifiedExpectedValueEngine({
      model: options.model,
      preset: this.options.preset,
      lambda: options.lambda,
      conservatism: options.conservatism,
      activeWorkHysteresis: options.activeWorkHysteresis,
      rentCost: options.rentCost,
      archiveRoot: this.runtime.storage.directory,
      ...settings,
    });
    this.engine.setActiveNodesProvider(() => borrowPolicyView(this.runtime));
    learning.set(this, this.engine);
    stagedReplacements.set(this, {
      prepare: (changes, callId) => this.planReplacement(changes, callId, true),
      canAdopt: commit => this.runtime.storage.canAdopt(commit),
      adopt: ({ commit, event }) => this.measured(() => {
        this.runtime.adopt(commit);
        this.recordReplacement(event);
      }),
    });
  }
  get preset() { return this.engine.preset; }
  setPreset(preset: PresetInput) {
    this.engine.setPreset(preset);
    this.options.preset = this.preset;
  }
  get fidelityContract() {
    return this.preset !== 'paper-v1' && this.options.fidelityContract ? fidelityContract : undefined;
  }
  /** Refresh host pricing and capacity without resetting the session's observations. */
  updateModel(change: Pick<HostOptions, 'model' | 'cost' | 'usableWindow'>) {
    // Discard provider tiers on a direct switch. If the preset was just changed
    // before Pi could refresh, preserve the same scalar card as an untiered host.
    const cost = this.options.cost;
    if (cost instanceof TieredCost && 'model' in change && change.model !== this.options.model && !('cost' in change)) {
      const { input, cacheRead, cacheWrite, output } = cost;
      change = { ...change, cost: cost.enabled(this.preset) ? undefined : { input, cacheRead, cacheWrite, output } };
    }
    const next = { ...this.options, ...change };
    const settings = modelSettings(next);
    this.engine.updateModel(next.model, settings);
    Object.assign(this.options, change);
  }
  private measured<T>(fn: () => T) {
    return estimators.run(this.options.tokenEstimator, fn);
  }
  private assertStableMessageIds(messages: Message[]) {
    if (new Set(messages.map((m) => m.id)).size !== messages.length || messages.some((m) => !m.id))
      throw Error('Expected unique stable message IDs');
  }
  /** Supply the entire ordered host projection with stable IDs, excluding transient notices. */
  sync(messages: Message[]) {
    this.assertStableMessageIds(messages);
    const nodes = this.runtime.sync(messages);
    this.measured(() => refreshOrganization(this.runtime));
    return nodes;
  }
  /**
   * Read-only projection of `messages` against the current active version without writing archive
   * state, updating receipts/policy counters, or allocating persistent IDs.
   *
   * Returned IDs for newly seen messages are render-only and must not be passed to `replace()`;
   * call `sync()` before editing. Read-only does not redact existing summaries covering extra sources.
   */
  preview(messages: Message[]) {
    this.assertStableMessageIds(messages);
    return this.runtime.preview(messages);
  }
  /** Literal lookup over complete visible groups. */
  find(queries: string[]) {
    return this.measured(() => searchCurrent(currentRows(this.runtime), queries, this.preset));
  }
  /** Submit all disjoint edits together. A hosted call must be the sole pending final call. */
  replace(changes: Replacement[], callId?: string) {
    const { messages, commit, changes: edits, receipt } = this.planReplacement(changes, callId, false);
    return { messages, commit, changes: edits, receipt };
  }
  private planReplacement(changes: Replacement[], callId: string | undefined, defer: boolean) {
    const snapshot = snapshotChangeInputs(changes) as Replacement[];
    return this.measured(() => {
      const before = this.view();
      const newSummaryTokens: number[] = [];
      const sizes = new Map<string, number>();
      const result = replaceRanges(this.runtime, this.archive, snapshot, callId, (chosen, text) => {
        for (const node of chosen) sizes.set(node.id, Math.max(1, estimateNodeTokens(node)));
        if (text !== null) newSummaryTokens.push(estimateTextTokens(text.trim()));
      }, this.preset, defer);
      const correction = this.preset === 'experimental' && Object.hasOwn(snapshot[0], 'correction') && snapshot[0].correction === true;
      const receipt = callId
        ? (defer ? this.runtime.storage.readVersion(result.commit).receipts! : this.receipts)[callId]
        : correction ? 'Appended correction to ' + snapshot[0].start_id : replacementReceipt(result.changes);
      if (correction) {
        if (!defer) this.recordReplacement();
        return { ...result, receipt };
      }
      const after = new Set(result.messages.map((n) => n.id));
      const removed = before.filter((n) => n.complete && !after.has(n.id));
      const removedSummaryCount = removed.filter((n) => n.text !== undefined).length;
      const latest = before.findLastIndex((n) =>
        n.messages?.some((m) => m.role === 'user' && !isReceiptContent(m.content)),
      );
      const active = before
        .slice(latest + 1)
        .some((n) => removed.includes(n) && n.messages?.some((m) => !isReceiptContent(m.content)));

      const removedTokens = removed.reduce((sum, n) => sum + sizes.get(n.id)!, 0);
      const event: PendingAdoption['event'] = {
        kind: !newSummaryTokens.length ? 'delete' : removedSummaryCount ? 'fold' : 'append',
        pool: removedSummaryCount === removed.length ? 'fold' : active ? 'active' : 'done',
        newSummaryTokens,
        removedSummaryCount,
        removedSummaryTokens: removed.reduce((sum, n) => sum + (n.text === undefined ? 0 : sizes.get(n.id)!), 0),
        removedNodeCount: removed.length,
        removedTokens,
      };
      if (!defer) this.recordReplacement(event);
      return { ...result, receipt, event };
    });
  }
  private recordReplacement(event?: PendingAdoption['event']) {
    if (event) {
      const summaryTokens = event.newSummaryTokens.reduce((sum, n) => sum + n, 0);
      this.compactionSavedTokens += Math.max(0, event.removedTokens! - summaryTokens);
      this.engine.compacted(event);
    }
    try {
      refreshOrganization(this.runtime);
    } catch {
      // Derived history refreshes on the next sync/find; never fail an already committed edit.
    }
  }
  /** Report exactly once per completed inference, before executing any requested tools. */
  recordUsage(usage: Usage) {
    const { input, output, cached = 0, cost = 0 } = usage;
    if (
      ![input, output, cached].every((n) => Number.isSafeInteger(n) && n >= 0) ||
      cached > input ||
      !Number.isFinite(cost) ||
      cost < 0
    )
      throw Error('Invalid provider usage');
    this.billed += cost;
    this.peakInput = Math.max(this.peakInput, input);
    // Only requests with a reported `cached` field enter the cache-hit denominator.
    // Hosts whose providers omit cache-read fields on misses (e.g. DSH) should normalize
    // missing cache reads to 0 before calling recordUsage() to match host cumulative cache rates.
    if (usage.cached !== undefined) {
      this.cachedInputTotal += input;
      this.cachedHitTotal += cached;
      this.lastCached = cached;
    } else {
      this.lastCached = undefined;
    }
    this.engine.input(input, ++this.requests, cached, output);
  }
  /** Append only to the outgoing request. Set newTurn on the first request after user input. */
  buildTransientNotice(newTurn = false) {
    return this.measured(() => {
      if (newTurn) this.engine.userTurn();
      return this.engine.buildTransientNotice();
    });
  }
  /** Replace text only when a preview is returned. Preserve non-text blocks. */
  maybeOffloadToolOutput(event: ToolOutput) {
    return this.measured(() =>
      offload(this.engine, this.runtime.storage.directory, this.archive, this.options.workspace, event),
    );
  }
  /** Track a host summary only after the host has persisted it. */
  nativeCompacted(saved?: { key: string; summary: string; prefixIds: string[] }) {
    if (saved) this.runtime.adoptNativeCompaction(saved);
    this.engine.compacted({
      kind: 'native',
      newSummaryTokens: [],
      removedNodeCount: 0,
      removedSummaryCount: 0,
    });
  }
  replacementFor(hostKey: string) {
    return this.runtime.replacementFor(hostKey);
  }
  status() {
    const online = this.engine.onlineStats();
    const savedTokens = this.compactionSavedTokens + online.bash_ingress_saved_tokens;
    return {
      ...online,
      input: this.engine.latest,
      peakInput: this.requests > 0 ? this.peakInput : undefined,
      compactionSavedTokens: this.compactionSavedTokens,
      savedTokens,
      logicalInput: this.engine.latest !== undefined ? this.engine.latest + savedTokens : undefined,
      cacheHitRate: this.cachedInputTotal > 0 ? this.cachedHitTotal / this.cachedInputTotal : undefined,
      lastCached: this.lastCached,
      requests: this.requests,
      reportedCost: this.billed,
    };
  }
  get receipts() {
    return this.runtime.receipts as Record<string, string>;
  }
  view() {
    return this.runtime.view();
  }
  sources(id: string) {
    return this.runtime.sources(id);
  }
  /** Explicit recovery counts as a miss. Ordinary inspection stays side-effect free. */
  recover(id: string) {
    const originals = this.sources(id);
    this.engine.recordArchiveMiss();
    return originals;
  }
  historicalNode(id: string) {
    return this.runtime.historicalNode(id);
  }
  history() {
    return this.runtime.history();
  }
  at(point: HistoryPoint) {
    return this.runtime.at(point);
  }
  fork(options: Pick<ContextOptions, 'session' | 'directory' | 'workspace'> & { point: HistoryPoint }) {
    this.runtime.fork(options);
    const child = new PenroLoop({ ...this.options, ...options, workspaceLink: false });
    refreshOrganization(child.runtime);
    return child;
  }
}
/** Reassemble neighboring raw units in host order, emitting each shared envelope once. */
export function renderMessages<T>(
  nodes: Node[],
  originals: Map<string, T>,
  summary: (node: Node) => T,
  slice: (original: T, selected: Message[], first: boolean) => T = (original) => original,
): T[] {
  const output: T[] = [];
  const emitted = new Set<string>();
  const order = new Map<string, number>();
  let position = 0;
  for (const id of originals.keys()) order.set(id, position++);
  let selected = new Map<string, Message[]>();
  function flush() {
    if (!selected.size) return;
    const entries: [number, string, Message[]][] = [];
    let prevPos = -1;
    let sorted = true;
    for (const [id, parts] of selected) {
      const pos = order.get(id);
      if (pos === undefined) continue;
      if (pos < prevPos) sorted = false;
      prevPos = pos;
      entries.push([pos, id, parts]);
    }
    if (!sorted) entries.sort((a, b) => a[0] - b[0]);
    for (const [, id, parts] of entries) {
      output.push(slice(originals.get(id)!, parts, !emitted.has(id)));
      emitted.add(id);
    }
    selected = new Map();
  }
  for (const node of nodes) {
    if (!node.messages) {
      flush();
      output.push(summary(node));
    } else
      for (const message of node.messages) {
        const parts = selected.get(message.id) ?? [];
        parts.push(message);
        selected.set(message.id, parts);
      }
  }
  flush();
  return output;
}
