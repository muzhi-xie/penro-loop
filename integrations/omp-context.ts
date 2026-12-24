import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { receiptMessage } from '../src/prompts.ts';
import { Runtime } from '../src/runtime.ts';
import type { Message } from '../src/spi.ts';
import { ompArguments } from './omp-compat.ts';
import { blocks, messageKey, publicMessage, syncMessages, type Host } from './pi-common.ts';
import type { PiSession } from './pi-session.ts';

export function detached(messages: Host[]) {
  // OMP preserves this private symbol on context clones, including keyed /aside and /btw histories.
  return messages.some(m => Object.getOwnPropertySymbols(m).some(key =>
    key.description === 'agent.message.sideRequestStart' && Reflect.get(m, key) === true)) ||
    messages.every(m => m.role === 'custom' || m.role === 'system' || (m.role === 'user' && m.steering));
}

// A retry can have the same assistant parent as its failed sibling. Only the successful path owns the edit.
function* history(branch: Host[]) {
  let result: string | undefined;
  for (let i = branch.length - 1; i >= 0; i--) {
    const row = branch[i];
    if (row.type === 'reset_boundary') break;
    if (row.type !== 'message' || row.message.role === 'custom') continue;
    const m = row.message;
    if (result && m.role === 'assistant' && blocks(m).some(b =>
      b.type === 'toolCall' && b.name === 'penro_context' && b.id === result)) yield row.id + ':0';
    result = m.role === 'toolResult' && !m.isError ? m.toolCallId : undefined;
  }
}

export async function inherit(sdk: Host, event: Host, ctx: Host, dirFor: (id: string) => string) {
  const sm = ctx.sessionManager;
  const header = sm.getHeader();
  if (event.type !== 'session_branch' && event.reason !== 'fork' && header?.forkTrigger !== 'fork') return;
  const session = sm.getSessionId(), directory = dirFor(session);
  if (existsSync(join(directory, 'history.jsonl'))) return;
  const parent = header?.parentSession, file = event.previousSessionFile;
  const id = file && (!parent || file === parent) ? await sdk.readSessionHeaderId(file) : parent;
  if (typeof id !== 'string' || id === session || !/^[\w-][\w.-]*$/.test(id)) return;
  if (!existsSync(join(dirFor(id), 'history.jsonl'))) return;
  const source = new Runtime(id, dirFor(id), ctx.cwd);
  const commit = source.storage.hostedVersion(history(sm.getModelBranchView()));
  if (commit) source.fork({ session, directory, point: { commit } });
}

export function exchange(sdk: Host, ctx: Host, core: PiSession, request?: Host[], callId?: string) {
  const sm = ctx.sessionManager;
  const branch: Host[] = sm.getModelBranchView();
  core.selectBranch(history(branch));
  // Replay strips unpaired calls. Retain the entire pending batch for the solo-edit guard.
  let inFlightToolCallIds: Set<string> | undefined;
  if (callId) {
    const pending = branch.findLast(e => e.type === 'message' && e.message.role === 'assistant');
    if (pending) {
      const calls = blocks(pending.message).filter(b => b.type === 'toolCall');
      if (calls.some(b => b.id === callId)) {
        inFlightToolCallIds = new Set(calls.map(b => b.id));
        callId = core.callKey(pending.id + ':0', callId);
      }
    }
  }
  const { messages }: { messages: Host[] } = sm.buildSessionContext({ model: ctx.model, inFlightToolCallIds });
  // Join only visible entries by reference. The context hook receives clones, in occurrence order.
  const visible = new Set(messages);
  const ids = new Map<Host | string, string[]>();
  for (const row of branch) {
    if (row.type !== 'message' || !visible.has(row.message) || row.message.excludeFromContext) continue;
    const key = request ? messageKey(row.message) : row.message;
    const values = ids.get(key) ?? [];
    values.push(row.id + ':0');
    ids.set(key, values);
  }
  const counts = new Map<string, number>(), calls = new Map<string, string>();
  const originals = request ? new Map<string, Host>() : undefined;
  const records: Message[] = [], prefix: Host[] = [];
  const receipts = core.receipts;
  for (const original of request ?? messages) {
    if (original.excludeFromContext) continue;
    if (!records.length && (original.role === 'system' || original.role === 'compactionSummary')) {
      if (request) prefix.push(original);
      continue;
    }
    const identity = request ? messageKey(original) : original;
    let id = ids.get(identity)?.shift();
    if (!id) {
      const key = original.timestamp + ':' + (typeof identity === 'string' ? identity : messageKey(original));
      const count = counts.get(key) ?? 0;
      counts.set(key, count + 1);
      id = key + ':' + count;
    }
    const result = original.role === 'toolResult' && calls.get(original.toolCallId);
    const message = result && !original.isError && Object.hasOwn(receipts, result)
      ? { role: 'user', content: receiptMessage(receipts[result]), timestamp: original.timestamp }
      : original;
    originals?.set(id, message);
    const record = publicMessage(message, id);
    if (message === original && (message.role === 'user' || message.role === 'custom'))
      record.role = sdk.isUserWrittenPrompt(message) ? 'user' : 'custom';
    if (result && record.resultFor) record.resultFor = result;
    // Wire IDs can repeat across runs. Scope only Penro's records, not the provider's envelope.
    if (record.calls?.length) {
      const contents = record.callContents!;
      let index = 0;
      for (const block of blocks(message)) {
        if (block.type !== 'toolCall') continue;
        const key = core.callKey(id, block.id);
        calls.set(block.id, key);
        record.calls[index++] = key;
        const args = ompArguments(block.name, block.arguments);
        contents[key] = args === block.arguments ? contents[block.id] : `${block.name} ${JSON.stringify(args)}`;
        if (key !== block.id) delete contents[block.id];
      }
    }
    records.push(record);
  }
  return { messages: syncMessages(core, records, prefix, originals), callId };
}
