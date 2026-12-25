import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Edit, State } from '../src/messages.ts';
import { PenroLoop, type Message, type Replacement } from '../src/spi.ts';
import { Storage } from '../src/storage.ts';
import { callKey, selectedVersion } from './omp-context.ts';
import { canonical, type Host } from './omp-messages.ts';
import { relocate } from './omp-offload.ts';
import { receiptMessage } from '../src/prompts.ts';

// OMP can fork after /shake, at a pre-clear leaf or from a different branch. A prefix of
// the parent's archive may include excluded rows. Replay only edits whose inputs survived.
function retained(saved: State, records: Message[]) {
  const allowed = new Set<string>();
  const messages = new Map(records.map(m => [m.id, m]));
  for (const id of saved.base) {
    const node = saved.nodes[id];
    if (node.messages?.every(m => JSON.stringify(messages.get(m.id)) === JSON.stringify(m))) allowed.add(id);
  }
  const batches = new Map<string, Edit[]>();
  let batch: Edit[] = [];
  for (const edit of saved.edits) {
    const node = saved.nodes[edit.sources[0]];
    const key = !node.complete && node.messages?.[0].calls?.[0];
    if (!key || !Object.hasOwn(saved.receipts ?? {}, key)) {
      batch.push(edit);
      continue;
    }
    const target = edit.replacement && /^Correction to (x\d+): /.exec(saved.nodes[edit.replacement].text!)?.[1];
    if (allowed.has(node.id) && (!target || allowed.has(target)) &&
        batch.every(e => e.sources.every(id => allowed.has(id)))) {
      batches.set(key, target ? [edit] : batch);
      for (const change of batch) if (change.replacement) allowed.add(change.replacement);
      if (edit.replacement) allowed.add(edit.replacement);
    }
    batch = [];
  }
  return batches;
}

function replay(child: PenroLoop, saved: State, records: Message[], batches: Map<string, Edit[]>) {
  const ids = new Map<string, string>();
  const raw = new Map<string, string>();
  for (const id of saved.base) {
    const group = saved.nodes[id].messages;
    if (group) raw.set(group[0].id, id);
  }
  for (const [i, record] of records.entries()) {
    const key = record.calls?.[0];
    const batch = key && batches.get(key);
    if (!key || !batch) continue;
    const view = child.sync(records.slice(0, i + 1));
    for (const group of view) {
      const id = group.messages && raw.get(group.messages[0].id);
      if (id) ids.set(id, group.id);
    }
    const changes = batch.map(({ sources, replacement }): Replacement => {
      const text = replacement ? saved.nodes[replacement].text! : null;
      const correction = !saved.nodes[sources[0]].complete && text?.match(/^Correction to (x\d+): ([\s\S]*)$/);
      if (correction) return { start_id: ids.get(correction[1])!, text: correction[2], correction: true };
      return {
        start_id: ids.get(sources[0])!,
        end_id: ids.get(sources.at(-1)!)!,
        text: text?.split('\n<penro_directory>\n', 1)[0] ?? null,
      };
    });
    child.setPreset(changes.some(c => c.correction) ? 'experimental' : 'latest');
    const result = child.replace(changes, key);
    for (const [n, edit] of batch.entries()) {
      if (edit.replacement) ids.set(edit.replacement, result.changes[n].replacement!);
    }
    let next = i + 1;
    while (records[next]?.role === 'custom') next++;
    if (records[next]?.content === receiptMessage(saved.receipts![key]))
      records[next].content = receiptMessage(result.receipt);
  }
}

export async function inherit(
  sdk: Host, event: Host, ctx: Host, dirFor: (id: string) => string, memoryParent?: string,
) {
  const sm = ctx.sessionManager, header = sm.getHeader();
  if (event.type !== 'session_branch' && event.reason !== 'fork' && header?.forkTrigger !== 'fork') return;
  const session = sm.getSessionId(), directory = dirFor(session);
  if (existsSync(join(directory, 'history.jsonl'))) return;
  const parent = header?.parentSession, file = event.previousSessionFile;
  const id = file && (!parent || file === parent) ? await sdk.readSessionHeaderId(file) :
    parent || (event.type === 'session_branch' && memoryParent);
  if (typeof id !== 'string' || id === session || !/^[\w-][\w.-]*$/.test(id)) return;
  const root = dirFor(id);
  if (!existsSync(join(root, 'history.jsonl'))) return;
  const branch = sm.getModelBranchView();
  const saved = selectedVersion(new Storage(root), branch);
  const child = new PenroLoop({ session, directory, workspace: ctx.cwd });
  const receipts = saved?.receipts ?? {};
  const source = canonical(sdk, ctx, callKey, receipts, undefined, branch).records;
  relocate(source, root);
  const batches = saved && retained(saved, source);
  const selected = batches ? Object.fromEntries([...batches.keys()].map(key => [key, receipts[key]])) : {};
  const { records } = canonical(sdk, ctx, callKey, selected, undefined, branch);
  relocate(records, child, root);
  if (saved && batches) replay(child, saved, records, batches);
  child.sync(records);
}
