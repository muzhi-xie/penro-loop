import type { Usage } from '../src/spi.ts';
import type { AnthropicUsage } from './anthropic-translate.ts';

type ToolCall = { id: string; name: string };

export interface ObservedResponse {
  usage?: Usage;
  toolCalls: ToolCall[];
  stopReason?: string;
  completed: boolean;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function toolCall(block: unknown): ToolCall | undefined {
  if (object(block) && block.type === 'tool_use' &&
      typeof block.id === 'string' && typeof block.name === 'string')
    return { id: block.id, name: block.name };
}

function merge(counts: AnthropicUsage, usage: unknown) {
  if (!object(usage)) return;
  for (const field of [
    'input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens',
  ] as const) {
    const value = usage[field];
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 &&
        (value > 0 || !counts[field])) counts[field] = value;
  }
}

function usageOf(counts: AnthropicUsage): Usage | undefined {
  if (!Object.keys(counts).length) return;
  const cached = counts.cache_read_input_tokens;
  const input = (counts.input_tokens ?? 0) + (counts.cache_creation_input_tokens ?? 0) + (cached ?? 0);
  if (!Number.isSafeInteger(input)) return;
  return {
    input, output: counts.output_tokens ?? 0,
    ...(cached !== undefined || input > 0 ? { cached: cached ?? 0 } : {}),
  };
}

export class AnthropicSseTap {
  private readonly decoder = new TextDecoder();
  private readonly counts: AnthropicUsage = {};
  private readonly observed: ObservedResponse = { toolCalls: [], completed: false };
  private readonly onToolCall?: (call: ToolCall) => void;
  private chunks: string[] = [];
  private carry = '';
  private errored = false;

  constructor(onToolCall?: (call: ToolCall) => void) {
    this.onToolCall = onToolCall;
  }

  push(chunk: Uint8Array | string): void {
    const text = typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true });
    if (!text) return;
    const window = this.carry + text;
    let pos = 0;
    for (const match of window.matchAll(/\r?\n\r?\n/g)) {
      this.chunks.push(window.slice(pos, match.index));
      const frame = this.chunks.join('');
      this.chunks = [];
      this.frame(frame);
      pos = match.index + match[0].length;
    }
    // Only a proper delimiter prefix can participate in the next scan.
    const rem = window.slice(pos);
    this.carry = rem.slice(-3).match(/\r?\n\r?$|\r$/)?.[0] ?? '';
    if (rem.length > this.carry.length) this.chunks.push(rem.slice(0, rem.length - this.carry.length));
  }

  private frame(frame: string) {
    let event = '';
    const lines: string[] = [];
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      if (line.startsWith('data:')) lines.push(line.slice(5).trimStart());
    }
    if (!lines.length) return;
    let data: unknown;
    try {
      data = JSON.parse(lines.join('\n'));
    } catch {
      return;
    }
    if (this.errored || !object(data)) return;
    if ((data.type ?? event) === 'error' || Boolean(data.error)) {
      this.errored = true;
      this.observed.completed = false;
      return;
    }
    switch (data.type ?? event) {
      case 'content_block_start': {
        const call = toolCall(data.content_block);
        if (call) {
          this.observed.toolCalls.push(call);
          this.onToolCall?.(call);
        }
        break;
      }
      case 'message_start':
        if (object(data.message)) merge(this.counts, data.message.usage);
        break;
      case 'message_delta':
        merge(this.counts, data.usage);
        if (object(data.delta) && typeof data.delta.stop_reason === 'string')
          this.observed.stopReason = data.delta.stop_reason;
        break;
      case 'message_stop':
        this.observed.completed = true;
        break;
    }
  }

  finish(): ObservedResponse {
    this.push(this.decoder.decode());
    if (this.chunks.length || this.carry) {
      this.frame(this.chunks.join('') + this.carry);
      this.chunks = [];
      this.carry = '';
    }
    if (!this.errored && (this.observed.completed || this.observed.stopReason))
      this.observed.usage = usageOf(this.counts);
    return this.observed;
  }
}

export function parseAnthropicJsonResponse(payload: unknown): ObservedResponse {
  if (!object(payload) || payload.type === 'error' || payload.error)
    return { toolCalls: [], completed: false };
  const counts: AnthropicUsage = {};
  merge(counts, payload.usage);
  const toolCalls: ToolCall[] = [];
  if (Array.isArray(payload.content)) {
    for (const block of payload.content) {
      const call = toolCall(block);
      if (call) toolCalls.push(call);
    }
  }
  return {
    completed: true, toolCalls, usage: usageOf(counts),
    ...(typeof payload.stop_reason === 'string' ? { stopReason: payload.stop_reason } : {}),
  };
}
