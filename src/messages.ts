import { looksLikeReceipt } from './content.ts';

/** Standard content blocks accepted by the public SPI; host adapters translate provider dialects here. */
export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; name: string; arguments?: unknown }
  | { type: 'tool_result'; content: MessageContent }
  | { type: 'thinking'; text?: string }
  | { type: string; [key: string]: unknown };

/** Plain strings are always literal text; structured blocks must be passed as an array. */
export type MessageContent = string | ContentBlock[];

/** Public message facts. Provider-specific objects stay in the host. */
export interface Message {
  id: string;
  role: string;
  content: MessageContent;
  calls?: string[];
  resultFor?: string;
  /** Failure of the result identified by resultFor, or per-call flags for batched results. */
  isError?: boolean;
  resultErrors?: Record<string, boolean>;
  replacement?: string;
  /** A slice of a shared host message; host identity itself never changes. */
  part?: string;
  bodyContent?: string;
  callContents?: Record<string, string>;
  resultContents?: Record<string, string>;
  /** Internal provenance: verified host-generated Penro receipt, never user text. */
  receipt?: boolean;
}

export interface Node {
  id: string;
  messages?: Message[];
  text?: string;
  sources: string[];
  complete: boolean;
  commit?: string;
  hostKey?: string;
}

export interface Edit {
  sources: string[];
  replacement: string | null;
  order: number;
  insertAfter?: boolean;
  /** Host branch boundary entry id that created this edit (strict host replay). */
  branch?: string;
  /** Summary target for correction edits, when applicable. */
  target?: string;
  /** Atomic multi-part edit group; either every member applies in order or none does. */
  batch?: string;
}

export interface HostScope {
  /** Ordered host entry IDs on the current root-to-leaf path. */
  branch: string[];
  /** Current host leaf/boundary entry used to attribute newly created edits. */
  boundary?: string;
}

export interface HostReplay {
  strict: boolean;
  scope?: HostScope;
}

export interface State {
  session: string;
  nextId: number;
  nodes: Record<string, Node>;
  base: string[];
  edits: Edit[];
  omittedCalls?: string[];
  /** Successful self-consuming calls, mapped to their independent receipt text. */
  receipts?: Record<string, string>;
  /** Internal provenance for receipts (creation branch/target), never inferred from text. */
  receiptMeta?: Record<string, { branch?: string; target?: string; batch?: string; orders?: number[] }>;
  /** Durable native checkpoint dedupe keys (checkpointId and fallback keys). */
  nativeKeys?: string[];
  /** Strict host replay context at this version/snapshot. */
  strict?: boolean;
  scope?: HostScope;
  commit?: string;
  origin?: {
    directory: string;
    session: string;
    commit?: string;
    through?: string;
    excludedParts?: string[];
  };
}

/** Preserve each host message and actual order; never gather separated fragments. */
export function messageSlices(message: Message): Message[] {
  return [message];
}

export function messageIdentity(message: Message): string {
  return JSON.stringify([message.id, '']);
}

/** A selectable tool block is the smallest contiguous span closing every call it contains. */
export function groupMessages(
  messages: Message[],
  consumedCalls: ReadonlySet<string> = new Set(),
): Message[][] {
  const groups: Message[][] = [];
  let block: Message[] = [];
  const open = new Set<string>();
  for (const message of messages) {
    if (!block.length && !message.calls?.length) {
      groups.push([message]);
      continue;
    }
    block.push(message);
    for (const call of message.calls ?? []) if (!consumedCalls.has(call)) open.add(call);
    const results = message.resultContents
      ? Object.keys(message.resultContents)
      : message.resultFor
        ? [message.resultFor]
        : [];
    for (const result of results) open.delete(result);
    if (!open.size) {
      groups.push(block);
      block = [];
    }
  }
  if (block.length) groups.push(block);
  return groups;
}

export function isComplete(messages: Message[]): boolean {
  const open = new Set<string>();
  for (const message of messages) {
    for (const call of message.calls ?? []) {
      if (open.has(call)) return false;
      open.add(call);
    }
    const results = message.resultContents
      ? Object.keys(message.resultContents)
      : message.resultFor
        ? [message.resultFor]
        : [];
    for (const result of results) if (!open.delete(result)) return false;
  }
  return open.size === 0;
}

/** SPI keeps partial-hit replay; strict host edits require their complete ordered sources. */
export function applyEdit(current: string[], edit: Edit, strict = false): string[] {
  if (edit.insertAfter && edit.replacement) {
    if (strict && edit.target && !current.includes(edit.target)) return current;
    const anchor = current.indexOf(edit.sources[0]);
    return anchor < 0 ? current : current.toSpliced(anchor + 1, 0, edit.replacement);
  }
  if (strict) {
    if (edit.target && !current.includes(edit.target)) return current;
    if (!edit.sources.length) return current;
    const at = current.indexOf(edit.sources[0]);
    if (at < 0 || at + edit.sources.length > current.length) return current;
    for (let i = 0; i < edit.sources.length; i++) if (current[at + i] !== edit.sources[i]) return current;
    if (edit.replacement === null) return current.toSpliced(at, edit.sources.length);
    return current.toSpliced(at, edit.sources.length, edit.replacement);
  }
  const sources = new Set(edit.sources);
  const remaining: string[] = [];
  let insertion = -1;
  for (const id of current) {
    if (sources.has(id)) {
      if (insertion < 0) insertion = remaining.length;
    } else remaining.push(id);
  }
  if (insertion < 0) return current;
  if (edit.replacement) remaining.splice(insertion, 0, edit.replacement);
  return remaining;
}

export function editAllowed(edit: Edit, replay?: HostReplay): boolean {
  if (!replay?.strict) return true;
  if (edit.branch) return Boolean(replay.scope?.branch.includes(edit.branch));
  return !replay.scope;
}

export function replayEdits(state: State, replay?: HostReplay): { ids: string[]; edits: Edit[] } {
  const ctx = replay ?? (state.strict ? { strict: true, scope: state.scope } : undefined);
  const activeNative = state.edits.filter((edit) => {
    if (!editAllowed(edit, ctx) || !edit.replacement || !edit.sources.length) return false;
    const node = state.nodes[edit.replacement];
    return node?.text !== undefined && node.hostKey !== undefined;
  });
  const skippedByNative = (edit: Edit) => {
    const node = edit.replacement ? state.nodes[edit.replacement] : undefined;
    return (
      node?.text !== undefined &&
      activeNative.some(
        (native) =>
          native !== edit &&
          native.replacement !== edit.replacement &&
          !native.sources.includes(edit.replacement!) &&
          edit.sources.some((source) => native.sources.includes(source)),
      )
    );
  };
  const completeInFlow = (preFlow: string[], edit: Edit): boolean => {
    if (!editAllowed(edit, ctx) || skippedByNative(edit)) return false;
    if (ctx?.strict && edit.target && !preFlow.includes(edit.target)) return false;
    if (edit.insertAfter) return Boolean(edit.replacement) && edit.sources.length > 0 && preFlow.includes(edit.sources[0]);
    if (!edit.sources.length) return false;
    const at = preFlow.indexOf(edit.sources[0]);
    if (at < 0 || at + edit.sources.length > preFlow.length) return false;
    return edit.sources.every((source, index) => preFlow[at + index] === source);
  };
  let flow = [...state.base];
  const applied: Edit[] = [];
  const seenBatches = new Set<string>();
  for (const edit of state.edits) {
    if (edit.batch !== undefined && ctx?.strict) {
      if (seenBatches.has(edit.batch)) continue;
      seenBatches.add(edit.batch);
      const members = state.edits.filter((candidate) => candidate.batch === edit.batch);
      const preFlow = [...flow];
      if (!members.length || !members.every((member) => completeInFlow(preFlow, member))) continue;
      for (const member of members) {
        flow = applyEdit(flow, member, Boolean(ctx?.strict));
        applied.push(member);
      }
      continue;
    }
    if (!editAllowed(edit, ctx)) continue;
    if (skippedByNative(edit)) continue;
    const next = applyEdit(flow, edit, Boolean(ctx?.strict));
    if (next === flow) continue;
    flow = next;
    applied.push(edit);
  }
  return { ids: flow, edits: applied };
}

/** Replay accepted replacements on the supplied host list. */
export function currentIds(state: State, replay?: HostReplay): string[] {
  return replayEdits(state, replay).ids;
}

export function isExplicitUserRequest(message: Message): boolean {
  return message.role === 'user' && message.receipt !== true && !looksLikeReceipt(message.content);
}

export function isAmbiguousReceipt(message: Message): boolean {
  return message.role === 'user' && message.receipt !== true && looksLikeReceipt(message.content);
}

export function isProtectedRequest(message: Message): boolean {
  return isExplicitUserRequest(message) || isAmbiguousReceipt(message);
}

export function isReceiptGroup(messages: readonly Message[] | undefined): boolean {
  return Boolean(messages?.length) && messages!.every((message) => message.receipt === true);
}

/** Protect trailing receipt-shaped user groups and the last explicit request before them. */
export function protectedRequestIds(groups: readonly { id: string; messages?: Message[] }[]): Set<string> {
  const protectedIds = new Set<string>();
  for (let index = groups.length - 1; index >= 0; index--) {
    const messages = groups[index].messages;
    if (!messages?.length || isReceiptGroup(messages)) continue;
    if (messages.some(isExplicitUserRequest)) {
      protectedIds.add(groups[index].id);
      break;
    }
    if (messages.some(isAmbiguousReceipt)) protectedIds.add(groups[index].id);
  }
  return protectedIds;
}

export function selectRange(current: string[], start: string, end: string): string[] {
  const first = current.indexOf(start);
  const last = end === '@end' ? current.length - 1 : current.indexOf(end);
  const missing = [
    ...(first < 0 ? [`start_id=${JSON.stringify(start)}`] : []),
    ...(last < 0 && end !== '@end' ? [`end_id=${JSON.stringify(end)}`] : []),
  ];
  if (missing.length) {
    throw new Error(
      `Not in the current message list: ${missing.join(', ')}. Use find again and choose current IDs; IDs that remain only in history are not selectable.`,
    );
  }
  if (last < first) {
    throw new Error(
      `end_id=${JSON.stringify(end)} comes before start_id=${JSON.stringify(start)} in current representation order. Choose the start before or at the end.`,
    );
  }
  return current.slice(first, last + 1);
}

/** Resolve source references for readers without changing the current list. */
export function sourceMessages(state: State, id: string): Message[] {
  const node = state.nodes[id];
  if (!node) throw new Error(`Unknown message node: ${id}`);
  return node.messages ?? node.sources.flatMap((source) => sourceMessages(state, source));
}
