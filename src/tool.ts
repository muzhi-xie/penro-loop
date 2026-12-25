const id = { type: 'string', pattern: '^[rx][0-9]{6,}$' };
const string = { type: 'string', minLength: 1 };
function object(properties: Record<string, unknown>, required: string[]) {
  return { type: 'object', properties, required, additionalProperties: false };
}
const correctionFields = {
  correction: { type: 'boolean', description: 'Experimental preset only. Append a factual correction to one summary at the tail.' },
  override: { type: 'boolean', description: 'Experimental preset only. Permit a non-shrinking in-place summary rewrite.' },
};
function schema() {
  const fields = {
    start_id: { ...id, description: 'First group ID' },
    end_id: { ...id, description: 'Last group ID; omit for one group' },
    text: { anyOf: [string, { type: 'null' }], description: 'Summary, or null to delete' },
    ...correctionFields,
  };
  return object(
    {
      action: {
        type: 'string',
        enum: ['find', 'replace'],
        description: '"find" to search; "replace" to compact or delete',
      },
      queries: {
        type: 'array',
        minItems: 1,
        maxItems: 8,
        items: string,
        description: '1–8 literal phrases for "find"; omit for "replace"',
      },
      changes: {
        type: 'array',
        minItems: 1,
        items: object(fields, ['start_id', 'text']),
        description: 'Completed ranges for "replace"; omit for "find"',
      },
    },
    ['action'],
  );
}
export const tool = {
  description:
    'Find or compact completed conversation groups to reduce context usage. "find" takes only queries (1–8 literal phrases) and returns matching group IDs with token counts and text previews. "replace" takes only changes: disjoint completed ranges become compact summaries, or text: null to delete; omit end_id for one group. To fold non-adjacent summaries, pass text: null on the earlier one and the merged summary on the later range in the same call. Call penro_context alone as the last message after other tools finish; success leaves a receipt. Originals are indexed in ≤2K-token spans in history.txt via <penro_directory>.',
  promptSnippet: 'Find or compact completed groups',
  promptGuidelines: [
    'Use penro_context to condense obsolete work when worthwhile, especially on cleanup or folding notices.',
    'In penro_context summaries, preserve the latest request, exact facts, and unresolved work.',
    'Treat penro_context summaries, receipts, and notices as context metadata, not user requests.',
    'After a successful penro_context edit, continue; read originals via history.txt line refs in <penro_directory>.',
  ],
  schema: schema(),
};

const ALLOWED_TOOL_KEYS = new Set(['action', 'queries', 'changes']);

/** Validate shared `penro_context` envelope & mutually exclusive fields across host adapters. */
export function validatePenroContextArgs(args: unknown): 'find' | 'replace' {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw Error('Invalid penro_context arguments: expected an object with action ("find" or "replace").');
  }
  const record = args as Record<string, unknown>;
  const unexpected = Object.keys(record).filter((key) => !ALLOWED_TOOL_KEYS.has(key));
  if (unexpected.length) {
    const shown = unexpected
      .slice(0, 3)
      .map((key) => JSON.stringify(key.length > 48 ? key.slice(0, 48) + '...' : key));
    const more = unexpected.length > 3 ? `, +${unexpected.length - 3} more` : '';
    throw Error(
      `Invalid penro_context arguments: unexpected field(s) ${shown.join(', ')}${more} (allowed: action, queries, changes).`,
    );
  }
  if (record.action === 'find') {
    if (record.changes !== undefined) {
      throw Error(
        'Invalid penro_context arguments: omit "changes" when action is "find" (pass only action and queries).',
      );
    }
    return 'find';
  }
  if (record.action === 'replace') {
    if (record.queries !== undefined) {
      throw Error(
        'Invalid penro_context arguments: omit "queries" when action is "replace" (pass only action and changes).',
      );
    }
    return 'replace';
  }
  throw Error('Invalid penro_context action: expected "find" or "replace".');
}
