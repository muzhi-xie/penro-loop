import type { PenroLoop } from '../src/spi.ts';
import { textBlocks } from '../src/content.ts';
import { isPrefixBoundOpenAIModel, qualifyModelId } from '../src/policy-types.ts';

type Host = Record<string, any>;

const OPENAI_RESPONSES_APIS = new Set([
  'openai-responses',
  'openai-codex-responses',
  'azure-openai-responses',
]);

const OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH = 64;
const KNOWN_MODEL_ID_RE = /^(?:chat:)?(?:gpt-|o[1-9](?:$|-|\.)|claude-|gemini-|deepseek-)/i;
const PI_IMAGE_PLACEHOLDERS = new Set([
  'Image reading is disabled.',
  '(image omitted: model does not support images)',
  '(see attached image)',
]);

const MAP_HEADER = 'Current context map (in order; K = thousand tokens):';
const MAP_FOOTER =
  'Use listed IDs directly when clear; use penro_context find if you need exact inner boundaries inside a work block or prior-user range.';
const MAP_EARLIER = 'Earlier groups: use penro_context find for exact boundaries.';
const MAP_ROW_RE =
  /^([rx]\d+(?:\.\.[rx]\d+)?)  (user|summary|work(?: \(keep\))?|prior-user-msgs \(\d+\))  (\d+\.\dK)(?:  .*)?$/;

export type TailAnchor =
  | { kind: 'tool_call_id'; value: string; hasTrailingSystem?: boolean }
  | { kind: 'user_text'; value: string; textParts: string[]; hasNonText: boolean; hasTrailingSystem?: boolean }
  | { kind: 'user_image_only'; hasTrailingSystem?: boolean };

export interface PendingInstructionsNotice {
  core: PenroLoop;
  rawText: string;
  instructionsText: string;
  provider: string;
  modelId: string;
  api: string;
  sessionId: string;
  requestsAtCreate: number;
  tailAnchor?: TailAnchor;
  injected: boolean;
}

function clampPromptCacheKey(key: string): string {
  const chars = Array.from(key);
  return chars.length <= OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH
    ? key
    : chars.slice(0, OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH).join('');
}

function exactBareModel(model: string): string {
  const trimmed = model.trim().toLowerCase();
  const slash = trimmed.lastIndexOf('/');
  const bare = (slash >= 0 ? trimmed.slice(slash + 1) : trimmed).replace(/\[[0-9]+[km]\]$/, '');
  return bare.replace(/^chat:/, '');
}

/**
 * GPT-6.2+ OpenAI Responses appends top-level `instructions` after `input[]` and
 * excludes it from prefix-bound reasoning hash checks, so one-turn notices can
 * live there without triggering `prefix_mismatch` drops on removal.
 */
export function usesOpenAIResponsesInstructionsNotice(model?: Host): boolean {
  if (typeof model?.api !== 'string' || !OPENAI_RESPONSES_APIS.has(model.api)) return false;
  const id = typeof model?.id === 'string' ? model.id : undefined;
  const provider = typeof model?.provider === 'string' ? model.provider : undefined;
  return isPrefixBoundOpenAIModel(qualifyModelId(provider, id));
}

/**
 * Capture the originating foreground turn's tail message anchor (tool call ID or
 * user text) so `before_provider_request` can verify that the outgoing payload
 * belongs to this exact context projection rather than a background/unrelated call.
 */
export function extractTailAnchor(messages: readonly Host[]): TailAnchor | undefined {
  let hasTrailingSystem = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg || typeof msg !== 'object') continue;
    if (msg.role === 'system') {
      hasTrailingSystem = true;
      continue;
    }
    if (msg.role === 'toolResult' && typeof msg.toolCallId === 'string' && msg.toolCallId) {
      const [callId] = msg.toolCallId.split('|');
      if (callId) return { kind: 'tool_call_id', value: callId, hasTrailingSystem };
    }
    if (msg.role === 'user' || msg.role === 'custom') {
      const text = textBlocks(msg.content).trim();
      const parts = Array.isArray(msg.content) ? msg.content : [];
      const hasNonText = Array.isArray(msg.content)
        ? parts.some((p: Host) => p && typeof p === 'object' && p.type !== 'text')
        : false;
      if (!text) {
        return hasNonText ? { kind: 'user_image_only', hasTrailingSystem } : undefined;
      }
      const textParts = Array.isArray(msg.content)
        ? parts
            .filter((p: Host) => p && typeof p === 'object' && p.type === 'text' && typeof p.text === 'string')
            .map((p: Host) => p.text.trim())
            .filter(Boolean)
        : [text];
      return {
        kind: 'user_text',
        value: text,
        textParts: textParts.length ? textParts : [text],
        hasNonText,
        hasTrailingSystem,
      };
    }
  }
  return undefined;
}

function inputItemTextParts(item: Host): string[] {
  if (typeof item.content === 'string') {
    const trimmed = item.content.trim();
    return trimmed ? [trimmed] : [];
  }
  if (!Array.isArray(item.content)) return [];
  const parts: string[] = [];
  for (const part of item.content) {
    if (part && typeof part === 'object' && typeof part.text === 'string') {
      const trimmed = part.text.trim();
      if (trimmed) parts.push(trimmed);
    }
  }
  return parts;
}

function inputItemHasImage(item: Host): boolean {
  return (
    Array.isArray(item.content) &&
    item.content.some(
      (part: unknown) =>
        part &&
        typeof part === 'object' &&
        ((part as Host).type === 'input_image' || (part as Host).type === 'image'),
    )
  );
}

function isToolOutputItem(row: Host): boolean {
  return row.type === 'function_call_output' || row.type === 'custom_tool_call_output';
}

// @signpost pi-responses-trailing-metadata
// Skip trailing Responses control items appended after the last user turn or tool result, and
// only skip trailing developer/system delta messages when the foreground projection itself ended
// with a system delta, so unrelated auxiliary prompts cannot steal a pending foreground notice.
function isTrailingControlItem(item: unknown, allowSystemDelta: boolean): boolean {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const row = item as Host;
  if (
    row.type === 'configuration_update' ||
    row.type === 'additional_tools' ||
    row.type === 'tool_search_call' ||
    row.type === 'tool_search_output'
  ) {
    return true;
  }
  return (
    allowSystemDelta &&
    (row.type === undefined || row.type === 'message') &&
    (row.role === 'developer' || row.role === 'system')
  );
}

function inputMatchesAnchor(input: readonly unknown[], anchor: TailAnchor): boolean {
  let end = input.length - 1;
  while (end >= 0 && isTrailingControlItem(input[end], Boolean(anchor.hasTrailingSystem))) {
    end--;
  }
  if (end < 0) return false;
  if (anchor.kind === 'tool_call_id') {
    // Inspect the contiguous trailing tool-output batch before any trailing host control items.
    for (let i = end; i >= 0; i--) {
      const item = input[i];
      if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
      const row = item as Host;
      if (!isToolOutputItem(row)) return false;
      if (row.call_id === anchor.value) return true;
    }
    return false;
  }
  // For user/custom turns, require the last conversation item before trailing host control items to match.
  const tail = input[end];
  if (!tail || typeof tail !== 'object' || Array.isArray(tail)) return false;
  const row = tail as Host;
  if (row.role !== 'user') return false;
  const parts = inputItemTextParts(row);
  if (anchor.kind === 'user_image_only') {
    const nonPlaceholder = parts.filter((part) => !PI_IMAGE_PLACEHOLDERS.has(part));
    return nonPlaceholder.length === 0 && (inputItemHasImage(row) || parts.length > 0);
  }
  if (
    parts.join('\n') === anchor.value ||
    (parts.length === anchor.textParts.length && parts.every((part, idx) => part === anchor.textParts[idx]))
  ) {
    return true;
  }
  if (!anchor.hasNonText) return false;
  // When the original user message included non-text blocks (e.g. images), allow only
  // exact Pi image-omission placeholders alongside the exact original text blocks.
  const nonPlaceholder = parts.filter((part) => !PI_IMAGE_PLACEHOLDERS.has(part));
  return (
    nonPlaceholder.length === anchor.textParts.length &&
    nonPlaceholder.every((part, idx) => part === anchor.textParts[idx])
  );
}

/**
 * Strip untrusted historical excerpts (user/assistant snippets, summaries, file
 * paths, tool arguments) before placing a notice in OpenAI's developer-level
 * `instructions` channel. Uses a fail-closed whitelist on map rows so only
 * fixed Penro wording, validated group IDs, roles, and numeric sizes enter.
 */
export function sanitizeInstructionsNotice(notice: string): string {
  const lines = notice.split('\n');
  const out: string[] = [];
  let inMap = false;
  for (const line of lines) {
    if (line === MAP_HEADER) {
      inMap = true;
      out.push(line);
      continue;
    }
    if (inMap) {
      if (line === MAP_FOOTER || line === '</penro_notice>') {
        inMap = false;
        out.push(line);
        continue;
      }
      if (line === MAP_EARLIER) {
        out.push(line);
        continue;
      }
      const match = MAP_ROW_RE.exec(line);
      if (match) out.push(`${match[1]}  ${match[2]}  ${match[3]}`);
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

function payloadModelMatches(
  payloadModel: unknown,
  pending: PendingInstructionsNotice,
  activeModel: Host | undefined,
): boolean {
  if (typeof payloadModel !== 'string' || !payloadModel.trim()) return false;
  const expectedBare = exactBareModel(pending.modelId);
  const actualBare = exactBareModel(payloadModel);
  if (pending.api === 'azure-openai-responses') {
    if (actualBare === expectedBare) return true;
    const configuredDeployment =
      typeof activeModel?.deploymentName === 'string' && activeModel.deploymentName.trim()
        ? activeModel.deploymentName.trim()
        : typeof activeModel?.azureDeployment === 'string' && activeModel.azureDeployment.trim()
          ? activeModel.azureDeployment.trim()
          : undefined;
    if (configuredDeployment) return payloadModel.trim() === configuredDeployment;
    // Accept deployment names extending the selected GPT-6.2+ model ID (e.g. gpt-6.2-sol-prod)
    // or opaque aliases (e.g. custom-prod-deployment), while rejecting mismatched model IDs.
    if (actualBare.startsWith(expectedBare + '-')) return true;
    return !KNOWN_MODEL_ID_RE.test(actualBare);
  }
  return isPrefixBoundOpenAIModel(payloadModel) && actualBare === expectedBare;
}

/**
 * Validate destination session, prompt_cache_key, model, API, payload shape,
 * and originating foreground input anchor BEFORE injecting a pending notice.
 * Returns `{ applied: false }` on any mismatch or already-injected attempt so
 * unrelated callbacks never steal or duplicate a foreground notice.
 */
export function applyOpenAIResponsesNotice(
  payload: unknown,
  ctx: Host | undefined,
  pending: PendingInstructionsNotice | undefined,
  activeCore: PenroLoop | undefined,
  currentSessionId: string | undefined,
): { applied: boolean; payload?: Host } {
  if (!pending || pending.injected || pending.core !== activeCore || pending.core.preset === 'paper-v1') {
    return { applied: false };
  }
  if (currentSessionId && pending.sessionId && currentSessionId !== pending.sessionId) {
    return { applied: false };
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { applied: false };
  }
  const record = payload as Host;
  if (!Array.isArray(record.input)) {
    return { applied: false };
  }
  if (
    typeof record.prompt_cache_key === 'string' &&
    record.prompt_cache_key.length > 0 &&
    pending.sessionId &&
    record.prompt_cache_key !== clampPromptCacheKey(pending.sessionId)
  ) {
    return { applied: false };
  }
  // Skip tiny output-capped background refreshes (e.g. Pi's 1-token cache warmer clamped to 16 tokens),
  // which cannot invoke penro_context and must not consume a foreground notice.
  if (typeof record.max_output_tokens === 'number' && record.max_output_tokens <= 16) {
    return { applied: false };
  }
  const activeModel = ctx?.model;
  if (activeModel) {
    const activeProvider = typeof activeModel.provider === 'string' ? activeModel.provider : '';
    if (
      !usesOpenAIResponsesInstructionsNotice(activeModel) ||
      activeModel.id !== pending.modelId ||
      activeModel.api !== pending.api ||
      activeProvider !== pending.provider
    ) {
      return { applied: false };
    }
  }
  if (!payloadModelMatches(record.model, pending, activeModel)) {
    return { applied: false };
  }
  if (!pending.tailAnchor || !inputMatchesAnchor(record.input, pending.tailAnchor)) {
    return { applied: false };
  }
  if (record.instructions !== undefined && typeof record.instructions !== 'string') {
    return { applied: false };
  }
  const existing = typeof record.instructions === 'string' ? record.instructions : '';
  const instructions = existing.length > 0 ? `${existing}\n\n${pending.instructionsText}` : pending.instructionsText;
  return { applied: true, payload: { ...record, instructions } };
}
