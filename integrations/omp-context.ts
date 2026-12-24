import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { PenroLoop, type Node } from '../src/spi.ts';
import { canonical, render } from './omp-messages.ts';
import { blocks, type Host } from './pi-common.ts';

export function detached(messages: Host[]) {
  // OMP preserves this private symbol on context clones, including keyed /aside and /btw histories.
  return messages.some(m => Object.getOwnPropertySymbols(m).some(key =>
    key.description === 'agent.message.sideRequestStart' && Reflect.get(m, key) === true)) ||
    messages.every(m => m.role === 'custom' || m.role === 'system' || (m.role === 'user' && m.steering));
}

// A failed retry can share its assistant parent with a successful sibling.
function selectedEdit(core: PenroLoop, branch: Host[]) {
  let result: string | undefined;
  for (let i = branch.length - 1; i >= 0; i--) {
    const row = branch[i];
    if (row.type === 'reset_boundary') break;
    if (row.type !== 'message' || row.message.role === 'custom') continue;
    const m = row.message;
    if (result && m.role === 'assistant' && blocks(m).some(b =>
      b.type === 'toolCall' && b.name === 'penro_context' && b.id === result)) {
      const edit = core.appliedEdit(row.id + ':0');
      if (edit) return edit.commit;
    }
    result = m.role === 'toolResult' && !m.isError ? m.toolCallId : undefined;
  }
}

function transcript(sdk: Host, ctx: Host, core: PenroLoop, branch: Host[], callId?: string) {
  const commit = selectedEdit(core, branch);
  const key = (id: string, wire: string) => core.appliedEdit(id)?.call ?? `${id}:${wire}`;
  return { commit, ...canonical(sdk, ctx, key, core.receiptsAt(commit), callId, branch) };
}

// OMP extends a live branch on append, replaces it on navigation and bumps bodyRevision on in-place edits.
const synced = new WeakMap<PenroLoop, {
  branch: Host[]; length: number; revision: number; model: Host;
  commit?: string; originals: Map<string, Host>; nodes: Node[];
}>();

export function sync(sdk: Host, ctx: Host, core: PenroLoop, callId?: string, rewind = false) {
  synced.delete(core);
  const branch = ctx.sessionManager.getModelBranchView();
  const data = transcript(sdk, ctx, core, branch, callId);
  core.checkout(data.commit, rewind);
  const nodes = core.sync(data.records);
  const revision = ctx.sessionManager.bodyRevision;
  if (!callId && revision !== undefined) synced.set(core, {
    branch, length: branch.length, revision, model: ctx.model, commit: data.commit, originals: data.originals, nodes,
  });
  return data.callId;
}

// OMP also requests partial projections for compaction and full ones for request export.
export function project(sdk: Host, ctx: Host, core: PenroLoop, request: Host[]) {
  const branch = ctx.sessionManager.getModelBranchView();
  const last = synced.get(core);
  if (last && last.branch === branch && last.length === branch.length &&
      last.revision === ctx.sessionManager.bodyRevision && last.model === ctx.model)
    return render(request, last.originals, last.nodes, id => core.sources(id, last.commit));
  const { commit, records, originals } = transcript(sdk, ctx, core, branch);
  const nodes = core.preview(records, commit);
  return render(request, originals, nodes, id => core.sources(id, commit));
}

export async function inherit(
  sdk: Host, event: Host, ctx: Host, dirFor: (id: string) => string, memoryParent?: string,
) {
  const sm = ctx.sessionManager;
  const header = sm.getHeader();
  if (event.type !== 'session_branch' && event.reason !== 'fork' && header?.forkTrigger !== 'fork') return;
  const session = sm.getSessionId(), directory = dirFor(session);
  if (existsSync(join(directory, 'history.jsonl'))) return;
  const parent = header?.parentSession, file = event.previousSessionFile;
  const id = file && (!parent || file === parent) ? await sdk.readSessionHeaderId(file) :
    parent || (event.type === 'session_branch' && memoryParent);
  if (typeof id !== 'string' || id === session || !/^[\w-][\w.-]*$/.test(id)) return;
  if (!existsSync(join(dirFor(id), 'history.jsonl'))) return;
  const workspace = ctx.cwd;
  const source = new PenroLoop({ session: id, directory: dirFor(id), workspace, workspaceLink: false });
  const { commit, records } = transcript(sdk, ctx, source, sm.getModelBranchView());
  source.fork({ session, directory, workspace, point: { commit }, messages: records });
}
