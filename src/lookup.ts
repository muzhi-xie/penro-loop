import { resolvePreset, type Preset } from './presets.ts';
import type { MessageContent, Node } from './messages.ts';
import { visibleContent } from './content.ts';
/** Ordinary current-content lookup; no ranking, embeddings, model calls or mutations. */

export function boundaries(contents: MessageContent[]): { head: string; tail: string } {
  const chars = Array.from(contents.map(visibleContent).join('\n').replace(/\s+/g, ' ').trim());
  return { head: chars.slice(0, 40).join(''), tail: chars.slice(-40).join('') };
}

type RecordRow = {
  id: string;
  tokens: number;
  head: string;
  tail: string;
  selectable: boolean;
  messages?: { content: MessageContent }[];
  content?: string;
};
type Hit = Pick<RecordRow, 'id' | 'tokens' | 'head' | 'tail'>;
export function searchCurrent(rows: RecordRow[], queries: string[], preset: Preset = resolvePreset()): Hit[] & { hint?: string } {
  if (
    !Array.isArray(queries) ||
    !queries.length ||
    queries.length > 8 ||
    queries.some((q) => typeof q !== 'string' || !q.trim())
  ) {
    throw new Error('Supply 1–8 nonempty literal search phrases.');
  }
  const hits = rows.filter(
    (row) =>
      row.selectable &&
      queries.some((query) =>
        (row.messages
          ? row.messages.map((m) => visibleContent(m.content)).join('\n')
          : (row.content ?? '')
        ).includes(query),
      ),
  );
  if (hits.length > 20 && preset === 'paper-v1')
    throw new Error(`${hits.length} matches; refine the query to at most 20 current nodes.`);
  const top = hits.slice(0, 20).map(({ id, tokens, head, tail }) => ({ id, tokens, head, tail }));
  return hits.length > 20
    ? Object.assign(top, { hint: `Showing first 20 of ${hits.length} matches. Narrow the search with a more specific phrase.` })
    : top;
}

export function formatHits(hits: ReturnType<typeof searchCurrent>): string {
  const lines = hits.map((hit) => [hit.id, hit.tokens, hit.head, hit.tail].join(' | '));
  if (hits.hint) lines.push(hits.hint);
  return lines.join('\n');
}

/** Resolve the currently executing open tool call node at the incomplete tail (never an older completed group). */
export function findOpenCallNode(nodes: readonly Node[], callId: string): Node | undefined {
  const tail = nodes.at(-1);
  if (!tail || tail.complete || !tail.messages) return undefined;
  const called = tail.messages.some((m) => m.calls?.includes(callId));
  if (!called) return undefined;
  const answered = tail.messages.some(
    (m) => m.resultFor === callId || (m.resultContents !== undefined && Object.hasOwn(m.resultContents, callId)),
  );
  return answered ? undefined : tail;
}

export function formatLookupText(selfId: string | undefined, hits: ReturnType<typeof searchCurrent>): string {
  return `self_id: ${selfId ?? 'unavailable'}\n${formatHits(hits) || 'No matching current groups.'}`;
}
