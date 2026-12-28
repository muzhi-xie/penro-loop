import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { createOmpExtension } from '../integrations/omp.ts';
import { modelSettings } from '../integrations/omp-session.ts';
import type { Host } from '../integrations/omp-messages.ts';
import type { PiOptions } from '../integrations/pi.ts';
import type { PenroLoop } from '../src/spi.ts';
import { session } from './session.ts';

async function host(t: TestContext, options: PiOptions = {}) {
  const { workspace } = session(t);
  let core!: PenroLoop, tool!: Host, command!: Host, serial = 0;
  const hooks: Record<string, Function> = {}, branch: Host[] = [], tools = ['penro_context'];
  const header: Host = { id: 'one', timestamp: 'initial' };
  const sm = {
    bodyRevision: 0,
    getSessionId: () => header.id,
    getHeader: () => header,
    getSessionFile: (): string | undefined => join(workspace, header.id + '.jsonl'),
    getModelBranchView: () => branch,
    buildSessionContext({ inFlightToolCallIds }: { inFlightToolCallIds?: Set<string> } = {}) {
      const path = branch.slice(branch.findLastIndex(r => r.type === 'reset_boundary') + 1);
      const saved = path.findLast(r => r.type === 'compaction');
      const start = saved ? path.findIndex(r => r.id === saved.firstKeptEntryId) : 0;
      const messages: Host[] = path.slice(start).filter(r => r.message).map(r => r.message);
      if (saved) messages.unshift({ role: 'compactionSummary', summary: saved.summary, providerPayload: saved.providerPayload });
      const last = messages.at(-1);
      if (last?.stopReason === 'toolUse' && !inFlightToolCallIds) messages.pop();
      return { messages };
    },
  };
  const ctx: Host = { sessionManager: sm, cwd: workspace, agent: { id: 'main' }, ui: {},
    model: { id: 'test', api: 'openai-responses', contextWindow: 128000 },
    isIdle: () => false, getContextBreakdown: async () => undefined };
  const fire = (type: string, payload = {}, agent = ctx.agent) => hooks[type]({ type, ...payload }, { ...ctx, agent });
  const open = async () => {
    createOmpExtension({ ...options, onCore(c) { core = c; } })({
      pi: { getAgentDir: () => workspace, isUserWrittenPrompt: (m: Host) => m.attribution === 'user' },
      on: (name: string, fn: Function) => { hooks[name] = fn; },
      getActiveTools: () => tools,
      registerTool: (definition: Host) => { tool = definition; },
      registerCommand: (_name: string, definition: Host) => { command = definition; },
    });
    await fire('session_start');
  };
  const push = (role: string, content: unknown, extra = {}) => {
    const message = { role, content, timestamp: ++serial, ...extra };
    branch.push({ type: 'message', id: 'm' + serial, message });
    return message;
  };
  const view = async () => {
    const event = structuredClone(sm.buildSessionContext());
    return ((await fire('context', event)) ?? event).messages as Host[];
  };
  const execute = (args: Host) => tool.execute('wire', args, null, null, ctx);
  const call = async (args: Host, siblings: Host[] = [], wire = args) => {
    const message = push('assistant', [{ type: 'toolCall', name: tool.name, id: 'wire', arguments: wire }, ...siblings], {
      stopReason: 'toolUse', usage: { input: 200, cacheRead: 50, cacheWrite: 10, output: 30, cost: { total: 0.01 } },
    });
    fire('assistant_message', { message });
    fire('message_end', { message: structuredClone(message) });
    const result = await execute(args);
    const receipt = push('toolResult', result.content, { toolCallId: 'wire', toolName: tool.name, details: result.details });
    await fire('turn_end', { message, toolResults: [receipt] });
    return result;
  };
  const replace = async () => {
    const result = await call({ action: 'find', queries: ['one old fact'] });
    const start_id = result.content[0].text.split('\n')[1].split(' | ')[0];
    return call({ action: 'replace', changes: [{ start_id, text: 'blue sample' }] });
  };
  await open();
  push('user', 'previous');
  push('assistant', 'one old fact ' + 'source '.repeat(50) + 'original-only marker ' + 'source '.repeat(50));
  push('user', 'current');
  await fire('agent_end');
  return { branch, ctx, sm, tools, header, push, call, execute, view, replace, fire, open,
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
  const reused = await h.call({ action: 'find', queries: ['blue sample'] });
  assert.match(reused.content[0].text, /self_id: r\d+/);
  assert.equal((await h.view()).at(-1)!.role, 'toolResult');
});

test('OMP uses only the requested action when a model supplies both arrays', async t => {
  const h = await host(t), start_id = h.core().view()[1].id;
  const args = { queries: ['one old fact', 'previous', 'missing'],
    changes: [{ start_id, text: 'blue sample', correction: false, override: false }] };
  const found = await h.call(Object.freeze({ action: 'find', ...args }));
  assert.equal(found.details.status, 'context_lookup');
  assert.ok(found.content[0].text.includes(`\n${start_id} | `));
  assert.equal(h.core().history().length, 0);
  const edited = await h.call(Object.freeze({ action: 'replace', ...args }));
  assert.equal(edited.details.status, 'replaced');
  await h.open();
  assert.ok(hasSummary(await h.view()));
  assert.deepEqual(h.core().history(), [edited.details.commit]);
});

test('mixed OMP arguments still reject unknown fields and protect the latest request', async t => {
  const h = await host(t), start_id = h.core().view().at(-1)!.id;
  const args = { action: 'replace', queries: ['previous'], changes: [{ start_id, text: null }] };
  await assert.rejects(h.call({ ...args, extra: true }), /unexpected field/);
  h.push('toolResult', 'unexpected field', { toolCallId: 'wire', toolName: 'penro_context', isError: true });
  await assert.rejects(h.call(args), /Latest user request is protected/);
  assert.equal(h.core().history().length, 0);
});

test('explicit false experimental flags allow replace with recorded public text, not expanded secrets', async t => {
  const h = await host(t), start_id = h.core().view()[1].id;
  const args = (text: string) => ({ action: 'replace', changes: [{ start_id, text, correction: false, override: false }] });
  await h.call(args('private expansion'), [], args('public token'));
  assert.match((await h.view())[1].content, /<penro_summary[^>]*>.*public token/s);
  assert.doesNotMatch(h.history(), /private expansion/);
});

test('the default preset rejects an enabled override without writing', async t => {
  const h = await host(t), start_id = h.core().view()[1].id;
  const change = { start_id, text: 'blue sample', correction: false, override: true };
  await assert.rejects(h.call({ action: 'replace', changes: [change] }), /Invalid range/);
  assert.equal(h.core().history().length, 0);
});

test('a parallel call cannot consume a pending sibling, nor replay on reopen', async t => {
  const h = await host(t);
  const args = { action: 'replace', changes: [{ start_id: h.core().view()[1].id, text: 'hidden' }] };
  await assert.rejects(h.call(args, [{ type: 'toolCall', name: 'bash', id: 'also', arguments: {} }]), /alone/);
  await h.open();
  await assert.rejects(h.execute(args), /Stale/);
  assert.match((await h.view())[1].content, /one old fact/);
  assert.equal(h.core().history().length, 0);
});

for (const first of ['agent_start', 'execute', 'changed prefix', 'changed call', 'successful result']) {
  test(`OMP retry only reopens the exact failed solo Penro call: ${first}`, async t => {
    const h = await host(t);
    const args = { action: 'replace', changes: [{ start_id: h.core().view()[1].id, text: 'blue sample',
      correction: false, override: false }] };
    const call: Host = { type: 'toolCall', name: 'penro_context', id: 'wire', arguments: args };
    h.push('assistant', [call], { stopReason: 'toolUse', usage: { input: 200, output: 30 } });
    h.push('toolResult', 'prior result', { toolCallId: 'wire', toolName: 'penro_context', isError: first !== 'successful result' });
    await h.fire('agent_end');
    const prior = h.core().archive;
    await h.open();
    h.branch.pop();
    if (first === 'changed prefix') h.branch[1].message.content = 'unrelated source';
    if (first === 'changed call') call.arguments = { ...args, changes: [{ start_id: 'r000001', text: null }] };
    if (first === 'agent_start') await h.fire('agent_start');
    if (first !== 'agent_start' && first !== 'execute') {
      await assert.rejects(h.execute(call.arguments), /Stale/);
      assert.equal(h.core().history().length, 0);
      return;
    }
    const result = await h.execute(args);
    h.push('toolResult', result.content, { toolCallId: 'wire', toolName: 'penro_context', details: result.details });
    assert.ok(hasSummary(await h.view()));
    assert.equal(h.core().status().requests, 0);
    await h.open();
    assert.equal(h.core().archive, prior);
    assert.ok(hasSummary(await h.view()));
    assert.equal(h.core().history().length, 1);
  });
}

test('a direct fork uses the public prefix boundary, without the later parent turn', async t => {
  const h = await host(t);
  await h.replace();
  h.push('assistant', 'parent boundary');
  h.push('user', 'future-only');
  await h.fire('agent_end');
  const parent = h.sm.getSessionFile(), archive = h.core().archive;
  h.branch.pop();
  Object.assign(h.header, { id: 'child', parentSession: parent });
  await h.fire('session_branch', { previousSessionFile: parent });
  assert.notEqual(h.core().archive, archive);
  assert.ok(hasSummary(await h.view()));
  assert.match(h.history(), /one old fact/);
  assert.doesNotMatch(h.history(), /future-only/);
  await h.open();
  assert.ok(hasSummary(await h.view()));
});

for (const changed of [false, true]) {
  test(`CLI fork inherits only the exact direct checkpoint (modified=${changed})`, async t => {
    const h = await host(t);
    await h.replace();
    Object.assign(h.header, { id: 'child', parentSession: 'one', forkTrigger: 'fork' });
    if (changed) h.branch[1].message.content = 'new source';
    await h.open();
    assert.equal(hasSummary(await h.view()), !changed);
    assert.equal(h.history().includes('original-only marker'), !changed);
    if (changed) assert.match(h.history(), /message: assistant\nnew source/);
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
});

for (const kind of ['aside', 'btw']) {
  test(`/${kind} keeps the compressed prefix, but never writes its local thread to the archive`, async t => {
    const h = await host(t);
    await h.replace();
    const before = await h.view(), source = h.history(), stats = h.core().status();
    const messages = structuredClone(h.sm.buildSessionContext().messages);
    const local = [
      ...(kind === 'aside' ? [{ ...messages[1], [Symbol('agent.message.perCallContext')]: true }] : []),
      { role: 'developer', [Symbol('agent.message.sideRequestStart')]: true, content: 'side control' },
      messages[1], { role: 'user', content: 'side question' },
    ];
    const result = await h.fire('context', { messages: messages.concat(local) });
    assert.deepEqual(result.messages, [...before, ...local]);
    await h.fire('message_end', { message: { role: 'assistant', usage: { input: 1, output: 20 } } }, { id: kind });
    assert.deepEqual(h.core().status(), stats);
    assert.equal(h.history(), source);
    assert.equal(await h.fire('context', { messages: [{ role: 'user', steering: true, content: 'previous' }] }), undefined);
  });
}

test('restored raw history over the budget stops before replay, not during an idle inspection', async t => {
  const h = await host(t);
  await h.open();
  let aborted = 0;
  h.ctx.getContextBreakdown = async () => ({ thresholdTokens: 90000, usedTokens: 91000 });
  h.ctx.abort = () => aborted++;
  h.ctx.isIdle = () => true;
  assert.equal((await h.view()).length, 3);
  assert.equal(aborted, 0);
  h.ctx.isIdle = () => false;
  assert.deepEqual(await h.view(), []);
  assert.equal(aborted, 1);
  h.ctx.getContextBreakdown = async () => ({ thresholdTokens: 90000, usedTokens: 85000 });
  assert.equal((await h.view()).at(-1)!.content, 'current');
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
  const first = await send();
  assert.match(first.instructions, /Context space is low/);
  assert.doesNotMatch(first.instructions, /hidden-hint/);
  assert.deepEqual(await send(), first);
  h.tools.length = 0;
  assert.equal(await send(), undefined);
  assert.equal(await h.fire('before_agent_start', { systemPrompt: [] }), undefined);
  await assert.rejects(h.execute({ action: 'find', queries: ['thing'] }), /unavailable/);
  h.tools.push('penro_context');
  h.ctx.model.api = 'cursor-agent';
  assert.equal(await h.fire('before_agent_start', { systemPrompt: [] }), undefined);
  assert.deepEqual(h.tools, ['penro_context']);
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
    const replace = (start_id: string) => h.call({ action: 'replace',
      changes: [{ start_id, text: 'blue sample', correction: false, override: false }] });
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
      await assert.rejects(replace(stale), /History changed/);
      assert.equal(h.core().history().length, 0);
      h.push('toolResult', 'History changed', { toolCallId: 'wire', toolName: 'penro_context', isError: true });
      await h.replace();
    } else {
      const notice = delivery === 'context' ? tail.content : sent.instructions;
      assert.match(notice, /<penro_notice>[\s\S]*Current context map/);
      const work = /^(r\d+)  work  /m.exec(notice);
      assert.ok(work);
      await replace(work[1]);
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
