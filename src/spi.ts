import { fidelityContract, policySettings, type PolicyOptions, type PresetInput } from './presets.ts';
export { lightModel, resolvePreset, type Preset, type PresetInput, type RentCost } from './presets.ts';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { existsSync, rmSync, unlinkSync } from 'node:fs';
import { catalog, fixed, type Entry } from './catalog.ts';
import { readable } from './structure-view.ts';
import { Runtime } from './runtime.ts';
import { Storage } from './storage.ts';
import type { ContentBlock, HostReplay, Message, MessageContent, Node } from './messages.ts';
import { protectedRequestIds } from './messages.ts';
import type { HistoryPoint } from './history.ts';
import { bindArchive, replaceRanges, type Replacement } from './archive.ts';
import { refreshOrganization, currentRows } from './readable.ts';
import { searchCurrent } from './lookup.ts';
import { replacementReceipt } from './prompts.ts';
import { estimateNodeTokens, estimateTextTokens, estimators, type TokenEstimator } from './measure.ts';
import { UnifiedExpectedValueEngine } from './engine.ts';
import { resolvePriceRates, resolvePricingCliff, type ModelCost, type PriceRates } from './policy-types.ts';
import { offload, type ToolOutput } from './offload.ts';
import type { State } from './messages.ts';
export type { ContentBlock, HostReplay, Message, MessageContent, Node, Replacement, ToolOutput, HistoryPoint, TokenEstimator };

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
  private nativeSeen = new Set<string>();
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
  setHostContext(host?: HostReplay) {
    this.runtime.setHostContext(host);
  }
  drainWarnings(): string[] {
    return this.runtime.drainWarnings();
  }
  resolveHostReplacement(
    hostKey: string,
    options?: { summary?: string; retainedIds?: ReadonlySet<string> },
  ): string | undefined {
    return this.runtime.resolveHostReplacement(hostKey, options);
  }
  receiptCommit(callId: string): string | undefined {
    return this.runtime.receiptCommit(callId);
  }

  receiptActive(callId: string): boolean {
    return this.runtime.receiptActive(callId);
  }

  /** Raw source messages behind each content edit of a hosted receipt call. */
  get receiptMeta() {
    return { ...this.runtime.receiptMeta };
  }
  private safeRefresh() {
    try {
      refreshOrganization(this.runtime);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.runtime.reportDegraded(
        'history.txt',
        `history.txt projection unavailable at ${resolve(this.runtime.storage.directory, 'history.txt')}: ${reason}. ` +
          'Committed edits remain active; the readable index will be retried.',
      );
    }
  }
  private syncInternal(messages: Message[], consumed?: ReadonlySet<string>) {
    if (new Set(messages.map((m) => m.id)).size !== messages.length || messages.some((m) => !m.id))
      throw Error('Expected unique stable message IDs');
    const nodes = this.runtime.sync(messages, consumed);
    this.safeRefresh();
    return nodes;
  }
  /** Supply the entire ordered host projection with stable IDs, excluding transient notices. */
  sync(messages: Message[]) {
    return this.syncInternal(messages);
  }
  /** Pi/host entry with branch and identity provenance. */
  syncFromHost(messages: Message[], host: HostReplay, consumed?: ReadonlySet<string>) {
    this.runtime.setHostContext(host);
    return this.syncInternal(messages, consumed);
  }
  buildForkState(options: { messages: Message[]; host: HostReplay; consumed?: ReadonlySet<string> }): State {
    return this.runtime.forkProjection({
      session: this.options.session,
      messages: options.messages,
      host: options.host,
      consumed: options.consumed,
    });
  }
  forkFromHost(options: {
    session: string;
    directory: string;
    messages: Message[];
    host: HostReplay;
    consumed?: ReadonlySet<string>;
  }): void {
    const projected = this.runtime.forkProjection({
      session: options.session,
      messages: options.messages,
      host: options.host,
      consumed: options.consumed,
    });
    const state: State = { ...projected, nodes: structuredClone(projected.nodes) };
    const root = resolve(options.directory);
    const rootExisted = existsSync(root);
    const storage = new Storage(root);
    const created: string[] = [];
    try {
      const origKeys = new Map<string, string>();
      const bases: Record<string, string> = {};
      for (const node of Object.values(state.nodes)) {
        const { commit, ...withoutCommit } = node;
        origKeys.set(node.id, createHash('sha256').update(JSON.stringify(withoutCommit)).digest('hex'));
        if (node.text !== undefined)
          bases[node.id] = node.text.replace(/\n?<penro_directory>\n[\s\S]*?\n<\/penro_directory>$/, '');
      }
      const computeRecords = () => {
        const records = new Map<string, { first_line: number; last_line: number }>();
        const seen = new Set<string>();
        let cursor = 0;
        for (const node of Object.values(state.nodes)) {
          if (!node.complete) continue;
          const { commit, ...withoutCommit } = node;
          const key = createHash('sha256').update(JSON.stringify(withoutCommit)).digest('hex');
          if (seen.has(key)) continue;
          const body =
            node.text !== undefined
              ? readable(node.text)
              : node.messages
                ?.map((message) => `message: ${message.role}\n${readable(message.content)}`)
                .join('\n\n');
          if (body === undefined) continue;
          seen.add(key);
          const count = body.split('\n').length;
          records.set(node.id, { first_line: cursor + 2, last_line: cursor + 1 + count });
          cursor += count + 1;
        }
        return records;
      };
      const rawNodes = (id: string, out: string[] = []): string[] => {
        const node = state.nodes[id];
        if (!node) return out;
        if (node.text !== undefined) {
          for (const source of node.sources) rawNodes(source, out);
        } else if (node.messages && !out.includes(id)) out.push(id);
        return out;
      };
      const pending = new Map<string, string>();
      const collect = (path: string, body: string) => {
        pending.set(path, body);
      };
      for (let pass = 0; pass < 4; pass++) {
        const records = computeRecords();
        pending.clear();
        let changed = false;
        for (const node of Object.values(state.nodes)) {
          if (node.text === undefined || node.hostKey) continue;
          const base = bases[node.id];
          const entries: Entry[] = [];
          for (const leafId of rawNodes(node.id)) {
            const record = records.get(leafId);
            if (!record) continue;
            const leaf = state.nodes[leafId];
            const text =
              leaf.messages
                ?.map((message) =>
                  typeof message.content === 'string' ? message.content : readable(message.content),
                )
                .join(' ') ?? '';
            const cue = Array.from(text.replace(/\s+/g, ' ').trim()).slice(0, 95).join('');
            entries.push({
              cue: cue || leafId,
              count: 1,
              ref: `${root}/history.txt:${record.first_line}-${record.last_line}`,
            });
          }
          const directory = entries.length ? catalog(root, node.id, entries, root, collect).text : '';
          const text = directory ? base + '\n' + directory : base;
          if (node.text !== text) {
            node.text = text;
            changed = true;
          }
        }
        if (!changed) break;
      }
      for (const [path, body] of pending) {
        const existed = existsSync(path);
        fixed(path, body);
        if (!existed) created.push(path);
      }
      storage.seedProjection(state, this.runtime.storage, origKeys);
    } catch (error) {
      for (const path of created) {
        try {
          unlinkSync(path);
        } catch {
          /* Best effort cleanup for a fork that never published. */
        }
      }
      if (!rootExisted) {
        try {
          rmSync(root, { recursive: true, force: true });
        } catch {
          /* Best effort cleanup for a fork that never published. */
        }
      }
      throw error;
    }
  }
  /** Literal lookup over complete visible groups. */
  find(queries: string[]) {
    return this.measured(() => searchCurrent(currentRows(this.runtime), queries, this.preset));
  }
  /** Submit all disjoint edits together. A hosted call must be the sole pending final call. */
  replace(changes: Replacement[], callId?: string) {
    return this.measured(() => {
      const before = this.view();
      const newSummaryTokens: number[] = [];
      const sizes = new Map<string, number>();
      const result = replaceRanges(this.runtime, this.archive, changes, callId, (chosen, text) => {
        for (const node of chosen) sizes.set(node.id, Math.max(1, estimateNodeTokens(node)));
        if (text !== null) newSummaryTokens.push(estimateTextTokens(text.trim()));
      }, this.preset);
      if (this.preset === 'experimental' && Object.hasOwn(changes[0], 'correction') && changes[0].correction) {
        this.safeRefresh();
        return { ...result, receipt: callId ? this.receipts[callId] : 'Appended correction to ' + changes[0].start_id };
      }
      const after = new Set(result.messages.map((n) => n.id));
      const removed = before.filter((n) => n.complete && !after.has(n.id));
      const removedSummaryCount = removed.filter((n) => n.text !== undefined).length;
      const protectedIds = protectedRequestIds(before);
      const latest = before.findLastIndex((n) => protectedIds.has(n.id));
      const active = before
        .slice(latest + 1)
        .some((n) => removed.includes(n) && n.messages?.some((m) => m.receipt !== true));

      const removedTokens = removed.reduce((sum, n) => sum + sizes.get(n.id)!, 0);
      const summaryTokens = newSummaryTokens.reduce((sum, n) => sum + n, 0);
      this.compactionSavedTokens += Math.max(0, removedTokens - summaryTokens);

      this.engine.compacted({
        kind: !newSummaryTokens.length ? 'delete' : removedSummaryCount ? 'fold' : 'append',
        pool: removedSummaryCount === removed.length ? 'fold' : active ? 'active' : 'done',
        newSummaryTokens,
        removedSummaryCount,
        removedSummaryTokens: removed.reduce((sum, n) => sum + (n.text === undefined ? 0 : sizes.get(n.id)!), 0),
        removedNodeCount: removed.length,
        removedTokens,
      });
      this.safeRefresh();
      return { ...result, receipt: callId ? this.receipts[callId] : replacementReceipt(result.changes) };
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
  nativeCompacted(saved?: {
    key: string;
    summary: string;
    prefixIds: string[];
    retainedIds?: string[];
    branch?: string;
    checkpointId?: string;
  }) {
    const dedupeKey = saved?.checkpointId ?? saved?.key;
    if (dedupeKey) {
      if (this.nativeSeen.has(dedupeKey) || this.runtime.hasNativeKey(dedupeKey)) return;
      this.nativeSeen.add(dedupeKey);
    }
    if (saved && saved.prefixIds.length && !this.runtime.replacementFor(saved.key)) {
      this.runtime.adoptNative(saved);
    }
    if (dedupeKey) this.runtime.recordNativeKey(dedupeKey);
    this.engine.compacted({
      kind: 'native',
      newSummaryTokens: [],
      removedNodeCount: 0,
      removedSummaryCount: 0,
    });
    this.safeRefresh();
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
    try {
      refreshOrganization(child.runtime);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      child.runtime.reportDegraded(
        'history.txt',
        `history.txt projection unavailable at ${resolve(child.runtime.storage.directory, 'history.txt')}: ${reason}. The readable index will be retried.`,
      );
    }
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
    const ids = [...selected.keys()]
      .filter((id) => order.has(id) && originals.has(id))
      .sort((left, right) => order.get(left)! - order.get(right)!);
    for (const id of ids) {
      output.push(slice(originals.get(id)!, selected.get(id)!, !emitted.has(id)));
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
