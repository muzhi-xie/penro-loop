export type ContentBlock = { type: string; [key: string]: unknown };

/** A parsed JSON array is a block list only when every item is an object with a string type. */
export function isBlockArray(value: unknown): value is ContentBlock[] {
  return (
    Array.isArray(value) &&
    value.every(
      (block) =>
        block !== null &&
        typeof block === 'object' &&
        !Array.isArray(block) &&
        typeof (block as { type?: unknown }).type === 'string',
    )
  );
}

export function parseBlockArray(content: string): ContentBlock[] | undefined {
  if (!content.trimStart().startsWith('[')) return undefined;
  try {
    const value: unknown = JSON.parse(content);
    return isBlockArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Visible text shared by token estimates and literal lookup. */
export function visibleContent(content: string): string {
  const blocks = parseBlockArray(content);
  if (!blocks) return content;
  return blocks
    .flatMap((block) => {
      if (block.type === 'text') return [String(block.text ?? '')];
      if (block.type === 'toolCall' || block.type === 'tool-call') {
        const args = block.arguments;
        const text = typeof args === 'string' ? args : args === undefined ? '' : JSON.stringify(args);
        return [`${String(block.name ?? '')} ${text}`.trimEnd()];
      }
      if (block.type === 'tool-result' || block.type === 'tool_result') {
        const nested = block.content;
        return [
          visibleContent(
            typeof nested === 'string' ? nested : nested === undefined ? '' : JSON.stringify(nested),
          ),
        ];
      }
      return [];
    })
    .join('\n');
}
