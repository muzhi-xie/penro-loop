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
  /**
   * Set only when a host prunes a tool result or offloads an image without
   * changing semantics. Omitted or false means same-ID changes are edits.
   */
  representationDowngrade?: boolean;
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
    if (message.replacement) {
      if (block.length) {
        groups.push(block);
        block = [];
        open.clear();
      }
      groups.push([message]);
      continue;
    }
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
  let current = [...state.base];
  const bySource = new Map<string, Edit>();
  const replacements = new Set<string>();
  function flush() {
    if (!bySource.size) return;
    const next: string[] = [];
    const emitted = new Set<Edit>();
    for (const id of current) {
      const edit = bySource.get(id);
      if (!edit) next.push(id);
      else if (edit.replacement && !emitted.has(edit)) {
        next.push(edit.replacement);
        emitted.add(edit);
      }
    }
    current = next;
    bySource.clear();
    replacements.clear();
  }
  for (const edit of state.edits) {
    if (edit.insertAfter) {
      flush();
      current = applyEdit(current, edit);
      continue;
    }
    // Dependent folds and overlapping edits must see the preceding result.
    if (edit.sources.some((id) => replacements.has(id) || bySource.has(id))) flush();
    for (const id of edit.sources) bySource.set(id, edit);
    if (edit.replacement) replacements.add(edit.replacement);
  }
  flush();
  return current;
}

export function selectRange(current: string[], start: string, end: string, indexById?: ReadonlyMap<string, number>): string[] {
  const position = (id: string) => indexById ? indexById.get(id) ?? -1 : current.indexOf(id);
  const first = position(start);
  const last = end === '@end' ? current.length - 1 : position(end);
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
export function sourceMessages(state: State, id: string, original?: (id: string) => Node | undefined): Message[] {
  const node = state.nodes[id];
  if (!node) throw new Error(`Unknown message node: ${id}`);
  if (node.messages) return original?.(id)?.messages ?? node.messages;
  return node.sources.flatMap((source) => sourceMessages(state, source, original));
}

/** Internal comparison key. JSON handles array order and omitted properties. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const prototype = Object.getPrototypeOf(item);
    if (prototype !== Object.prototype && prototype !== null) return item;
    const record = item as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]]));
  });
}

function canonicalJsonString(raw: string): string {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') return canonicalJson(parsed);
  } catch {
    // Plain text and malformed JSON retain their exact spelling.
  }
  return raw;
}

export function normalizeMessageForKey(message: Message): Message {
  const { representationDowngrade, ...normalized } = message;
  if (message.bodyContent !== undefined) normalized.bodyContent = canonicalJsonString(message.bodyContent);
  if (message.callContents) {
    normalized.callContents = Object.fromEntries(Object.entries(message.callContents).map(([id, raw]) => {
      const offset = raw.indexOf(' ') + 1;
      return [id, raw.slice(0, offset) + canonicalJsonString(raw.slice(offset))];
    }));
  }
  return normalized;
}

export function messageSemanticFingerprint(message: Message): string {
  return canonicalJson(normalizeMessageForKey(message));
}
