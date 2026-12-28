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
  /** Per-occurrence receipts for hosts that reuse tool IDs. */
  receiptByMessage?: Record<string, string>;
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

// Adapter-only projection hints. Neither cloned archive facts nor isComplete()
// should mistake a missing result for a successful execution.
const projectedCalls = new WeakMap<Message, string[]>();

/** Opt in only for hosts that finish each tool batch before the next assistant turn. */
export function separateToolBatches(messages: Message[]): void {
  let laterTurn = false;
  const results = new Set<string>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.resultFor) results.add(message.resultFor);
    // A retry can be the first kept message of a native checkpoint, before
    // another assistant exists. Do not discard real results across interleaved
    // user text: only a new assistant takes ownership of subsequent results.
    if (message.role === 'user') laterTurn = true;
    if (message.role !== 'assistant') continue;
    projectedCalls.delete(message);
    if (laterTurn && message.calls?.length) {
      const paired = message.calls.filter(id => results.delete(id));
      if (paired.length !== message.calls.length) projectedCalls.set(message, paired);
    }
    // A result cannot also satisfy an earlier batch that reused its ID.
    results.clear();
    laterTurn = true;
  }
}

/** A selectable tool block is the smallest contiguous span closing every call it contains. */
export function groupMessages(
  messages: Message[],
  consumedMessages: ReadonlySet<string> = new Set(),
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
    if (!consumedMessages.has(message.id)) {
      for (const call of projectedCalls.get(message) ?? message.calls ?? []) open.add(call);
    }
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

/** Accepted replacements remain in force when the host retains only some sources. */
export function applyEdit(current: string[], edit: Edit): string[] {
  if (edit.insertAfter && edit.replacement) {
    const anchor = current.indexOf(edit.sources[0]);
    return anchor < 0 ? current : current.toSpliced(anchor + 1, 0, edit.replacement);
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

/** Replay accepted replacements on the supplied host list. */
export function currentIds(state: State): string[] {
  return state.edits.reduce(applyEdit, [...state.base]);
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
  const original = state.nodes[id];
  if (!original) throw new Error(`Unknown message node: ${id}`);
  if (original.messages) return original.messages;
  // Iterative left-to-right traversal avoids call-stack limits and per-level array allocations on deep fold DAGs.
  const result: Message[] = [];
  const stack = [id];
  while (stack.length) {
    const key = stack.pop()!;
    const node = state.nodes[key];
    if (!node) throw new Error(`Unknown message node: ${key}`);
    if (node.messages) {
      for (const message of node.messages) result.push(message);
    } else {
      for (let i = node.sources.length - 1; i >= 0; i--) stack.push(node.sources[i]);
    }
  }
  return result;
}
