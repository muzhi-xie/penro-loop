import { formatHits } from '../src/lookup.ts';
import type { PenroLoop, ToolOutput } from '../src/spi.ts';

type Host = Record<string, any>;

export function toolText(parts: Host[]) {
  if (parts.length === 1 && parts[0]?.type === 'text') {
    const text = parts[0].text;
    if (typeof text === 'string') return text;
  }
  return parts
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
}

export function toolOutput(event: Host, text: string): ToolOutput {
  return {
    toolName: event.toolName,
    path: event.input?.path,
    command: event.input?.command,
    isError: event.isError,
    text,
  };
}

export function previewResult(parts: Host[], preview: string) {
  const content: Host[] = [{ type: 'text', text: preview }];
  parts.forEach((part) => {
    if (part.type !== 'text') content.push(part);
  });
  return { content };
}

export function findResult(core: PenroLoop, callId: string, queries: string[]) {
  const self = core.view().find((n) => n.messages?.some((m) => m.calls?.includes(callId)));
  const text = `self_id: ${self?.id ?? 'unavailable'}\n${formatHits(core.find(queries)) || 'No matching current groups.'}`;
  return {
    content: [{ type: 'text', text }],
    details: { status: 'context_lookup', self_id: self?.id },
  };
}

export function replacementResult(result: { receipt: string; commit: string }) {
  return {
    content: [{ type: 'text', text: result.receipt }],
    details: { status: 'replaced', commit: result.commit },
  };
}
