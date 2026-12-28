import { fidelityContract, policySettings, type PolicyOptions, type PresetInput } from './presets.ts';
export { lightModel, resolvePreset, type Preset, type PresetInput, type RentCost } from './presets.ts';
import { resolve } from 'node:path';
import { Runtime } from './runtime.ts';
import { hostInternals, runtimeInternals, type HostInternals, type PendingPolicyCommit, type StageReplaceOptions } from './host-internals.ts';
import type { ContentBlock, Message, MessageContent, Node } from './messages.ts';
import type { HistoryPoint } from './history.ts';
import { bindArchive, replaceRanges, type Replacement } from './archive.ts';
import { snapshotChangeInputs } from './tool.ts';
import { refreshOrganization, currentRows } from './readable.ts';
import { searchCurrent } from './lookup.ts';
import { replacementReceipt } from './prompts.ts';
import { estimateNodeTokens, estimateTextTokens, estimators, type TokenEstimator } from './measure.ts';
import { UnifiedExpectedValueEngine } from './engine.ts';
import { resolvePriceRates, resolvePricingCliff, type CompactionCommitEvent, type ModelCost, type PriceRates } from './policy-types.ts';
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
  const cacheWriteMultiplier =
    options.cacheWriteMultiplier ??
    (options.cost?.cacheWrite && options.cost.input > 0 ? options.cost.cacheWrite / options.cost.input : 1);
  if (
    !Number.isFinite(cacheWriteMultiplier) ||
    cacheWriteMultiplier <= 0 ||
    (pricingCliffTokens !== undefined &&
      (!Number.isSafeInteger(pricingCliffTokens) || pricingCliffTokens <= 0))
  )
    throw Error('Invalid pricing configuration');
  return { window, unified: { priceRates: rates, pricingCliffTokens, cacheWriteMultiplier } };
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
    hostInternals.set(this, {
      sync: (messages, downgradeIds) => this.syncMessages(messages, downgradeIds),
      prepareReplace: (changes, callId, options) => this.replaceWithPolicy(changes, callId, false, options),
      adoptPrepared: (commit) => this.measured(() => {
        refreshOrganization(this.runtime);
        this.runtime.adopt(commit);
      }),
      confirmReplace: (commit) => this.confirmReplace(commit, true),
      discardPending: (callId, commit) => this.runtime.discardPending(callId, commit),
      alignPublished: (callId, commit, published) => this.runtime.alignPublished(callId, commit, published),
      pendingEditSources: (callId, commit) => this.runtime.pendingEditSources(callId, commit),
      isActiveReplacement: (id) => this.runtime.isActiveReplacement(id),
      knownFallbackMessages: () => this.runtime.knownFallbackMessages(),
    });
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
    this.engine.setActiveNodesProvider(() => this.view());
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
    const next = { ...this.options, ...change };
    const settings = modelSettings(next);
    this.engine.updateModel(next.model, settings);
    Object.assign(this.options, change);
  }
  private measured<T>(fn: () => T) {
    return estimators.run(this.options.tokenEstimator, fn);
  }
  /** Supply the entire ordered host projection with stable IDs, excluding transient notices. */
  sync(messages: Message[]) {
    return this.syncMessages(messages);
  }
  private syncMessages(messages: Message[], downgradeIds?: ReadonlySet<string>) {
    if (new Set(messages.map((m) => m.id)).size !== messages.length || messages.some((m) => !m.id))
      throw Error('Expected unique stable message IDs');
    const nodes = downgradeIds?.size
      ? runtimeInternals.get(this.runtime)!.sync(messages, downgradeIds)
      : this.runtime.sync(messages);
    this.measured(() => refreshOrganization(this.runtime));
    return nodes;
  }
  /** Literal lookup over complete visible groups. */
  find(queries: string[]) {
    return this.measured(() => searchCurrent(currentRows(this.runtime), queries, this.preset));
  }
  /** Submit all disjoint edits together. A hosted call must be the sole pending final call. */
  replace(changes: Replacement[], callId?: string) {
    const staged = this.replaceWithPolicy(changes, callId, true);
    this.confirmReplace(staged.policyCommit);
    return staged.result;
  }
  private confirmReplace(commit?: PendingPolicyCommit, deferred = false) {
    if (!commit) return;
    if (deferred && commit.preset !== undefined && commit.preset !== this.preset) return;
    this.compactionSavedTokens += commit.savedTokens;
    if (deferred) {
      this.engine.compacted(commit.event, {
        stagedObservation: true,
        observedOutput: commit.observedOutput ?? null,
        preserveLastOutput: true,
      });
    } else {
      this.engine.compacted(commit.event);
    }
  }
  private replaceWithPolicy(
    changes: Replacement[], callId: string | undefined, adopt: boolean, options?: StageReplaceOptions,
  ): ReturnType<HostInternals['prepareReplace']> {
    const snapshot = snapshotChangeInputs(changes) as Replacement[];
    return this.measured(() => {
      const compactionOutputTokens = this.engine.observedOutputTokens();
      const before = this.view();
      const newSummaryTokens: number[] = [];
      const sizes = new Map<string, number>();
      const { cleanupCatalog, ...result } = replaceRanges(this.runtime, this.archive, snapshot, callId, (chosen, text) => {
        for (const node of chosen) sizes.set(node.id, Math.max(1, estimateNodeTokens(node)));
        if (text !== null) newSummaryTokens.push(estimateTextTokens(text.trim()));
      }, this.preset, adopt);
      const cleanup = cleanupCatalog ?? (() => {});
      if (adopt) refreshOrganization(this.runtime);
      const receipt = callId ? this.runtime.storage.versionMeta(result.commit)?.receipts?.[callId] : undefined;
      if (this.preset === 'experimental' && Object.hasOwn(snapshot[0], 'correction') && snapshot[0].correction === true) {
        return { result: { ...result, receipt: receipt ?? 'Appended correction to ' + snapshot[0].start_id }, cleanup };
      }
      const after = new Set(result.messages.map((n) => n.id));
      const removed = before.filter((n) => n.complete && !after.has(n.id));
      const retained = this.preset === 'paper-v1' ? undefined : options?.retainedNodeIds;
      const physicallyRemoved = retained?.size ? removed.filter((n) => !retained.has(n.id)) : removed;
      const removedSummaryCount = physicallyRemoved.filter((n) => n.text !== undefined).length;
      const latest = before.findLastIndex((n) =>
        n.messages?.some((m) => m.role === 'user' && !isReceiptContent(m.content)),
      );
      const removedSet = new Set(physicallyRemoved);
      const active = before.some((n, i) => i > latest && removedSet.has(n) &&
        n.messages?.some((m) => !isReceiptContent(m.content)));

      const removedTokens = physicallyRemoved.reduce((sum, n) => sum + sizes.get(n.id)!, 0);
      const summaryTokens = newSummaryTokens.reduce((sum, n) => sum + n, 0);
      const event: CompactionCommitEvent = {
        kind: !newSummaryTokens.length ? 'delete' : removedSummaryCount ? 'fold' : 'append',
        pool: (this.preset === 'paper-v1' || removedSummaryCount > 0) &&
            removedSummaryCount === physicallyRemoved.length ? 'fold' : active ? 'active' : 'done',
        newSummaryTokens,
        removedSummaryCount,
        removedSummaryTokens: physicallyRemoved.reduce((sum, n) => sum + (n.text === undefined ? 0 : sizes.get(n.id)!), 0),
        removedNodeCount: physicallyRemoved.length,
        removedTokens,
      };
      return {
        cleanup,
        result: { ...result, receipt: receipt ?? replacementReceipt(result.changes) },
        policyCommit: {
          savedTokens: Math.max(0, removedTokens - summaryTokens),
          event,
          ...(adopt ? {} : { observedOutput: compactionOutputTokens ?? null, preset: this.preset }),
        },
      };
    });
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
    if (saved && !this.runtime.replacementFor(saved.key)) {
      const selected = this.runtime.project(
        saved.prefixIds.map((id) => ({
          id,
          role: 'user',
          content: '',
          replacement: this.runtime.replacementFor(id) ?? (this.runtime.isActiveReplacement(id) ? id : undefined),
        })),
      );
      if (selected.length) {
        const view = this.runtime.view();
        const indexById = new Map(view.map((node, i) => [node.id, i]));
        const positions = selected.map((node) => indexById.get(node.id)!);
        const contiguous = positions.every((pos, i) => i === 0 || pos === positions[i - 1] + 1);
        if (!contiguous) {
          throw new Error('Host compaction boundary is not contiguous in current context.');
        }
        const candidate = this.runtime.prepare(
          [{ start_id: selected[0].id, end_id: selected.at(-1)!.id, replacement_markdown: saved.summary }],
          saved.key,
        );
        this.runtime.adopt(candidate.commit);
      }
    }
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
    return { ...this.runtime.receipts };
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
  const order = new Map<string, number>();
  let index = 0;
  for (const id of originals.keys()) order.set(id, index++);
  const output: T[] = [];
  const emitted = new Set<string>();
  let selected = new Map<string, Message[]>();
  function flush() {
    if (!selected.size) return;
    const entries: [number, string, Message[]][] = [];
    let sorted = true;
    let prev = -1;
    for (const [id, parts] of selected) {
      const pos = order.get(id);
      if (pos === undefined) continue;
      if (pos < prev) sorted = false;
      prev = pos;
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
