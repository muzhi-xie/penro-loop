import type { Entry } from './catalog.ts';

/** Revision-relative line slices. Paths and rendered labels do not identify a source. */
type Slice = [revision: string, offset: number, length: number];
type Span = { cue: string; count: number; slices: Slice[] };
export type EvidenceIndex = { version: 1; prefix: string; bodyEnd: number; spans: Span[] };
type Record = { revision: string; first_line: number; last_line: number };

export function evidenceCodec(records: readonly Record[], prefix: string, root: string) {
  const revisions = new Map(records.map(r => [r.revision, r]));
  const paths = new Set([prefix, root, '.penro'].map(p => p.replaceAll('\\', '/') + '/history.txt'));
  const fail = (): never => { throw Error('Unresolvable archive evidence; context unchanged'); };
  return {
    capture(entries: readonly Entry[]): Span[] {
      return entries.map(({ cue, count, ref }) => {
        const m = /^(.+):(\d+)-(\d+)$/.exec(ref.replaceAll('\\', '/'));
        if (!m || !paths.has(m[1]) || !Number.isSafeInteger(count) || count < 1) return fail();
        const first = Number(m[2]), last = Number(m[3]);
        if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last < first) return fail();
        let lo = 0, hi = records.length;
        while (lo < hi) {
          const mid = Math.floor((lo + hi) / 2);
          if (records[mid].last_line < first) lo = mid + 1; else hi = mid;
        }
        const slices: Slice[] = [];
        for (let pos = first; pos <= last; lo++) {
          const r = records[lo];
          if (!r || pos < r.first_line - 1 || pos > r.last_line) return fail();
          const n = Math.min(last, r.last_line) - pos + 1;
          slices.push([r.revision, pos - r.first_line, n]);
          pos += n;
        }
        return { cue, count, slices };
      });
    },
    render(index: EvidenceIndex): Entry[] {
      if (index.version !== 1) return fail();
      return index.spans.flatMap(({ cue, count, slices }) => {
        if (!slices.length || !Number.isSafeInteger(count) || count < 1) return fail();
        const chunks: [number, number][] = [];
        for (const [rev, offset, length] of slices) {
          const r = revisions.get(rev);
          if (!r || !Number.isSafeInteger(offset) || offset < -1 || !Number.isSafeInteger(length) ||
              length < 1 || offset + length > r.last_line - r.first_line + 1) return fail();
          const a = r.first_line + offset, b = a + length - 1;
          const tail = chunks.at(-1);
          if (tail && tail[1] + 1 === a) tail[1] = b;
          else chunks.push([a, b]);
        }
        return chunks.map(([a, b]) => ({cue, count, ref: `${prefix}/history.txt:${a}-${b}`}));
      });
    },
  };
}
