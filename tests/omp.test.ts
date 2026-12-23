import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import omp from '../integrations/omp.ts';
import { session } from './session.ts';

function host(t: TestContext) {
  const o = session(t);
  type Tool = { name: string; execute: Function };
  type Command = { handler: Function };
  let tool!: Tool, command!: Command;
  const hooks: Record<string, Function> = {};
  omp({
    pi: { getAgentDir: () => o.workspace },
    typebox: { Type: { Unsafe: (schema: unknown) => schema } },
    registerTool: (value: Tool) => (tool = value),
    registerCommand: (_name: string, value: Command) => (command = value),
    on: (name: string, fn: Function) => (hooks[name] = fn),
  });
  const facts = { role: 'assistant', content: [{ type: 'text', text: 'facts' }], timestamp: 1 };
  type Row = { id: string; type: string; message: Record<string, unknown> };
  type Compact = { id: string; type: 'compaction'; firstKeptEntryId: string; summary: string; providerPayload: unknown };
  const branch: (Row | Compact)[] = [
    { role: 'user', content: 'old' }, facts, { role: 'user', content: 'again' },
    structuredClone(facts), { role: 'user', content: 'latest' },
  ].map((message, i) => ({ type: 'message', id: `m${i}`, message }));
  const sessionManager = {
    getSessionId: () => o.session,
    getBranch: () => branch,
    buildSessionContext({ inFlightToolCallIds }: { inFlightToolCallIds?: Set<string> } = {}) {
      const compact = branch.find(e => 'firstKeptEntryId' in e);
      const start = compact ? branch.findIndex(e => e.id === compact.firstKeptEntryId) : 0;
      const messages = branch.slice(start).filter(e => 'message' in e).map(e => e.message);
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
  const ctx = { cwd: o.workspace, sessionManager };
  const fire = (type: string, event = {}) => hooks[type]({ type, ...event }, ctx);
  const view = () => fire('context', structuredClone(sessionManager.buildSessionContext())).messages;
  const status = async () => {
    const text = await command.handler('status', ctx);
    return JSON.parse(text.slice(text.indexOf('{')));
  };
  fire('session_start');
  async function lookup(extra = {}) {
    const hits = await tool.execute('lookup', { action: 'find', queries: ['facts'], ...extra }, null, null, ctx);
    return hits.content[0].text.split('\n')[1].split(' | ')[0];
  }
  async function replace(parallel = false, flags = {}, extra = {}) {
    const start_id = await lookup();
    const args: Record<string, unknown> = {
      action: 'replace', changes: [{ start_id, text: 'condensed facts', ...flags }], ...extra,
    };
    const content = [{ type: 'toolCall', id: 'edit', name: tool.name, arguments: args }];
    if (parallel) content.push({ type: 'toolCall', id: 'other', name: 'bash', arguments: { command: 'pwd' } });
    const usage = { input: 200, cacheRead: 50, cacheWrite: 10, output: 3000, cost: { total: 0.01 } };
    const message = { role: 'assistant', stopReason: 'toolUse', content, usage };
    branch.push({ type: 'message', id: 'call', message });
    fire('assistant_message', { message });
    const result = await tool.execute('edit', args, null, null, ctx);
    const receipt = { role: 'toolResult', toolCallId: 'edit', toolName: tool.name, content: result.content };
    branch.push({ type: 'message', id: 'result', message: receipt });
    fire('turn_end', { message, toolResults: [receipt] });
  }
  return { branch, fire, view, status, lookup, replace };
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
  branch.length = 0;
  fire('session_clear');
  branch.push({ type: 'message', id: 'fresh', message });
  assert.deepEqual(view(), [message]);
});
