import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import omp from '../integrations/omp.ts';
import { session } from './session.ts';

function host(t: TestContext) {
  const o = session(t);
  type Tool = { name: string; execute: Function };
  type Command = { handler: Function };
  let tool!: Tool, command!: Command;
  const hooks: Record<string, Function> = {};
  const tools = ['penro_context'];
  const open = () => omp({
    pi: { getAgentDir: () => o.workspace },
    getActiveTools: () => tools,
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
    cwd: o.workspace, sessionManager, model: { id: 'test', contextWindow: 128000 },
    getContextBreakdown: async () => ({ thresholdTokens: undefined as number | undefined }),
  };
  const fire = (type: string, event = {}) => hooks[type]({ type, ...event }, ctx);
  const view = () => {
    const event = structuredClone(sessionManager.buildSessionContext());
    return (fire('context', event) ?? event).messages;
  };
  const execute = (id: string, args: object) => tool.execute(id, args, null, null, ctx);
  const status = async () => {
    const text = await command.handler('status', ctx);
    return JSON.parse(text.slice(text.indexOf('{')));
  };
  open();
  fire('session_start');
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
  const { replace, view } = host(t);
  const before = view();
  await assert.rejects(replace(true), /alone/);
  assert.deepEqual(view(), before);
});

test('OMP applies a solo replacement and counts the assistant usage once across turn end', async t => {
  const { replace, view, status } = host(t);
  const before = await status();
  await replace();
  const after = await status();
  assert.equal(after.requests, 1);
  assert.equal(after.input, 260);
  assert.equal(after.lastCached, 50);
  assert.equal(after.reportedCost, 0.01);
  assert.ok(after.ewma_compact_out > before.ewma_compact_out);
  assert.match(view()[1].content, /<penro_summary[^>]*>.*condensed facts/s);
});

test('OMP dispatches only the selected Codex action when both arrays are populated', async t => {
  const { lookup, replace, view } = host(t);
  const before = view();
  const id = await lookup();
  const flags = { correction: false, override: false };
  assert.equal(await lookup({ changes: [{ start_id: id, end_id: id, text: null, ...flags }] }), id);
  assert.deepEqual(view(), before);
  await replace(false, flags, { queries: ['facts'] });
  assert.match(view()[1].content, /<penro_summary[^>]*>.*condensed facts/s);
});

test('OMP still rejects enabled experimental flags on latest', async t => {
  const { replace, view } = host(t);
  const before = view();
  await assert.rejects(replace(false, { correction: true, override: false }), /Invalid range/);
  assert.deepEqual(view(), before);
});

test('OMP native compaction preserves provider replay data and the identical retained row', async t => {
  const { replace, view, fire, branch } = host(t);
  await replace();
  const retained = branch[3];
  assert.ok('message' in retained);
  const providerPayload = { items: [{ type: 'compaction', encrypted_content: 'opaque' }] };
  const compactionEntry = {
    type: 'compaction', id: 'native', firstKeptEntryId: retained.id, summary: 'native facts', providerPayload,
  } as const;
  branch.push(compactionEntry);
  fire('session_compact', { compactionEntry });
  const messages = view();
  assert.deepEqual(messages[0].providerPayload, providerPayload);
  assert.deepEqual(messages[1], retained.message);
});

test('OMP session_clear does not apply an old edit to a new identical row', async t => {
  const { replace, view, fire, branch } = host(t);
  await replace();
  assert.ok('message' in branch[1]);
  const message = structuredClone(branch[1].message);
  branch.push({ type: 'reset_boundary', id: 'clear' });
  fire('session_clear');
  branch.push({ type: 'message', id: 'fresh', message });
  assert.deepEqual(view(), [message]);
});

test('OMP tree, implicit rewind and reload follow the edits on the selected branch', async t => {
  const { branch, view, fire, replace, lookup, open } = host(t);
  const original = view();
  await replace(false, { end_id: await lookup({ queries: ['again'] }), text: 'facts from the abandoned future' });
  const first = view();
  assert.match(first[1].content, /abandoned future/);
  const future = branch.splice(2);
  fire('session_tree');
  assert.deepEqual(view(), original.slice(0, 2));
  branch.push({ type: 'message', id: 'other', message: { role: 'user', content: 'different request' } });
  await replace(false, { text: 'alternative' });
  const alternative = view();
  assert.match(alternative[1].content, /alternative/);
  const other = branch.splice(2, Infinity, ...future);
  assert.deepEqual(view(), first);
  branch.splice(2, Infinity, ...other);
  open();
  fire('session_start');
  assert.deepEqual(view(), alternative);
  branch.splice(2);
  assert.deepEqual(view(), original.slice(0, 2));
});

for (const clear of [false, true])
  test(`OMP preserves a reused find call and result ${clear ? 'after clear' : 'on the same branch'}`, async t => {
    const { replace, view, fire, branch, execute, lookup } = host(t);
    await replace();
    if (clear) {
      branch.push({ type: 'reset_boundary', id: 'clear' });
      fire('session_clear');
    }
    const args = { action: 'find', queries: ['facts'] };
    const call = { type: 'toolCall', id: 'edit', name: 'penro_context', arguments: args };
    const message = { role: 'assistant', stopReason: 'toolUse', content: [call] };
    branch.push({ type: 'message', id: 'fresh', message });
    const found = await execute('edit', args);
    assert.match(found.details.self_id, /^r\d+$/);
    const result = { role: 'toolResult', toolCallId: 'edit', toolName: call.name, content: found.content };
    branch.push({ type: 'message', id: 'answer', message: result });
    assert.deepEqual(view().slice(-2), [message, result]);
    assert.equal(await lookup({ queries: ['self_id:'] }), found.details.self_id);
  });

test('OMP live steering passes through, even when the same user text was replaced', async t => {
  const { branch, fire, view, archive, replace, lookup } = host(t);
  await replace(false, { start_id: await lookup({ queries: ['old'] }) });
  const before = view();
  const journal = archive();
  const steer = { role: 'user', steering: true, content: 'old', timestamp: 9 };
  for (const messages of [[steer], [{ role: 'custom', display: false }, steer],
    [{ role: 'custom', customType: 'collab-prompt', attribution: 'user', content: 'old' }]]) {
    assert.equal(fire('context', { messages }), undefined);
    assert.equal(archive(), journal);
  }
  branch.push({ type: 'message', id: 'steer', message: steer });
  assert.deepEqual(view(), [...before, steer]);
});

test('OMP forks the selected pre-clear history, never the active session or the parent future', async t => {
  const { branch, header, ctx, fire, view, archive, replace } = host(t);
  await replace();
  const past = branch.slice(), inherited = view();
  branch.push({ type: 'message', id: 'future', message: { role: 'user', content: 'private-future' } });
  await replace(false, { text: 'private-summary' });
  branch.push({ type: 'reset_boundary', id: 'clear' });
  fire('session_clear');
  const file = join(ctx.cwd, 'parent.jsonl');
  writeFileSync(file, JSON.stringify({ type: 'session', id: header.id }) + '\n');
  header.id = 'unrelated';
  fire('session_switch', { reason: 'resume' });
  branch.splice(0, Infinity, ...past);
  Object.assign(header, { id: 'partial', parentSession: file });
  fire('session_branch', { previousSessionFile: file });
  assert.deepEqual(view(), inherited);
  assert.doesNotMatch(archive(), /private-/);
  Object.assign(header, { id: 'cli', parentSession: 'one', forkTrigger: 'fork' });
  fire('session_start');
  assert.deepEqual(view(), inherited);
  assert.doesNotMatch(archive(), /private-/);
  Object.assign(header, { id: 'unknown', parentSession: 'missing' });
  fire('session_switch', { reason: 'fork' });
  assert.doesNotMatch(JSON.stringify(view()[1]), /penro_summary/);
});

test('OMP counts Harmony recovery but not a replay of pending calls', async t => {
  const { fire, status } = host(t);
  const message = { role: 'assistant', stopReason: 'toolUse', usage: { input: 456, cacheRead: 20, output: 50 } };
  fire('message_end', { message: { ...message, stopReason: 'error' } });
  fire('message_end', { message });
  assert.equal((await status()).input, 476);
  fire('turn_end', { message });
  fire('turn_end', { message });
  assert.equal((await status()).requests, 1);
});

test('OMP restricted tools suppress instructions and pressure notices without losing summaries', async t => {
  const { ctx, branch, tools, fire, view, replace } = host(t);
  await replace();
  tools.length = 0;
  const start = { systemPrompt: ['base'] };
  assert.equal(await fire('before_agent_start', start), undefined);
  branch.push({ type: 'message', id: 'large', message: { role: 'assistant', content: 'evidence '.repeat(12000) } },
    { type: 'message', id: 'new', message: { role: 'user', content: 'next' } });
  ctx.model.contextWindow = 400000;
  ctx.getContextBreakdown = async () => ({ thresholdTokens: 90000 });
  fire('assistant_message', { message: { role: 'assistant', usage: { input: 89000, output: 100 } } });
  assert.match(view()[1].content, /penro_summary/);
  assert.equal(view().at(-1).content, 'next');
  tools.push('penro_context');
  const enabled = await fire('before_agent_start', start);
  assert.equal(enabled.systemPrompt[0], 'base');
  assert.match(enabled.systemPrompt[1], /penro_context/);
  assert.match(view().at(-1).content, /Context space is low \(~1\.0K/);
});

for (const [window, budget] of [[400000, 340000], [1000000, 690000]]) {
  test(`OMP uses its ${window} window budget when native compaction is disabled, not Pi settings`, async t => {
    const { ctx, branch, fire, view } = host(t);
    mkdirSync(join(ctx.cwd, '.pi'));
    writeFileSync(join(ctx.cwd, '.pi', 'settings.json'), JSON.stringify({ compaction: { reserveTokens: 1000 } }));
    ctx.model.contextWindow = window;
    branch.push({ type: 'message', id: 'evidence', message: { role: 'assistant', content: 'evidence '.repeat(12000) } },
      { type: 'message', id: 'next', message: { role: 'user', content: 'next' } });
    await fire('before_agent_start', { systemPrompt: [] });
    fire('assistant_message', { message: { role: 'assistant', usage: { input: budget - 1000, output: 100 } } });
    assert.match(view().at(-1).content, /Context space is low \(~1\.0K/);
  });
}
