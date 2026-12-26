const id = { type: 'string', pattern: '^[rx][0-9]{6,}$' };
const string = { type: 'string', minLength: 1 };
function object(properties: Record<string, unknown>, required: string[]) {
  return { type: 'object', properties, required, additionalProperties: false };
}
const correctionFields = {
  correction: { type: 'boolean', description: 'Omit unless experimental preset. Append a factual correction to one summary at the tail.' },
  override: { type: 'boolean', description: 'Omit unless experimental preset. Permit a non-shrinking in-place summary rewrite.' },
};
function schema() {
  const fields = {
    start_id: id,
    end_id: id,
    text: { anyOf: [string, { type: 'null' }] },
    ...correctionFields,
  };
  return object(
    {
      action: { type: 'string', enum: ['find', 'replace'] },
      queries: {
        type: 'array',
        minItems: 1,
        maxItems: 8,
        items: string,
        description: 'For action="find" only. Omit this field when action="replace".',
      },
      changes: {
        type: 'array',
        minItems: 1,
        items: object(fields, ['start_id', 'text']),
        description: 'For action="replace" only. Omit this field when action="find".',
      },
    },
    ['action'],
  );
}
export const tool = {
  description:
    'Find current complete groups with action="find" and queries (1–8 literals; omit changes). Replace disjoint completed ranges with action="replace" and changes (compact effective-state text, or null to delete; omit queries). Omit end_id for one group. To fold non-adjacent summaries, pass text: null on the earlier summary and reconciled text on the later span in the same call. Originals indexed in <=2K-token spans in history.txt via <penro_directory>. Call alone; success leaves a receipt.',
  schema: schema(),
};

const ALLOWED_TOOL_KEYS: ReadonlySet<string> = new Set(['action', 'queries', 'changes']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const own = (record: Record<string, unknown>, key: string): unknown =>
  Object.hasOwn(record, key) ? record[key] : undefined;

function isEmptyDirectionalField(value: unknown): boolean {
  return value === undefined || value === null || (Array.isArray(value) && value.length === 0);
}

/** Validate shared `penro_context` envelope & mutually exclusive fields across host adapters. */
export function validatePenroContextArgs(args: unknown): 'find' | 'replace' {
  if (!isRecord(args)) {
    throw Error('Invalid penro_context arguments: expected an object with action ("find" or "replace").');
  }
  const unexpected = Object.keys(args).filter((key) => !ALLOWED_TOOL_KEYS.has(key));
  if (unexpected.length) {
    const shown = unexpected
      .slice(0, 3)
      .map((key) => JSON.stringify(key.length > 48 ? key.slice(0, 48) + '...' : key));
    const more = unexpected.length > 3 ? `, +${unexpected.length - 3} more` : '';
    throw Error(
      `Invalid penro_context arguments: unexpected field(s) ${shown.join(', ')}${more} (allowed: action, queries, changes).`,
    );
  }
  const action = own(args, 'action');
  if (action !== 'find' && action !== 'replace') {
    throw Error('Invalid penro_context action: expected "find" or "replace".');
  }
  const [needed, extra] =
    action === 'find' ? (['queries', 'changes'] as const) : (['changes', 'queries'] as const);
  if (!isEmptyDirectionalField(own(args, extra))) {
    if (isEmptyDirectionalField(own(args, needed))) {
      throw Error(`Invalid penro_context arguments: action="${action}" requires "${needed}", not "${extra}".`);
    }
    throw Error(
      `Invalid penro_context arguments: omit "${extra}" when action is "${action}" (pass only action and ${needed}).`,
    );
  }
  return action;
}
