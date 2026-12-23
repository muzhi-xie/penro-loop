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
