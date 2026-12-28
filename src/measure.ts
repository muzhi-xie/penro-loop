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
// Only Runtime-owned immutable nodes enter this weak cache. Caller-owned Node
// objects remain mutable, and custom token estimators always bypass the cache.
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

const REPEAT_RUN_MIN = 512;
const REPEAT_CHUNK = 256;

// Avoid quadratic js-tiktoken BPE stalls on pathological long runs of identical characters
// (e.g. Base64 padding or divider banners) while leaving normal text and paper-v1 exact.
function encodeBounded(enc: Tiktoken, text: string): number {
  if (text.length < REPEAT_RUN_MIN) return enc.encode(text, [], []).length;
  let total = 0;
  let segStart = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text.charCodeAt(i);
    if (ch >= 0xd800 && ch <= 0xdbff) {
      i += 2;
      continue;
    }
    let j = i + 1;
    while (j < text.length && text.charCodeAt(j) === ch) j++;
    const runLen = j - i;
    if (runLen >= REPEAT_RUN_MIN) {
      if (i > segStart) total += enc.encode(text.slice(segStart, i), [], []).length;
      const chunks = Math.floor(runLen / REPEAT_CHUNK);
      const rem = runLen - chunks * REPEAT_CHUNK;
      total += chunks * enc.encode(text[i].repeat(REPEAT_CHUNK), [], []).length;
      if (rem > 0) total += enc.encode(text[i].repeat(rem), [], []).length;
      segStart = j;
    }
    i = j;
  }
  if (segStart === 0) return enc.encode(text, [], []).length;
  if (segStart < text.length) total += enc.encode(text.slice(segStart), [], []).length;
  return total;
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
  const count = encodeBounded((encoder ??= new Tiktoken(ranks)), text);
  if (estimates.size >= 1024) estimates.delete(estimates.keys().next().value!);
  estimates.set(key, count);
  return count;
}

export function estimateNodeTokens(node: Node): number {
  if (estimators.getStore() || !ownedEstimates.has(node)) return estimateTextTokens(nodeText(node));
  let value = ownedEstimates.get(node);
  if (value === undefined) {
    value = estimateTextTokens(nodeText(node));
    ownedEstimates.set(node, value);
  }
  return value;
}
export function estimateNodesTokens(nodes: Node[]): number {
  return nodes.reduce((n, node) => n + estimateNodeTokens(node), 0);
}
