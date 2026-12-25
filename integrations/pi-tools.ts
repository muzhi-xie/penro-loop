import { formatHits } from '../src/lookup.ts';
import type { PenroLoop, Replacement, ToolOutput } from '../src/spi.ts';

type Host = Record<string, any>;

export function toolText(parts: Host[]) {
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
  return {
    content: [{ type: 'text', text: preview }, ...parts.filter((b) => b.type !== 'text')],
  };
}

export function findResult(core: PenroLoop, callId: string, queries: string[]) {
  const self = core.view().find((n) => n.messages?.some((m) => m.calls?.includes(callId)));
  const text = `self_id: ${self?.id ?? 'unavailable'}\n${formatHits(core.find(queries)) || 'No matching current groups.'}`;
  return {
    content: [{ type: 'text', text }],
    details: { status: 'context_lookup', self_id: self?.id },
  };
}

export function replacementAction(core: PenroLoop, changes: Replacement[], receipt: string) {
  const isCorrection = core.preset === 'experimental' && Object.hasOwn(changes[0], 'correction') && changes[0].correction;
  return isCorrection ? 'Correction' : receipt.replace(/\s+/g, ' ').slice(0, 40);
}

export function replacementResult(result: { receipt: string; commit: string }) {
  return {
    content: [{ type: 'text', text: result.receipt }],
    details: { status: 'replaced', commit: result.commit },
  };
}
