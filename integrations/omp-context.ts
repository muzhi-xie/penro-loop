import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { PenroLoop } from '../src/spi.ts';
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

function transcript(sdk: Host, ctx: Host, core: PenroLoop, callId?: string) {
  const commit = selectedEdit(core, ctx.sessionManager.getModelBranchView());
  const key = (id: string, wire: string) => core.appliedEdit(id)?.call ?? `${id}:${wire}`;
  return { commit, ...canonical(sdk, ctx, key, core.receiptsAt(commit), callId) };
}

export function sync(sdk: Host, ctx: Host, core: PenroLoop, callId?: string, rewind = false) {
  const data = transcript(sdk, ctx, core, callId);
  core.checkout(data.commit, rewind);
  core.sync(data.records);
  return data.callId;
}

// OMP also requests partial projections for compaction and full ones for request export.
export function project(sdk: Host, ctx: Host, core: PenroLoop, request: Host[]) {
  const { commit, records, originals } = transcript(sdk, ctx, core);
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
  const { commit, records } = transcript(sdk, ctx, source);
  source.fork({ session, directory, workspace, point: { commit }, messages: records });
}
