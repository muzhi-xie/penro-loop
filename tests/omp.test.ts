import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import omp from '../integrations/omp.ts';
import { session } from './session.ts';

async function host(t: TestContext) {
  const o = session(t);
  type Tool = { name: string; execute: Function };
  type Command = { handler: Function };
  let tool!: Tool, command!: Command;
  const hooks: Record<string, Function> = {};
  const tools = ['penro_context'];
  const open = () => omp({
    pi: {
      getAgentDir: () => o.workspace,
      isUserWrittenPrompt: (m: { role: string; attribution?: string; synthetic?: boolean; customType?: string }) =>
        m.role === 'user' ? !m.synthetic && m.attribution !== 'agent' :
          m.attribution === 'user' && ['skill-prompt', 'collab-prompt', 'btw-inject'].includes(m.customType!),
      readSessionHeaderId: async (path: string) => readFileSync(path, 'utf8').trim().split('\n')
        .map(line => JSON.parse(line)).find(row => row.type === 'session')?.id,
    },
    getActiveTools: () => tools,
    setActiveTools: async (names: string[]) => { tools.splice(0, tools.length, ...names); },
    registerTool: (value: Tool) => (tool = value),
    registerCommand: (_name: string, value: Command) => (command = value),
    on: (name: string, fn: Function) => (hooks[name] = fn),
  });
  const facts = { role: 'assistant', content: [{ type: 'text', text: 'facts' }], timestamp: 1 };
  type Row = { id: string; type: string; message: Record<string, unknown> };
  type Compact = { id: string; type: 'compaction'; firstKeptEntryId: string; summary: string; providerPayload: unknown };
  const branch: (Row | Compact | { type: 'reset_boundary'; id: string })[] = [
    { role: 'user', content: 'old' }, facts, { role: 'user', content: 'again' },
    structuredClone(facts), { role: 'user', content: 'latest' },
  ].map((message, i) => ({ type: 'message', id: `m${i}`, message }));
  const header = { id: o.session, parentSession: '', forkTrigger: '' };
  const archive = (name = 'history.jsonl') => readFileSync(join(o.workspace, '.penro', header.id, name), 'utf8');
  const sessionManager = {
    getSessionId: () => header.id,
    getHeader: () => header,
    getModelBranchView: () => branch,
    buildSessionContext({ inFlightToolCallIds }: { inFlightToolCallIds?: Set<string> } = {}) {
      const path = branch.slice(branch.findLastIndex(e => e.type === 'reset_boundary') + 1);
      const compact = path.find(e => 'firstKeptEntryId' in e);
      const start = compact ? path.findIndex(e => e.id === compact.firstKeptEntryId) : 0;
      const messages = path.slice(start).filter(e => 'message' in e).map(e => e.message);
      if (compact) messages.unshift({ role: 'compactionSummary', summary: compact.summary, providerPayload: compact.providerPayload });
      // OMP replay drops unpaired calls unless the host marks them in flight.
      const last = messages.at(-1);
      if (last?.stopReason === 'toolUse' && Array.isArray(last.content)) {
        const content = last.content.filter((call: { id: string }) => inFlightToolCallIds?.has(call.id));
        if (!content.length) messages.pop();
        else if (content.length !== last.content.length) messages[messages.length - 1] = { ...last, content };
      }
      return { messages };
    },
  };
  const ctx = {
    cwd: o.workspace, sessionManager, model: { id: 'test', api: 'openai-responses', contextWindow: 128000 },
    getContextBreakdown: async () => ({ thresholdTokens: undefined as number | undefined }),
  };
  const fire = (type: string, event = {}) => hooks[type]?.({ type, ...event }, ctx);
  const view = async () => {
    const event = structuredClone(sessionManager.buildSessionContext());
    return ((await fire('context', event)) ?? event).messages;
  };
  const execute = (id: string, args: object) => tool.execute(id, args, null, null, ctx);
  const status = async () => {
    const text = await command.handler('status', ctx);
    return JSON.parse(text.slice(text.indexOf('{')));
  };
  open();
  await fire('session_start');
  async function lookup(extra = {}) {
    const hits = await execute('lookup', { action: 'find', queries: ['facts'], ...extra });
    return hits.content[0].text.split('\n')[1].split(' | ')[0];
  }
  let sequence = 0;
  async function replace(parallel = false, flags = {}, extra = {}) {
    const start_id = await lookup();
    const args: Record<string, unknown> = {
      action: 'replace', changes: [{ start_id, text: 'condensed facts', ...flags }], ...extra,
    };
    const content = [{ type: 'toolCall', id: 'edit', name: tool.name, arguments: args }];
    if (parallel) content.push({ type: 'toolCall', id: 'other', name: 'bash', arguments: { command: 'pwd' } });
    const usage = { input: 200, cacheRead: 50, cacheWrite: 10, output: 3000, cost: { total: 0.01 } };
    const message = { role: 'assistant', stopReason: 'toolUse', content, usage };
    branch.push({ type: 'message', id: 'call' + ++sequence, message });
    fire('assistant_message', { message });
    fire('message_end', { message: structuredClone(message) });
    const result = await execute('edit', args);
    const receipt = { role: 'toolResult', toolCallId: 'edit', toolName: tool.name, content: result.content };
    branch.push({ type: 'message', id: 'result' + sequence, message: receipt });
    fire('turn_end', { message, toolResults: [receipt] });
  }
  return { branch, fire, view, status, lookup, replace, open, header, archive, execute, ctx, tools };
}

test('OMP rejects a replacement alongside another pending call without editing context', async t => {
  const { replace, view } = await host(t);
  const before = await view();
  await assert.rejects(replace(true), /alone/);
  assert.deepEqual(await view(), before);
});

test('OMP applies a solo replacement and counts the assistant usage once across turn end', async t => {
  const { replace, view, status } = await host(t);
  const before = await status();
  await replace();
  const after = await status();
  assert.equal(after.requests, 1);
  assert.equal(after.input, 260);
  assert.equal(after.lastCached, 50);
  assert.equal(after.reportedCost, 0.01);
  assert.ok(after.ewma_compact_out > before.ewma_compact_out);
  assert.match((await view())[1].content, /<penro_summary[^>]*>.*condensed facts/s);
});

test('OMP dispatches only the selected Codex action when both arrays are populated', async t => {
  const { lookup, replace, view } = await host(t);
  const before = await view();
  const id = await lookup();
  const flags = { correction: false, override: false };
  assert.equal(await lookup({ changes: [{ start_id: id, end_id: id, text: null, ...flags }] }), id);
  assert.deepEqual(await view(), before);
  await replace(false, flags, { queries: ['facts'] });
  assert.match((await view())[1].content, /<penro_summary[^>]*>.*condensed facts/s);
});

test('OMP still rejects enabled experimental flags on latest', async t => {
  const { replace, view } = await host(t);
  const before = await view();
  await assert.rejects(replace(false, { correction: true, override: false }), /Invalid range/);
  assert.deepEqual(await view(), before);
});

test('OMP native compaction preserves provider replay data and the identical retained row', async t => {
  const { replace, view, fire, branch } = await host(t);
  await replace();
  const retained = branch[3];
  assert.ok('message' in retained);
  const providerPayload = { items: [{ type: 'compaction', encrypted_content: 'opaque' }] };
  const compactionEntry = {
    type: 'compaction', id: 'native', firstKeptEntryId: retained.id, summary: 'native facts', providerPayload,
  } as const;
  branch.push(compactionEntry);
  fire('session_compact', { compactionEntry });
  const messages = await view();
  assert.deepEqual(messages[0].providerPayload, providerPayload);
  assert.deepEqual(messages[1], retained.message);
});

test('OMP session_clear does not apply an old edit to a new identical row', async t => {
  const { replace, view, fire, branch } = await host(t);
  await replace();
  assert.ok('message' in branch[1]);
  const message = structuredClone(branch[1].message);
  branch.push({ type: 'reset_boundary', id: 'clear' });
  await fire('session_clear');
  branch.push({ type: 'message', id: 'fresh', message });
  assert.deepEqual(await view(), [message]);
});

test('OMP tree, implicit rewind and reload follow the edits on the selected branch', async t => {
  const { branch, view, fire, replace, lookup, open } = await host(t);
  const original = await view();
  await replace(false, { end_id: await lookup({ queries: ['again'] }), text: 'facts from the abandoned future' });
  const first = await view();
  assert.match(first[1].content, /abandoned future/);
  const future = branch.splice(2);
  await fire('session_tree');
  assert.deepEqual(await view(), original.slice(0, 2));
  branch.push({ type: 'message', id: 'other', message: { role: 'user', content: 'different request' } });
  await replace(false, { text: 'alternative' });
  const alternative = await view();
  assert.match(alternative[1].content, /alternative/);
  const other = branch.splice(2, Infinity, ...future);
  assert.deepEqual(await view(), first);
  branch.splice(2, Infinity, ...other);
  open();
  await fire('session_start');
  assert.deepEqual(await view(), alternative);
  branch.splice(2);
  assert.deepEqual(await view(), original.slice(0, 2));
});

for (const clear of [false, true])
  test(`OMP preserves a reused find call and result ${clear ? 'after clear' : 'on the same branch'}`, async t => {
    const { replace, view, fire, branch, execute, lookup } = await host(t);
    await replace();
    if (clear) {
      branch.push({ type: 'reset_boundary', id: 'clear' });
      await fire('session_clear');
    }
    const args = { action: 'find', queries: ['facts'] };
    const call = { type: 'toolCall', id: 'edit', name: 'penro_context', arguments: args };
    const message = { role: 'assistant', stopReason: 'toolUse', content: [call] };
    branch.push({ type: 'message', id: 'fresh', message });
    const found = await execute('edit', args);
    assert.match(found.details.self_id, /^r\d+$/);
    const result = { role: 'toolResult', toolCallId: 'edit', toolName: call.name, content: found.content };
    branch.push({ type: 'message', id: 'answer', message: result });
    assert.deepEqual((await view()).slice(-2), [message, result]);
    assert.equal(await lookup({ queries: ['self_id:'] }), found.details.self_id);
  });

test('OMP live steering passes through, even when the same user text was replaced', async t => {
  const { branch, fire, view, archive, replace, lookup } = await host(t);
  await replace(false, { start_id: await lookup({ queries: ['old'] }) });
  const before = await view();
  const journal = archive();
  const steer = { role: 'user', steering: true, content: 'old', timestamp: 9 };
  for (const messages of [[steer], [{ role: 'custom', display: false }, steer],
    [{ role: 'custom', customType: 'collab-prompt', attribution: 'user', content: 'old' }]]) {
    assert.equal(await fire('context', { messages }), undefined);
    assert.equal(archive(), journal);
  }
  branch.push({ type: 'message', id: 'steer', message: steer });
  assert.deepEqual(await view(), [...before, steer]);
});

test('OMP forks the selected pre-clear history, never the active session or the parent future', async t => {
  const { branch, header, ctx, fire, view, archive, replace } = await host(t);
  await replace();
  const past = branch.slice(), inherited = await view();
  branch.push({ type: 'message', id: 'future', message: { role: 'user', content: 'private-future' } });
  await replace(false, { text: 'private-summary' });
  branch.push({ type: 'reset_boundary', id: 'clear' });
  await fire('session_clear');
  const file = join(ctx.cwd, 'parent.jsonl');
  const title = JSON.stringify({ type: 'title', title: 'parent' }).padEnd(255);
  writeFileSync(file, title + '\n' + JSON.stringify({ type: 'session', id: header.id }) + '\n');
  header.id = 'unrelated';
  await fire('session_switch', { reason: 'resume' });
  branch.splice(0, Infinity, ...past);
  Object.assign(header, { id: 'partial', parentSession: file });
  await fire('session_branch', { previousSessionFile: file });
  assert.deepEqual(await view(), inherited);
  assert.doesNotMatch(archive(), /private-/);
  Object.assign(header, { id: 'cli', parentSession: 'one', forkTrigger: 'fork' });
  await fire('session_start');
  assert.deepEqual(await view(), inherited);
  assert.doesNotMatch(archive(), /private-/);
  Object.assign(header, { id: 'unknown', parentSession: 'missing' });
  await fire('session_switch', { reason: 'fork' });
  assert.doesNotMatch(JSON.stringify((await view())[1]), /penro_summary/);
});

test('OMP counts Harmony recovery but not a replay of pending calls', async t => {
  const { fire, status } = await host(t);
  const message = { role: 'assistant', stopReason: 'toolUse', usage: { input: 456, cacheRead: 20, output: 50 } };
  fire('message_end', { message: { ...message, stopReason: 'error' } });
  fire('message_end', { message });
  assert.equal((await status()).input, 476);
  fire('turn_end', { message });
  fire('turn_end', { message });
  assert.equal((await status()).requests, 1);
});

test('OMP restricted tools suppress instructions and pressure notices without losing summaries', async t => {
  const { ctx, branch, tools, fire, view, replace } = await host(t);
  await replace();
  tools.length = 0;
  const start = { systemPrompt: ['base'] };
  assert.equal(await fire('before_agent_start', start), undefined);
  branch.push({ type: 'message', id: 'large', message: { role: 'assistant', content: 'evidence '.repeat(12000) } },
    { type: 'message', id: 'new', message: { role: 'user', content: 'next' } });
  ctx.model.contextWindow = 400000;
  ctx.getContextBreakdown = async () => ({ thresholdTokens: 90000 });
  fire('assistant_message', { message: { role: 'assistant', usage: { input: 89000, output: 100 } } });
  assert.match((await view())[1].content, /penro_summary/);
  assert.equal((await view()).at(-1).content, 'next');
  tools.push('penro_context');
  const enabled = await fire('before_agent_start', start);
  assert.equal(enabled.systemPrompt[0], 'base');
  assert.match(enabled.systemPrompt[1], /penro_context/);
  assert.match((await view()).at(-1).content, /Context space is low \(~1\.0K/);
});

for (const [window, budget] of [[400000, 340000], [1000000, 690000]]) {
  test(`OMP uses its ${window} window budget when native compaction is disabled, not Pi settings`, async t => {
    const { ctx, branch, fire, view } = await host(t);
    mkdirSync(join(ctx.cwd, '.pi'));
    writeFileSync(join(ctx.cwd, '.pi', 'settings.json'), JSON.stringify({ compaction: { reserveTokens: 1000 } }));
    ctx.model.contextWindow = window;
    branch.push({ type: 'message', id: 'evidence', message: { role: 'assistant', content: 'evidence '.repeat(12000) } },
      { type: 'message', id: 'next', message: { role: 'user', content: 'next' } });
    await fire('before_agent_start', { systemPrompt: [] });
    fire('assistant_message', { message: { role: 'assistant', usage: { input: budget - 1000, output: 100 } } });
    assert.match((await view()).at(-1).content, /Context space is low \(~1\.0K/);
  });
}

for (const kind of ['aside', 'btw']) {
  test(`OMP /${kind} skips main projection, archive, usage and notices`, async t => {
    const { ctx, fire, replace, status, archive, view } = await host(t);
    await replace();
    const before = await view(), stats = await status(), journal = archive();
    const messages = structuredClone(ctx.sessionManager.buildSessionContext().messages);
    if (kind === 'aside') messages.push({ role: 'assistant', content: 'partial response' });
    messages.push(
      { role: 'developer', [Symbol('agent.message.sideRequestStart')]: true, content: 'side instructions' },
      { role: 'user', content: 'earlier side question' },
      { role: 'assistant', content: 'earlier side answer' },
      { role: 'user', attribution: 'agent', content: 'private side request' },
    );
    const original = structuredClone(messages);
    assert.equal(await fire('context', { messages }), undefined);
    assert.equal(archive(), journal);
    assert.deepEqual(await status(), stats);
    assert.deepEqual(await view(), before);
    assert.deepEqual(structuredClone(messages), original);
  });
}

test('OMP never archives, renders, or finds excluded shell output and custom messages', async t => {
  const { branch, fire, view, archive, execute } = await host(t);
  const before = await view();
  for (const role of ['bashExecution', 'pythonExecution', 'custom']) {
    const text = 'excluded-' + role;
    const message = role === 'custom' ? { role, content: text } : { role, output: text };
    branch.push({ type: 'message', id: role, message: { ...message, excludeFromContext: true } });
  }
  await fire('session_tree');
  assert.deepEqual(await view(), before);
  const result = await execute('lookup', { action: 'find', queries: ['excluded-'] });
  assert.match(result.content[0].text, /No matching current groups/);
  for (const file of ['history.jsonl', 'history.txt']) assert.doesNotMatch(archive(file), /excluded-/);
});

for (const customType of ['skill-prompt', 'collab-prompt', 'btw-inject']) {
  test(`OMP protects user-authored ${customType} without rewriting the envelope`, async t => {
    const { branch, view, lookup, replace } = await host(t);
    const message = { role: 'custom', attribution: 'user', customType, content: 'actual request' };
    branch.push({ type: 'message', id: 'custom', message },
      { type: 'message', id: 'continue', message: { role: 'user', synthetic: true, content: 'continue' } });
    assert.deepEqual((await view()).at(-2), message);
    const start_id = await lookup({ queries: ['actual request'] });
    await assert.rejects(replace(false, { start_id }), /Latest user request is protected/);
  });
}

test('OMP retry summaries belong only to the matching successful result, even across custom rows', async t => {
  const { branch, view, replace } = await host(t);
  const initial = await view();
  await replace();
  const success = branch.pop()!;
  assert.ok('message' in success);
  for (const failure of [{ isError: true }, { toolCallId: 'unrelated' }]) {
    const message: typeof success.message = { ...success.message, ...failure };
    branch.push({ type: 'message', id: 'failed', message });
    const current = await view();
    assert.deepEqual(current.slice(0, initial.length), initial);
    assert.deepEqual(current.at(-1), message);
    branch.pop();
  }
  branch.push({ type: 'message', id: 'note', message: { role: 'custom', content: 'note' } }, success);
  assert.match((await view())[1].content, /condensed facts/);
});

test('OMP delayed message_end counts neither rewritten responses twice nor replay as a new response', async t => {
  const { fire, status } = await host(t);
  const message = { role: 'assistant', content: 'draft', timestamp: 1, usage: { input: 700, output: 1 } };
  const next = { ...message, timestamp: 2 };
  fire('assistant_message', { message });
  fire('assistant_message', { message: next });
  fire('message_end', { message: { ...message, content: 'rewritten' } });
  fire('turn_end', { message });
  fire('message_end', { message: next });
  fire('turn_end', { message: next });
  assert.equal((await status()).requests, 2);
});

test('OMP occupancy without token counts drives pressure but not the cache denominator', async t => {
  const { ctx, branch, fire, status, view, tools } = await host(t);
  branch.push({ type: 'message', id: 'large', message: { role: 'assistant', content: 'evidence '.repeat(12000) } },
    { type: 'message', id: 'new', message: { role: 'user', content: 'next' } });
  fire('assistant_message', { message: { role: 'assistant', usage: { input: 100, cacheRead: 100, output: 50 } } });
  await fire('before_agent_start', { systemPrompt: [] });
  await view();
  ctx.model.id = 'kiro';
  ctx.getContextBreakdown = async () => ({ thresholdTokens: 90000 });
  const usage = { input: 0, cacheRead: 0, tokensMissing: true, contextTokens: 89000, output: 0 };
  fire('assistant_message', { message: { role: 'assistant', usage } });
  const stats = await status();
  assert.equal(stats.input, 89000);
  assert.equal(stats.cacheHitRate, 0.5);
  assert.equal(stats.lastCached, undefined);
  assert.match((await view()).at(-1).content, /Context space is low \(~1\.0K/);
  fire('agent_end', { willContinue: true });
  ctx.getContextBreakdown = async () => ({ thresholdTokens: 120000 });
  assert.equal((await view()).at(-1).content, 'next');
  ctx.getContextBreakdown = async () => ({ thresholdTokens: 90000 });
  await fire('before_agent_start', { systemPrompt: [] });
  tools.length = 0;
  assert.equal((await view()).at(-1).content, 'next');
});

test('OMP Cursor Direct projects prior edits, disables only Penro, and respects later tool restrictions', async t => {
  const { ctx, tools, replace, view, fire, execute } = await host(t);
  await replace();
  tools.push('read');
  const start = { systemPrompt: ['base'] };
  ctx.model.api = 'cursor-agent';
  assert.equal(await fire('before_agent_start', start), undefined);
  assert.deepEqual(tools, ['read']);
  assert.match((await view())[1].content, /condensed facts/);
  await assert.rejects(execute('edit', { action: 'replace', changes: [] }), /unavailable/);
  ctx.model.api = 'openai-responses';
  assert.match((await fire('before_agent_start', start)).systemPrompt[1], /penro_context/);
  ctx.model.api = 'cursor-agent';
  await view();
  tools.length = 0;
  ctx.model.api = 'openai-responses';
  assert.equal(await fire('before_agent_start', start), undefined);
  assert.deepEqual(tools, []);
});
