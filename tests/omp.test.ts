import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { createOmpExtension } from '../integrations/omp.ts';
import { modelSettings } from '../integrations/omp-session.ts';
import type { Host } from '../integrations/omp-messages.ts';
import type { PiOptions } from '../integrations/pi.ts';
import type { PenroLoop } from '../src/spi.ts';
import { session } from './session.ts';

type ToolName = 'penro_find' | 'penro_replace';
const edit = (id: string, text: string | null = 'blue sample') => ({ start_id: id, end_id: id, text });

async function host(t: TestContext, options: PiOptions = {}) {
  const { workspace } = session(t);
  let core!: PenroLoop, command!: Host, serial = 0;
  const hooks: Record<string, Function> = {}, branch: Host[] = [], tools = ['penro_find', 'penro_replace'];
  const registered: Record<string, Host> = {};
  const header: Host = { id: 'one', timestamp: 'initial' };
  const getReadableCompactionEntry = (path: Host[], model?: Host) => path.findLast(row => {
    const remote = row.preserveData?.openaiRemoteCompaction;
    return row.type === 'compaction' && (!model || !remote || remote.provider === model.provider);
  }) ?? null;
  const sm = {
    bodyRevision: 0,
    getSessionId: () => header.id,
    getHeader: () => header,
    getSessionFile: (): string | undefined => join(workspace, header.id + '.jsonl'),
    getModelBranchView: () => branch,
    buildSessionContext({ model, inFlightToolCallIds }: { model?: Host; inFlightToolCallIds?: Set<string> } = {}) {
      const path = branch.slice(branch.findLastIndex(r => r.type === 'reset_boundary') + 1);
      const saved = getReadableCompactionEntry(path, model);
      const remote = saved?.preserveData?.openaiRemoteCompaction;
      const start = remote ? path.findIndex(r => r.id === saved!.providerReplayThroughEntryId) + 1
        : saved ? path.findIndex(r => r.id === saved.firstKeptEntryId) : 0;
      const messages: Host[] = path.slice(start).filter(r => r.message).map(r => r.message);
      if (saved?.details?.kind === 'experimental-context-rollover') {
        const prompts = path.slice(0, start).filter(r => r.message?.role === 'user');
        messages.unshift(...prompts.slice(prompts.findLastIndex(r => !r.message.steering)).map(r => r.message));
      }
      if (saved) messages.unshift({ role: 'compactionSummary', summary: saved.summary, providerPayload: remote
        ? { type: 'openaiResponsesHistory', provider: remote.provider, items: remote.replacementHistory }
        : saved.providerPayload });
      const last = messages.at(-1);
      if (last?.stopReason === 'toolUse' && !inFlightToolCallIds) messages.pop();
      return { messages };
    },
  };
  const ctx: Host = { sessionManager: sm, cwd: workspace, agent: { id: 'main' }, ui: {},
    model: { id: 'test', api: 'openai-responses', contextWindow: 128000 },
    isIdle: () => false, getContextBreakdown: async () => undefined };
  const fire = (type: string, payload = {}, agent = ctx.agent) => hooks[type]({ type, ...payload }, { ...ctx, agent });
  const wire = { tools: [] as Host[] };
  const live = { sessionManager: sm, agent: { wireTools: wire },
    settings: { getAgentDir: () => workspace, rawValue: () => undefined },
    async forceHeadFold() { await setImmediate(); wire.tools = Object.values(registered); } };
  const open = async () => {
    createOmpExtension({ ...options, onCore(c) { core = c; } })({
      pi: { getReadableCompactionEntry, isUserWrittenPrompt: (m: Host) => m.attribution === 'user',
        AgentRegistry: { global: () => ({ get: () => ({ session: live }) }) } },
      on: (name: string, fn: Function) => { hooks[name] = fn; },
      getActiveTools: () => tools,
      registerTool: (definition: Host) => { registered[definition.name] = definition; },
      registerCommand: (_name: string, definition: Host) => { command = definition; },
    });
    if (!wire.tools.length) wire.tools = Object.values(registered);
    await fire('session_start');
  };
  const push = (role: string, content: unknown, extra = {}) => {
    const message = { role, content, timestamp: ++serial, ...extra };
    branch.push({ type: 'message', id: 'm' + serial, message });
    return message;
  };
  const view = async () => {
    const event = structuredClone(sm.buildSessionContext({ model: ctx.model }));
    return ((await fire('context', event)) ?? event).messages as Host[];
  };
  const execute = (name: ToolName, args: Host) => registered[name].execute('wire', args, null, null, ctx);
  const call = async (name: ToolName, args: Host, wire = args, siblings: Host[] = []) => {
    const message = push('assistant', [{ type: 'toolCall', name, id: 'wire', arguments: wire }, ...siblings], {
      stopReason: 'toolUse', usage: { input: 200, cacheRead: 50, cacheWrite: 10, output: 30, cost: { total: 0.01 } },
    });
    fire('assistant_message', { message });
    fire('message_end', { message: structuredClone(message) });
    const result = await execute(name, args);
    const receipt = push('toolResult', result.content, { toolCallId: 'wire', toolName: name, details: result.details });
    await fire('turn_end', { message, toolResults: [receipt] });
    return result;
  };
  const reject = async (name: ToolName, args: Host) => {
    await assert.rejects(call(name, args));
    push('toolResult', 'rejected', { toolCallId: 'wire', toolName: name, isError: true });
  };
  const interrupt = async (name: ToolName, args: Host, tail: Host[] = []) => {
    const call: Host = { type: 'toolCall', name, id: 'wire', arguments: args };
    const message = push('assistant', [call], { stopReason: 'toolUse', usage: { input: 200, output: 30 } });
    const end = branch.length;
    push('toolResult', 'interrupted', { toolCallId: 'wire', toolName: name, isError: true });
    for (const extra of tail) push('custom', 'snapshot', extra);
    await fire('agent_end');
    return { call, message, end };
  };
  const reopenRetry = async (args: Host, tail: Host[] = []) => {
    const { call, end } = await interrupt('penro_replace', args, tail);
    await open();
    await view();
    branch.splice(end);
    await fire('agent_start');
    return call;
  };
  const finishRetry = async (args: Host) => {
    const result = await execute('penro_replace', args);
    push('toolResult', result.content, { toolCallId: 'wire', toolName: 'penro_replace', details: result.details });
    await fire('agent_end');
  };
  const replace = async () => {
    const result = await call('penro_find', { queries: ['one old fact'] });
    const id = result.content[0].text.split('\n')[1].split(' | ')[0];
    return call('penro_replace', { changes: [edit(id)] });
  };
  const fork = async (kind = 'whole') => {
    const previousSessionFile = sm.getSessionFile();
    Object.assign(header, { id: 'child', parentSession: header.id, forkTrigger: 'fork' });
    ctx.isIdle = () => kind !== 'busy';
    if (kind === 'cold') await open();
    else if (kind === 'entry' || kind === 'older entry') await fire('session_branch', { previousSessionFile });
    else await fire('session_switch', { reason: 'fork', previousSessionFile });
    ctx.isIdle = () => false;
  };
  await open();
  push('user', 'previous');
  push('assistant', 'one old fact ' + 'source '.repeat(50) + 'original-only marker ' + 'source '.repeat(50));
  push('user', 'current');
  await fire('agent_end');
  return { branch, ctx, sm, tools, registered, header, push, call, reject, execute, view, replace, fire, open,
    interrupt, reopenRetry, finishRetry, wire, fork,
    core: () => core, run: (s: string) => command.handler(s, ctx),
    history: () => readFileSync(join(core.archive, 'history.txt'), 'utf8') };
}

const hasSummary = (messages: Host[]) => messages.some(m => /<penro_summary[^>]*>.*blue sample/s.test(m.content));

test('linear OMP calls consume just the successful replace, persist the edit and preserve recovery', async t => {
  const h = await host(t), result = await h.replace();
  assert.equal(result.details.commit, h.core().history().at(-1));
  const projected = await h.view(), initial = h.core().archive;
  assert.ok(hasSummary(projected));
  assert.match(projected.at(-1)!.content, /penro_receipt/);
  assert.equal(projected.filter(m => m.role === 'toolResult').length, 1);
  assert.equal(h.core().status().requests, 2);
  assert.equal(h.core().status().input, 260);
  assert.equal(h.core().status().lastCached, 50);
  assert.equal(h.core().status().reportedCost, 0.02);
  await h.open();
  assert.equal(h.core().archive, initial);
  assert.deepEqual(await h.view(), projected);
  assert.equal(h.core().status().local_compaction_count, 1);
  assert.match(h.history(), /one old fact/);
  assert.match(h.core().recover(h.core().view()[1].id)[0].content as string, /one old fact/);
  const reused = await h.call('penro_find', { queries: ['blue sample'] });
  assert.match(reused.content[0].text, /self_id: r\d+/);
  assert.equal((await h.view()).at(-1)!.role, 'toolResult');
});

type PlanHost = Awaited<ReturnType<typeof host>>;
const planPath = 'local://execution.md';
const inlinePlan = (body: string) => `<plan path="${planPath}">\n${body}\n</plan>`;

function approve(h: PlanHost, body: string) {
  h.branch.push({ type: 'mode_change', id: `approve-${h.branch.length}`, mode: 'none',
    data: { approvedPlanFilePath: planPath } });
  return h.push('developer', `Execute the approved plan.\n${inlinePlan(body)}`, { synthetic: true, attribution: 'agent' });
}

function planReference(h: PlanHost, body: string) {
  return h.push('custom', [{ type: 'text', text: inlinePlan(body) }],
    { customType: 'plan-mode-reference', display: false, attribution: 'agent' });
}

test('a recorded replacement across an approved plan keeps it, its reference and the latest request', async t => {
  const h = await host(t), archive = h.core().archive;
  h.push('assistant', 'preparation ' + 'notes '.repeat(100));
  const plan = approve(h, 'keep deployment order');
  const reference = planReference(h, 'keep deployment order');
  h.push('assistant', 'execution log ' + 'steps '.repeat(100));
  const followup = h.push('user', 'continue deployment');
  await h.fire('agent_end');
  assert.doesNotMatch(JSON.stringify(h.core().view()), /keep deployment order/);
  const latest = h.core().view().at(-1)!;
  const found = await h.call('penro_find', { queries: ['preparation', 'keep deployment order', 'execution log'] });
  const ids = found.content[0].text.split('\n').slice(1).map((line: string) => line.split(' | ')[0]);
  assert.equal(ids.length, 2);
  await h.call('penro_replace', { changes: [{ ...edit(ids[0]), end_id: ids[1] }] });
  await h.open();
  assert.equal(h.core().archive, archive);
  const messages = await h.view();
  assert.ok(hasSummary(messages));
  assert.deepEqual(messages.filter(m => ['developer', 'custom'].includes(m.role)), [plan, reference]);
  assert.deepEqual(messages.find(m => m.content === followup.content), followup);
  assert.ok(!messages.some(m => m.role === 'assistant' && typeof m.content === 'string' && /preparation|execution log/.test(m.content)));
  await assert.rejects(h.call('penro_replace', { changes: [edit(latest.id, null)] }), /Latest user request is protected/);
});

test('native compaction can drop the approved developer message without exposing its recovery reference', async t => {
  const h = await host(t);
  approve(h, 'preserve schema');
  h.push('user', 'execute migration');
  const firstKeptEntryId = h.branch.at(-1)!.id;
  const reference = planReference(h, 'preserve schema');
  await h.fire('agent_end');
  const saved = { type: 'compaction', id: 'cut', firstKeptEntryId, summary: 'native summary' };
  h.branch.push(saved);
  await h.fire('session_compact', { compactionEntry: saved });
  await h.open();
  const messages = await h.view();
  assert.deepEqual(messages, h.sm.buildSessionContext().messages);
  assert.deepEqual(messages.at(-1), reference);
  assert.doesNotMatch(JSON.stringify(h.core().view()), /preserve schema/);
  const found = await h.call('penro_find', { queries: ['preserve schema'] });
  assert.match(found.content[0].text, /No matching current groups/);
});

test('approving the same path again makes the previous plan foldable', async t => {
  const h = await host(t);
  approve(h, 'obsolete sequence');
  await h.fire('agent_end');
  assert.deepEqual(h.core().find(['obsolete sequence']), []);
  const current = approve(h, 'revised sequence');
  const found = await h.call('penro_find', { queries: ['obsolete sequence', 'revised sequence'] });
  assert.match(found.content[0].text, /obsolete sequence/);
  assert.doesNotMatch(found.content[0].text, /revised sequence/);
  const id = found.content[0].text.split('\n')[1].split(' | ')[0];
  await h.call('penro_replace', { changes: [edit(id, null)] });
  await h.open();
  assert.deepEqual((await h.view()).filter(m => m.role === 'developer'), [current]);
  assert.match(h.history(), /obsolete sequence/);
  assert.ok(!h.core().view().some(n => n.messages?.some(m => m.role === 'developer')));
});

test('a whole fork inherits plan protection, but a rewritten approval cannot inherit the edit', async t => {
  const h = await host(t);
  const index = h.branch.length;
  const plan = approve(h, 'branch-local constraint');
  await h.replace();
  await h.fork();
  const messages = await h.view();
  assert.ok(hasSummary(messages));
  assert.deepEqual(messages.find(m => m.role === 'developer'), plan);
  assert.deepEqual(h.core().find(['branch-local constraint']), []);
  const child = h.core().archive;
  h.branch[index].data.approvedPlanFilePath = 'local://different.md';
  await h.open();
  assert.notEqual(h.core().archive, child);
  assert.ok(!hasSummary(await h.view()));
  assert.equal(h.core().find(['branch-local constraint']).length, 1);
});

for (const kind of ['tree', 'clear']) {
  test(`${kind} does not protect a matching plan without a branch-local approval`, async t => {
    const h = await host(t), start = h.branch.length;
    const plan = approve(h, 'reused instructions');
    await h.fire('agent_end');
    assert.deepEqual(h.core().find(['reused instructions']), []);
    if (kind === 'tree') h.branch.splice(start);
    else h.branch.push({ type: 'reset_boundary', id: 'reset' });
    h.push('user', 'new task');
    h.push('developer', plan.content, { synthetic: true, attribution: 'agent' });
    await h.fire(`session_${kind}`);
    assert.deepEqual((await h.view()).at(-1)?.content, plan.content);
    assert.equal(h.core().find(['reused instructions']).length, 1);
  });
}

function shakeView(h: PlanHost) {
  const raw = new Map<string, Host>();
  const getEntry = (id: string) => raw.get(id) ?? h.branch.find(row => row.id === id && row.type !== 'custom');
  const getBranchView = () => h.branch.filter(row => row.type !== 'custom' || raw.has(row.id))
    .map(row => raw.get(row.id) ?? row);
  Object.assign(h.sm, { getEntry, getBranchView, getBranch: getBranchView });
  return (index: number, op: Host, patch: Host, withDelta = true) => {
    const old = h.branch[index];
    const data = { at: patch.prunedAt ?? patch.shakeRewriteAt, ops: [{ entryId: old.id, ...op }] };
    const delta = { type: 'custom', id: 'delta' + data.at, customType: 'shake-delta-v1', data };
    if (!raw.has(old.id)) raw.set(old.id, old);
    if (withDelta) raw.set(delta.id, delta);
    h.branch[index] = { ...old, message: { ...old.message, ...patch } };
    h.branch.push({ ...delta, customType: 'shake-delta-v1:applied', data: undefined });
    return data.ops[0] as Host;
  };
}

function reportReads(h: PlanHost) {
  const shake = shakeView(h);
  const input = { path: 'report.txt' };
  const read = async (id: string, text: string, ...images: Host[]) => {
    const message = h.push('assistant', [{ type: 'toolCall', name: 'read', id, arguments: input }],
      { stopReason: 'toolUse', usage: { input: 300, output: 10 } });
    h.fire('assistant_message', { message });
    const event = { toolName: 'read', toolCallId: id, input, content: [{ type: 'text', text }, ...images] };
    const { content, details } = await h.fire('tool_result', event) ?? event;
    const result = h.push('toolResult', content, { toolName: 'read', toolCallId: id, details, isError: false });
    return () => h.fire('turn_end', { message, toolResults: [result] });
  };
  const notice = 'Superseded by a later read of report.txt';
  const prune = (index: number, at: number, withDelta = true) =>
    shake(index, { kind: 'prune', toolCallId: h.branch[index].message.toolCallId, notice },
      { content: [{ type: 'text', text: notice }], prunedAt: at }, withDelta);
  return { read, prune, notice, shake };
}

async function repeatedRead(t: TestContext) {
  const h = await host(t), { read, prune, notice } = reportReads(h);
  const first = await read('first', 'evidence '.repeat(25000));
  await first();
  const index = h.branch.length - 1, old = h.branch[index];
  assert.match(old.message.content[0].text, /tool-out/);
  await h.replace();
  const second = await read('second', 'updated report ' + 'data '.repeat(100));
  return { ...h, old, second, prune: (withDelta = true) => prune(index, 100, withDelta), notice };
}

for (const cold of [false, true]) {
  test(`superseded read keeps edits and cumulative usage on ${cold ? 'cold open' : 'live turn_end'}`, async t => {
    const h = await repeatedRead(t), core = h.core();
    if (cold) {
      await h.second();
      approve(h, 'review the report');
      planReference(h, 'review the report');
      await h.fire('agent_end');
    }
    const before = core.status(), history = h.history();
    assert.equal(before.requests, 4);
    assert.equal(before.bash_ingress_offload_count, 1);
    assert.ok(before.bash_ingress_saved_tokens > 0);
    const previous = core.view()[0].id;
    h.prune();
    const checkView = async () => {
      const messages = await h.view();
      assert.ok(hasSummary(messages));
      assert.ok(messages.some(m => /penro_receipt/.test(m.content)));
      assert.deepEqual(messages.find(m => m.toolCallId === 'first')?.content, [{ type: 'text', text: h.notice }]);
      assert.match(messages.find(m => m.toolCallId === 'second')?.content[0].text, /updated report/);
      if (cold) {
        assert.deepEqual(messages.slice(-2), h.branch.filter(r => r.message).slice(-2).map(r => r.message));
        assert.doesNotMatch(JSON.stringify(h.core().view()), /review the report/);
      }
    };
    if (cold) await h.open();
    else {
      h.ctx.isIdle = () => true;
      await checkView();
      assert.equal(h.history(), history);
      assert.deepEqual(core.status(), before);
      h.ctx.isIdle = () => false;
      await h.second();
      assert.equal(h.core(), core);
    }
    const checkRun = (requests: number, folds: number) => {
      assert.equal(h.core().archive, core.archive);
      const stats = h.core().status();
      assert.equal(stats.requests, requests);
      assert.equal(stats.local_compaction_count, folds);
      assert.equal(stats.bash_ingress_offload_count, 1);
      assert.equal(stats.bash_ingress_saved_tokens, before.bash_ingress_saved_tokens);
    };
    checkRun(cold ? 0 : 4, 1);
    await checkView();
    if (!cold) {
      assert.equal(core.view()[0].id, previous);
      await assert.rejects(h.call('penro_replace', { changes: [edit(previous, null)] }), /penro_find/);
      h.push('toolResult', 'rejected', { toolCallId: 'wire', toolName: 'penro_replace', isError: true });
      await h.fire('agent_end');
    }
    await h.open();
    checkRun(0, 1);
    await checkView();
    const found = await h.call('penro_find', { queries: ['updated report'] });
    const id = found.content[0].text.split('\n')[1].split(' | ')[0];
    await h.call('penro_replace', { changes: [edit(id, 'report revised')] });
    checkRun(2, 2);
    await h.open();
    checkRun(0, 2);
    const messages = await h.view();
    assert.ok(hasSummary(messages));
    assert.ok(messages.some(m => /<penro_summary[^>]*>.*report revised/s.test(m.content)));
    if (!cold) {
      h.old.message.content = [{ type: 'text', text: 'rewritten after checkpoint' }];
      await h.open();
      assert.notEqual(h.core().archive, core.archive);
      assert.ok(!hasSummary(await h.view()));
    }
  });
}

for (const change of ['changed hidden original', 'rewritten source', 'conflicting notice', 'absent delta']) {
  test(`superseded read starts a clean run on ${change}`, async t => {
    const h = await repeatedRead(t), prior = h.core().archive;
    await h.second();
    const op = h.prune(change !== 'absent delta');
    if (change === 'changed hidden original') h.old.message.content = [{ type: 'text', text: 'rewritten behind notice' }];
    if (change === 'rewritten source') h.branch[1].message.content = 'rewritten alongside prune';
    if (change === 'conflicting notice') op.notice = 'different notice';
    await h.fire('agent_start');
    assert.notEqual(h.core().archive, prior);
    const messages = await h.view();
    assert.ok(!hasSummary(messages));
    assert.doesNotMatch(JSON.stringify(messages), /penro_receipt/);
  });
}

test('a whole fork can rewind across a superseded read without losing the earlier edit', async t => {
  const h = await repeatedRead(t);
  h.prune();
  await h.second();
  const expected = await h.view(), newLeafId = h.branch.at(-1)!.id;
  assert.ok(hasSummary(expected));
  h.push('user', 'discard on rewind');
  await h.fire('agent_end');
  await h.fork();
  const oldLeafId = h.branch.pop()!.id;
  h.sm.bodyRevision++;
  await h.fire('session_tree', { oldLeafId, newLeafId });
  assert.deepEqual(await h.view(), expected);
  await h.open();
  assert.deepEqual(await h.view(), expected);
  assert.doesNotMatch(h.history(), /discard on rewind/);
});

test('clearing images then superseding the same read keeps the deletion, fold and receipt', async t => {
  const h = await host(t), { read, shake, prune, notice } = reportReads(h);
  const image = { type: 'image', mimeType: 'image/png', data: 'YWJj' };
  const first = await read('first', 'old scan', image);
  await first();
  const index = h.branch.length - 1, [a, b] = h.core().view();
  await h.call('penro_replace', { changes: [edit(a.id), edit(b.id, null)] });
  const receipt = (await h.view()).at(-1)!.content;
  assert.match(receipt, /penro_receipt/);
  const caption = [{ type: 'text', text: 'old scan' }];
  shake(index, { kind: 'images' }, { content: caption, shakeRewriteAt: 100 });
  await h.fire('agent_start');
  assert.deepEqual((await h.view()).find(m => m.toolCallId === 'first')?.content, caption);
  const second = await read('second', 'new scan');
  prune(index, 101);
  await second();
  for (const reopen of [false, true]) {
    if (reopen) await h.open();
    const messages = await h.view();
    assert.ok(hasSummary(messages));
    assert.ok(messages.some(m => m.content === receipt));
    assert.doesNotMatch(JSON.stringify(messages), /original-only marker|old scan|YWJj/);
    const result = messages.find(m => m.toolCallId === 'first')!;
    assert.deepEqual(result.content, [{ type: 'text', text: notice }]);
    assert.equal(result.shakeRewriteAt, 100);
    assert.equal(result.prunedAt, 101);
    assert.equal(messages.find(m => m.toolCallId === 'second')?.content[0].text, 'new scan');
  }
  image.data = 'ZGVm';
  await h.open();
  const raw = await h.view();
  assert.match(raw[1].content, /original-only marker/);
  assert.doesNotMatch(JSON.stringify(raw), /penro_summary|penro_receipt/);
});

test('rewinding after restart verifies the earlier edit between two read prunes', async t => {
  const h = await host(t), { read, prune, notice } = reportReads(h);
  const first = await read('first', 'first report');
  await first();
  const a = h.branch.length - 1, original = h.branch[a].message;
  const second = await read('second', 'second report');
  const b = h.branch.length - 1;
  prune(a, 100);
  await second();
  await h.replace();
  const receipt = (await h.view()).at(-1)!.content;
  assert.match(receipt, /penro_receipt/);
  const third = await read('third', 'third report');
  prune(b, 101);
  await third();
  await h.fire('agent_end');
  const earlier = await h.view(), cut = h.branch.length;
  assert.ok(hasSummary(earlier));
  assert.ok(earlier.some(m => m.content === receipt));
  assert.deepEqual(earlier.filter(m => m.toolName === 'read').map(m => m.content[0].text),
    [notice, notice, 'third report']);
  await h.call('penro_find', { queries: ['previous'] });
  await h.call('penro_replace', { changes: [edit(h.core().view()[0].id, 'future summary')] });
  const later = await h.view();
  assert.match(later[0].content, /future summary/);
  assert.match(later.at(-1)!.content, /penro_receipt/);
  await h.open();
  assert.deepEqual(await h.view(), later);
  h.branch.length = cut;
  await h.open();
  assert.deepEqual(await h.view(), earlier);
  await h.open();
  assert.deepEqual(await h.view(), earlier);
  original.content[0].text = 'rewritten behind the first prune';
  await h.open();
  const raw = await h.view();
  assert.match(raw[1].content, /original-only marker/);
  assert.doesNotMatch(JSON.stringify(raw), /penro_summary|penro_receipt/);
});

for (const kind of ['images', 'elide']) {
  test(`/shake ${kind} keeps unrelated edits on restart, but not over a rewritten original`, async t => {
    const h = await host(t), shake = shakeView(h);
    const image = { type: 'image', mimeType: 'image/png', data: 'YWJj' };
    const caption = { type: 'text', text: 'inspect this' }, source = 'old evidence '.repeat(80);
    const index = h.branch.length;
    if (kind === 'images') h.push('user', [caption, image]);
    else h.push('assistant', [{ type: 'text', text: source }]);
    const old = h.branch[index];
    h.push('user', 'continue');
    await h.fire('agent_end');
    const [a, b] = h.core().view();
    await h.call('penro_replace', { changes: [edit(a.id), edit(b.id, null)] });
    const archive = h.core().archive;
    if (kind === 'images') shake(index, { kind }, { content: [caption], shakeRewriteAt: 100 });
    else {
      const replacement = '[elided]'; // Digest below is Bun.hash.wyhash(source, 0n) in hex.
      shake(index, { kind: 'prose', blockIndex: 0, start: 0, end: source.length, tokens: 240,
        digest: '8b3e3495e968f6af', level: 'elide', replacement, replacementTokens: 4 },
        { content: [{ type: 'text', text: replacement }], shakeRewriteAt: 100, elidedOutputTokens: 236 });
    }
    await h.fire('agent_start');
    for (const reopen of [false, true]) {
      if (reopen) await h.open();
      const messages = await h.view();
      assert.ok(hasSummary(messages));
      assert.doesNotMatch(JSON.stringify(messages), /original-only marker|old evidence|YWJj/);
      assert.ok(messages.some(m => m.timestamp === old.message.timestamp &&
        m.content[0].text === (kind === 'images' ? caption.text : '[elided]')));
      assert.match(messages.at(-1)!.content, /penro_receipt/);
    }
    if (kind === 'images') image.data = 'ZGVm';
    else old.message.content[0].text = 'other evidence';
    await h.open();
    assert.notEqual(h.core().archive, archive);
    assert.match(JSON.stringify(await h.view()), /original-only marker/);
  });
}

test('find accepts one to eight queries and cannot submit changes', async t => {
  const h = await host(t), id = h.core().view()[1].id;
  const queries = ['one old fact', 'previous', 'a', 'b', 'c', 'd', 'e', 'f'];
  const found = await h.call('penro_find', { queries });
  assert.equal(found.details.status, 'context_lookup');
  assert.ok(found.content[0].text.includes(`\n${id} | `));
  for (const args of [{ queries: [] }, { queries: [...queries, 'g'] }, { queries: [123] },
    { queries, changes: [edit(id, null)] }, { queries, action: 'find' }]) {
    await h.reject('penro_find', args);
  }
  assert.equal(h.core().history().length, 0);
});

test('replace requires explicit boundaries and text, rejects extras and protects the latest request', async t => {
  const h = await host(t), start_id = h.core().view()[1].id, latest = h.core().view().at(-1)!.id;
  const change = edit(start_id, null);
  for (const invalid of [{ start_id, text: null }, { start_id, end_id: start_id },
    { ...change, extra: true }, { ...change, override: false }, { ...change, correction: false }]) {
    await h.reject('penro_replace', { changes: [invalid] });
  }
  await h.reject('penro_replace', { changes: [change], queries: ['previous'] });
  await h.reject('penro_replace', { changes: [change], action: 'replace' });
  await assert.rejects(h.call('penro_replace', { changes: [edit(latest, null)] }), /Latest user request is protected/);
  assert.equal(h.core().history().length, 0);
});

test('explicit null deletes only the selected group and preserves the original on reopen', async t => {
  const h = await host(t);
  await h.call('penro_replace', { changes: [edit(h.core().view()[1].id, null)] });
  await h.open();
  const messages = await h.view();
  assert.deepEqual(messages.slice(0, 2).map(m => m.content), ['previous', 'current']);
  assert.doesNotMatch(JSON.stringify(messages), /original-only marker/);
  assert.match(h.history(), /original-only marker/);
});

test('replace uses recorded public text, not expanded secrets', async t => {
  const h = await host(t), id = h.core().view()[1].id;
  await h.call('penro_replace', { changes: [edit(id, 'private expansion')] }, { changes: [edit(id, 'public token')] });
  assert.match((await h.view())[1].content, /<penro_summary[^>]*>.*public token/s);
  assert.doesNotMatch(h.history(), /private expansion/);
});

test('a recorded find cannot authorize replace even with matching ID and arguments', async t => {
  const h = await host(t), args = { changes: [edit(h.core().view()[1].id)] };
  h.push('assistant', [{ type: 'toolCall', name: 'penro_find', id: 'wire', arguments: args }], { stopReason: 'toolUse' });
  await assert.rejects(h.execute('penro_replace', args), /recorded/i);
  assert.equal(h.core().history().length, 0);
});

test('switching presets changes the available rewrite modes', async t => {
  const h = await host(t), id = h.core().view()[1].id;
  const write = (change: Host) => h.call('penro_replace', { changes: [change] });
  const expectFields = (schema: Host, ...names: string[]) => {
    const expected = new Set(names);
    assert.deepEqual(new Set(Object.keys(schema.properties)), expected);
    assert.deepEqual(new Set(schema.required), expected);
    assert.equal(schema.additionalProperties, false);
  };
  const item = () => h.wire.tools.find(tool => tool.name === 'penro_replace')!.parameters.properties.changes.items;
  expectFields(h.registered.penro_find.parameters, 'queries');
  expectFields(h.registered.penro_replace.parameters, 'changes');
  expectFields(item(), 'start_id', 'end_id', 'text');
  await h.reject('penro_replace', { changes: [{ ...edit(id), mode: 'replace' }] });
  await h.run('preset experimental');
  expectFields(item(), 'start_id', 'end_id', 'text', 'mode');
  await h.reject('penro_replace', { changes: [edit(id)] });
  await write({ ...edit(id), mode: 'replace' });
  const summary = h.core().view()[1];
  const revision = edit(summary.id, 'corrected blue sample with additional detail');
  await h.reject('penro_replace', { changes: [{ ...revision, mode: 'replace' }] });
  await write({ ...revision, mode: 'correction' });
  assert.equal(h.core().view()[1].text, summary.text);
  const projected = await h.view();
  assert.match(projected.at(-2)!.content, /Correction.*corrected blue sample/);
  assert.match(projected.at(-1)!.content, /penro_receipt/);
  await write({ ...revision, mode: 'override' });
  assert.match(h.core().view()[1].text!, /^corrected blue sample/);
  await h.run('preset paper-v1');
  expectFields(item(), 'start_id', 'end_id', 'text');
  const deletion = edit(h.core().view()[1].id, null);
  await h.reject('penro_replace', { changes: [{ ...deletion, mode: 'replace' }] });
  await write(deletion);
  assert.ok(!h.core().view().some(node => node.id === deletion.start_id));
});

for (const source of ['command', 'settings']) {
  test(`${source} preset survives idle reopen and an experimental F5 retry`, async t => {
    const h = await host(t);
    const select = async (preset: string) => {
      if (source === 'command') await h.run('preset ' + preset);
      else {
        const choices = ['Preset: ' + h.core().preset, preset, 'Done'];
        h.ctx.ui.select = () => choices.shift();
        await h.run('settings');
      }
      await h.open();
      assert.equal(h.core().preset, preset);
    };
    await select('experimental');
    await h.view();
    const args = { changes: [{ ...edit(h.core().view()[1].id), mode: 'replace' }] };
    await h.reopenRetry(args);
    await h.finishRetry(args);
    await select('paper-v1');
    assert.ok(hasSummary(await h.view()));
    await h.call('penro_replace', { changes: [edit(h.core().view()[1].id, null)] });
    assert.ok(!hasSummary(await h.view()));
  });
}

test('a parallel call cannot consume a pending sibling, nor replay on reopen', async t => {
  const h = await host(t);
  const args = { changes: [edit(h.core().view()[1].id, 'hidden')] };
  await assert.rejects(h.call('penro_replace', args, args, [{ type: 'toolCall', name: 'bash', id: 'also', arguments: {} }]), /alone/);
  await h.open();
  await h.view();
  await assert.rejects(h.execute('penro_replace', args), /Stale/);
  assert.match((await h.view())[1].content, /one old fact/);
  assert.equal(h.core().history().length, 0);
});

for (const first of ['live', 'agent_start', 'execute', 'changed prefix', 'changed call', 'successful result']) {
  test(`OMP retry only reopens the exact failed solo Penro call: ${first}`, async t => {
    const h = await host(t);
    const args = { changes: [edit(h.core().view()[1].id)] };
    const call: Host = { type: 'toolCall', name: 'penro_replace', id: 'wire', arguments: args };
    h.push('assistant', [call], { stopReason: 'toolUse', usage: { input: 200, output: 30 } });
    h.push('toolResult', 'prior result', { toolCallId: 'wire', toolName: 'penro_replace', isError: first !== 'successful result' });
    await h.fire('agent_end');
    const prior = h.core().archive;
    if (first !== 'live') {
      await h.open();
      await h.view();
    }
    h.branch.pop();
    if (first === 'changed prefix') h.branch[1].message.content = 'unrelated source';
    if (first === 'changed call') call.arguments = { changes: [edit('r000001', null)] };
    if (first === 'agent_start') await h.fire('agent_start');
    if (first !== 'live' && first !== 'agent_start' && first !== 'execute') {
      await assert.rejects(h.execute('penro_replace', call.arguments), /Stale/);
      assert.equal(h.core().history().length, 0);
      return;
    }
    const result = await h.execute('penro_replace', args);
    h.push('toolResult', result.content, { toolCallId: 'wire', toolName: 'penro_replace', details: result.details });
    assert.ok(hasSummary(await h.view()));
    assert.equal(h.core().status().requests, 0);
    await h.open();
    assert.equal(h.core().archive, prior);
    assert.ok(hasSummary(await h.view()));
    assert.equal(h.core().history().length, 1);
  });
}

for (const unrelated of [false, true]) {
  test(`F5 can drop a trailing eval snapshot but no unrelated messages: unrelated=${unrelated}`, async t => {
    const h = await host(t);
    await h.replace();
    const prior = await h.view();
    const args = { changes: [edit(h.core().view()[0].id, null)] };
    const snapshot = { customType: 'eval-state-context', display: false, attribution: 'agent' };
    await h.reopenRetry(args, unrelated ? [{ ...snapshot, customType: 'other' }, snapshot] : [snapshot]);
    if (unrelated) {
      await assert.rejects(h.execute('penro_replace', args));
      assert.equal((await h.view())[0].content, 'previous');
      return;
    }
    await h.finishRetry(args);
    await h.open();
    const messages = await h.view();
    assert.deepEqual(messages.slice(0, -1).map(m => m.content), prior.slice(1).map(m => m.content));
    assert.match(messages.at(-1)!.content, /penro_receipt/);
    assert.equal(h.core().history().length, 2);
  });
}

for (const changed of ['wire', 'execute', 'in-place', 'prefix']) {
  test(`F5 rejects changes after agent_start: ${changed}`, async t => {
    const h = await host(t);
    const [previous, source] = h.core().view();
    const call = await h.reopenRetry({ changes: [edit(previous.id, null)] });
    const deletion = { changes: [edit(source.id, null)] };
    if (changed === 'wire') call.arguments = deletion;
    if (changed === 'in-place') Object.assign(call.arguments.changes[0], deletion.changes[0]);
    if (changed === 'prefix') h.branch[1].message.content += ' changed after validation';
    await assert.rejects(h.execute('penro_replace', changed === 'prefix' ? call.arguments : deletion));
    assert.equal(h.core().history().length, 0);
    const messages = await h.view();
    assert.equal(messages[0].content, 'previous');
    assert.match(messages[1].content, /original-only marker/);
  });
}

test('a live idle whole-session /fork copies the edit and receipt but isolates child writes', async t => {
  const h = await host(t);
  await h.replace();
  await h.fire('agent_end');
  const original = await h.view(), parent = h.core().archive, checkpoint = h.branch.length;
  assert.ok(hasSummary(original));
  assert.match(original.at(-1)!.content, /penro_receipt/);
  h.branch.push({ type: 'custom', id: 'fork-activation', customType: 'session-activation' });
  await h.fork();
  const child = h.core().archive;
  assert.notEqual(child, parent);
  assert.deepEqual(await h.view(), original);
  await h.open();
  assert.equal(h.core().archive, child);
  assert.deepEqual(await h.view(), original);
  assert.match(h.core().recover(h.core().view()[1].id)[0].content as string, /original-only marker/);
  await h.call('penro_find', { queries: ['previous'] });
  await h.call('penro_replace', { changes: [edit(h.core().view()[0].id, null)] });
  assert.ok(hasSummary(await h.view()));
  assert.notEqual((await h.view())[0].content, 'previous');
  h.branch.length = checkpoint;
  h.header.id = 'one';
  delete h.header.parentSession;
  delete h.header.forkTrigger;
  await h.open();
  assert.equal(h.core().archive, parent);
  assert.deepEqual(await h.view(), original);
});

test('a whole fork can rewind to its inherited receipt and revisit the same leaf', async t => {
  const h = await host(t);
  await h.replace();
  const newLeafId = h.branch.at(-1)!.id, expected = await h.view();
  h.push('user', 'later prompt');
  await h.fire('agent_end');
  await h.fork();
  const oldLeafId = h.branch.pop()!.id;
  h.sm.bodyRevision++;
  await h.fire('session_tree', { oldLeafId, newLeafId });
  assert.deepEqual(await h.view(), expected);
  await h.fire('session_tree', { oldLeafId: newLeafId, newLeafId });
  assert.deepEqual(await h.view(), expected);
  await h.open();
  assert.deepEqual(await h.view(), expected);
});

test('a whole fork inherits edits and receipts after the reopened parent publishes its restored tail', async t => {
  const h = await host(t);
  await h.replace();
  h.push('user', 'restored tail');
  await h.open();
  const published = await h.view();
  assert.ok(hasSummary(published));
  assert.ok(published.some(m => /penro_receipt/.test(m.content)));
  assert.equal(published.at(-1)!.content, 'restored tail');
  await h.fork();
  assert.deepEqual(await h.view(), published);
});

for (const kind of ['entry', 'older entry', 'filtered', 'rewritten', 'cold', 'busy', 'reopened',
  'unpublished', 'unpublished after reopen', 'unpublished after settings and preview']) {
  test(`${kind} fork starts from raw child history, not the parent archive`, async t => {
    const h = await host(t);
    await h.replace();
    const end = h.branch.length, parent = h.core().archive;
    if (kind === 'older entry' || kind === 'filtered') {
      h.push('user', 'future-only');
      await h.fire('agent_end');
      h.branch.length = end;
    } else if (kind === 'rewritten') {
      h.branch[1].message.content = 'new source';
    } else if (kind === 'reopened') {
      await h.open();
    } else if (kind.startsWith('unpublished')) {
      h.push('user', 'unpublished parent fact');
      const args = { queries: ['unpublished'] };
      h.push('assistant', [{ type: 'toolCall', name: 'penro_find', id: 'wire', arguments: args }], { stopReason: 'toolUse' });
      await h.execute('penro_find', args);
      assert.match(h.history(), /unpublished parent fact/);
      h.branch.length = end;
      if (kind !== 'unpublished') await h.open();
      if (kind === 'unpublished after settings and preview') {
        await h.run('preset paper-v1');
        h.ctx.isIdle = () => true;
        assert.ok(hasSummary(await h.view()));
      }
    }
    await h.fork(kind);
    const child = h.core().archive;
    assert.notEqual(child, parent);
    for (const reopen of [false, true]) {
      if (reopen) await h.open();
      assert.equal(h.core().archive, child);
      assert.equal(h.core().history().length, 0);
      const messages = await h.view();
      assert.deepEqual(messages[1], h.branch[1].message);
      assert.doesNotMatch(JSON.stringify(messages), /penro_summary|penro_receipt/);
    }
    assert.match(h.history(), kind === 'rewritten' ? /message: assistant\nnew source/ : /original-only marker/);
    for (const name of ['history.txt', 'history.jsonl', 'active.json'])
      assert.doesNotMatch(readFileSync(join(child, name), 'utf8'), /unpublished|future-only|penro_receipt/);
  });
}

for (const kind of ['tree', 'clear', 'rewrite', 'offline', 'memory', 'reuse', 'implicit']) {
  test(`${kind} starts a clean archive instead of restoring branch edits`, async t => {
    const h = await host(t);
    await h.replace();
    const prior = h.core().archive;
    if (kind === 'tree') {
      h.branch.splice(3);
      await h.fire('session_tree');
    } else if (kind === 'clear') {
      h.branch.push({ type: 'reset_boundary', id: 'clear' });
      h.push('user', 'fresh');
      await h.fire('session_clear');
      assert.doesNotMatch(h.history(), /previous/);
    } else if (kind === 'implicit') {
      h.branch.splice(3);
      await h.fire('agent_end');
    } else if (kind === 'rewrite') {
      h.branch[1].message.content = 'changed';
      h.sm.bodyRevision++;
      assert.equal((await h.view())[1].content, 'changed');
      assert.equal(h.core().archive, prior);
      await h.fire('agent_start');
    } else if (kind === 'memory') {
      h.sm.getSessionFile = () => undefined;
      await h.fire('session_switch', { reason: 'new' });
      const first = h.core().archive;
      await h.fire('session_switch', { reason: 'new' });
      assert.notEqual(h.core().archive, first);
    } else {
      if (kind === 'reuse') h.header.timestamp = 'another session';
      else h.branch[1].message.content = 'revised while away';
      await h.open();
    }
    assert.notEqual(h.core().archive, prior);
    const next = await h.view();
    assert.ok(!hasSummary(next));
    assert.doesNotMatch(JSON.stringify(next), /penro_receipt/);
    assert.match(readFileSync(join(prior, 'history.txt'), 'utf8'), /one old fact/);
  });
}

for (const change of ['persistence only', 'rewritten tail', 'different ciphertext', 'malformed signature', 'non-bash widget', 'unspilled MCP']) {
  test(`OMP cold reopen after dropping duplicate signatures and transient tool details: ${change}`, async t => {
    const h = await host(t);
    const items = [{ type: 'reasoning', id: 'rs1' }, { type: 'reasoning', id: 'rs2', encrypted_content: 'sealed' }];
    const thinking: Host[] = items.map(item => ({
      type: 'thinking', thinking: 'plan', thinkingSignature: JSON.stringify(item),
    }));
    if (change === 'different ciphertext') thinking[1].thinkingSignature = JSON.stringify({ ...items[1], encrypted_content: 'other' });
    if (change === 'malformed signature') thinking[1].thinkingSignature = '{broken';
    const calls = ['wait', 'mcp_lookup'].map(name => ({ type: 'toolCall', id: name, name, arguments: {} }));
    h.push('assistant', [...thinking, ...calls], {
      stopReason: 'toolUse', providerPayload: { type: 'openaiResponsesHistory', dt: true, items },
    });
    const wait: Host = { jobs: [{ type: change === 'non-bash widget' ? 'task' : 'bash', widget: 'running' }],
      trace: { jsonlEvents: ['started'] } };
    const mcp: Host = { serverName: 'search', mcpToolName: 'lookup', structuredContent: { found: true } };
    if (change !== 'unspilled MCP') mcp.meta = { truncation: { artifactId: 'result.txt' } };
    h.push('toolResult', 'done', { toolName: 'wait', toolCallId: 'wait', details: wait });
    h.push('toolResult', 'found', { toolName: 'mcp_lookup', toolCallId: 'mcp_lookup', details: mcp });
    const hot = structuredClone(h.branch);
    await h.replace();
    const receipt = (await h.view()).at(-1)!.content;
    assert.match(receipt, /penro_receipt/);
    assert.deepEqual(h.branch.slice(0, hot.length), hot);
    const prior = h.core().archive;
    if (change === 'rewritten tail') {
      h.push('user', 'discarded prompt');
      h.push('assistant', 'discarded answer');
      await h.fire('agent_end');
      assert.match(h.history(), /discarded answer/);
      h.branch.splice(-2);
      h.push('user', 'revised prompt');
    }
    for (const block of thinking) delete block.thinkingSignature;
    delete wait.trace.jsonlEvents;
    delete wait.jobs[0].widget;
    delete mcp.structuredContent;
    await h.open();
    if (change === 'rewritten tail') await h.fire('agent_start');
    const messages = await h.view();
    if (change !== 'persistence only' && change !== 'rewritten tail') {
      assert.notEqual(h.core().archive, prior);
      assert.doesNotMatch(JSON.stringify(messages), /penro_summary|penro_receipt/);
      assert.match(messages[1].content, /original-only marker/);
      return;
    }
    assert.ok(hasSummary(messages));
    assert.ok(messages.some(m => m.content === receipt));
    if (change === 'persistence only') assert.equal(h.core().archive, prior);
    else {
      assert.notEqual(h.core().archive, prior);
      assert.equal(messages.at(-1)!.content, 'revised prompt');
      assert.doesNotMatch(h.history(), /discarded/);
    }
  });
}

async function longEditedSession(t: TestContext) {
  const h = await host(t, { tokenEstimator: text => text.length });
  h.branch[1].message.content += 'source '.repeat(3000);
  h.sm.bodyRevision++;
  await h.fire('agent_end');
  await h.view();
  await h.replace();
  const receipt = (await h.view()).at(-1)!.content;
  assert.match(receipt, /penro_receipt/);
  const end = h.branch.length;
  h.push('user', 'private prompt', { attribution: 'user' });
  h.push('assistant', 'private answer');
  await h.fire('agent_end');
  let aborted = 0;
  h.ctx.abort = () => aborted++;
  h.ctx.getContextBreakdown = async () => ({ thresholdTokens: 10000 });
  return { ...h, receipt, end, aborted: () => aborted };
}

for (const kind of ['session_tree', 'implicit', 'offline']) {
  test(`${kind} retains a published edit across repeated prompt rewrites without copying the discarded tail`, async t => {
    const h = await longEditedSession(t);
    const journal = (archive: string) => readFileSync(join(archive, 'history.jsonl'), 'utf8');
    for (const prompt of ['first revision', 'second revision']) {
      const prior = h.core().archive, before = journal(prior);
      assert.match(before, /private answer/);
      h.branch.length = h.end;
      h.push('custom', 'snapshot', { customType: 'eval-state-context', display: false, attribution: 'agent' });
      h.sm.bodyRevision++;
      if (kind === 'session_tree') await h.fire('session_tree');
      h.push('user', prompt, { attribution: 'user' });
      if (kind === 'offline') await h.open();
      await h.fire('agent_start');
      const messages = await h.view(), current = h.core().archive;
      assert.equal(h.aborted(), 0);
      assert.ok(hasSummary(messages));
      assert.ok(messages.some(m => m.content === h.receipt));
      assert.ok(messages.some(m => m.content === prompt));
      assert.notEqual(current, prior);
      const discarded = prompt === 'first revision' ? /private prompt|private answer/ : /private|first revision/;
      assert.doesNotMatch(journal(current), discarded);
      await h.open();
      assert.deepEqual(await h.view(), messages);
      assert.doesNotMatch(journal(h.core().archive), discarded);
      assert.equal(journal(prior), before);
      h.push('assistant', 'private answer');
      await h.fire('agent_end');
    }
  });
}

for (const changed of ['source', 'receipt', 'oversized prompt']) {
  test(`rewritten tail still enforces the restored budget: ${changed}`, async t => {
    const h = await longEditedSession(t);
    h.branch.length = h.end;
    if (changed === 'source') h.branch[1].message.content += 'changed';
    if (changed === 'receipt') h.branch.at(-1)!.message.content = [{ type: 'text', text: 'changed result' }];
    h.push('user', changed === 'oversized prompt' ? 'new '.repeat(3000) : 'new', { attribution: 'user' });
    await h.open();
    assert.deepEqual(await h.view(), []);
    assert.equal(h.aborted(), 1);
    h.ctx.isIdle = () => true;
    const preview = await h.view();
    if (changed === 'oversized prompt') assert.ok(hasSummary(preview));
    else {
      assert.match(preview[1].content, /original-only marker/);
      assert.doesNotMatch(JSON.stringify(preview), /penro_summary|penro_receipt/);
    }
  });
}

test('a same-model journal rewrite with stable IDs cannot re-publish or inherit old edits', async t => {
  const h = await host(t);
  await h.replace();
  const parent = h.core().archive, revision = h.sm.bodyRevision;
  h.branch[1] = { ...h.branch[1], message: { ...h.branch[1].message, content: 'trimmed source revision' } };
  h.branch.push({ type: 'custom', id: 'rewrite', customType: 'shake-delta:applied' });
  const projected = await h.view();
  assert.equal(projected[1].content, 'trimmed source revision');
  assert.doesNotMatch(JSON.stringify(projected), /blue sample|penro_receipt/);
  assert.equal(h.core().archive, parent);
  await h.fire('agent_end');
  assert.equal(h.sm.bodyRevision, revision);
  assert.notEqual(h.core().archive, parent);
  await h.fork();
  assert.doesNotMatch(h.history(), /original-only marker|blue sample/);
  assert.match(h.history(), /trimmed source revision/);
});

test('/tree abandons both sibling edits without rewriting their archives', async t => {
  const h = await host(t);
  await h.replace();
  const journal = (archive: string) => readFileSync(join(archive, 'history.jsonl'), 'utf8');
  const original = h.core().archive, first = journal(original);
  assert.ok(hasSummary(await h.view()));
  await h.fire('session_tree');
  assert.notEqual(h.core().archive, original);
  assert.doesNotMatch(JSON.stringify(await h.view()), /penro_summary|penro_receipt/);
  const left = h.branch.splice(3);
  await h.fire('session_tree');
  await h.view();
  await h.call('penro_find', { queries: ['one old fact'] });
  await h.call('penro_replace', { changes: [edit(h.core().view()[1].id, 'right only')] });
  const second = await h.view(), sibling = h.core().archive, rightJournal = journal(sibling);
  assert.notEqual(sibling, original);
  assert.match(second[1].content, /right only/);
  const right = h.branch.splice(3, Infinity, ...left);
  h.ctx.isIdle = () => true;
  assert.doesNotMatch(JSON.stringify(await h.view()), /penro_summary|penro_receipt/);
  assert.equal(h.core().archive, sibling);
  await h.fire('session_tree');
  const reset = h.core().archive;
  assert.notEqual(reset, original);
  assert.notEqual(reset, sibling);
  h.ctx.isIdle = () => false;
  assert.doesNotMatch(JSON.stringify(await h.view()), /penro_summary|penro_receipt/);
  h.branch.splice(3, Infinity, ...right);
  await h.open();
  assert.notEqual(h.core().archive, sibling);
  assert.doesNotMatch(JSON.stringify(await h.view()), /penro_summary|penro_receipt/);
  assert.equal(journal(original), first);
  assert.equal(journal(sibling), rightJournal);
});

async function twiceEditedSession(t: TestContext) {
  const h = await longEditedSession(t);
  const retained = await h.view(), end = h.branch.length, id = h.core().view()[0].id;
  h.push('user', 'parent future');
  await h.call('penro_replace', { changes: [edit(id, 'future summary')] });
  assert.match((await h.view())[0].content, /future summary/);
  return { ...h, retained, cut: end, id };
}

function archiveSnapshot(archive: string) {
  return ['../current', 'history.jsonl', 'history.txt', 'active.json'].map(file => readFileSync(join(archive, file), 'utf8'));
}

test('an unknown journal version cannot authorize replay of an edit or its receipt', async t => {
  const h = await host(t);
  await h.replace();
  const file = join(h.core().archive, '..', 'current');
  const head = JSON.parse(readFileSync(file, 'utf8'));
  head.journal.version = head.edit.journal.version = 'unsupported';
  writeFileSync(file, JSON.stringify(head));
  await h.open();
  const messages = await h.view();
  assert.match(messages[1].content, /original-only marker/);
  assert.doesNotMatch(JSON.stringify(messages), /penro_summary|penro_receipt/);
});

for (const change of ['append', 'rewritten tail', 'changed source']) {
  test(`cold ${change} preserves the published checkpoint through preview and budget abort`, async t => {
    const h = await twiceEditedSession(t), latest = await h.view(), prior = h.core().archive;
    const before = archiveSnapshot(prior), source = h.branch[1].message.content;
    const prefix = change === 'rewritten tail' ? h.retained : latest;
    if (change === 'rewritten tail') h.branch.length = h.cut;
    if (change === 'changed source') h.branch[1].message.content += 'revised while away';
    const prompt = h.push('user', change === 'changed source' ? 'new' : 'new '.repeat(3000), { attribution: 'user' });
    h.ctx.isIdle = () => true;
    await h.open();
    const preview = await h.view();
    if (change === 'changed source') {
      assert.match(preview[1].content, /revised while away/);
      assert.doesNotMatch(JSON.stringify(preview), /penro_summary|penro_receipt/);
      await h.run('preset experimental');
    } else assert.deepEqual(preview.slice(0, -1), prefix);
    assert.equal(preview.at(-1)!.content, prompt.content);
    assert.equal(h.aborted(), 0);
    await h.fire('agent_end');
    assert.deepEqual(archiveSnapshot(prior), before);
    h.ctx.isIdle = () => false;
    await h.fire('agent_start');
    assert.deepEqual(await h.view(), []);
    assert.equal(h.aborted(), 1);
    await h.fire('agent_end');
    assert.deepEqual(archiveSnapshot(prior), before);
    if (change === 'changed source') {
      h.branch[1].message.content = source;
      h.branch.pop();
      await h.open();
      assert.deepEqual(await h.view(), latest);
      assert.equal(h.core().archive, prior);
      return;
    }
    prompt.content = 'short enough';
    await h.open();
    const sent = await h.view(), published = h.core().archive;
    assert.deepEqual(sent.slice(0, -1), prefix);
    assert.equal(sent.at(-1)!.content, prompt.content);
    assert.match(h.history(), /short enough/);
    await h.open();
    assert.equal(h.core().archive, published);
    assert.deepEqual(await h.view(), sent);
  });
}

for (const kind of ['session_tree', 'implicit', 'offline']) {
  test(`${kind} restores the earlier edit and raw tail without inheriting future edits or ID permissions`, async t => {
    const h = await twiceEditedSession(t);
    const parent = h.core().archive, journal = () => readFileSync(join(parent, 'history.jsonl'), 'utf8');
    const before = journal(), later = h.branch.splice(h.cut);
    h.sm.bodyRevision++;
    h.ctx.isIdle = () => true;
    const preview = await h.view();
    assert.match(preview[1].content, /original-only marker/);
    assert.doesNotMatch(JSON.stringify(preview), /penro_summary|penro_receipt/);
    assert.equal(h.core().archive, parent);
    assert.equal(journal(), before);
    if (kind === 'session_tree')
      await h.fire('session_tree', { oldLeafId: later.at(-1)!.id, newLeafId: h.branch.at(-1)!.id });
    if (kind === 'offline') await h.open();
    h.ctx.isIdle = () => false;
    await h.fire('agent_start');
    const child = h.core().archive;
    assert.notEqual(child, parent);
    const restored = await h.view();
    assert.equal(h.aborted(), 0);
    assert.ok(hasSummary(restored));
    assert.ok(restored.some(m => m.content === h.receipt));
    assert.equal(restored.at(-1)!.content, 'private answer');
    assert.deepEqual(restored, h.retained);
    assert.doesNotMatch(h.history(), /parent future|future summary/);
    await h.open();
    assert.equal(h.core().archive, child);
    assert.deepEqual(await h.view(), restored);
    assert.doesNotMatch(h.history(), /parent future|future summary/);
    if (kind === 'session_tree') {
      h.ctx.isIdle = () => true;
      h.branch.push(...later);
      await h.fire('session_tree');
      assert.equal((await h.view())[0].content, 'previous');
    } else {
      const args = { changes: [edit(h.id, null)] };
      await assert.rejects(h.call('penro_replace', args), /penro_find/);
      h.push('toolResult', 'rejected', { toolCallId: 'wire', toolName: 'penro_replace', isError: true });
      await h.call('penro_find', { queries: ['previous'] });
      await h.call('penro_replace', args);
      assert.notEqual((await h.view())[0].content, 'previous');
    }
    assert.equal(journal(), before);
  });
}

test('successive rewinds select the nearest verified edit, including across restored archives', async t => {
  const h = await twiceEditedSession(t);
  const second = await h.view(), end = h.branch.length;
  await h.call('penro_replace', { changes: [edit(h.core().view()[0].id, null)] });
  assert.doesNotMatch(JSON.stringify(await h.view()), /future summary/);
  h.branch.length = end;
  await h.fire('session_tree');
  assert.deepEqual(await h.view(), second);
  h.branch.length = h.cut;
  await h.open();
  assert.deepEqual(await h.view(), h.retained);
  assert.doesNotMatch(h.history(), /parent future|future summary/);
});

for (const outcome of ['missing', 'failed', 'queued prompt']) {
  test(`only a published receipt establishes the rewind point: ${outcome}`, async t => {
    const h = await host(t);
    await h.replace();
    const args = { changes: [edit(h.core().view()[0].id, null)] };
    h.push('assistant', [{ type: 'toolCall', name: 'penro_replace', id: 'wire', arguments: args }], { stopReason: 'toolUse' });
    const result = await h.execute('penro_replace', args);
    if (outcome !== 'missing') {
      h.push('toolResult', result.content, { toolCallId: 'wire', toolName: 'penro_replace',
        details: result.details, isError: outcome === 'failed' });
      if (outcome === 'queued prompt') h.push('user', 'discarded before next request');
      await h.fire('agent_end');
      if (outcome === 'queued prompt') h.branch.pop();
    }
    await h.open();
    const messages = await h.view();
    assert.ok(hasSummary(messages));
    assert.equal(messages[0].content === 'previous', outcome !== 'queued prompt');
    assert.doesNotMatch(h.history(), /discarded before next request/);
  });
}

test('a changed later receipt leaves only the earlier verified edit and keeps the changed tail raw', async t => {
  const h = await twiceEditedSession(t);
  h.branch.at(-1)!.message.content = [{ type: 'text', text: 'changed result' }];
  await h.open();
  const restored = await h.view();
  assert.deepEqual(restored.map(m => m.content), [...h.retained.map(m => m.content), 'parent future']);
  await h.open();
  assert.deepEqual(await h.view(), restored);
});

for (const changed of ['first source', 'first receipt', 'oversized tail']) {
  test(`rewind with ${changed} aborts over budget without triggering native compaction`, async t => {
    const h = await twiceEditedSession(t);
    h.branch.length = h.cut;
    if (changed === 'first source') h.branch[1].message.content += 'changed';
    if (changed === 'first receipt') h.branch[h.end - 1].message.content = [{ type: 'text', text: 'changed result' }];
    if (changed === 'oversized tail') h.push('user', 'new '.repeat(3000), { attribution: 'user' });
    let compactions = 0;
    h.ctx.compact = () => compactions++;
    await h.open();
    await h.fire('agent_start');
    assert.deepEqual(await h.view(), []);
    assert.equal(h.aborted(), 1);
    await h.open();
    assert.deepEqual(await h.view(), []);
    assert.equal(h.aborted(), 2);
    assert.equal(compactions, 0);
    h.ctx.isIdle = () => true;
    const preview = await h.view();
    if (changed === 'oversized tail') assert.deepEqual(preview.slice(0, -1), h.retained);
    else {
      assert.match(preview[1].content, /original-only marker/);
      assert.doesNotMatch(JSON.stringify(preview), /penro_summary|penro_receipt/);
    }
  });
}

test('an in-memory /tree reset keeps the session preset and its wire schema', async t => {
  const h = await host(t);
  h.sm.getSessionFile = () => undefined;
  await h.fire('session_switch', { reason: 'new' });
  await h.run('preset experimental');
  const prior = h.core().archive;
  await h.fire('session_tree');
  assert.notEqual(h.core().archive, prior);
  assert.equal(h.core().preset, 'experimental');
  const tool = h.wire.tools.find(t => t.name === 'penro_replace')!;
  assert.ok(tool.parameters.properties.changes.items.required.includes('mode'));
});

test('a reused result entry cannot restore edits over a changed source revision', async t => {
  const h = await host(t);
  await h.replace();
  const old = h.branch.splice(3);
  await h.fire('session_tree');
  h.branch[1].message.content = 'unrelated revision';
  h.sm.bodyRevision++;
  h.branch.push(...old);
  for (const event of ['context', 'session_tree', 'session_start']) {
    if (event !== 'context') await h.fire(event);
    const messages = await h.view();
    assert.equal(messages[1].content, 'unrelated revision');
    assert.doesNotMatch(JSON.stringify(messages), /blue sample|penro_receipt/);
  }
});

test('offline ID reuse stays blocked through an error and F5 until a fresh find survives reopen', async t => {
  const h = await host(t);
  const id = h.core().view()[1].id, args = { changes: [edit(id, null)] };
  h.branch[1].message.content = 'different source while away';
  await h.open();
  assert.equal((await h.view())[1].content, 'different source while away');
  assert.equal(h.core().view()[1].id, id);
  await h.reject('penro_replace', args);
  await h.fire('agent_end');
  await h.open();
  await h.view();
  h.branch.pop();
  await h.fire('agent_start');
  await assert.rejects(h.execute('penro_replace', args), /penro_find/);
  h.push('toolResult', 'rejected', { toolCallId: 'wire', toolName: 'penro_replace', isError: true });
  await h.fire('agent_end');
  assert.equal((await h.view())[1].content, 'different source while away');
  const hits = await h.call('penro_find', { queries: ['different source'] });
  assert.ok(hits.content[0].text.includes(id));
  await h.fire('agent_end');
  await h.open();
  await h.view();
  await h.call('penro_replace', args);
  assert.equal((await h.view())[1].content, 'current');
});

test('a failed find result cannot authorize reused IDs on reopen', async t => {
  const h = await host(t), id = h.core().view()[1].id;
  h.branch[1].message.content = 'changed while away';
  await h.open();
  await h.view();
  const args = { queries: ['changed while away'] };
  const message = h.push('assistant', [{ type: 'toolCall', name: 'penro_find', id: 'wire', arguments: args }],
    { stopReason: 'toolUse' });
  h.fire('assistant_message', { message });
  h.fire('message_end', { message: structuredClone(message) });
  const result = await h.execute('penro_find', args);
  assert.ok(result.content[0].text.includes(id));
  const failed = { toolCallId: 'wire', toolName: 'penro_find', isError: true, content: [{ type: 'text', text: 'failed' }] };
  await h.fire('tool_result', { ...failed, input: args });
  const receipt = h.push('toolResult', failed.content, failed);
  await h.fire('turn_end', { message, toolResults: [receipt] });
  await h.fire('agent_end');
  await h.open();
  await h.view();
  await assert.rejects(h.call('penro_replace', { changes: [edit(id, null)] }), /penro_find/);
  assert.equal((await h.view())[1].content, 'changed while away');
});

test('a new map authorizes the next call, not a retry from before the map', async t => {
  const h = await host(t);
  h.branch[1].message.content = 'updated source ' + 'evidence '.repeat(12000);
  await h.open();
  assert.match((await h.view())[1].content, /updated source/);
  const args = { changes: [edit(h.core().view()[1].id, null)] };
  await h.reject('penro_replace', args);
  await h.fire('agent_end');
  h.fire('assistant_message', { message: { role: 'assistant', usage: { input: 108000, output: 1 }, timestamp: 9 } });
  await h.fire('before_agent_start', { systemPrompt: [] });
  assert.match((await h.view()).at(-1)!.content, /Current context map/);
  await h.open();
  await h.view();
  h.branch.pop();
  await assert.rejects(h.execute('penro_replace', args), /History changed/);
  assert.equal(h.core().history().length, 0);
  h.push('toolResult', 'rejected', { toolCallId: 'wire', toolName: 'penro_replace', isError: true });
  await h.fire('agent_end');
  await h.call('penro_replace', args);
  assert.equal((await h.view())[1].content, 'current');
});

test('native compaction preserves the provider envelope and links the original prefix on reload', async t => {
  const h = await host(t);
  const saved = { id: 'compact', type: 'compaction', firstKeptEntryId: 'm3', summary: 'native summary',
    providerPayload: { type: 'opaque', items: ['provider data'] } };
  h.branch.push(saved);
  await h.fire('session_compact', { compactionEntry: saved });
  await h.open();
  assert.deepEqual(await h.view(), h.sm.buildSessionContext().messages);
  assert.equal(h.core().status().native_compaction_count, 1);
  const native = h.core().view()[0];
  assert.equal(native.text, saved.summary);
  assert.deepEqual(h.core().sources(native.id).map(m => m.id), ['m1:0', 'm2:0']);
  await assert.rejects(h.call('penro_replace', { changes: [edit(native.id, null)] }), /native summary/);
});

test('an append after a local cut leaves the evicted assistant body cold', async t => {
  const h = await host(t);
  const saved = { id: 'cold', type: 'compaction', firstKeptEntryId: 'm3', summary: 'local summary' };
  h.branch.push(saved);
  await h.fire('session_compact', { compactionEntry: saved });
  const old = h.branch[1].message, original = old.content;
  let reads = 0;
  Object.defineProperty(old, 'content', { get() { reads++; return original; } });
  h.push('assistant', 'answer after cut');
  h.push('user', 'next request');
  await h.fire('agent_end');
  const messages = await h.view();
  assert.equal(messages.at(-1)!.content, 'next request');
  assert.equal(reads, 0);
});

test('rollover replays the original request and cancellation before the retained tail', async t => {
  const h = await host(t);
  const request = h.branch[2].message;
  h.push('assistant', 'intermediate work');
  const cancel = h.push('user', 'stop the deployment', { steering: true, attribution: 'user' });
  const tail = h.push('assistant', 'stopped');
  await h.fire('agent_end');
  const saved = { id: 'cut', type: 'compaction', summary: 'notebook', firstKeptEntryId: h.branch.at(-1)!.id,
    details: { kind: 'experimental-context-rollover' } };
  h.branch.push(saved);
  await h.fire('session_compact', { compactionEntry: saved });
  const expected = [h.sm.buildSessionContext().messages[0], request, cancel, tail];
  assert.deepEqual(await h.view(), expected);
  await h.open();
  assert.deepEqual(await h.view(), expected);
});

test('a cut at a hidden notice splits the fold before its user, including in a whole fork', async t => {
  const h = await host(t);
  const notice = h.push('custom', 'agent selected', { customType: 'session-agent-notice', display: false });
  const firstKeptEntryId = h.branch.at(-1)!.id;
  const kept = h.push('user', 'retained request');
  h.push('assistant', 'answer');
  h.push('user', 'continue');
  await h.fire('agent_end');
  const [, a, , b] = h.core().view();
  await h.call('penro_replace', { changes: [{ ...edit(a.id), end_id: b.id }] });
  assert.ok(hasSummary(await h.view()));
  const saved = { id: 'cut', type: 'compaction', summary: 'native', firstKeptEntryId };
  h.branch.push(saved);
  await h.fire('session_compact', { compactionEntry: saved });
  for (const stage of ['parent', 'fork', 'reopen']) {
    if (stage === 'fork') await h.fork();
    if (stage === 'reopen') await h.open();
    const messages = await h.view();
    assert.deepEqual(messages.slice(0, 3), [h.sm.buildSessionContext().messages[0], notice, kept]);
    assert.doesNotMatch(JSON.stringify(messages), /original-only marker|blue sample/);
    assert.match(messages.at(-1)!.content, /penro_receipt/);
  }
});

test('remote replay follows the model, including a late model change on resume', async t => {
  const h = await host(t);
  const openai = { ...h.ctx.model, provider: 'openai' };
  const other = { ...openai, id: 'claude', api: 'anthropic-messages', provider: 'anthropic' };
  h.ctx.model = openai;
  const saved = { id: 'remote', type: 'compaction', firstKeptEntryId: '', providerReplayThroughEntryId: 'm2',
    summary: 'provider summary', preserveData: { openaiRemoteCompaction: { provider: 'openai',
      replacementHistory: [{ type: 'compaction', encrypted_content: 'opaque' }] } } };
  h.branch.push(saved);
  await h.fire('session_compact', { compactionEntry: saved });
  h.push('assistant', 'later evidence');
  h.push('user', 'continue');
  const hits = await h.call('penro_find', { queries: ['later evidence'] });
  await h.call('penro_replace', { changes: [edit(hits.content[0].text.split('\n')[1].split(' | ')[0])] });
  await h.fire('agent_end');
  const archive = h.core().archive, compact = await h.view();
  assert.deepEqual(compact.slice(0, 2), h.sm.buildSessionContext({ model: openai }).messages.slice(0, 2));
  assert.ok(hasSummary(compact));
  assert.doesNotMatch(JSON.stringify(compact), /original-only marker/);
  h.ctx.model = other;
  await h.fire('agent_start');
  const expanded = await h.view();
  assert.deepEqual(expanded.slice(0, 3), h.branch.slice(0, 3).map(row => row.message));
  assert.deepEqual(expanded.slice(3), compact.slice(2));
  h.ctx.model = openai;
  await h.fire('agent_start');
  assert.deepEqual(await h.view(), compact);
  await h.fire('agent_end');

  const rows = h.branch.splice(0);
  h.header.id = 'other';
  h.ctx.model = other;
  await h.fire('session_switch', { reason: 'new' });
  const previousSessionFile = h.sm.getSessionFile();
  h.header.id = 'one';
  h.branch.push(...rows);
  await h.fire('session_switch', { reason: 'resume', previousSessionFile });
  h.ctx.model = openai;
  await h.fire('agent_start');
  assert.equal(h.core().archive, archive);
  assert.deepEqual(await h.view(), compact);
  await h.open();
  assert.deepEqual(await h.view(), compact);
});

test('a remote cut shows only the retained source of a fold until the reader can see both', async t => {
  const h = await host(t);
  const [a, b] = h.core().view();
  await h.call('penro_replace', { changes: [{ ...edit(a.id), end_id: b.id }] });
  const full = await h.view();
  assert.ok(hasSummary(full));
  const reader = { ...h.ctx.model, provider: 'openai' };
  h.ctx.model = reader;
  const saved = { id: 'provider', type: 'compaction', firstKeptEntryId: '', providerReplayThroughEntryId: 'm1',
    summary: 'only the first message', preserveData: { openaiRemoteCompaction: { provider: 'openai',
      replacementHistory: [{ type: 'compaction', encrypted_content: 'opaque' }] } } };
  h.branch.push(saved);
  await h.fire('session_compact', { compactionEntry: saved });
  const partial = await h.view();
  assert.equal(partial[0].role, 'compactionSummary');
  assert.deepEqual(partial[1], h.branch[1].message);
  assert.ok(!hasSummary(partial));
  assert.match(partial.at(-1)!.content, /penro_receipt/);
  h.ctx.model = { ...reader, provider: 'anthropic', api: 'anthropic-messages' };
  await h.open();
  assert.deepEqual(await h.view(), full);
  h.ctx.model = reader;
  await h.fire('agent_start');
  assert.deepEqual(await h.view(), partial);
});

test('a whole fork immediately after native compaction through A keeps B and the link to A on reopen', async t => {
  const h = await host(t);
  const [a, b] = h.core().view();
  await h.call('penro_replace', { changes: [{ ...edit(a.id), end_id: b.id }] });
  assert.ok(hasSummary(await h.view()));
  const saved = { id: 'native', type: 'compaction', firstKeptEntryId: 'm2', summary: 'A only',
    providerPayload: { type: 'opaque', items: ['replay'] } };
  h.branch.push(saved);
  await h.fire('session_compact', { compactionEntry: saved });
  const parent = h.core().archive;
  for (const stage of ['parent', 'fork', 'reopen']) {
    if (stage === 'fork') {
      await h.fork();
      assert.notEqual(h.core().archive, parent);
    }
    if (stage === 'reopen') await h.open();
    const messages = await h.view();
    assert.deepEqual(messages[0], h.sm.buildSessionContext().messages[0]);
    assert.deepEqual(messages[1], h.branch[1].message);
    assert.equal(messages[2].content, 'current');
    assert.ok(!hasSummary(messages));
    assert.match(messages.at(-1)!.content, /penro_receipt/);
    assert.deepEqual(h.core().sources(h.core().view()[0].id).map(m => m.id), ['m1:0']);
  }
  h.branch.pop();
  await h.fire('session_tree');
  assert.doesNotMatch(JSON.stringify(await h.view()), /penro_summary|penro_receipt/);
  assert.equal((await h.view())[0].content, 'previous');
  h.branch.push(saved);
  await h.fire('session_tree');
  assert.deepEqual((await h.view())[1], h.branch[1].message);
  assert.deepEqual((await h.view())[0], h.sm.buildSessionContext().messages[0]);
  assert.doesNotMatch(JSON.stringify(await h.view()), /penro_summary|penro_receipt/);
});

for (const reopen of [false, true]) {
  test(`rewriting an original behind native compaction invalidates inheritance (reopen=${reopen})`, async t => {
    const h = await host(t);
    const saved = { id: 'native', type: 'compaction', firstKeptEntryId: 'm3', summary: 'host summary' };
    h.branch.push(saved);
    await h.fire('session_compact', { compactionEntry: saved });
    const parent = h.core().archive;
    assert.match(h.history(), /original-only marker/);
    assert.equal(h.core().view()[0].hostKey, 'native:0');
    h.branch[1].message.content = 'new source before the cut';
    if (reopen) {
      await h.open();
      assert.notEqual(h.core().archive, parent);
      assert.equal(h.core().replacementFor('native:0'), undefined);
    }
    await h.fork();
    assert.deepEqual(await h.view(), h.sm.buildSessionContext().messages);
    assert.equal(h.core().replacementFor('native:0'), undefined);
    assert.doesNotMatch(readFileSync(join(h.core().archive, 'history.jsonl'), 'utf8'), /original-only marker/);
    assert.doesNotMatch(h.history(), /original-only marker/);
    assert.match(readFileSync(join(parent, 'history.txt'), 'utf8'), /original-only marker/);
  });
}

test('a whole fork after a native cut preserves deletion and independent compaction', async t => {
  const h = await host(t);
  h.push('assistant', 'independent evidence');
  h.push('user', 'continue');
  await h.fire('agent_end');
  const [a, b, , independent] = h.core().view();
  await h.call('penro_replace', { changes: [
    { ...edit(a.id, 'to be deleted'), end_id: b.id },
    edit(independent.id, 'independent summary'),
  ] });
  const combined = h.core().view()[0].id;
  await h.call('penro_replace', { changes: [edit(combined, null)] });
  const saved = { id: 'native', type: 'compaction', firstKeptEntryId: 'm2', summary: 'host summary' };
  h.branch.push(saved);
  await h.fire('session_compact', { compactionEntry: saved });
  await h.fork();
  await h.open();
  const projected = await h.view();
  assert.deepEqual(projected[0], h.sm.buildSessionContext().messages[0]);
  assert.match(JSON.stringify(projected), /independent summary/);
  assert.doesNotMatch(JSON.stringify(projected), /original-only marker|to be deleted/);
  assert.match(h.history(), /original-only marker/);
  assert.doesNotMatch(h.history(), /message: user\nprevious\n/);
});

test('export and compaction preview an unsynced tail without publishing it or reserving IDs', async t => {
  const h = await host(t);
  await h.replace();
  const core = h.core(), before = await h.view(), stats = core.status(), nodes = core.view();
  const snapshot = () => archiveSnapshot(core.archive);
  const archive = snapshot(), count = h.branch.length;
  const next = core.preview([{ id: 'probe', role: 'user', content: 'uncommitted' }])[0].id;
  h.push('user', 'unsynced tail');
  h.push('assistant', [{ type: 'toolCall', name: 'penro_replace', id: 'wire', arguments: {} }], { stopReason: 'toolUse' });
  h.push('toolResult', 'obsolete success', { toolName: 'penro_replace', toolCallId: 'wire' });
  h.ctx.isIdle = () => true;
  const exported = await h.view();
  assert.deepEqual(exported.slice(0, before.length).map(m => m.content), before.map(m => m.content));
  assert.equal(exported.at(-1)!.content, 'unsynced tail');
  assert.doesNotMatch(JSON.stringify(exported), /obsolete success/);
  const prefix = structuredClone(h.sm.buildSessionContext().messages.slice(0, 3));
  h.ctx.isIdle = () => false;
  assert.ok(hasSummary((await h.fire('context', { messages: prefix })).messages));
  assert.deepEqual(snapshot(), archive);
  assert.deepEqual(core.view(), nodes);
  assert.deepEqual(core.status(), stats);
  h.branch.length = count;
  h.push('user', 'actual tail');
  await h.fire('agent_end');
  assert.equal(core.view().at(-1)!.id, next);
  assert.doesNotMatch(h.history(), /unsynced tail|obsolete success/);
});

for (const kind of ['aside', 'btw']) {
  test(`/${kind} keeps the compressed prefix, but never writes its local thread to the archive`, async t => {
    const h = await host(t);
    await h.replace();
    const before = await h.view(), source = h.history(), stats = h.core().status();
    h.push('user', 'shared but not published');
    const messages = structuredClone(h.sm.buildSessionContext().messages);
    const local = [
      ...(kind === 'aside' ? [{ ...messages[1], [Symbol('agent.message.perCallContext')]: true }] : []),
      { role: 'developer', [Symbol('agent.message.sideRequestStart')]: true, content: 'side control' },
      messages[1], { role: 'user', content: 'side question' },
    ];
    const result = await h.fire('context', { messages: messages.concat(local) });
    assert.deepEqual(result.messages, [...before, messages.at(-1), ...local]);
    await h.fire('message_end', { message: { role: 'assistant', usage: { input: 1, output: 20 } } }, { id: kind });
    assert.deepEqual(h.core().status(), stats);
    assert.equal(h.history(), source);
    assert.equal(await h.fire('context', { messages: [{ role: 'user', steering: true, content: 'previous' }] }), undefined);
  });
}

test('restored raw history ignores an old usage anchor and counts current non-message tokens', async t => {
  const h = await host(t, { tokenEstimator: text => text.length });
  await h.open();
  let aborted = 0;
  const categories = [{ id: 'systemPrompt', tokens: 100 }, { id: 'systemTools', tokens: 200 },
    { id: 'messages', tokens: 90000 }];
  h.ctx.getContextBreakdown = async () => ({ categories, thresholdTokens: 1000, usedTokens: 20 });
  h.ctx.abort = () => aborted++;
  h.ctx.isIdle = () => true;
  assert.equal((await h.view()).length, 3);
  assert.equal(aborted, 0);
  h.ctx.isIdle = () => false;
  assert.deepEqual(await h.view(), []);
  assert.equal(aborted, 1);
  h.ctx.getContextBreakdown = async () => ({ categories, thresholdTokens: 2000, usedTokens: 91000 });
  assert.equal((await h.view()).at(-1)!.content, 'current');
});

for (const preview of [false, true]) {
  test(`a prompt appended after agent_start is checked against the restored budget (busy preview=${preview})`, async t => {
    const h = await host(t, { tokenEstimator: text => text.length });
    const before = archiveSnapshot(h.core().archive);
    await h.open();
    const prompt = 'new foreground request '.repeat(20);
    await h.fire('before_agent_start', { systemPrompt: [], prompt });
    await h.fire('agent_start');
    h.ctx.getContextBreakdown = async () => ({ thresholdTokens: 1000, usedTokens: 20, categories: [] });
    let aborted = false;
    h.ctx.abort = () => { aborted = true; };
    if (preview) {
      assert.equal((await h.view()).at(-1)!.content, 'current');
      assert.ok(!aborted);
    }
    h.push('user', prompt, { attribution: 'user' });
    assert.deepEqual(await h.view(), []);
    assert.ok(aborted);
    await h.fire('agent_end');
    assert.deepEqual(archiveSnapshot(h.core().archive), before);
    h.ctx.getContextBreakdown = async () => ({ thresholdTokens: 2000, categories: [] });
    await h.fire('agent_start');
    assert.equal((await h.view()).at(-1)?.content, prompt);
    await h.open();
    assert.equal((await h.view()).at(-1)?.content, prompt);
  });
}

for (const delivery of ['over budget', 'repeated text', 'image only']) {
  test(`a busy preview cannot publish a rewind before the actual input: ${delivery}`, async t => {
    const h = await twiceEditedSession(t), parent = h.core().archive, before = archiveSnapshot(parent);
    const later = h.branch.splice(h.cut);
    h.sm.bodyRevision++;
    await h.fire('session_tree', { oldLeafId: later.at(-1)!.id, newLeafId: h.branch.at(-1)!.id });
    const child = h.core().archive;
    assert.notEqual(child, parent);
    const prompt = delivery === 'over budget' ? 'new '.repeat(3000) : delivery === 'repeated text' ? 'private prompt' : '';
    const images = prompt ? undefined : [{ type: 'image', mimeType: 'image/png', data: 'AA==' }];
    await h.fire('before_agent_start', { systemPrompt: [], prompt, images });
    await h.fire('agent_start');
    assert.deepEqual(await h.view(), h.retained);
    assert.deepEqual(archiveSnapshot(parent), before);
    const input = { role: 'user', content: images ?? prompt, attribution: 'user', timestamp: 100 };
    const request = structuredClone(h.sm.buildSessionContext().messages);
    const { messages } = await h.fire('context', { messages: [...request, input] });
    if (delivery === 'over budget') {
      assert.deepEqual(messages, []);
      assert.equal(h.aborted(), 1);
      h.push('user', prompt, { attribution: 'user' });
      await h.fire('agent_end');
      assert.deepEqual(archiveSnapshot(parent), before);
      h.branch.splice(h.cut, 1, ...later);
      await h.open();
      assert.equal(h.core().archive, parent);
      assert.match((await h.view())[0].content, /future summary/);
    } else {
      assert.deepEqual(messages, [...h.retained, input]);
      assert.equal(h.aborted(), 0);
      await h.open();
      assert.equal(h.core().archive, child);
      assert.deepEqual(await h.view(), h.retained);
    }
  });
}

for (const [restore, retry, cut] of [
  ['reopen', 'replace', 'none'],
  ['reopen', 'find', 'before result'],
  ['reopen', 'protected replace', 'after result'],
  ['rewind', 'find', 'after result'],
] as const) {
  test(`F5 waits for the ${restore} budget: ${retry}, cut=${cut}`, async t => {
    const h = await host(t), [previous, , latest] = h.core().view();
    await h.replace();
    const name = retry === 'find' ? 'penro_find' : 'penro_replace';
    const args = retry === 'find' ? { queries: ['blue sample'] }
      : { changes: [edit(retry === 'replace' ? previous.id : latest.id, null)] };
    const { message, end } = await h.interrupt(name, args, [
      { customType: 'eval-state-context', display: false, attribution: 'agent' },
    ]);
    const leaf = h.branch.length, parent = h.core().archive;
    if (restore === 'rewind') {
      h.push('user', 'parent future');
      await h.fire('agent_end');
    }
    const before = archiveSnapshot(parent);
    if (restore === 'rewind') {
      const later = h.branch.splice(leaf);
      h.sm.bodyRevision++;
      await h.fire('session_tree', { oldLeafId: later[0].id, newLeafId: h.branch.at(-1)!.id });
      assert.notEqual(h.core().archive, parent);
    } else await h.open();
    const candidate = h.core().archive, saved = archiveSnapshot(candidate);
    const unpublished = () => {
      assert.deepEqual(archiveSnapshot(parent), before);
      if (candidate !== parent) assert.deepEqual(archiveSnapshot(candidate), saved);
      assert.equal(h.core().status().native_compaction_count, 0);
      assert.equal(h.core().replacementFor('cut:0'), undefined);
    };
    const compact = async () => {
      const compactionEntry = { id: 'cut', type: 'compaction', firstKeptEntryId: h.branch[1].id, summary: 'host summary' };
      h.branch.push(compactionEntry);
      await h.fire('session_compact', { compactionEntry });
      unpublished();
    };
    h.branch.splice(end);
    if (cut !== 'none') await h.fire('agent_start');
    await assert.rejects(h.execute(name, args), /budget/i);
    unpublished();
    if (cut === 'before result') await compact();
    const receipt = h.push('toolResult', 'retry rejected', { toolCallId: 'wire', toolName: name, isError: true });
    if (cut === 'after result') await compact();
    if (cut !== 'none') await h.fire('turn_end', { message, toolResults: [receipt] });
    let aborted = 0;
    h.ctx.abort = () => aborted++;
    h.ctx.getContextBreakdown = async () => ({ thresholdTokens: 1000, categories: [{ id: 'tools', tokens: 1000 }] });
    assert.deepEqual(await h.view(), []);
    assert.equal(aborted, 1);
    await h.fire('agent_end');
    unpublished();
    h.ctx.getContextBreakdown = async () => undefined;
    if (restore === 'rewind') {
      await h.fork();
      assert.equal(h.core().history().length, 0);
      assert.match((await h.view())[1].content, /original-only marker/);
      assert.deepEqual(archiveSnapshot(parent), before);
      return;
    }
    await h.fire('agent_start');
    const messages = await h.view();
    assert.ok(hasSummary(messages));
    assert.deepEqual(messages.at(-1), receipt);
    assert.equal(h.core().status().native_compaction_count, 0);
    const found = await h.call('penro_find', { queries: ['blue sample'] });
    const id = found.content[0].text.split('\n')[1].split(' | ')[0];
    await h.call('penro_replace', { changes: [edit(id, null)] });
    assert.ok(!hasSummary(await h.view()));
  });
}

// Keeping the old fact drops one prompt; keeping the find drops both and leaves the receipt.
for (const [restore, approve, cuts] of [
  ['rewind', false, [3]],
  ['reopen', false, [1, 3]],
  ['reopen', true, [1]],
  ['reopen', true, [1, 3]],
] as const) {
  test(`host cuts before ${restore} approval stay host-only (cuts=${cuts.length}, approved=${approve})`, async t => {
    const h = await twiceEditedSession(t), latest = await h.view(), parent = h.core().archive;
    const before = archiveSnapshot(parent), later = restore === 'rewind' ? h.branch.splice(h.cut) : undefined;
    if (later) {
      h.sm.bodyRevision++;
      await h.fire('session_tree', { oldLeafId: later.at(-1)!.id, newLeafId: h.branch.at(-1)!.id });
    } else await h.open();
    const base = h.core().view(), prompt = approve ? 'next request' : 'new '.repeat(3000);
    await h.fire('before_agent_start', { systemPrompt: [], prompt });
    for (const first of cuts) {
      const saved = { id: `cut${first}`, type: 'compaction', firstKeptEntryId: h.branch[first].id,
        summary: `host summary ${first}`, providerPayload: { type: 'opaque', items: [first] } };
      h.branch.push(saved);
      await h.fire('session_compact', { compactionEntry: saved });
      assert.deepEqual(archiveSnapshot(parent), before);
      assert.equal(h.core().status().native_compaction_count, 0);
    }
    await h.fire('agent_start');
    const request = structuredClone(h.sm.buildSessionContext().messages), preview = await h.view();
    assert.deepEqual(preview, [request[0], ...(later ? h.retained : latest).slice(cuts.at(-1))]);
    assert.equal(h.aborted(), 0);
    assert.deepEqual(h.core().view(), base);
    assert.deepEqual(archiveSnapshot(parent), before);

    const input = { role: 'user', content: prompt, attribution: 'user', timestamp: 100 };
    const { messages } = await h.fire('context', { messages: [...request, input] });
    assert.deepEqual(messages, approve ? [...preview, input] : []);
    assert.equal(h.aborted(), approve ? 0 : 1);
    if (approve) assert.notEqual(archiveSnapshot(parent)[0], before[0]);
    const recorded = h.push('user', prompt, { attribution: 'user' });
    await h.fire('agent_end');
    assert.equal(h.core().status().native_compaction_count, 0);
    if (!approve) {
      assert.deepEqual(h.core().view(), base);
      assert.deepEqual(archiveSnapshot(parent), before);
      if (!later) return;
      h.branch.splice(h.cut, h.branch.length - h.cut, ...later);
    }
    await h.open();
    assert.equal(h.core().archive, parent);
    assert.deepEqual(await h.view(), later ? latest : [...preview, recorded]);
    assert.equal(h.core().status().native_compaction_count, 0);
    for (const first of cuts) assert.equal(h.core().replacementFor(`cut${first}:0`), undefined);
    if (later) assert.deepEqual(archiveSnapshot(parent), before);
  });
}

for (const change of ['sync', 'preset', 'rewind', 'switch']) {
  test(`a ${change} during the budget check cannot release the original request`, async t => {
    const h = await longEditedSession(t);
    await h.open();
    h.ctx.getContextBreakdown = async () => {
      if (change === 'sync') {
        h.push('user', 'queued prompt', { attribution: 'user' });
        await h.fire('agent_end');
      } else if (change === 'preset') await h.run('preset experimental');
      else if (change === 'rewind') {
        h.branch.length = h.end;
        h.sm.bodyRevision++;
      } else {
        h.header.id = 'other';
        await h.fire('session_switch', { reason: 'resume' });
      }
      return { thresholdTokens: 10000 };
    };
    assert.equal((await h.view()).length, 0);
    assert.equal(h.aborted(), change === 'switch' ? 0 : 1);
    h.header.id = 'one';
    h.ctx.getContextBreakdown = async () => ({ thresholdTokens: 10000 });
    await h.open();
    const retried = await h.view();
    assert.ok(hasSummary(retried));
    assert.doesNotMatch(JSON.stringify(retried), /original-only marker/);
  });
}

function checkGuidance(text: string) {
  assert.match(text, /\bpenro_find\b/);
  assert.match(text, /\bpenro_replace\b/);
  assert.doesNotMatch(text, /penro_context/);
}

test('find alone reads history without advertising or authorizing compaction', async t => {
  const h = await host(t);
  h.tools.pop();
  const prompt = await h.fire('before_agent_start', { systemPrompt: [] });
  assert.doesNotMatch(prompt?.systemPrompt.join(' ') ?? '', /penro_replace/);
  h.push('assistant', 'evidence '.repeat(12000));
  h.push('user', 'next');
  h.fire('assistant_message', { message: { role: 'assistant', usage: { input: 108000, output: 1 }, timestamp: 9 } });
  assert.equal((await h.view()).at(-1)!.content, 'next');
  const found = await h.call('penro_find', { queries: ['one old fact'] });
  assert.equal(found.details.status, 'context_lookup');
  await assert.rejects(h.call('penro_replace', { changes: [edit(h.core().view()[1].id)] }), /unavailable/);
  assert.equal(h.core().history().length, 0);
});

test('pressure and authorization follow the active model; retry the same notice, not a side request', async t => {
  const h = await host(t);
  Object.assign(h.ctx.model, { provider: 'openai', id: 'gpt-6.2-sol' });
  h.push('assistant', 'hidden-hint '.repeat(12000));
  h.push('user', 'next');
  const message = { role: 'assistant', usage: { input: 108000, output: 1 }, timestamp: 9 };
  h.fire('assistant_message', { message });
  await h.fire('before_agent_start', { systemPrompt: [] });
  assert.equal((await h.view()).at(-1)!.content, 'next');
  const input = [{ role: 'user', content: 'next' }];
  const send = (patch = {}) => h.fire('before_provider_request', { payload: {
    model: h.ctx.model.id, input, instructions: 'base', prompt_cache_key: h.header.id, ...patch,
  } });
  const side = { role: 'developer', content: 'other', [Symbol('agent.message.sideRequestStart')]: true };
  await h.fire('context', { messages: [side, ...input] });
  assert.equal(await send({ input: [side, ...input] }), undefined);
  const owner = h.core(), advisor = { id: 'advisor' };
  await h.fire('before_agent_start', { prompt: 'side', systemPrompt: [] }, advisor);
  await h.fire('agent_start', {}, advisor);
  await h.fire('session_start', {}, advisor);
  await h.fire('session_shutdown', {}, advisor);
  assert.equal(h.core(), owner);
  const first = await send();
  assert.match(first.instructions, /Context space is low/);
  assert.doesNotMatch(first.instructions, /hidden-hint/);
  checkGuidance(first.instructions);
  assert.deepEqual(await send(), first);
  h.tools.length = 0;
  assert.equal(await send(), undefined);
  assert.equal(await h.fire('before_agent_start', { systemPrompt: [] }), undefined);
  await assert.rejects(h.execute('penro_find', { queries: ['thing'] }), /unavailable/);
  h.tools.push('penro_find', 'penro_replace');
  h.ctx.model.api = 'cursor-agent';
  assert.equal(await h.fire('before_agent_start', { systemPrompt: [] }), undefined);
  assert.deepEqual(h.tools, ['penro_find', 'penro_replace']);
  await assert.rejects(h.execute('penro_find', { queries: ['thing'] }), /unavailable/);
  await assert.rejects(h.execute('penro_replace', { changes: [edit(h.core().view()[1].id)] }), /unavailable/);
});

for (const delivery of ['context', 'Codex instructions', 'declined Codex instructions']) {
  test(`after an offline edit, replace requires a delivered map or find: ${delivery}`, async t => {
    const h = await host(t), prior = h.core().archive, stale = h.core().view()[1].id;
    h.branch[1].message.content = 'one old fact revised ' + 'evidence '.repeat(12000);
    if (delivery !== 'context') Object.assign(h.ctx.model, {
      provider: 'openai-codex', api: 'openai-codex-responses', id: 'gpt-6.3-astra',
    });
    await h.open();
    assert.notEqual(h.core().archive, prior);
    h.fire('assistant_message', { message: { role: 'assistant', usage: { input: 108000, output: 1 }, timestamp: 9 } });
    await h.fire('before_agent_start', { systemPrompt: [] });
    const tail = (await h.view()).at(-1)!;
    const declined = delivery === 'declined Codex instructions';
    let sent;
    if (delivery !== 'context') {
      assert.equal(tail.content, 'current');
      sent = await h.fire('before_provider_request', { payload: {
        model: h.ctx.model.id, input: [{ role: 'user', content: declined ? 'other' : 'current' }],
        instructions: 'base', prompt_cache_key: h.header.id, client_metadata: { session_id: h.header.id, turn_id: 'turn' },
      } });
    } else assert.equal(tail.role, 'user');
    if (declined) {
      assert.equal(sent, undefined);
      await assert.rejects(h.call('penro_replace', { changes: [edit(stale)] }), /History changed/);
      assert.equal(h.core().history().length, 0);
      h.push('toolResult', 'History changed', { toolCallId: 'wire', toolName: 'penro_replace', isError: true });
      await h.replace();
    } else {
      const notice = delivery === 'context' ? tail.content : sent.instructions;
      assert.match(notice, /<penro_notice>[\s\S]*Current context map/);
      const work = /^(r\d+)  work  /m.exec(notice);
      checkGuidance(notice);
      assert.ok(work);
      await h.call('penro_replace', { changes: [edit(work[1])] });
    }
    assert.ok(hasSummary(await h.view()));
    await h.open();
    assert.ok(hasSummary(await h.view()));
  });
}

for (const first of ['context', 'turn_end']) {
  test(`pressure advances once when ${first} arrives first, including Harmony recovery`, async t => {
    const h = await host(t);
    const message = h.push('assistant', [{ type: 'toolCall', id: 'a', name: 'read', arguments: { path: 'a' } }], {
      usage: { input: 89000, output: 4 },
    });
    const output = h.push('toolResult', 'evidence '.repeat(15000), { toolName: 'read', toolCallId: 'a' });
    h.fire('message_end', { message: { ...message, stopReason: 'error' } });
    h.fire('message_end', { message });
    await h.fire('before_agent_start', { systemPrompt: [] }, { id: 'advisor' });
    let calls = 0;
    h.ctx.getContextBreakdown = async () => { calls++; await setImmediate(); return { thresholdTokens: 90000 }; };
    const end = () => h.fire('turn_end', { message, toolResults: [output] });
    const [next, queued] = first === 'context' ? [h.view(), end()] : [undefined, end()];
    assert.match((await (next ?? h.view())).at(-1)!.content, /Context space is low \(~1\.0K/);
    await queued;
    assert.equal(calls, 1);
    assert.equal(h.core().status().requests, 1);
  });
}

test('Pi options, presets, native settings, footer and panel apply in the active OMP directory', async t => {
  const h = await host(t, { storageRoot: 'vault', fidelityContract: true, reserveTokens: 1000 });
  assert.ok(h.core().archive.startsWith(join(h.ctx.cwd, 'vault')));
  const { systemPrompt } = await h.fire('before_agent_start', { systemPrompt: ['main', 'project'] });
  assert.deepEqual(systemPrompt.slice(0, 2), ['main', 'project']);
  assert.ok(systemPrompt[2].includes(h.core().fidelityContract));
  checkGuidance(systemPrompt[2]);
  await h.run('preset experimental');
  assert.equal(h.core().preset, 'experimental');
  let footer = '', widget: string[] | undefined;
  const choices = ['Footer', 'Separator: spaced', 'Back', 'Done'];
  h.ctx.ui = { select: () => choices.shift(), setWidget: (_: string, rows: string[]) => { widget = rows; },
    setStatus: (_: string, value: string) => { footer = value; } };
  await h.run('settings');
  assert.match(footer, /Penro\[experimental\]·0\/128K \(peak —\)/);
  assert.equal(JSON.parse(readFileSync(join(h.ctx.cwd, 'penro-loop.json'), 'utf8')).tight, true);
  await h.run('panel on');
  assert.match(widget!.join(' '), /summaries 0/);
  await h.run('panel off');
  assert.equal(widget, undefined);
  await h.open();
  assert.match(footer, /·0\/128K \(peak —\)/);
  h.ctx.hasUI = false;
  assert.match(await h.run('settings'), /interactive UI/);
});

test('OMP budget uses the host threshold or model reserve, with explicit Pi overrides', () => {
  const ctx = { model: { provider: 'custom', id: 'gpt-6.2-sol', contextWindow: 128000 } };
  assert.equal(modelSettings(ctx, {}).model, 'custom/gpt-6.2-sol');
  assert.equal(modelSettings(ctx, {}).usableWindow, 108800);
  assert.equal(modelSettings(ctx, {}, 90000).usableWindow, 90000);
  assert.equal(modelSettings(ctx, { reserveTokens: 2000 }, 90000).usableWindow, 126000);
  assert.equal(modelSettings(ctx, { usableWindow: 0 }).usableWindow, 0);
  ctx.model.contextWindow = 8000;
  assert.equal(modelSettings(ctx, {}).usableWindow, 6800);
  ctx.model.contextWindow = 1000000;
  assert.equal(modelSettings(ctx, {}).usableWindow, 690000);
});

test('offload keeps original text and images; previews are not full reads or nested program inputs', async t => {
  const h = await host(t);
  const image = { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' };
  const text = 'evidence '.repeat(25000);
  const event = { toolName: 'read', input: { path: 'report.txt' }, details: { source: 'disk' },
    content: [{ type: 'text', text }, image, { type: 'text', text: 'last line' }] };
  const root = join(h.core().archive, 'tool-out');
  assert.equal(await h.fire('tool_result', event, { id: 'advisor' }), undefined);
  assert.equal(await h.fire('tool_result', { ...event, parentToolCallId: 'eval' }), undefined);
  assert.deepEqual(readdirSync(root), []);
  const preview = await h.fire('tool_result', event);
  const path = join(root, readdirSync(root)[0]);
  assert.ok(preview.content[0].text.includes(path));
  assert.deepEqual(preview.content.slice(1), [image]);
  assert.deepEqual(preview.details, { source: 'disk', truncation: { truncated: true } });
  assert.equal(readFileSync(path, 'utf8'), text + '\nlast line');
  assert.equal(await h.fire('tool_result', { ...event, input: { path: path + ':1-22:raw' } }), undefined);
  assert.equal(h.core().status().bash_ingress_offload_count, 1);
});
