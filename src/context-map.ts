import type { Node } from './messages.ts';
import { estimateNodeTokens, estimateTextTokens, estimators } from './measure.ts';
import { textBlocks } from './content.ts';
export { textBlocks };
export function isReceiptContent(content: unknown): boolean {
  return /^\s*<penro_receipt>[^<>]+<\/penro_receipt>\s*$/.test(textBlocks(content));
}

function snippet(text: string) {
  const question = /(?:^|\n)\s*Question:\s*\n?/i.exec(text);
  return (question ? text.slice(question.index + question[0].length) : text.replace(/^\s*Context:\s*/i, ''))
    .trim()
    .split('\n', 1)[0]
    .replace(/\s+/g, ' ')
    .replace(/[<>]/g, ' ')
    .trim()
    .slice(0, 65);
}
type Part = { id: string; index: number; tokens: number; title: string };
type Row = { kind: 'user' | 'summary' | 'work' | 'prior-user-msgs'; parts: Part[] };
const volume = (parts: Part[]) => parts.reduce((total, part) => total + part.tokens, 0);

function workTitle(node: Node) {
  const call = Object.values(node.messages?.[0]?.callContents ?? {})[0];
  if (!call) return snippet(textBlocks(node.messages?.[0]?.content ?? ''));
  const space = call.indexOf(' '),
    name = call.slice(0, space);
  try {
    const args = JSON.parse(call.slice(space + 1));
    return `${name} ${args.path ?? args.command ?? ''}`.trim().replace(/\s+/g, ' ').slice(0, 56);
  } catch {
    return name;
  }
}

function splitWork(parts: Part[], threshold: number, tailSize: number): Part[][] {
  const size = volume(parts);
  if (parts.length < 2 || size < threshold) return [parts];
  let tail = parts.length,
    tokens = 0;
  while (tail > 0 && (parts.length - tail < 5 || tokens < tailSize)) tokens += parts[--tail].tokens;
  if (tail <= 0 || tokens === size) return [parts];
  const earlier = parts.slice(0, tail),
    recent = parts.slice(tail);
  const earlierSize = size - tokens;
  if (earlier.length < 2 || earlierSize <= Math.round(0.5 * threshold)) return [earlier, recent];
  const half = earlierSize / 2;
  let cut = 1,
    prefix = earlier[0].tokens;
  while (cut < earlier.length - 1 && prefix + earlier[cut].tokens / 2 < half) prefix += earlier[cut++].tokens;
  return [earlier.slice(0, cut), earlier.slice(cut), recent];
}

function compactUsers(rows: Row[]) {
  const compact: Row[] = [];
  for (let index = 0; index < rows.length;) {
    const start = index++,
      row = rows[start];
    if (row.kind !== 'user') {
      compact.push(row);
      continue;
    }
    while (rows[index]?.kind === 'user' && rows[index].parts[0].index === rows[index - 1].parts[0].index + 1)
      index++;
    const end = index - (rows[index]?.kind === 'work' ? 1 : 0);
    if (end - start >= 3) {
      compact.push({
        kind: 'prior-user-msgs',
        parts: rows.slice(start, end).flatMap((entry) => entry.parts),
      });
      compact.push(...rows.slice(end, index));
    } else compact.push(...rows.slice(start, index));
  }
  return compact;
}

function renderRows(
  rows: Row[],
  protectedTailStartId?: string,
  maxTokens = 900,
  markProtectedTail = false,
  tailCutoff = Infinity,
) {
  const render = (row: Row, limit: number) => {
    const { kind, parts } = row,
      last = parts.at(-1)!;
    const range = parts[0].id + (parts.length > 1 ? '..' + last.id : '');
    const isKeep =
      markProtectedTail &&
      kind === 'work' &&
      ((Number.isFinite(tailCutoff) && parts[0].index >= tailCutoff) ||
        (protectedTailStartId !== undefined && parts[0].id === protectedTailStartId));
    const label = kind === 'prior-user-msgs' ? `${kind} (${parts.length})` : isKeep ? 'work (keep)' : kind;
    const title =
      kind === 'prior-user-msgs'
        ? 'use penro_context find if needed'
        : [...new Set(parts.map((part) => part.title).filter(Boolean))]
            .slice(0, 3)
            .join('; ')
            .slice(0, limit);
    return `${range}  ${label}  ${(volume(parts) / 1000).toFixed(1)}K${title ? '  ' + title : ''}`;
  };
  const budget = Math.max(400, Math.round(maxTokens));
  // In o200k_base a newline before a row's leading r/x cannot merge into that
  // next word. Token counts are therefore additive across these boundaries,
  // provided the newline is counted with the *previous* row. Custom host
  // token estimators need not be additive or monotone; keep the exact fallback.
  const additive = !estimators.getStore();
  const fits = (lines: string[]) => {
    if (!additive) return estimateTextTokens(lines.join('\n')) <= budget;
    if (lines.length > budget) return false; // at least one token per row
    let count = 0;
    for (let i = 0; i < lines.length; i++) {
      count += estimateTextTokens(i === lines.length - 1 ? lines[i] : lines[i] + '\n');
      if (count > budget) return false;
    }
    return true;
  };
  const workRows = [...rows];
  let lines: string[] = [];
  for (const limit of [56, 36, 24]) {
    lines = workRows.map((row) => render(row, limit));
    if (fits(lines)) break;
  }
  while (!fits(lines)) {
    const index = workRows.findIndex((left, position) => {
      const right = workRows[position + 1];
      return (
        left.kind === 'work' &&
        right?.kind === 'work' &&
        right.parts[0].id !== protectedTailStartId &&
        left.parts.at(-1)!.index + 1 === right.parts[0].index
      );
    });
    if (index < 0) break;
    const [left, right] = workRows.splice(index, 2);
    workRows.splice(index, 0, { kind: 'work', parts: [...left.parts, ...right.parts] });
    lines = workRows.map((row) => render(row, 24));
  }
  // An alternating prefix cannot be merged into a selectable homogeneous range.
  // Point to the hidden prefix without advertising it as a replaceable span, while preserving readable titles on visible rows.
  if (!fits(lines)) {
    const index = 'Earlier groups: use penro_context find for exact boundaries.';
    if (additive) {
      let start = lines.length - 1;
      let count = estimateTextTokens(index + '\n') + estimateTextTokens(lines[start]);
      while (start > 0 && (count += estimateTextTokens(lines[start - 1] + '\n')) <= budget) start--;
      lines = lines.slice(start);
    } else {
      while (lines.length > 1 && estimateTextTokens([index, ...lines].join('\n')) > budget) lines.shift();
    }
    lines.unshift(index);
  }
  const mapText = lines.join('\n');
  return { mapText, lineCount: lines.length, mapTokens: estimateTextTokens(mapText) };
}

export function buildNaturalContextMap(
  nodes: readonly Node[],
  singleStageSplitMin: number,
  minTailTokens: number,
  estimatedReplacementTokens = 1500,
  maxMapTokens = 900,
  overrideProtectedTailStartId?: string,
  markProtectedTail = false,
) {
  const entries: (Part & { kind: 'work' | 'summary' | 'user' })[] = [];
  let activeUser = -1;
  for (const [index, node] of nodes.entries()) {
    if (!node.complete || !/^[rx]/.test(node.id)) continue;
    const summary = node.id.startsWith('x'),
      messages = node.messages ?? [];
    if (!summary && messages.length && messages.every((msg) => isReceiptContent(msg.content))) continue;
    const user = !summary && messages.find((msg) => msg.role === 'user' && !isReceiptContent(msg.content));
    if (user) activeUser = index;
    entries.push({
      id: node.id,
      index,
      tokens: estimateNodeTokens(node),
      kind: summary ? 'summary' : user ? 'user' : 'work',
      title: summary ? snippet(node.text ?? '') : user ? snippet(textBlocks(user.content)) : workTitle(node),
    });
  }
  // Choose the protected suffix across the whole stage, independently of display gaps.
  const activeWork = entries.filter((part) => part.kind === 'work' && part.index > activeUser);
  let activeBlocks: Part[][];
  let activeTail: Part[];
  if (overrideProtectedTailStartId !== undefined) {
    const cutPos = activeWork.findIndex((p) => p.id === overrideProtectedTailStartId);
    if (cutPos > 0) {
      activeBlocks = [activeWork.slice(0, cutPos), activeWork.slice(cutPos)];
      activeTail = activeWork.slice(cutPos);
    } else {
      activeBlocks = activeWork.length ? [activeWork] : [[]];
      activeTail = activeWork;
    }
  } else {
    activeBlocks = splitWork(activeWork, singleStageSplitMin, minTailTokens);
    activeTail = activeBlocks.at(-1)!;
  }
  const protectedTailStartId = activeTail[0]?.id,
    cutoff = activeTail[0]?.index ?? Infinity;
  const blockStarts = new Set(activeBlocks.slice(1).map((parts) => parts[0].index));
  const rows: Row[] = [],
    work: Part[] = [];
  const flush = () => {
    if (!work.length) return;
    const run = work.splice(0);
    const blocks = run[0].index < activeUser ? splitWork(run, singleStageSplitMin, minTailTokens) : [run];
    for (const parts of blocks) rows.push({ kind: 'work', parts });
  };
  for (const part of entries) {
    if (part.kind !== 'work' || work.at(-1)?.index !== part.index - 1 || blockStarts.has(part.index)) flush();
    if (part.kind === 'work') work.push(part);
    else rows.push({ kind: part.kind, parts: [part] });
  }
  flush();
  const completed = rows.filter((row) => row.kind === 'work' && row.parts[0].index < cutoff);
  const first = completed[0]?.parts[0].index ?? Infinity;
  const userSuffix = rows.filter((row) => row.kind === 'user' && row.parts[0].index > first);
  const lastCompleted = completed.at(-1);
  const summaries = rows.filter((row) => row.kind === 'summary'),
    firstX = summaries[0]?.parts[0],
    lastX = summaries.at(-1)?.parts[0];
  const sum = (list: Row[]) => list.reduce((total, row) => total + volume(row.parts), 0);
  const firstRaw = nodes.filter((node) => node.id.startsWith('r'));
  const rawBeforeFirstSummary = firstX
    ? nodes.slice(0, firstX.index).filter((node) => node.id.startsWith('r'))
    : firstRaw;
  return {
    ...renderRows(compactUsers(rows), protectedTailStartId, maxMapTokens, markProtectedTail, cutoff),
    protectedTailStartId,
    compressibleWorkTokens: sum(completed),
    structuralRewriteSuffixTokens:
      estimatedReplacementTokens +
      sum(userSuffix) +
      volume(activeTail) +
      (completed.length >= 2 && lastCompleted && lastCompleted.parts[0].index < activeUser
        ? Math.min(8000, volume(lastCompleted.parts))
        : 0),
    interleavedKeptTokens:
      firstX && lastX
        ? sum(
            rows.filter(
              (row) =>
                row.kind === 'user' && row.parts[0].index > firstX.index && row.parts[0].index < lastX.index,
            ),
          )
        : 0,
    summaryCount: summaries.length,
    summaryTokens: sum(summaries),
    summarySpan: firstX?.id === lastX?.id ? firstX?.id : `${firstX?.id}..${lastX?.id}`,
    prefixRawTokens: rawBeforeFirstSummary.reduce((n, node) => n + estimateNodeTokens(node), 0),
  };
}
export type NaturalMapResult = ReturnType<typeof buildNaturalContextMap>;

type NoticeDecision = {
  urgent: boolean;
  headroom: number;
  foldOnly: boolean;
  foldDue: boolean;
  targetNetK: number;
  pricingLimited?: boolean;
};
export function renderContextNotice(
  decision: NoticeDecision,
  map: NaturalMapResult,
  options: { showTargetK?: boolean } = {},
) {
  const limit = decision.pricingLimited
    ? 'the configured pricing safety margin'
    : 'host automatic compaction';
  const text = decision.urgent
    ? `Context space is low (~${(Math.max(0, decision.headroom) / 1000).toFixed(1)}K before ${limit}): ` +
      (decision.foldOnly
        ? `fold active summaries (${map.summaryCount} nodes, ${(map.summaryTokens / 1000).toFixed(1)}K) into one compact summary now.`
        : 'compress obsolete completed work now.')
    : decision.foldOnly
      ? 'Folding old summaries is worthwhile now: merge redundant summaries cleanly into one current-state summary while keeping useful originals.'
      : `Context cleanup is worthwhile now: compress clearly obsolete work blocks while keeping useful originals (${options.showTargetK === false ? '' : `roughly ~${decision.targetNetK}K net makes cleanup worthwhile; `}skip if finishing soon or too little is obsolete).`;
  const lines = [text];
  if (map.summaryCount && !decision.foldOnly)
    lines.push(
      `Summaries (${map.summaryCount} nodes, ${(map.summaryTokens / 1000).toFixed(1)}K): ` +
        (decision.foldDue
          ? 'folding old summaries is worthwhile now — merge them cleanly into one current-state summary (if a user message sits between them, pass text: null on the earlier summary and put the merged summary on the later span).'
          : 'keep accurate existing summaries unchanged; edit or fold immediately if any summary is wrong, outdated, or overridden by newer rules/findings.'),
    );
  lines.push(
    'Current context map (in order; K = thousand tokens):',
    map.mapText,
    'Use listed IDs directly when clear; use penro_context find if you need exact inner boundaries inside a work block or prior-user range.',
  );
  return `<penro_notice>\n${lines.join('\n')}\n</penro_notice>`;
}
