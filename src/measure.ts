/** Local visible-text estimates for grouping, maps and ingress. Provider usage owns billing. */
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import type { Tiktoken } from 'js-tiktoken/lite';
import type { Node } from './messages.ts';

import { AsyncLocalStorage } from 'node:async_hooks';
import { visibleContent } from './content.ts';
export type TokenEstimator = (text: string) => number;
export const estimators = new AsyncLocalStorage<TokenEstimator | undefined>();
let encoder: Tiktoken;
// Keep the multi-megabyte rank table and its expensive decoder off import/first
// sync for hosts which never need an exact token count (or inject their own).
function defaultEncoder(): Tiktoken {
  const load = createRequire(import.meta.url);
  return new (load('js-tiktoken/lite').Tiktoken)(load('js-tiktoken/ranks/o200k_base'));
}
const estimates = new Map<string, number>();
// Only Runtime-owned immutable *revisions* may enter this weak index. Caller-owned
// Node values remain mutable, and host-provided estimators may change over time.
const ownedEstimates = new WeakMap<Node, number | undefined>();
export function markOwnedNodes<T extends readonly Node[]>(nodes: T): T {
  for (const node of nodes) if (!ownedEstimates.has(node)) ownedEstimates.set(node, undefined);
  return nodes;
}
export const estimateMethod = 'o200k_base / visible text only / estimate';

export function nodeText(node: Node): string {
  return node.text !== undefined
    ? node.text
    : (node.messages ?? []).map((message) => visibleContent(message.content)).join('\n');
}

export function estimateTextTokens(text: string): number {
  const estimate = estimators.getStore();
  if (estimate) {
    const n = estimate(text);
    if (!Number.isSafeInteger(n) || n < 0) throw Error('Invalid token estimate');
    return n;
  }
  const key = createHash('sha256').update(text).digest('hex');
  const known = estimates.get(key);
  if (known !== undefined) return known;
  // Special-looking text in source files is literal text, not a control token.
  const count = (encoder ??= defaultEncoder()).encode(text, [], []).length;
  if (estimates.size >= 1024) estimates.delete(estimates.keys().next().value!);
  estimates.set(key, count);
  return count;
}

/** Byte BPE never emits more normal tokens than UTF-8 bytes. Custom estimators need not obey that bound. */
export function fitsTokenBudget(text: string, budget: number): boolean {
  return (!estimators.getStore() && Buffer.byteLength(text) <= budget) || estimateTextTokens(text) <= budget;
}

export function estimateNodeTokens(node: Node): number {
  if (estimators.getStore() || !ownedEstimates.has(node)) return estimateTextTokens(nodeText(node));
  let value = ownedEstimates.get(node);
  if (value === undefined) { value = estimateTextTokens(nodeText(node)); ownedEstimates.set(node, value); }
  return value;
}
export function estimateNodesTokens(nodes: Node[]): number {
  return nodes.reduce((n, node) => n + estimateNodeTokens(node), 0);
}
