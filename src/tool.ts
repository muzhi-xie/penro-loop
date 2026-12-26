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
    start_id: { ...id, description: 'First group ID in current order.' },
    end_id: { ...id, description: 'Inclusive last group ID. Omit for one group.' },
    text: {
      anyOf: [string, { type: 'null' }],
      description: 'Concise plain-text summary, or null to delete the range.',
    },
    ...correctionFields,
  };
  return object(
    {
      action: { type: 'string', enum: ['find', 'replace'], description: 'find to search; replace to compact or delete.' },
      queries: {
        type: 'array',
        minItems: 1,
        maxItems: 8,
        items: string,
        description: 'find only: 1–8 case-sensitive literals. Returns IDs, token estimates and excerpts for any match.',
      },
      changes: {
        type: 'array',
        minItems: 1,
        items: object(fields, ['start_id', 'text']),
        description: 'replace only: use current IDs. Exclude the latest request. To fold separated summaries, delete the earlier one and merge its facts into the later one in this call.',
      },
    },
    ['action'],
  );
}
export const tool = {
  description:
    'Find complete groups in the current context or condense disjoint ranges of obsolete work. Use for a penro_notice cleanup or folding call, or clearly obsolete work; skip if finishing soon or too little is obsolete. Call alone. For find, omit changes. For replace, omit queries. A successful replace leaves a receipt.',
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
