import { createHash } from 'node:crypto';
import { receiptMessage, summaryMessage } from '../src/prompts.ts';
import type { Message, Node } from '../src/spi.ts';
import { ompArguments } from './omp-compat.ts';
import { publicMessage } from './pi.ts';

export type Host = Record<string, any>;
export function blocks(m: Host): Host[] {
  return Array.isArray(m.content) ? m.content : [];
}

function interrupt(m?: Host) {
  return m?.role === 'custom' && m.customType === 'interrupted-thinking';
}
function transient(m: Host, next?: Host) {
  return m.excludeFromContext || interrupt(m) || (m.role === 'assistant' && interrupt(next)) ||
    (m.role === 'custom' && (m.customType === 'prewalk-plan' || m.customType === 'plan-mode-context' ||
      m.customType === 'vibe-mode-context'));
}

// SessionContext recreates custom_message and branch_summary envelopes on every read.
function identity(m: Host) {
  // Tool envelopes can acquire annotations or a rewritten preview before our hook.
  // Match both halves by wire identity, not by independently mutable content.
  if (m.role === 'toolResult') return `${m.timestamp}:result:${m.toolCallId}`;
  if (m.role === 'assistant') {
    const calls = blocks(m).filter(b => b.type === 'toolCall');
    if (calls.length) return `${m.timestamp}:calls:${JSON.stringify(calls.map(b => b.id))}`;
  }
  const body = m.role === 'branchSummary' ? [m.fromId, m.summary] : 'content' in m ? m.content : m;
  const key = createHash('sha256').update(JSON.stringify([m.role, m.customType, body])).digest('hex');
  return `${m.timestamp}:${key}`;
}
function add(ids: Map<Host | string, string[]>, key: Host | string, id: string) {
  const group = ids.get(key);
  if (group) group.push(id);
  else ids.set(key, [id]);
}

// A fork may retain a successful replace exchange but drop the edit with its sources.
// Keep independent prose, not the stale arguments or replay-bound signatures.
function prose(m: Host) {
  const content = blocks(m).filter(b => b.type === 'text').map(b => ({ type: 'text', text: b.text }));
  const assistant: Host = { ...m, content, stopReason: 'stop' };
  delete assistant.providerPayload;
  return assistant;
}

export function canonical(
  sdk: Host, ctx: Host, callKey: (id: string, wire: string) => string,
  receipts: Readonly<Record<string, string>>, callId?: string, branch: Host[] = ctx.sessionManager.getModelBranchView(),
) {
  const sm = ctx.sessionManager;
  // Replay strips unpaired calls. Keep the whole pending batch for the solo-edit guard.
  let inFlightToolCallIds: Set<string> | undefined;
  if (callId) {
    const pending = branch.findLast(e => e.type === 'message' && e.message.role === 'assistant');
    if (pending) {
      const calls = blocks(pending.message).filter(b => b.type === 'toolCall');
      if (calls.some(b => b.id === callId)) {
        inFlightToolCallIds = new Set(calls.map(b => b.id));
        callId = callKey(pending.id + ':0', callId);
      }
    }
  }
  const { messages }: { messages: Host[] } = sm.buildSessionContext({ model: ctx.model, inFlightToolCallIds });
  const ids = new Map<Host | string, string[]>();
  // Both reads use OMP's model branch (including /shake). Never invent an ID for a context-only row.
  for (let i = branch.length - 1; i >= 0; i--) {
    const row = branch[i];
    if (row.type === 'reset_boundary') break;
    if (row.type === 'message') add(ids, row.message, row.id + ':0');
    else if (row.type === 'custom_message' && !row.excludeFromContext) {
      add(ids, identity({ role: 'custom', customType: row.customType, content: row.content,
        timestamp: Date.parse(row.timestamp) }), row.id + ':0');
    } else if (row.type === 'branch_summary') {
      add(ids, identity({ role: 'branchSummary', summary: row.summary, fromId: row.fromId,
        timestamp: Date.parse(row.timestamp) }), row.id + ':0');
    }
  }

  const records: Message[] = [];
  const originals = new Map<string, Host>();
  const calls = new Map<string, { key: string; block: Host; contents: Record<string, string> }>();
  let unmatched: { call: string; index: number } | undefined;
  for (const [i, original] of messages.entries()) {
    if (transient(original, messages[i + 1]) || original.role === 'system' || original.role === 'compactionSummary') continue;
    const id = ids.get(original)?.pop() ?? (original.role === 'custom' || original.role === 'branchSummary'
      ? ids.get(identity(original))?.pop() : undefined);
    if (!id) continue;
    originals.set(id, original);
    const call = original.role === 'toolResult' ? calls.get(original.toolCallId) : undefined;
    const result = call?.key;
    if (call) {
      const { key, block, contents } = call;
      const args = ompArguments(block.name, block.arguments, original.details);
      if (args !== block.arguments) contents[key] = `${block.name} ${JSON.stringify(args)}`;
      calls.delete(original.toolCallId);
    }
    if (unmatched && result === unmatched.call) {
      const index = unmatched.index;
      unmatched = undefined;
      if (!original.isError) {
        const parent = records[index].id;
        const assistant = prose(originals.get(parent)!);
        if (assistant.content.length) records[index] = publicMessage(assistant, parent);
        else records.splice(index, 1);
        continue;
      }
    }
    if (result && !original.isError && Object.hasOwn(receipts, result)) {
      records.push(publicMessage({ role: 'user', content: receiptMessage(receipts[result]) }, id));
      continue;
    }
    const record = publicMessage(original, id);
    if (original.role === 'user' || original.role === 'custom')
      record.role = sdk.isUserWrittenPrompt(original) ? 'user' : 'custom';
    if (result) record.resultFor = result;
    if (record.calls?.length) {
      const contents = record.callContents!;
      let index = 0;
      for (const block of blocks(original)) {
        if (block.type !== 'toolCall') continue;
        const key = callKey(id, block.id);
        calls.set(block.id, { key, block, contents });
        record.calls[index++] = key;
        if (record.calls.length === 1 && block.name === 'penro_context' && block.arguments?.action === 'replace' &&
            !Object.hasOwn(receipts, key)) unmatched = { call: key, index: records.length };
        if (key !== block.id) {
          contents[key] = contents[block.id];
          delete contents[block.id];
        }
      }
    }
    records.push(record);
  }
  return { records, originals, callId };
}

function synthetic(content: string, timestamp: number, historyRewriteAt: number) {
  return { role: 'user', attribution: 'agent', synthetic: true, content, timestamp, historyRewriteAt };
}

// OMP checks each assistant's prefix *before* consuming that frame's rewrite marker.
function markDeletion(out: Host[], at: number, time: number) {
  if (at >= out.length) return;
  if (out[at].role !== 'user') {
    if (!at) {
      out.unshift(synthetic(receiptMessage('Earlier context removed.'), time, time));
      return;
    }
    at--;
  }
  const m = out[at];
  const key = m.role === 'user' || m.role === 'compactionSummary' ? 'historyRewriteAt' : 'shakeRewriteAt';
  if (!(m[key] >= time)) out[at] = { ...m, [key]: time };
}

/** Apply the last canonical view to this request's clones, not vice versa. */
export function render(request: Host[], originals: Map<string, Host>, nodes: Node[], sources: (id: string) => Message[]): Host[] {
  const active = new Map<string, Message>();
  const summaries = new Map<string, Node>();
  const previews = new Map<string, string>();
  let rewriteAt: number | undefined;
  for (const node of nodes) {
    for (const record of node.messages ?? sources(node.id)) {
      if (node.messages) active.set(record.id, record);
      else summaries.set(record.id, node);
      if (record.role === 'user') {
        const m = originals.get(record.id);
        if (m?.role === 'toolResult') rewriteAt = Math.max(rewriteAt ?? 0, m.timestamp ?? 0);
      } else if (record.role === 'toolResult' && Array.isArray(record.content)) {
        const first = record.content[0];
        if (first?.type === 'text' && typeof first.text === 'string' &&
            first.text !== originals.get(record.id)?.content[0]?.text) previews.set(record.id, first.text);
      }
    }
  }
  // Unedited turns do not need to fingerprint the entire request (including images).
  if (active.size === originals.size && rewriteAt === undefined && !previews.size) {
    return request.some(m => m.excludeFromContext && !interrupt(m))
      ? request.filter(m => !m.excludeFromContext || interrupt(m)) : request;
  }
  // A fork may no longer have a receipt. Do not advance the cutoff on subsequent turns.
  if (rewriteAt === undefined) {
    rewriteAt = 0;
    for (const [id, m] of originals) {
      if (!active.has(id) || previews.has(id)) rewriteAt = Math.max(rewriteAt, m.timestamp ?? 0);
    }
  }
  const ids = new Map<Host | string, string[]>();
  for (const [id, m] of originals) add(ids, identity(m), id);
  for (const group of ids.values()) group.reverse();
  const emitted = new Set<Node>();
  const out: Host[] = [];
  let deletion: number | undefined;
  for (const [i, m] of request.entries()) {
    if (transient(m, request[i + 1])) {
      // OMP needs the hidden continuity note adjacent to the interrupted assistant.
      if (!m.excludeFromContext || interrupt(m)) out.push(m);
      continue;
    }
    const id = m.role === 'system' || m.role === 'compactionSummary' ? undefined : ids.get(identity(m))?.pop();
    if (!id) {
      out.push(m);
      continue;
    }
    const summary = summaries.get(id);
    if (summary) {
      if (!emitted.has(summary)) {
        emitted.add(summary);
        out.push(synthetic(summaryMessage(summary), m.timestamp ?? 0, rewriteAt));
      }
      continue;
    }
    const record = active.get(id);
    if (!record) {
      if (!emitted.size) deletion ??= out.length;
      continue;
    }
    if (m.role === 'assistant' && !record.calls?.length && blocks(m).some(b => b.type === 'toolCall')) {
      out.push(prose(m));
      continue;
    }
    if (m.role === 'toolResult') {
      if (record.role === 'user' && typeof record.content === 'string') {
        out.push(synthetic(record.content, m.timestamp ?? 0, rewriteAt));
        continue;
      }
      const text = previews.get(id);
      if (text !== undefined && m.content[0]?.type === 'text' && m.content[0].text === originals.get(id)!.content[0].text) {
        const content = m.content.slice();
        content[0] = { ...content[0], text };
        out.push({ ...m, content, shakeRewriteAt: Math.max(m.shakeRewriteAt ?? 0, rewriteAt) });
        continue;
      }
    }
    out.push(m);
  }
  if (deletion !== undefined) markDeletion(out, deletion, rewriteAt);
  return out;
}
