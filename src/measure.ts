/** Local visible-text estimates for grouping, maps and ingress. Provider usage owns billing. */
import { createHash } from 'node:crypto';
import { Tiktoken } from 'js-tiktoken/lite';
import ranks from 'js-tiktoken/ranks/o200k_base';
import type { Node } from './messages.ts';

import { AsyncLocalStorage } from 'node:async_hooks';
import { visibleContent } from './content.ts';
export type TokenEstimator = (text: string) => number;
export const estimators = new AsyncLocalStorage<TokenEstimator | undefined>();
let encoder: Tiktoken;
const estimates = new Map<string, number>();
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
  const count = (encoder ??= new Tiktoken(ranks)).encode(text, [], []).length;
  if (estimates.size >= 1024) estimates.delete(estimates.keys().next().value!);
  estimates.set(key, count);
  return count;
}

export function estimateNodeTokens(node: Node): number {
  return estimateTextTokens(nodeText(node));
}
export function estimateNodesTokens(nodes: Node[]): number {
  return nodes.reduce((n, node) => n + estimateNodeTokens(node), 0);
}
