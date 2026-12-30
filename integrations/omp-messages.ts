import { isDeepStrictEqual } from 'node:util';
import { receiptMessage, summaryMessage } from '../src/prompts.ts';
import type { Message, Node } from '../src/spi.ts';
import { ompArguments, replacesPrefix, retainedBudget } from './omp-compat.ts';
import { publicMessage } from './pi.ts';

export type Host = Record<string, any>;
export function isPenroTool(name: string) {
  return name === 'penro_find' || name === 'penro_replace' || name === 'penro_context';
}

export function blocks(m: Host): Host[] {
  return Array.isArray(m.content) ? m.content : [];
}
export function callKey(id: string, wire: string) {
  return `${id}:${wire}`;
}
function calls(m: Host) {
  return blocks(m).filter(b => b.type === 'toolCall');
}
function interrupt(m?: Host) {
  return m?.role === 'custom' && m.customType === 'interrupted-thinking';
}
function transient(m: Host, next?: Host) {
  return m.excludeFromContext || m.role === 'system' || m.role === 'compactionSummary' || interrupt(m) ||
    (m.role === 'assistant' && interrupt(next)) || (m.role === 'custom' &&
      ['prewalk-plan', 'plan-mode-context', 'vibe-mode-context'].includes(m.customType));
}

function task(sdk: Host, m: Host) {
  if (m.synthetic) return false;
  if (m.role === 'custom') {
    if (m.customType === 'irc:incoming') return m.details?.fromParent === true && !m.details.wakeRelay;
    return m.customType === 'live-delegation' || sdk.isUserWrittenPrompt(m);
  }
  if (m.role !== 'user') return false;
  // Subagent tasks are agent-authored too. Automatic steers and MCP notices aren't new tasks.
  if (m.attribution !== 'agent' || m.parentIrc) return true;
  const text = typeof m.content === 'string' ? m.content : blocks(m)[0]?.text;
  return !m.steering && !/^\[(MCP notification|budget notice)\]/.test(text);
}

const notices = ['ultrathink-notice', 'chillax-notice', 'orchestrate-notice', 'workflow-notice',
  'jevify-notice', 'image-attachment-description', 'image-attachment', 'audio-attachment'];
function hidden(m?: Host) {
  return m?.role === 'custom' && m.display === false;
}
function converted(sdk: Host, m: Host, model: Host) {
  if (!['bashExecution', 'pythonExecution', 'fileMention'].includes(m.role)) return m;
  // One file mention can expand to several frames. Don't archive inline media bytes.
  const content = sdk.convertToLlm([m], model).flatMap((frame: Host) => blocks(frame))
    .map((b: Host) => b.type === 'text' ? b : { type: b.type, mimeType: b.mimeType });
  return { role: m.role, content };
}

// A changed assistant cannot replay bound signatures or an opaque provider snapshot.
function crop(m: Host, keep?: Set<string>): Host {
  const content = blocks(m).filter(b => keep
    ? b.type !== 'redactedThinking' && (b.type !== 'toolCall' || keep.has(b.id))
    : b.type === 'text').map(({ thinkingSignature, textSignature, thoughtSignature, ...block }) => block);
  const { providerPayload, ...frame } = m;
  if (!content.some(b => b.type === 'toolCall')) frame.stopReason = 'stop';
  return { ...frame, content };
}
type Crop = { before: Host; after: Host; keep?: Set<string> };
type Originals = Map<string, Host> & { crops?: Map<string, Crop>; companions?: Map<string, Host[]>; protected?: Set<string> };
export type MessageBatch = { records: Message[]; originals: Originals; callId?: string; matched: number; native?: Host };

function add<K, T>(index: Map<K, T[]>, key: K, item: T) {
  const bucket = index.get(key);
  if (bucket) bucket.push(item);
  else index.set(key, [item]);
}

// Only colliding envelopes need a content index. Keep provider snapshots and details out of it.
function contentKey(m: Host) {
  const value = m.content ?? m.summary ?? m;
  return typeof value === 'string' ? `s:${value}` : JSON.stringify(value);
}
function byContent<T>(frames: (item: T) => Host[]) {
  const indexes = new Map<T[], Map<string, T[]>>();
  return (bucket: T[] | undefined, m: Host) => {
    if (!bucket || bucket.length < 2) return bucket;
    let index = indexes.get(bucket);
    if (!index) {
      indexes.set(bucket, index = new Map());
      for (const item of bucket) {
        for (const frame of frames(item)) {
          const key = contentKey(frame);
          if (index.get(key)?.at(-1) !== item) add(index, key, item);
        }
      }
    }
    return index.get(contentKey(m));
  };
}

export function approvalPath(row: Host): string | undefined {
  const path = row.type === 'mode_change' && row.mode === 'none' && row.data?.approvedPlanFilePath;
  return typeof path === 'string' && path ? path : undefined;
}

function inlinePlan(m: Host, path: string) {
  const tag = `<plan path="${path}">`;
  const matches = (text: string) => {
    const at = text.indexOf(tag);
    return at >= 0 && (!at || text[at - 1] === '\n') && text.indexOf('\n</plan>', at + tag.length) !== -1;
  };
  return typeof m.content === 'string' ? matches(m.content)
    : blocks(m).some(b => b.type === 'text' && typeof b.text === 'string' && matches(b.text));
}

function approvedProposal(m: Host, path: string) {
  if (m.role !== 'toolResult' || m.isError) return false;
  const commands = m.details?.toolCommands;
  const details = m.toolName === 'propose' ? m.details : m.toolName === 'bash' && Array.isArray(commands)
    ? commands.findLast(c => c.tool === 'propose' && c.mode === 'execute' && c.exitCode === 0)?.inner : undefined;
  return details?.planFilePath === path && inlinePlan(m, path);
}

// RPC journals approval while propose is running; other hosts send a synthetic directive afterwards.
function protectPlan(branch: Host[], approval: number, rows: (Host | undefined)[], originals: Originals) {
  const path = approvalPath(branch[approval])!;
  const visible = new Set(rows);
  let inFlight = true, directive = false, proposal: Host | undefined;
  for (let i = approval + 1; i < branch.length; i++) {
    const row = branch[i], m = row.type === 'message' ? row.message : row;
    if (m.role === 'assistant') inFlight = false;
    if (!visible.has(row)) continue;
    if ((m.role === 'custom' || row.type === 'custom_message') && m.customType === 'plan-mode-reference') {
      if (!inlinePlan(m, path)) continue;
    } else if (directive) continue;
    else if (m.role === 'developer' && m.synthetic === true && inlinePlan(m, path)) directive = true;
    else if (inFlight && approvedProposal(m, path)) {
      proposal = m;
      directive = true;
      continue;
    } else continue;
    (originals.protected ??= new Set()).add(row.id + ':0');
  }
  return proposal;
}

// Native replay reuses persisted messages (or surviving blocks of a stripped assistant),
// but reconstructs custom and branch-summary envelopes. Never assign IDs by context position.
function persisted(branch: Host[], messages: Host[], originals: Originals) {
  const retained = new Set(messages);
  const rows = new Map<Host | string, Host[]>();
  const envelopes = byContent<Host>(row => [row]);
  let approval = -1, start = 0;
  for (let i = branch.length - 1; i >= 0; i--) {
    const row = branch[i];
    if (row.type === 'reset_boundary') {
      start = i + 1;
      break;
    }
    if (approval < 0 && approvalPath(row)) approval = i;
    if (row.type === 'message') {
      if (retained.has(row.message)) add(rows, row.message, row);
    } else if (row.type === 'custom_message' && !row.excludeFromContext || row.type === 'branch_summary') {
      const role = row.type === 'custom_message' ? 'custom' : 'branchSummary';
      add(rows, `${Date.parse(row.timestamp)}:${role}:${row.customType ?? row.fromId ?? ''}`, row);
    }
  }
  // Only a rewritten assistant needs block identity. Reading every discarded assistant's
  // content would pull OMP's cold history back into memory.
  let rewritten: Set<number> | undefined;
  for (const m of messages) {
    if (m.role === 'assistant' && !rows.has(m)) (rewritten ??= new Set()).add(m.timestamp);
  }
  if (rewritten) for (let i = branch.length - 1; i >= start; i--) {
    const row = branch[i], m = row.message;
    if (row.type !== 'message' || m.role !== 'assistant' || retained.has(m) || !rewritten.has(m.timestamp)) continue;
    const content = blocks(m);
    if (content.some(b => b.type === 'toolCall'))
      for (const b of content) if (b.type === 'toolCall' || b.type === 'text') add(rows, b, row);
  }
  const resolved = messages.map(m => {
    const row = rows.get(m)?.pop();
    if (row) return row;
    if (m.role === 'assistant') {
      const block = calls(m)[0] ?? blocks(m).find(b => b.type === 'text');
      const bucket = block && rows.get(block);
      while (bucket?.length) {
        const candidate = bucket.pop()!;
        if (retained.has(candidate.message)) continue;
        retained.add(candidate.message);
        return candidate;
      }
    } else if (m.role === 'custom' || m.role === 'branchSummary') {
      const bucket = envelopes(rows.get(key(m)), m), entry = bucket?.at(-1);
      if (entry && isDeepStrictEqual(entry.content ?? entry.summary, m.content ?? m.summary)) return bucket?.pop();
    }
  });
  return { rows: resolved, proposal: approval < 0 ? undefined : protectPlan(branch, approval, resolved, originals) };
}

function nativeCompaction(sdk: Host, ctx: Host, branch: Host[], messages: Host[]) {
  const frame = messages[0];
  if (frame?.role !== 'compactionSummary') return;
  const selected = sdk.getReadableCompactionEntry?.(branch, ctx.model);
  if (sdk.getReadableCompactionEntry && !selected) return;
  let match: Host | undefined;
  for (let i = branch.length - 1; i >= 0; i--) {
    const row = branch[i];
    if (row.type === 'reset_boundary') break;
    if (row.type !== 'compaction' || selected && row !== selected || row.summary !== frame.summary) continue;
    if (frame.timestamp !== undefined && row.timestamp !== undefined && new Date(row.timestamp).getTime() !== frame.timestamp ||
        frame.tokensBefore !== undefined && row.tokensBefore !== undefined && row.tokensBefore !== frame.tokensBefore) continue;
    if (selected) return row;
    // Without the SDK selector, a repeated summary is not evidence for either boundary.
    if (match) return;
    match = row;
  }
  return match;
}

export function canonical(sdk: Host, ctx: Host, receipts: Readonly<Record<string, string>>, callId?: string): MessageBatch {
  const sm = ctx.sessionManager;
  const branch: Host[] = sm.getModelBranchView();
  const last = callId && branch.findLast(e => e.type === 'message' && e.message.role === 'assistant');
  const batch = last ? calls(last.message) : [];
  const pending = batch.some(b => b.id === callId) ? last : undefined;
  const session = ctx.agent?.id && sdk.AgentRegistry?.global?.()?.get?.(ctx.agent.id)?.session;
  const view = session?.sessionManager === sm ? session.buildDisplaySessionContext?.(ctx.model) : undefined;
  // /retry can re-run a recorded call before the agent reports it in flight.
  const { messages }: { messages: Host[] } = view && (!pending || view.messages.includes(pending.message))
    ? view : sm.buildSessionContext({
      model: ctx.model, retainedMessageTokenBudget: retainedBudget(sdk, ctx),
      inFlightToolCallIds: pending ? new Set(batch.map(b => b.id)) : undefined,
    });
  const originals: Originals = new Map();
  const { rows, proposal } = persisted(branch, messages, originals);
  const records: Message[] = [];
  const results = new Map<Host, string>();
  let verified: Host | undefined, matched = 0, protectedResults = 0;
  let scoped: string | undefined, stale: Host | undefined, group: Host[] | undefined, videoEnd = -1;
  for (const [i, m] of messages.entries()) {
    const prelude = group;
    if (!hidden(m)) group = undefined;
    if (transient(m, messages[i + 1])) continue;
    const row = rows[i];
    if (!row) continue;
    // Video lookup crosses every hidden notice up to the prompt, not earlier catalog notices.
    if (hidden(m)) {
      if (m.customType === 'video-attachment' && i >= videoEnd) {
        videoEnd = i + 1;
        while (hidden(messages[videoEnd])) videoEnd++;
      }
      if (m.customType === 'video-attachment' || m.customType === 'session-agent-notice' ||
          m.attribution === 'user' && notices.includes(m.customType) || i < videoEnd && messages[videoEnd]?.role === 'user') {
        (group ??= []).push(m);
        continue;
      }
    }
    const id = row.id + ':0';
    originals.set(id, m);
    if (protectedResults) {
      originals.protected!.add(id);
      if (results.has(m)) protectedResults--;
    }
    if (m === stale) continue;
    let frame = m;
    const prompt = task(sdk, m);
    if (prelude && prompt) {
      (originals.companions ??= new Map()).set(id, prelude);
      frame = { ...m, content: [...prelude, m].flatMap(p =>
        typeof p.content === 'string' ? [{ type: 'text', text: p.content }] : blocks(p)) };
    }
    if (m.role === 'assistant') {
      results.clear();
      stale = verified = undefined;
      // OMP pairs wire IDs globally. A later reuse must not revive an abandoned sibling.
      const local = new Map<string, Host>();
      for (let j = i + 1; j < messages.length && messages[j].role !== 'assistant'; j++) {
        const r = messages[j];
        if (rows[j] && r.role === 'toolResult' && !transient(r)) local.set(r.toolCallId, r);
      }
      const all = calls(row.message);
      const solo = all.length === 1 && (all[0].name === 'penro_replace' || all[0].name === 'penro_context') ? all[0] : undefined;
      const result = solo && local.get(solo.id), args = solo?.arguments;
      if (row === pending) {
        scoped = callKey(id, callId!);
        frame = row.message;
      }
      if (solo && result && !result.isError && (!result.details?.status || result.details.status === 'replaced')) {
        const collapsed = solo.name === 'penro_context' && args && !Object.keys(args).length;
        const saved = Object.hasOwn(receipts, callKey(id, solo.id));
        if (solo.name === 'penro_replace' || args?.action === 'replace' ||
            (collapsed && (saved || result.details?.status === 'replaced'))) {
          if (saved) verified = result;
          else stale = result;
        }
      }
      if (stale) {
        // A reset can retain the exchange but not its edit. Keep independent prose only.
        frame = crop(m);
        (originals.crops ??= new Map()).set(id, { before: row.message, after: frame });
      } else if (row !== pending && (m !== row.message || all.some(b => !local.has(b.id)))) {
        const keep = new Set(local.keys());
        frame = crop(m, keep);
        (originals.crops ??= new Map()).set(id, { before: row.message, after: frame, keep });
      }
      if (frame !== m && !blocks(frame).length) continue;
      const record = publicMessage(frame, id);
      const contents = record.callContents!;
      record.callContents = {};
      record.calls = calls(frame).map(b => {
        const key = callKey(id, b.id), output = local.get(b.id);
        if (output) results.set(output, key);
        // Only core metadata uses the old dialect. Keep the wire name and arguments in the digest.
        if (isPenroTool(b.name) && b.name !== 'penro_context') {
          const { action: _, ...args } = b.arguments ?? {};
          const action = b.name === 'penro_find' ? 'find' : 'replace';
          record.callContents![key] = `penro_context ${JSON.stringify({ action, ...args })}`;
        } else {
          const args = ompArguments(b.name, b.arguments, output?.details);
          record.callContents![key] = args === b.arguments ? contents[b.id] : `${b.name} ${JSON.stringify(args)}`;
        }
        return key;
      });
      // Protect the entire contiguous exchange, including parallel calls and intervening notices.
      if (proposal && results.has(proposal) && all.some(b => b.id === proposal.toolCallId && b.name === proposal.toolName)) {
        (originals.protected ??= new Set()).add(id);
        protectedResults = results.size;
      }
      records.push(record);
      continue;
    }
    const key = results.get(m);
    if (key && m === verified) {
      matched++;
      records.push(publicMessage({ role: 'user', content: receiptMessage(receipts[key]) }, id));
      continue;
    }
    const record = publicMessage(converted(sdk, frame, ctx.model), id);
    if (prompt) record.role = 'user';
    else if (m.role === 'user') record.role = 'custom';
    if (key) record.resultFor = key;
    records.push(record);
  }
  return { records, originals, callId: scoped, matched, native: nativeCompaction(sdk, ctx, branch, messages) };
}

function synthetic(content: string, timestamp: number, historyRewriteAt: number) {
  return { role: 'user', attribution: 'agent', synthetic: true, content, timestamp, historyRewriteAt };
}
function key(m: Host, call?: Host) {
  const prefix = `${m.timestamp}:${m.role}:`;
  if (m.role === 'assistant') {
    const first = call ?? blocks(m).find(b => b.type === 'toolCall');
    return prefix + (first ? JSON.stringify([first.id, first.name]) : '');
  }
  if (m.role === 'toolResult') return prefix + JSON.stringify([m.toolCallId, m.toolName, !!m.isError]);
  return prefix + (m.customType ?? m.fromId ?? '');
}
function withoutHistoryIndex(m: Host) {
  const index = Object.getOwnPropertySymbols(m).find(k => k.description === 'agent.message.contextHistoryIndex');
  if (!index) return m;
  const copy = { ...m };
  Reflect.deleteProperty(copy, index);
  return copy;
}
function matches(m: Host, original: Host, change?: Crop) {
  if (m === original) return true;
  if (m.role === 'toolResult') return m.toolName === original.toolName;
  if (m.role === 'assistant') {
    const wire = calls(m);
    if (wire.length) {
      const recorded = calls(change?.before ?? original);
      const same = (a: Host, b: Host) => a.id === b.id && a.name === b.name;
      if (!change) return wire.length === recorded.length && wire.every((b, i) => same(b, recorded[i]));
      return wire.every(b => recorded.some(c => same(b, c))) && calls(change.after).every(c => wire.some(b => same(b, c)));
    }
    if (change) return isDeepStrictEqual(crop(m, change.keep).content, change.after.content);
  }
  if (m.role === 'branchSummary') return m.summary === original.summary;
  if ('content' in m) return isDeepStrictEqual(m.content, original.content);
  return isDeepStrictEqual(withoutHistoryIndex(m), withoutHistoryIndex(original));
}

/** Compile once per sync. Requests may be clones, prefixes, or contain unsynced messages. */
export function projection(originals: Originals, nodes: Node[], sources: (id: string) => Message[], raw?: Message[]) {
  const active = new Set<string>(), summaries = new Map<string, Node>(), receipts = new Map<string, string>();
  if (raw) for (const m of raw) active.add(m.id);
  const text = new Map<Node, string>();
  for (const node of nodes) {
    if (!node.messages) text.set(node, summaryMessage(node));
    for (const m of node.messages ?? sources(node.id)) {
      if (!node.messages) summaries.set(m.id, node);
      else active.add(m.id);
      if (m.role === 'user' && originals.get(m.id)?.role === 'toolResult' && typeof m.content === 'string')
        receipts.set(m.id, m.content);
    }
  }
  // An older summary can still cite protected messages alongside ordinary work.
  if (originals.protected) for (const id of originals.protected) {
    if (originals.has(id)) active.add(id);
    summaries.delete(id);
  }
  if (!originals.crops && active.size === originals.size && !receipts.size)
    return (request: Host[]) => request.some(m => m.excludeFromContext && !interrupt(m))
      ? request.filter(m => !m.excludeFromContext || interrupt(m)) : request;

  type Entry = { id: string; owner: string; frame: Host; change?: Crop };
  const exact = new Map<Host, Entry | undefined>(), index = new Map<string, Entry[]>(), gaps = new Set<string | Node>();
  const candidates = byContent<Entry>(({ frame, change }) => change ? [frame, change.before, change.after] : [frame]);
  let anchor: string | Node | undefined, cutoff = 0, assistant: string | undefined;
  for (const [id, m] of originals) {
    const summary = summaries.get(id);
    if (!active.has(id) || receipts.has(id)) cutoff = Math.max(cutoff, m.timestamp ?? 0);
    // Anchor deletions in the full view so a native prefix cut gets the same rewrite marker.
    if (!summary && !active.has(id)) {
      if (anchor) gaps.add(anchor);
    } else {
      if (anchor && receipts.has(id)) gaps.delete(anchor);
      anchor = summary ?? id;
    }
    if (m.role === 'assistant') assistant = id;
    for (const frame of [...originals.companions?.get(id) ?? [], m]) {
      const change = frame === m ? originals.crops?.get(id) : undefined;
      const owner = frame.role === 'toolResult' && assistant ? assistant : id;
      const entry = { id, owner, frame, change };
      exact.set(frame, exact.has(frame) ? undefined : entry);
      if (!change) add(index, key(frame), entry);
      else {
        if (change.before !== frame) exact.set(change.before, exact.has(change.before) ? undefined : entry);
        // Any surviving call can be first in a stripped assistant.
        const keys = new Set([key(frame), key(change.after)]);
        for (const call of calls(change.before)) keys.add(key(frame, call));
        for (const k of keys) add(index, k, entry);
      }
    }
  }
  const removed = receiptMessage('Earlier context removed.');
  return (request: Host[]) => {
    const out: Host[] = [], emitted = new Set<Node>();
    const resolved: (Entry | undefined)[] = [], used = new Map<Entry, number>(), clones = new Map<Entry[], number[]>();
    const exchanges = new Map<number, number[]>();
    let caller = -1, wires: Set<string> | undefined;
    // Reserve persisted identities before a clone can consume their edit.
    for (const [i, m] of request.entries()) {
      const skip = transient(m, request[i + 1]);
      if (m.role === 'assistant') {
        caller = skip ? -1 : i;
        wires = undefined;
      }
      if (skip) continue;
      if (m.role === 'toolResult' && caller >= 0) {
        if (!wires) {
          wires = new Set();
          for (const b of blocks(request[caller])) if (b.type === 'toolCall') wires.add(b.id);
        }
        if (wires.has(m.toolCallId)) add(exchanges, caller, i);
      }
      const entry = exact.get(m);
      if (entry) {
        if (!used.has(entry)) {
          resolved[i] = entry;
          used.set(entry, i);
        }
      } else {
        const bucket = candidates(index.get(key(m)), m);
        if (bucket?.length && matches(m, bucket[0].frame, bucket[0].change)) add(clones, bucket, i);
      }
    }
    const choices: (Map<string, Entry | undefined> | undefined)[] = [];
    for (const [bucket, positions] of clones) {
      const remaining = bucket.length === 1 ? bucket : bucket.filter(e => !used.has(e));
      if (!remaining.length || used.has(remaining[0])) continue;
      // A unique sibling can disambiguate a clone, even when exchanges were reordered.
      const role = remaining[0].frame.role;
      if ((role === 'assistant' || role === 'toolResult') && (remaining.length > 1 || positions.length > 1)) {
        const owners = new Map<string, Entry | undefined>();
        for (const e of remaining) owners.set(e.owner, owners.has(e.owner) ? undefined : e);
        for (const i of positions) choices[i] = owners;
      }
      // Equal clones have an occurrence order only when the whole group is present.
      if (positions.length === remaining.length)
        for (const [i, entry] of remaining.entries()) resolved[positions[i]] = entry;
    }
    for (const [i, results] of exchanges) {
      let owner = choices[i] ? undefined : resolved[i]?.owner;
      for (const j of results) if (!choices[j]) owner ??= resolved[j]?.owner;
      if (!owner) continue;
      if (choices[i]) resolved[i] = choices[i].get(owner);
      for (const j of results) if (choices[j]) resolved[j] = choices[j].get(owner);
    }
    // Different crop keys can claim the same persisted frame. Neither clone wins by order.
    for (const [i, entry] of resolved.entries()) {
      if (!entry) continue;
      const prior = used.get(entry);
      if (prior === undefined) used.set(entry, i);
      else if (prior !== i) resolved[prior] = resolved[i] = undefined;
    }
    for (const [i, results] of exchanges) {
      if (!resolved[i] || results.some(j => resolved[j]?.owner !== resolved[i]?.owner)) {
        resolved[i] = undefined;
        for (const j of results) resolved[j] = undefined;
      }
    }
    let edited = false, leading = false, started = false;
    for (const [i, m] of request.entries()) {
      if (m.excludeFromContext && !interrupt(m)) continue;
      const entry = resolved[i];
      let frame = m;
      if (entry) {
        const { id } = entry, summary = summaries.get(id), receipt = receipts.get(id), change = originals.crops?.get(id);
        if (summary) {
          if (emitted.has(summary)) continue;
          emitted.add(summary);
          frame = synthetic(text.get(summary)!, originals.get(id)!.timestamp ?? 0, cutoff);
        } else if (!active.has(id)) {
          if (!started) leading = true;
          edited = true;
          continue;
        } else if (receipt) frame = synthetic(receipt, m.timestamp ?? 0, cutoff);
        else if (change) frame = crop(m, change.keep);
        started = true;
        if (frame !== m) edited = true;
      }
      // OMP checks an assistant's signed prefix before consuming its own marker.
      if (leading && cutoff && (entry || frame.role === 'assistant')) {
        if (frame.role === 'user') {
          if (!(frame.historyRewriteAt >= cutoff)) frame = { ...frame, historyRewriteAt: cutoff };
        } else out.push(synthetic(removed, cutoff, cutoff));
        leading = false;
      }
      if (edited && frame.role === 'assistant' && replacesPrefix(frame.providerPayload)) {
        const { providerPayload, ...rest } = frame;
        frame = rest;
      }
      out.push(frame);
      if (entry && gaps.has(summaries.get(entry.id) ?? entry.id) && (frame !== m || entry.frame === originals.get(entry.id))) {
        edited = true;
        if (frame.role === 'custom' && ['collab-prompt', 'btw-inject'].includes(frame.customType))
          out.push(synthetic(removed, cutoff, cutoff));
        else if (cutoff) {
          const marker = frame.role === 'user' ? 'historyRewriteAt' : 'shakeRewriteAt';
          out[out.length - 1] = { ...frame, [marker]: Math.max(frame[marker] ?? 0, cutoff) };
        }
      }
    }
    return out;
  };
}
