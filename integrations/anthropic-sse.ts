import type { Usage } from '../src/spi.ts';
import type { AnthropicUsage } from './anthropic-translate.ts';

export interface ObservedToolCall {
  id: string;
  name: string;
}

export interface ObservedResponse {
  usage?: Usage;
  toolCalls: ObservedToolCall[];
  stopReason?: string;
  completed: boolean;
  errored: boolean;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function extractToolCall(block: unknown): ObservedToolCall | undefined {
  if (
    isObject(block) &&
    block.type === 'tool_use' &&
    typeof block.id === 'string' &&
    block.id.length > 0 &&
    typeof block.name === 'string' &&
    block.name.length > 0
  ) {
    return { id: block.id, name: block.name };
  }
  return undefined;
}

function mergeUsage(target: AnthropicUsage, raw: unknown): void {
  if (!isObject(raw)) return;
  for (const field of [
    'input_tokens',
    'cache_read_input_tokens',
    'cache_creation_input_tokens',
    'output_tokens',
  ] as const) {
    const value = raw[field];
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && (value > 0 || target[field] === undefined)) {
      target[field] = value;
    }
  }
}

export function anthropicUsageToPenro(counts: AnthropicUsage): Usage | undefined {
  if (!Object.keys(counts).length) return undefined;
  const cached = counts.cache_read_input_tokens;
  const input = (counts.input_tokens ?? 0) + (counts.cache_creation_input_tokens ?? 0) + (cached ?? 0);
  if (!Number.isSafeInteger(input) || input < 0) return undefined;
  return {
    input,
    output: counts.output_tokens ?? 0,
    ...(cached !== undefined || input > 0 ? { cached: cached ?? 0 } : {}),
  };
}

/**
 * Passive zero-buffering tap for Anthropic Messages SSE streams.
 * Observes usage, tool_use IDs, stop_reason, completion, and mid-stream error frames
 * across arbitrary chunk boundaries without altering upstream bytes.
 */
export class AnthropicSseTap {
  private readonly decoder = new TextDecoder();
  private readonly counts: AnthropicUsage = {};
  private readonly observed: ObservedResponse = { toolCalls: [], completed: false, errored: false };
  private readonly onToolCall?: (call: ObservedToolCall) => void;
  private chunks: string[] = [];
  private carry = '';

  constructor(onToolCall?: (call: ObservedToolCall) => void) {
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
      this.parseFrame(frame);
      pos = match.index + match[0].length;
    }
    const rem = window.slice(pos);
    this.carry = rem.slice(-3).match(/\r?\n\r?$|\r$/)?.[0] ?? '';
    if (rem.length > this.carry.length) {
      this.chunks.push(rem.slice(0, rem.length - this.carry.length));
    }
  }

  private parseFrame(frame: string): void {
    let eventName = '';
    const dataLines: string[] = [];
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (!dataLines.length) return;
    let data: unknown;
    try {
      data = JSON.parse(dataLines.join('\n'));
    } catch {
      return;
    }
    if (this.observed.errored || !isObject(data)) return;
    const kind = typeof data.type === 'string' ? data.type : eventName;
    if (kind === 'error' || Boolean(data.error)) {
      this.observed.errored = true;
      this.observed.completed = false;
      this.observed.stopReason = undefined;
      return;
    }
    switch (kind) {
      case 'content_block_start': {
        const call = extractToolCall(data.content_block);
        if (call) {
          this.observed.toolCalls.push(call);
          this.onToolCall?.(call);
        }
        break;
      }
      case 'message_start':
        if (isObject(data.message)) mergeUsage(this.counts, data.message.usage);
        break;
      case 'message_delta':
        mergeUsage(this.counts, data.usage);
        if (isObject(data.delta) && typeof data.delta.stop_reason === 'string') {
          this.observed.stopReason = data.delta.stop_reason;
        }
        break;
      case 'message_stop':
        this.observed.completed = true;
        this.observed.usage = anthropicUsageToPenro(this.counts);
        break;
    }
  }

  get isCompleted(): boolean {
    return this.observed.completed && !this.observed.errored;
  }

  snapshot(): ObservedResponse {
    return {
      ...this.observed,
      toolCalls: [...this.observed.toolCalls],
    };
  }

  finish(): ObservedResponse {
    this.push(this.decoder.decode());
    if (this.chunks.length || this.carry) {
      this.parseFrame(this.chunks.join('') + this.carry);
      this.chunks = [];
      this.carry = '';
    }
    if (!this.observed.errored && this.observed.completed) {
      this.observed.usage = anthropicUsageToPenro(this.counts);
    }
    return this.observed;
  }
}

/** Observe a non-streaming HTTP 200 Anthropic Messages JSON response. */
export function observeAnthropicJson(body: unknown): ObservedResponse {
  if (!isObject(body) || body.type === 'error' || Boolean(body.error)) {
    return { toolCalls: [], completed: false, errored: true };
  }
  const counts: AnthropicUsage = {};
  mergeUsage(counts, body.usage);
  const toolCalls: ObservedToolCall[] = [];
  if (Array.isArray(body.content)) {
    for (const block of body.content) {
      const call = extractToolCall(block);
      if (call) toolCalls.push(call);
    }
  }
  const stopReason = typeof body.stop_reason === 'string' && body.stop_reason.length > 0 ? body.stop_reason : undefined;
  const completed = body.type === 'message' && Boolean(stopReason);
  return {
    usage: completed ? anthropicUsageToPenro(counts) : undefined,
    toolCalls,
    stopReason,
    completed,
    errored: false,
  };
}
