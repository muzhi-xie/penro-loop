import type { ContentBlock, MessageContent } from './messages.ts';

/** Visible plain text extracted from text blocks, or the literal string unchanged. */
export function textBlocks(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content)
    if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
      parts.push(block.text);
  return parts.join('\n');
}

/** Text alone can never prove a receipt; strict hosts use internal provenance instead. */
export function looksLikeReceipt(content: unknown): boolean {
  return /^\s*<penro_receipt>[^<>]+<\/penro_receipt>\s*$/.test(textBlocks(content));
}

export function firstToolCall(content: MessageContent): { name: string; arguments?: unknown } | undefined {
  if (!Array.isArray(content)) return undefined;
  const call = content.find(
    (block): block is Extract<ContentBlock, { type: 'tool_call' }> =>
      Boolean(block) && typeof block === 'object' && block.type === 'tool_call',
  );
  return call ? { name: String(call.name ?? ''), arguments: call.arguments } : undefined;
}

/** Visible text shared by token estimates and literal lookup. */
export function visibleContent(content: MessageContent): string {
  if (typeof content === 'string') return content;
  return content
    .flatMap((block) => {
      if (!block || typeof block !== 'object') return [];
      if (block.type === 'text') return [String(block.text ?? '')];
      if (block.type === 'tool_call') {
        const args = block.arguments;
        const text = typeof args === 'string' ? args : args === undefined ? '' : JSON.stringify(args);
        return [`${String(block.name ?? '')} ${text}`.trimEnd()];
      }
      if (block.type === 'tool_result') {
        const nested = block.content;
        return [
          typeof nested === 'string' || Array.isArray(nested)
            ? visibleContent(nested)
            : nested === undefined
              ? ''
              : JSON.stringify(nested),
        ];
      }
      return [];
    })
    .join('\n');
}
