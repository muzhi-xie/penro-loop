import { findOpenCallNode, formatLookupText } from '../src/lookup.ts';
import type { Node, PenroLoop, ToolOutput } from '../src/spi.ts';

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

export function toolOutput(event: Host, text: string, paper = false): ToolOutput {
  const input = event.input && typeof event.input === 'object' ? event.input : undefined;
  if (paper) {
    return {
      toolName: event.toolName,
      path: input?.path,
      command: input?.command,
      isError: event.isError,
      text,
    };
  }
  const path =
    typeof input?.path === 'string'
      ? input.path
      : typeof input?.file_path === 'string'
        ? input.file_path
        : undefined;
  const command =
    typeof input?.command === 'string'
      ? input.command
      : typeof input?.cmd === 'string'
        ? input.cmd
        : undefined;
  return {
    toolName: event.toolName,
    path,
    command,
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

export function findResult(core: PenroLoop, callId: string, queries: string[], nodes: readonly Node[] = core.view()) {
  const self = findOpenCallNode(nodes, callId);
  const text = formatLookupText(self?.id, core.find(queries));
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
