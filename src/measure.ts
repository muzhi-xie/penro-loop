/** Local visible-text estimates for grouping, maps and ingress. Provider usage owns billing. */
import { createHash } from 'node:crypto';
import ranks from 'js-tiktoken/ranks/o200k_base';
import type { Node } from './messages.ts';

import { AsyncLocalStorage } from 'node:async_hooks';
import { visibleContent } from './content.ts';
export type TokenEstimator = (text: string) => number;
export const estimators = new AsyncLocalStorage<TokenEstimator | undefined>();
interface EncoderTable {
  ranks: Map<string, number>;
  pattern: RegExp;
}
let table: EncoderTable | undefined;
const estimates = new Map<string, number>();
export const estimateMethod = 'o200k_base / visible text only / estimate';
const BYTE_KEYS = Array.from({ length: 256 }, (_, byte) => String(byte));
const SMALL_PIECE_BYTES = 48;

export function nodeText(node: Node): string {
  return node.text !== undefined
    ? node.text
    : (node.messages ?? []).map((message) => visibleContent(message.content)).join('\n');
}

function encoderTable(): EncoderTable {
  if (table) return table;
  const map = new Map<string, number>();
  for (const line of ranks.bpe_ranks.split('\n')) {
    if (!line) continue;
    const fields = line.split(' ');
    const offset = Number.parseInt(fields[1], 10);
    for (let index = 2; index < fields.length; index++) {
      const bytes = Buffer.from(fields[index], 'base64');
      let key = BYTE_KEYS[bytes[0]];
      for (let position = 1; position < bytes.length; position++)
        key += ',' + BYTE_KEYS[bytes[position]];
      map.set(key, offset + (index - 2));
    }
  }
  table = { ranks: map, pattern: new RegExp(ranks.pat_str, 'ug') };
  return table;
}

function smallBytePairCount(bytes: Uint8Array, map: Map<string, number>): number {
  const count = bytes.length;
  if (count <= 1) return map.has(BYTE_KEYS[bytes[0]]) ? 1 : 0;
  const keys: string[] = new Array(count);
  for (let index = 0; index < count; index++) keys[index] = BYTE_KEYS[bytes[index]];
  let length = count;
  while (length > 1) {
    let bestRank = Infinity;
    let bestIndex = -1;
    for (let index = 0; index < length - 1; index++) {
      const rank = map.get(keys[index] + ',' + keys[index + 1]);
      if (rank !== undefined && rank < bestRank) {
        bestRank = rank;
        bestIndex = index;
      }
    }
    if (bestIndex < 0) break;
    keys[bestIndex] = keys[bestIndex] + ',' + keys[bestIndex + 1];
    for (let index = bestIndex + 1; index < length - 1; index++) keys[index] = keys[index + 1];
    length--;
  }
  return length;
}

function largeBytePairCount(bytes: Uint8Array, map: Map<string, number>): number {
  const count = bytes.length;
  if (count <= 1) return map.has(BYTE_KEYS[bytes[0]]) ? 1 : 0;
  const keys: string[] = new Array(count);
  const next = new Int32Array(count);
  const previous = new Int32Array(count);
  const version = new Int32Array(count);
  for (let index = 0; index < count; index++) {
    keys[index] = BYTE_KEYS[bytes[index]];
    next[index] = index + 1 < count ? index + 1 : -1;
    previous[index] = index - 1;
  }
  const heapKey: number[] = [];
  const heapLeft: number[] = [];
  const heapRight: number[] = [];
  const heapLeftVersion: number[] = [];
  const heapRightVersion: number[] = [];
  const swap = (a: number, b: number) => {
    if (a === b) return;
    let temp = heapKey[a];
    heapKey[a] = heapKey[b];
    heapKey[b] = temp;
    temp = heapLeft[a];
    heapLeft[a] = heapLeft[b];
    heapLeft[b] = temp;
    temp = heapRight[a];
    heapRight[a] = heapRight[b];
    heapRight[b] = temp;
    temp = heapLeftVersion[a];
    heapLeftVersion[a] = heapLeftVersion[b];
    heapLeftVersion[b] = temp;
    temp = heapRightVersion[a];
    heapRightVersion[a] = heapRightVersion[b];
    heapRightVersion[b] = temp;
  };
  const siftUp = (index: number) => {
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (heapKey[index] >= heapKey[parent]) break;
      swap(index, parent);
      index = parent;
    }
  };
  const siftDown = (index: number) => {
    const length = heapKey.length;
    while (true) {
      const left = index * 2 + 1;
      if (left >= length) break;
      const right = left + 1;
      const smallest = right < length && heapKey[right] < heapKey[left] ? right : left;
      if (heapKey[smallest] >= heapKey[index]) break;
      swap(index, smallest);
      index = smallest;
    }
  };
  const push = (left: number, right: number) => {
    const rank = map.get(keys[left] + ',' + keys[right]);
    if (rank === undefined) return;
    const slot = heapKey.length;
    heapKey.push(rank * 4294967296 + left);
    heapLeft.push(left);
    heapRight.push(right);
    heapLeftVersion.push(version[left]);
    heapRightVersion.push(version[right]);
    siftUp(slot);
  };
  for (let index = 0; index < count - 1; index++) {
    const rank = map.get(keys[index] + ',' + keys[index + 1]);
    if (rank === undefined) continue;
    heapKey.push(rank * 4294967296 + index);
    heapLeft.push(index);
    heapRight.push(index + 1);
    heapLeftVersion.push(0);
    heapRightVersion.push(0);
  }
  for (let index = (heapKey.length >> 1) - 1; index >= 0; index--) siftDown(index);
  let parts = count;
  while (heapKey.length) {
    const left = heapLeft[0];
    const right = heapRight[0];
    const leftVersion = heapLeftVersion[0];
    const rightVersion = heapRightVersion[0];
    const last = heapKey.length - 1;
    if (last > 0) {
      heapKey[0] = heapKey[last];
      heapLeft[0] = heapLeft[last];
      heapRight[0] = heapRight[last];
      heapLeftVersion[0] = heapLeftVersion[last];
      heapRightVersion[0] = heapRightVersion[last];
    }
    heapKey.pop();
    heapLeft.pop();
    heapRight.pop();
    heapLeftVersion.pop();
    heapRightVersion.pop();
    if (last > 0) siftDown(0);
    if (
      next[left] !== right ||
      previous[right] !== left ||
      version[left] !== leftVersion ||
      version[right] !== rightVersion
    )
      continue;
    keys[left] = keys[left] + ',' + keys[right];
    const after = next[right];
    next[left] = after;
    if (after >= 0) previous[after] = left;
    previous[right] = -1;
    next[right] = -1;
    version[left] = (version[left] + 1) | 0;
    version[right] = (version[right] + 1) | 0;
    parts--;
    const before = previous[left];
    if (before >= 0) push(before, left);
    if (after >= 0) push(left, after);
  }
  return parts;
}

function countTokens(text: string): number {
  const { ranks: map, pattern } = encoderTable();
  pattern.lastIndex = 0;
  let total = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const piece = match[0];
    if (!piece) {
      pattern.lastIndex++;
      continue;
    }
    const bytes = Buffer.from(piece, 'utf8');
    if (!bytes.length) continue;
    let key = BYTE_KEYS[bytes[0]];
    for (let index = 1; index < bytes.length; index++) key += ',' + BYTE_KEYS[bytes[index]];
    if (map.has(key)) {
      total++;
      continue;
    }
    total +=
      bytes.length === 1
        ? 0
        : bytes.length <= SMALL_PIECE_BYTES
          ? smallBytePairCount(bytes, map)
          : largeBytePairCount(bytes, map);
  }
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
  const count = countTokens(text);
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
