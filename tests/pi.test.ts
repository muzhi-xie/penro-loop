import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  createPiExtension,
  deferStaleThreshold,
  phantomLengthThreshold,
  resolvePiReserveTokens,
  sanitizeInstructionsNotice,
  usesOpenAIResponsesInstructionsNotice,
} from '../integrations/pi.ts';
import { applyOpenAIResponsesNotice } from '../integrations/pi-openai-responses.ts';
import { PenroLoop, type HostOptions } from '../src/spi.ts';
import { session } from './session.ts';

test('Pi footer settings apply immediately, survive reload and restore defaults', async t => {
  const o = session(t);
  let status = '', command: any;
  const choices: string[] = [];
  const ctx = {
    cwd: o.workspace, sessionManager: { getSessionId: () => o.session },
    ui: {
      setStatus: (_: string, text: string) => status = text,
      select: (_: string, labels: string[]) => {
        const choice = choices.shift();
        if (choice) assert.ok(labels.includes(choice));
        return choice;
      },
    },
  };
  function start() {
    const hooks: Record<string, Function> = {};
    createPiExtension({ agentDir: o.workspace, preset: 'latest' })({
      on: (name: string, hook: Function) => hooks[name] = hook,
      registerCommand: (_: string, value: unknown) => command = value,
      registerTool() {},
    });
    hooks.session_start({}, ctx);
  }
  start();
  choices.push('Preset: latest', 'paper-v1', 'Preset: paper-v1', 'experimental');
  await command.handler('settings', ctx);
  assert.match(status, /^Penro\[experimental\]/);
  choices.push('Preset: experimental', 'latest', 'Footer', 'Show preset: on', 'input: on', 'peak: on', 'cache: on', 'Separator: spaced');
  await command.handler('settings', ctx);
  assert.equal(status, 'Penro·saved 0·compact 0·native 0·offload 0');
  start();
  assert.equal(status, 'Penro·saved 0·compact 0·native 0·offload 0');
  choices.push('Footer', 'saved: on', 'Separator: tight');
  await command.handler('settings', ctx);
  assert.equal(status, 'Penro · compact 0 · native 0 · offload 0');
  choices.push('Footer', 'saved: off', 'Show preset: off', 'input: off', 'peak: off', 'cache: off');
  await command.handler('settings', ctx);
  assert.equal(status, 'Penro[latest] · 0/128K (peak —) · saved 0 · cache — · compact 0 · native 0 · offload 0');
  start();
  assert.match(status, /cache — · compact 0/);
  choices.push('Footer', 'Restore footer defaults');
  await command.handler('settings', ctx);
  assert.equal(status, 'Penro[latest] · ready · 0/128K');
});

test('clicking the Starline pill opens settings and unregisters on shutdown', async t => {
  const o = session(t), hooks: Record<string, Function> = {};
  let click: Function | undefined, status = '', round = 0;
  const symbol = Symbol.for('pi-starline.pill-api.v1');
  const globals = globalThis as Record<symbol, unknown>;
  const previous = globals[symbol];
  t.after(() => { if (previous === undefined) delete globals[symbol]; else globals[symbol] = previous; });
  const anchor = {};
  globals[symbol] = {
    version: 1,
    register(key: string, fn: Function) {
      assert.equal(key, 'penro-loop');
      click = fn;
      return () => { click = undefined; };
    },
    showBubble(_: unknown, source: Function, pill: unknown) {
      assert.equal(pill, anchor);
      const rows = source().body;
      if (round === 4) assert.doesNotMatch(status, /native/);
      return { onClose(close: Function) {
        close();
        const choice = ['Preset: latest', 'experimental', 'Footer', 'native: on', 'native: off'][round++];
        if (choice) rows.find((row: any) => row.text === choice).onSelect();
      } };
    },
  };
  const ctx = { mode: 'tui', cwd: o.workspace, ui: {
    select: () => assert.fail('unexpected fallback'),
    setStatus: (_: string, value: string) => status = value,
  } };
  createPiExtension({ agentDir: o.workspace, preset: 'latest' })({
    on: (name: string, hook: Function) => hooks[name] = hook, registerTool() {},
  });
  hooks.session_start({}, ctx);
  await click!({ ctx, pill: anchor });
  assert.match(status, /^Penro\[experimental\].*native 0/);
  assert.equal(round, 6);
  hooks.session_shutdown({}, ctx);
  assert.equal(click, undefined);
});

test('throwing Starline hooks and corrupt settings never break Pi session startup, shutdown, or recovery', async t => {
  const { join } = await import('node:path');
  const o = session(t), hooks: Record<string, Function> = {};
  const statuses: (string | undefined)[] = [];
  const notices: string[] = [];
  let command: any;
  const symbol = Symbol.for('pi-starline.pill-api.v1');
  const globals = globalThis as Record<symbol, unknown>;
  const previous = globals[symbol];
  t.after(() => { if (previous === undefined) delete globals[symbol]; else globals[symbol] = previous; });
  globals[symbol] = {
    get version() { throw Error('starline version getter boom'); },
    register() { throw Error('starline register boom'); },
    showBubble() { throw Error('starline bubble boom'); },
  };
  const settingsFile = join(o.workspace, 'penro-loop.json');
  writeFileSync(settingsFile, '{corrupt');
  const choices = ['Footer', 'Restore footer defaults', 'Done'];
  const ctx = {
    mode: 'tui', cwd: o.workspace, sessionManager: { getSessionId: () => o.session },
    ui: {
      setStatus: (_: string, v?: string) => statuses.push(v),
      setWidget: () => {},
      notify: (msg: string) => notices.push(msg),
      select: () => choices.shift(),
    },
  };
  createPiExtension({ agentDir: o.workspace, preset: 'latest' })({
    on: (name: string, hook: Function) => hooks[name] = hook,
    registerCommand: (_: string, value: unknown) => command = value,
    registerTool() {},
  });
  hooks.session_start({}, ctx);
  assert.match(statuses.at(-1) ?? '', /^Penro\[latest\]/);
  await command.handler('settings', ctx);
  assert.ok(notices.some(n => /unreadable/i.test(n)), 'corrupt settings should warn and allow recovery');
  const saved = JSON.parse(readFileSync(settingsFile, 'utf8'));
  assert.equal(saved.automatic, true);
  assert.equal(saved.tight, false);
  assert.ok(Array.isArray(saved.footer) && saved.footer.includes('preset'));

  // Oversized (>64 KiB) settings file must be rejected safely without OOM/crash, and unknown keys stripped on load.
  writeFileSync(settingsFile, ' '.repeat(70000));
  const { loadPreferences } = await import('../integrations/pi-settings.ts');
  assert.throws(() => loadPreferences(settingsFile), /Invalid Penro settings/);
  writeFileSync(settingsFile, JSON.stringify({ footer: ['preset'], tight: true, extra: { deep: 1 } }));
  assert.deepEqual(loadPreferences(settingsFile), { footer: ['preset'], tight: true });

  // Empty agentDir / tilde expansion never resolves penro-loop.json into cwd.
  const { homedir } = await import('node:os');
  const { resolvePiAgentDir } = await import('../integrations/pi.ts');
  assert.equal(resolvePiAgentDir('   ', ''), join(homedir(), '.pi', 'agent'));
  assert.equal(resolvePiAgentDir(undefined, '   '), join(homedir(), '.pi', 'agent'));
  assert.equal(resolvePiAgentDir(undefined, '~/profile'), join(homedir(), 'profile'));
  assert.equal(resolvePiAgentDir(undefined, '~'), homedir());
  assert.equal(resolvePiAgentDir('/custom/pi', '~/ignored'), '/custom/pi');

  hooks.session_shutdown({}, ctx);
  assert.equal(statuses.at(-1), undefined);
});

for (const modern of [true, false])
  test('Pi lifecycle with ' + (modern ? 'session projection' : 'branch fallback'), async (t) => {
    const o = session(t),
      hooks: Record<string, Function> = {},
      messages: any[] = [];
    let core!: PenroLoop, tool: any, command: any;
    const sessionManager = {
      getSessionId: () => o.session,
      getBranch: () => messages.map((message) => ({ type: 'message', message })),
      ...(modern ? { buildSessionProjection: () => ({ messages }) } : {}),
    };
    const ctx = {
      cwd: o.workspace,
      sessionManager,
      ...(modern
        ? { model: { id: 'some-model', contextWindow: 128000, cost: { input: 4, cacheRead: 1, output: 10 } } }
        : {}),
    };
    createPiExtension({ preset: 'latest', agentDir: o.workspace, onCore: (c) => (core = c), tokenEstimator: (s) => s.length })({
      on: (name: string, fn: Function) => {
        hooks[name] = fn;
      },
      registerTool: (value: unknown) => (tool = value),
      registerCommand: (name: string, value: unknown) => {
        assert.equal(name, 'penro');
        command = value;
      },
    });
    const fire = (name: string, e: any = {}) => hooks[name](e, ctx);
    fire('session_start');
    await command.handler('panel on', ctx);
    await command.handler('widget off', ctx);
    assert.match(fire('before_agent_start', { systemPrompt: 'base' }).systemPrompt, /base[\s\S]*Penro Loop/);
    const registered = tool.parameters;
    assert.equal(Object.getOwnPropertyDescriptor(tool, 'parameters')?.get, undefined);
    assert.equal(tool.name, 'penro_context');
    assert.doesNotMatch(JSON.stringify(tool.parameters), /"(oneOf|const|not)":/);
    assert.deepEqual(tool.parameters.properties.changes.anyOf[0].items.properties.text, {
      anyOf: [{ type: 'string', minLength: 1 }, { type: 'null' }],
    });
    for (const [invalid, pattern] of [
      [{ action: 'find' }, /Supply 1–8 nonempty literal search phrases/],
      [null, /expected an object with action/],
      [{ action: 'find', queries: ['x'], extra: true }, /unexpected field\(s\) "extra" \(allowed: action, queries, changes\)/],
      [{ action: 'replace' }, /No selected changes/],
      [{ action: 'find', queries: ['x'], changes: [{ start_id: 'r000001', text: 's' }] }, /omit "changes" when action is "find"/],
      [{ action: 'find', changes: [{ start_id: 'r000001', text: 's' }] }, /action="find" requires "queries", not "changes"/],
      [{ action: 'replace', queries: ['x'], changes: [] }, /action="replace" requires "changes", not "queries"/],
      [{ action: 'replace', queries: ['x'], changes: [{ start_id: 'r000001', text: 's' }] }, /omit "queries" when action is "replace"/],
    ] as const) await assert.rejects(tool.execute('bad', invalid, null, null, ctx), pattern);
    messages.push(
      { role: 'system', content: 'prefix' },
      { role: 'user', content: 'old' },
      { role: 'assistant', content: [{ type: 'text', text: 'facts' }] },
      { role: 'user', content: 'latest' },
    );
    const view = fire('context', { messages }).messages;
    assert.deepEqual(view, messages);
    const id = core.find(['facts'])[0].id;
    const args = { action: 'replace', changes: [{ start_id: id, text: 'summary' }] };
    const message = {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'call', name: tool.name, arguments: args }],
      usage: { input: 200, cacheRead: 50, cacheWrite: 10, output: 40, cost: { total: 0.01 } },
    };
    messages.push(message);
    if (modern) fire('message_end', { message });
    const response = await tool.execute('call', args, null, null, ctx);
    const commit = core.history().at(-1);
    assert.ok(commit);
    assert.deepEqual(response.details, { status: 'replaced', commit });
    messages.push({ role: 'toolResult', toolCallId: 'call', content: response.content });
    fire('turn_end', { message });
    assert.equal(core.status().requests, 1);
    assert.equal(core.status().input, 260);
    assert.equal(core.status().reportedCost, 0.01);
    const projected = fire('context', { messages }).messages;
    assert.equal(projected[0], messages[0]);
    assert.match(projected[2].content, /<penro_summary/);
    assert.match(projected.at(-1).content, /<penro_receipt>/);
    assert.equal(projected.length, 5);
    const threshold = { reason: 'threshold', branchEntries: sessionManager.getBranch() };
    assert.deepEqual(fire('session_before_compact', threshold), { cancel: true });
    assert.equal(fire('session_before_compact', { ...threshold, reason: 'overflow' }), undefined);
    assert.equal(
      deferStaleThreshold(
        { ...threshold, branchEntries: [...threshold.branchEntries, { type: 'compaction' }] },
        core.receipts,
      ),
      false,
    );
    const image = Object.freeze({ type: 'image', data: 'abc' });
    const first = 'test'.repeat(10000), last = '  trailing output\n';
    assert.equal(fire('tool_result', { toolName: 'bash', content: [image] }), undefined);
    const output = fire('tool_result', {
      toolName: 'bash',
      content: [{ type: 'text', text: first }, image, { type: 'text', text: last }],
    });
    assert.equal(output.content.length, 2);
    assert.equal(output.content[0].type, 'text');
    assert.equal(output.content[1], image);
    assert.match(output.content[0].text, /tool-out/);
    const saved = /saved at (.+?) —/.exec(output.content[0].text);
    assert.ok(saved);
    assert.equal(readFileSync(resolve(o.workspace, saved[1]), 'utf8'), first + '\n' + last);
    const sparse: any[] = [{ type: 'text', text: first }, , image];
    const sparseOutput = fire('tool_result', { toolName: 'bash', content: sparse });
    assert.deepEqual(sparseOutput.content.slice(1), [image]);
    fire('session_compact');
    fire('agent_settled');
    assert.equal(core.status().native_compaction_count, 1);
    assert.match(await command.handler('status', ctx), /latest/);
    assert.match(await command.handler('preset paper-v1', ctx), /active/);
    assert.equal(core.status().policy_core, 'paper-v1');
    assert.equal(tool.parameters, registered);
    for (const field of ['correction', 'override']) {
      const item = registered.properties.changes.anyOf[0].items;
      assert.deepEqual(item.properties[field].anyOf, [{ type: 'boolean' }, { type: 'null' }]);
      assert.ok(!item.required.includes(field));
      const change = { start_id: core.view()[0].id, text: 'new', [field]: true };
      messages.push({ role: 'assistant', content: [{ type: 'toolCall', id: field, name: tool.name,
        arguments: { action: 'replace', changes: [change] } }] });
      await assert.rejects(
        tool.execute(field, { action: 'replace', changes: [change] }, null, null, ctx),
        /requires the experimental preset/,
      );
      messages.pop();
    }
    assert.match(await command.handler('preset experimental', ctx), /experimental active/);
    assert.equal(core.status().policy_core, 'experimental');
    assert.match(await command.handler('preset latest', ctx), /latest active/);
    assert.equal(tool.parameters, registered);
    assert.equal(core.status().requests, 1);

    async function find(callId: string, query: string) {
      const args = { action: 'find', queries: [query] };
      messages.push({ role: 'assistant', content: [{ type: 'toolCall', id: callId, name: tool.name, arguments: args }] });
      const result = await tool.execute(callId, args, null, null, ctx);
      const self = core.view().find(n => n.messages?.some(m => m.calls?.includes(callId)));
      assert.ok(self);
      assert.deepEqual(result.details, { status: 'context_lookup', self_id: self.id });
      const [header, ...lines] = result.content[0].text.split('\n');
      assert.equal(header, `self_id: ${self.id}`);
      messages.push({ role: 'toolResult', toolCallId: callId, content: result.content });
      return lines;
    }
    const [hit] = core.find(['summary']);
    const [line] = await find('lookup', 'summary');
    assert.ok(line.startsWith(hit.id + ' | '));
    assert.match(line, /summary/);
    assert.deepEqual(await find('miss', 'absent phrase'), ['No matching current groups.']);
    fire('session_shutdown');
  });
test('Pi pairs tools on the projected branch without dropping live siblings', async (t) => {
  const o = session(t), hooks: Record<string, Function> = {};
  let core!: PenroLoop, tool: any;
  const call = (id: string, name = 'bash', args = {}) => ({ type: 'toolCall', id, name, arguments: args });
  const result = (toolCallId: string) => ({ role: 'toolResult', toolCallId, content: 'done' });
  const messages: any[] = [
    { role: 'assistant', content: 'old facts' },
    { role: 'assistant', stopReason: 'aborted', content: [call('interrupted')] },
    { role: 'user', content: 'resume' },
    { role: 'assistant', stopReason: 'toolUse', content: [call('a'), call('b')] },
    result('a'),
  ];
  const ctx = {
    cwd: o.workspace,
    sessionManager: { getSessionId: () => o.session, buildSessionProjection: () => ({ messages }) },
  };
  createPiExtension({ agentDir: o.workspace, onCore: c => core = c })({
    on: (name: string, fn: Function) => hooks[name] = fn,
    registerTool: (value: unknown) => tool = value,
    registerCommand() {},
  });
  hooks.session_start({}, ctx);
  const sync = () => hooks.context({ messages }, ctx).messages;
  const original = structuredClone(messages);
  assert.deepEqual(sync(), original);
  assert.equal(core.view().at(-1)!.complete, false);
  assert.deepEqual(core.view().at(-1)!.messages![0].calls, ['a', 'b']);
  const args = { action: 'replace', changes: [{ start_id: core.view()[0].id, text: null }] };
  const replace = (id: string) => tool.execute(id, args, null, null, ctx);
  const edit = (id: string) => call(id, tool.name, args);
  const fork = messages.length;
  const otherBranch = [result('b'), { role: 'assistant', content: 'other branch' }];
  messages.push(...otherBranch);
  sync();
  assert.equal(core.view().at(-2)!.messages!.length, 3);

  // Branch before b returned. Only a has a result on this path.
  messages.splice(fork, 2, { role: 'user', content: 'retry' },
    { role: 'assistant', content: [edit('parallel'), call('live')] });
  await assert.rejects(replace('parallel'), /Run replace alone/);
  messages.push(result('live'));
  await assert.rejects(replace('parallel'), /Run replace alone/);
  messages.push({ ...result('parallel'), isError: true },
    { role: 'assistant', content: [edit('solo')] });
  const retry = messages.slice(fork);
  assert.deepEqual(sync(), [...original, ...retry]);
  const partial = core.view().find(n => n.messages?.[0].calls?.includes('a'))!;
  assert.equal(partial.complete, false);
  assert.deepEqual(partial.messages![0].calls, ['a', 'b']);
  assert.deepEqual(partial.messages!.map(m => m.resultFor), [undefined, 'a']);

  // Revisiting the original branch restores the full pair without cached exclusions.
  messages.splice(fork, retry.length, ...otherBranch);
  sync();
  assert.deepEqual(core.view().at(-2)!.messages![0].calls, ['a', 'b']);
  messages.splice(fork, otherBranch.length, ...retry);
  assert.equal((await replace('solo')).details.status, 'replaced');
});

test('Pi footer and optional panel follow the session without recording usage twice', async (t) => {
  const o = session(t);
  const hooks: Record<string, Function> = {};
  const statuses: (string | undefined)[] = [];
  const widgets: (string[] | undefined)[] = [];
  const notifications: { text: string; level?: string }[] = [];
  let core!: PenroLoop, command: any, tool: any;
  const messages: any[] = [
    { role: 'assistant', content: 'old facts' },
    { role: 'user', content: 'latest request' },
  ];
  const ctx = {
    cwd: o.workspace,
    sessionManager: { getSessionId: () => o.session, buildSessionProjection: () => ({ messages }) },
    model: { contextWindow: 128000 },
    ui: {
      setStatus(key: string, text?: string) {
        assert.equal(key, 'penro-loop');
        if (text !== undefined) assert.doesNotMatch(text, /[\r\n]/);
        statuses.push(text);
      },
      setWidget(key: string, lines?: string[]) {
        assert.equal(key, 'penro-loop');
        if (lines) {
          assert.equal(lines.length, 3);
          for (const line of lines) assert.doesNotMatch(line, /[\r\n]/);
        }
        widgets.push(lines);
      },
      notify: (text: string, level?: string) => notifications.push({ text, level }),
    },
  };
  createPiExtension({
    preset: 'latest', agentDir: o.workspace, onCore: c => core = c, tokenEstimator: s => s.length,
  })({
    on: (name: string, handler: Function) => hooks[name] = handler,
    registerTool: (value: unknown) => tool = value,
    registerCommand: (_: string, value: unknown) => command = value,
  });
  const run = (args: string) => command.handler(args, ctx);
  const status = () => statuses.at(-1)!;
  const panel = () => widgets.at(-1)!;
  hooks.session_start({}, ctx);
  assert.equal(status(), 'Penro[latest] · ready · 0/128K');
  assert.equal(widgets.length, 0);
  await run('panel on');
  assert.match(panel()[2], /τ=.*offload_q=.*miss=0.*reread=0.*reqs 0/);
  ctx.model.contextWindow = 256000;
  hooks.model_select({ model: ctx.model }, ctx);
  assert.match(status(), /0\/256K/);
  assert.match(panel()[0], /active 0\/256K/);
  hooks.context({ messages }, ctx);
  assert.match(panel()[1], /summaries 0 · nodes 2/);
  const args = { action: 'replace', changes: [{ start_id: core.view()[0].id, text: 'summary' }] };
  const message = {
    role: 'assistant', content: [{ type: 'toolCall', name: tool.name, id: 'edit', arguments: args }],
    usage: { input: 40100, cacheRead: 2000, output: 30 },
  };
  messages.push(message);
  hooks.message_end({ message }, ctx);
  assert.match(status(), /42\.1K\/256K \(peak 42\.1K\) · saved 0 · cache 5% · compact 0 · native 0 · offload 0/);
  assert.match(panel()[0], /peak 42\.1K · logical ~42\.1K \(saved 0\) · cache 5%/);
  const response = await tool.execute('edit', args, null, null, ctx);
  assert.match(status(), /compact 1 · native 0/);
  assert.match(panel()[1], /compact 1 \(append 1 · fold 0 · del 0\) · native 0 · summaries 1/);
  assert.match(panel()[2], /Replaced/);
  messages.push({ role: 'toolResult', toolCallId: 'edit', content: response.content });
  const beforeTurn = statuses.length;
  hooks.turn_end({ message }, ctx);
  assert.equal(statuses.length, beforeTurn + 1);
  assert.equal(core.status().requests, 1);
  assert.match(panel()[0], /cache 5%/);
  hooks.tool_result({ toolName: 'bash', content: [{ type: 'text', text: 'x'.repeat(40000) }] }, ctx);
  assert.match(status(), /saved [1-9][\d.]*K.*offload 1/);
  assert.match(panel()[0], /logical ~[5-9][\d.]*K \(saved [1-9][\d.]*K\)/);
  assert.match(panel()[1], /offload 1 \(-[1-9][\d.]*K\)/);
  hooks.session_compact({}, ctx);
  assert.match(status(), /compact 1 · ⚠ native 1/);
  assert.match(panel()[1], /⚠ native 1/);
  assert.equal(notifications.at(-1)?.level, 'info');
  assert.match(notifications.at(-1)!.text, /host native compaction ran \(#1\)/);
  const beforeSettled = widgets.length;
  hooks.agent_settled({}, ctx);
  assert.equal(widgets.length, beforeSettled + 1);
  await run('preset paper-v1');
  assert.match(status(), /Penro\[paper-v1\] · 42\.1K\/256K \(peak 42\.1K\)/);
  assert.match(panel()[0], /paper-v1/);
  assert.equal(await run('status'), notifications.at(-1)?.text);
  await run('panel off');
  assert.equal(widgets.at(-1), undefined);
  const disabled = widgets.length;
  hooks.turn_end({ message: { role: 'assistant', content: 'ok', usage: { input_tokens: 1234 } } }, ctx);
  assert.match(status(), /1\.2K\/256K \(peak 42\.1K\)/);
  assert.equal(widgets.length, disabled);
  await run('widget on');
  assert.match(panel()[0], /peak 42\.1K/);
  assert.match(panel()[2], /reqs 2/);
  hooks.session_shutdown({}, ctx);
  assert.equal(statuses.at(-1), undefined);
  assert.equal(widgets.at(-1), undefined);
});

test('Pi footer alone reflects transient notices on a host without newer hooks', (t) => {
  const o = session(t);
  const hooks: Record<string, Function> = {};
  const statuses: string[] = [];
  const ctx = {
    cwd: o.workspace,
    model: { contextWindow: 80000 },
    ui: { setStatus: (_: string, text: string) => statuses.push(text) },
  };
  createPiExtension({ agentDir: o.workspace, tokenEstimator: s => s.length })({
    on(name: string, handler: Function) {
      if (['model_select', 'session_shutdown', 'message_end'].includes(name)) throw Error('unsupported');
      hooks[name] = handler;
    },
    registerTool: () => {},
  });
  const messages = [
    { role: 'user', content: 'a' },
    { role: 'assistant', content: 'b'.repeat(40000), usage: { input: 63000, output: 39 } },
    { role: 'user', content: 'c' },
  ];
  hooks.session_start({}, ctx);
  hooks.turn_end({ message: messages[1] }, ctx);
  const result = hooks.context({ messages }, ctx);
  assert.match(result.messages.at(-1).content, /<penro_notice>/);
  assert.match(statuses.at(-1)!, /63K\/80K \(peak 63K\).* · (?:notice|urgent)$/);
  hooks.session_compact({}, ctx);
  assert.doesNotMatch(statuses.at(-1)!, /(?:notice|urgent)/);
});

test('phantom length only for small interrupted replies with real headroom', () => {
  const message = { role: 'assistant', content: [], stopReason: 'length' };
  assert.ok(phantomLengthThreshold([message], 128000));
  assert.ok(!phantomLengthThreshold([message], 128000, () => 120000));
  assert.ok(
    !phantomLengthThreshold([{ ...message, content: [{ type: 'text', text: 'x'.repeat(64) }] }], 128000),
  );
});
test('fork uses stable entry boundaries and preserves a prior edit', async (t) => {
  const { writeFileSync } = await import('node:fs');
  const o = session(t),
    hooks: Record<string, Function> = {};
  let loop!: PenroLoop,
    sessionId = 'parent';
  const messages = ['a', 'b', 'c'].map((content) => ({ role: 'user', content }));
  const entries = messages.map((message, i) => ({ sourceEntry: { id: 'entry' + i }, messages: [message] }));
  const ctx = {
    cwd: o.workspace,
    sessionManager: { getSessionId: () => sessionId, buildSessionProjection: () => ({ entries, messages }) },
  };
  createPiExtension({ agentDir: o.workspace, onCore: (c) => (loop = c) })({
    on: (n: string, f: Function) => (hooks[n] = f),
    registerTool: () => {},
  });
  hooks.context({ messages }, ctx);
  loop.replace([{ start_id: loop.view()[0].id, text: 'prior' }]);
  messages.push({ role: 'user', content: 'd' });
  entries.push({ sourceEntry: { id: 'entry3' }, messages: [messages[3]] });
  hooks.agent_settled({}, ctx);
  const path = o.workspace + '/parent.jsonl';
  writeFileSync(path, JSON.stringify({ type: 'session', id: sessionId }) + '\n');
  sessionId = 'child';
  hooks.session_start({ reason: 'fork', previousSessionFile: path }, ctx);
  const result = hooks.context({ messages }, ctx);
  assert.match(result.messages[0].content, /<penro_summary/);
  assert.equal(loop.recover(loop.view()[0].id)[0].content, 'a');
  assert.equal(loop.status().archive_miss_count, 1);
});
test('a persisted native compaction remains linked to the original groups', (t) => {
  const o = session(t),
    hooks: Record<string, Function> = {};
  let loop!: PenroLoop;
  const messages: any[] = ['prior', 'kept'].map((content) => ({ role: 'user', content }));
  const entries = messages.map((message, i) => ({ sourceEntry: { id: 'id' + i }, messages: [message] }));
  const ctx = {
    cwd: o.workspace,
    sessionManager: { getSessionId: () => o.session, buildSessionProjection: () => ({ entries, messages }) },
  };
  createPiExtension({ agentDir: o.workspace, onCore: (c) => (loop = c) })({
    on: (n: string, f: Function) => (hooks[n] = f),
    registerTool: () => {},
  });
  hooks.session_before_compact({ reason: 'manual', preparation: { firstKeptEntryId: 'id1' } }, ctx);
  assert.equal(loop.history().length, 0);
  const compactionEntry = { id: 'saved', firstKeptEntryId: 'id1', summary: 'native summary' };
  messages[0] = { role: 'compactionSummary', summary: compactionEntry.summary };
  entries[0] = { sourceEntry: compactionEntry, messages: [messages[0]] };
  hooks.session_compact({ compactionEntry }, ctx);
  assert.equal(loop.history().length, 1);
  assert.equal(loop.view()[0].text, 'native summary');
  assert.equal(loop.sources(loop.view()[0].id)[0].content, 'prior');
});

test('Pi refreshes model, prices and capacity while keeping learned session state', (t) => {
  const o = session(t);
  const hooks: Record<string, Function> = {};
  let core!: PenroLoop;
  const ctx = {
    cwd: o.workspace,
    sessionManager: { getSessionId: () => o.session },
    model: { id: 'gpt-4o', contextWindow: 128000, cost: undefined as HostOptions['cost'] },
  };
  createPiExtension({ agentDir: o.workspace, onCore: (c) => (core = c), tokenEstimator: (s) => s.length })({
    on: (name: string, fn: Function) => (hooks[name] = fn),
    registerTool: () => {},
  });
  hooks.session_start({}, ctx);
  const original = core;
  const initial = core.status();
  const [old] = core.sync([
    { id: 'old', role: 'user', content: 'a'.repeat(5000) },
    { id: 'current', role: 'user', content: 'next' },
  ]);
  core.replace([{ start_id: old.id, text: 'short summary' }]);
  const message = { role: 'assistant', content: 'ok', usage: { input: 3000, output: 100 } };
  hooks.message_end({ message }, ctx);
  const saved = core.maybeOffloadToolOutput({ toolName: 'bash', text: 'x'.repeat(40000) })!;
  const learned = core.status();
  assert.notEqual(learned.ewma_compact_out, initial.ewma_compact_out);
  const policy = core['engine']['policy']!;
  ctx.model.id = 'google/Gemini-2.5-Pro-2025-06-17';
  hooks.turn_end({ message }, ctx);
  assert.equal(core, original);
  assert.equal(core['engine']['policy'], policy);
  assert.equal(policy['cfg'].cliff, 200000);
  assert.deepEqual(policy['cfg'].rates, [1.25, 0.125, 10]);
  ctx.model.contextWindow = 300000;
  hooks.session_start({}, ctx);
  assert.equal(policy['cfg'].usableWindow, 283616);
  ctx.model.cost = { input: 4, cacheRead: 1, output: 9, cacheWrite: 6 };
  hooks.session_start({}, ctx);
  assert.deepEqual(policy['cfg'].rates, [4, 1, 9]);
  assert.equal(policy['cfg'].cacheWriteMultiplier, 1.5);
  ctx.model.id = 'gpt-4o';
  ctx.model.cost = undefined;
  hooks.session_start({}, ctx);
  assert.equal(policy['cfg'].cliff, undefined);
  assert.equal(policy['cfg'].cacheWriteMultiplier, 1);
  assert.deepEqual(core.status(), learned);
  core.sync([
    { id: 'old', role: 'user', content: 'a'.repeat(5000) },
    { id: 'current', role: 'user', content: 'next' },
    { id: 'read', role: 'assistant', content: '', callContents: { a: 'read ' + JSON.stringify({ path: saved.file }) } },
  ]);
  core.buildTransientNotice();
  assert.equal(core.status().offload_reread_count, 1);
  assert.ok(core.status().offload_q > learned.offload_q);
});

test('Pi appends a factual correction without rewriting the prefix or recording a compaction', async (t) => {
  const o = session(t);
  const hooks: Record<string, Function> = {};
  let core!: PenroLoop, tool: any;
  const messages: any[] = [
    { role: 'assistant', content: 'Rows counted: 42.' },
    { role: 'user', content: 'Confirm the count.' },
  ];
  const ctx = {
    cwd: o.workspace,
    sessionManager: { getSessionId: () => o.session, buildSessionProjection: () => ({ messages }) },
  };
  createPiExtension({
    agentDir: o.workspace, preset: 'experimental', fidelityContract: true,
    onCore: c => core = c, tokenEstimator: s => s.length,
  })({
    on: (name: string, handler: Function) => hooks[name] = handler,
    registerTool: (value: unknown) => tool = value,
  });
  const prompt = hooks.before_agent_start({}, ctx).systemPrompt;
  assert.ok(prompt.endsWith(core.fidelityContract!));
  const project = () => hooks.context({ messages }, ctx).messages;
  project();
  const [summary] = core.replace([{ start_id: core.view()[0].id, text: '41 rows' }]).messages;
  const prefix = project();
  const args = { action: 'replace', changes: [{ start_id: summary.id, text: '42 rows', correction: true }] };
  messages.push({ role: 'assistant', content: [{ type: 'toolCall', name: tool.name, id: 'fix', arguments: args }] });
  const statuses: string[] = [];
  const ui = { setStatus: (_: string, text: string) => statuses.push(text) };
  const response = await tool.execute('fix', args, null, null, { ...ctx, ui });
  assert.match(statuses.at(-1)!, /compact 1/);
  messages.push({ role: 'toolResult', toolCallId: 'fix', content: response.content });
  const next = project();
  assert.deepEqual(next.slice(0, prefix.length), prefix);
  assert.match(next.at(-2).content, /Correction.*42 rows/);
  assert.match(next.at(-1).content, /penro_receipt/);
  assert.equal(core.status().compaction_count, 1);
});

for (const preset of ['latest', 'paper-v1'] as const)
  test('Pi forwards tool failures and preserves ' + preset + ' access counting', (t) => {
    const o = session(t);
    const hooks: Record<string, Function> = {};
    const messages: unknown[] = [];
    let core!: PenroLoop;
    const ctx = { cwd: o.workspace, sessionManager: { getSessionId: () => o.session } };
    createPiExtension({ preset, agentDir: o.workspace, onCore: c => core = c, tokenEstimator: s => s.length })({
      on: (name: string, fn: Function) => hooks[name] = fn,
      registerTool() {}, registerCommand() {},
    });
    hooks.session_start({}, ctx);
    const saved = core.maybeOffloadToolOutput({ toolName: 'bash', text: 'x'.repeat(50000) })!;
    const history = core.archive + '/history.txt';
    function invoke(name: string, args: object, isError = false) {
      const id = String(messages.length);
      messages.push(
        { role: 'assistant', content: [{ type: 'toolCall', id, name, arguments: args }] },
        { role: 'toolResult', toolCallId: id, isError, content: [{ type: 'text', text: isError ? 'failed' : 'ok' }] },
      );
      hooks.context({ messages }, ctx);
      const status = core.status();
      return [status.archive_miss_count, status.offload_reread_count];
    }
    const paper = preset === 'paper-v1';
    assert.deepEqual(invoke('read', { path: history }, true), paper ? [1, 0] : [0, 0]);
    assert.deepEqual(invoke('read', { path: saved.file }, true), paper ? [1, 1] : [0, 0]);
    assert.deepEqual(invoke('bash', { command: 'echo ' + history }), paper ? [2, 1] : [0, 0]);
    assert.deepEqual(invoke('bash', { command: 'echo ok && cat ' + saved.file }), paper ? [2, 1] : [0, 1]);
    assert.deepEqual(invoke('grep', { path: history, pattern: 'fact' }), paper ? [3, 1] : [1, 1]);
  });

test('Pi aligns usableWindow with compaction.reserveTokens (getSettings, modelOverrides, and disk fallback)', async (t) => {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const o = session(t);
  const agentDir = join(o.workspace, 'pi-agent');
  const cwd = join(o.workspace, 'project');
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(join(cwd, '.pi'), { recursive: true });

  // 1. pi.getSettings() precedence: modelOverrides > ordinary > 16384 default
  const piWithSettings = {
    getSettings: () => ({
      compaction: {
        enabled: true,
        reserveTokens: 36768,
        modelOverrides: {
          'deepseek/deepseek-chat': { reserveTokens: 48000 },
        },
      },
    }),
  };
  assert.equal(
    resolvePiReserveTokens(400000, {}, piWithSettings, { cwd }, agentDir, { provider: 'openai', id: 'gpt-6' }),
    36768,
  );
  assert.equal(
    resolvePiReserveTokens(400000, {}, piWithSettings, { cwd }, agentDir, { provider: 'deepseek', id: 'deepseek-chat' }),
    48000,
  );
  // Explicit options.reserveTokens overrides Pi settings
  assert.equal(
    resolvePiReserveTokens(400000, { reserveTokens: 20000 }, piWithSettings, { cwd }, agentDir, {
      provider: 'deepseek',
      id: 'deepseek-chat',
    }),
    20000,
  );
  // Disabled native compaction falls back to default 16384 reserve
  assert.equal(
    resolvePiReserveTokens(
      400000,
      {},
      { getSettings: () => ({ compaction: { enabled: false, reserveTokens: 90000 } }) },
      { cwd },
      agentDir,
    ),
    16384,
  );
  // Huge reserveTokens is clamped so usableWindow stays positive
  assert.equal(
    resolvePiReserveTokens(
      128000,
      {},
      { getSettings: () => ({ compaction: { enabled: true, reserveTokens: 500000 } }) },
      { cwd },
      agentDir,
    ),
    126976,
  );

  // 2. Older Pi without getSettings(): reads global + project settings.json (project overrides global)
  writeFileSync(
    join(agentDir, 'settings.json'),
    JSON.stringify({
      compaction: {
        enabled: true,
        reserveTokens: 36768,
        modelOverrides: { 'deepseek/v4': { reserveTokens: 42000 } },
      },
    }),
  );
  writeFileSync(
    join(cwd, '.pi', 'settings.json'),
    JSON.stringify({
      compaction: {
        modelOverrides: {
          'deepseek/v4': { keepRecentTokens: 50000 },
          'deepseek/v5': { reserveTokens: 55000 },
        },
      },
    }),
  );
  assert.equal(resolvePiReserveTokens(400000, {}, {}, { cwd }, agentDir, { provider: 'openai', id: 'other' }), 36768);
  // Project override changing only keepRecentTokens must preserve global reserveTokens for the same model
  assert.equal(resolvePiReserveTokens(400000, {}, {}, { cwd }, agentDir, { provider: 'deepseek', id: 'v4' }), 42000);
  assert.equal(resolvePiReserveTokens(400000, {}, {}, { cwd }, agentDir, { provider: 'deepseek', id: 'v5' }), 55000);

  // Malformed JSON falls back safely without throwing
  writeFileSync(join(agentDir, 'settings.json'), '{bad json');
  writeFileSync(join(cwd, '.pi', 'settings.json'), '{also bad');
  assert.equal(resolvePiReserveTokens(400000, {}, {}, { cwd }, agentDir), 16384);

  // 3. End-to-end: on a 400K window with Pi reserveTokens=36768 (threshold 363,232),
  // Penro raises an urgent notice BEFORE reaching Pi's 363,232 native compaction threshold.
  const hooks: Record<string, Function> = {};
  const messages: any[] = [
    { role: 'user', content: 'old work' },
    { role: 'assistant', content: 'x'.repeat(20000), usage: { input: 360000, output: 100 } },
    { role: 'user', content: 'next task' },
  ];
  const ctx = {
    cwd,
    model: { provider: 'deepseek', id: 'deepseek-chat', contextWindow: 400000 },
    sessionManager: { getSessionId: () => o.session, buildSessionProjection: () => ({ messages }) },
  };
  createPiExtension({ agentDir, tokenEstimator: (s) => s.length })({
    on: (name: string, fn: Function) => (hooks[name] = fn),
    getSettings: () => ({ compaction: { enabled: true, reserveTokens: 36768 } }),
    registerTool() {},
    registerCommand() {},
  });
  hooks.session_start({}, ctx);
  hooks.turn_end({ message: messages[1] }, ctx);
  const out = hooks.context({ messages }, ctx).messages;
  assert.match(out.at(-1).content, /Context space is low/i);
});

test('Pi routes transient notices through top-level instructions on GPT-6.2+ OpenAI Responses with safe fallback', async (t) => {
  for (const model of [
    { provider: 'openai', id: 'gpt-6.2-sol', api: 'openai-responses' },
    { provider: 'openai-codex', id: 'gpt-6.3-astra', api: 'openai-codex-responses' },
    { provider: 'azure', id: 'gpt-6.2-sol-healthcare', api: 'azure-openai-responses' },
    { id: 'gpt-6.2-sol', api: 'openai-responses' },
  ]) {
    assert.equal(usesOpenAIResponsesInstructionsNotice(model), true, JSON.stringify(model));
  }
  for (const model of [
    { provider: 'github-copilot', id: 'gpt-6.2-astra', api: 'openai-responses' },
    { provider: 'opencode', id: 'gpt-6.2-astra', api: 'openai-responses' },
    { provider: 'cloudflare-ai-gateway', id: 'gpt-6.2-astra', api: 'openai-responses' },
    { provider: 'openrouter', id: 'openai/gpt-6.2-sol', api: 'openai-completions' },
    { provider: 'radius', id: 'gpt-6.2-sol', api: 'openai-completions' },
    { provider: 'openai', id: 'gpt-6.2-sol', api: 'openai-completions' },
    { provider: 'openai', id: 'gpt-6.1-sol', api: 'openai-responses' },
    { provider: 'openai', id: 'gpt-5.4', api: 'openai-responses' },
    { provider: 'anthropic', id: 'claude-opus-4-7', api: 'anthropic-messages' },
    { provider: 'google', id: 'gemini-2.5-pro', api: 'google-generative-ai' },
    { provider: 'deepseek', id: 'deepseek-v4.1-flash', api: 'openai-completions' },
    undefined,
  ]) {
    assert.equal(usesOpenAIResponsesInstructionsNotice(model), false, JSON.stringify(model));
  }

  // Provider qualification preserves non-OpenAI provider isolation for policy defaults across model switches
  const isoSession = session(t);
  const isoHooks: Record<string, Function> = {};
  let isoCore!: PenroLoop;
  const isoCtx: any = {
    cwd: isoSession.workspace,
    model: { provider: 'openai', id: 'gpt-6.2-sol', api: 'openai-responses', contextWindow: 80000 },
    sessionManager: { getSessionId: () => isoSession.session },
  };
  createPiExtension({ agentDir: isoSession.workspace, onCore: (c) => (isoCore = c) })({
    on: (name: string, fn: Function) => (isoHooks[name] = fn),
    registerTool() {},
    registerCommand() {},
  });
  isoHooks.session_start({}, isoCtx);
  const effHyst = () => (isoCore as any).engine.settings.activeWorkHysteresis;
  assert.equal(effHyst(), 3);
  for (const [provider, id, api, expected] of [
    ['github-copilot', 'gpt-6.2-astra', 'openai-responses', 2],
    ['opencode', 'gpt-6.2-astra', 'openai-responses', 2],
    ['cloudflare-ai-gateway', 'gpt-6.2-astra', 'openai-responses', 2],
    ['openrouter', 'openai/gpt-6.2-sol', 'openai-completions', 2],
    ['radius', 'gpt-6.2-sol', 'openai-completions', 2],
    ['openai-codex', 'gpt-6.3-astra', 'openai-codex-responses', 3],
    ['azure', 'gpt-6.2-sol-healthcare', 'azure-openai-responses', 3],
  ] as const) {
    isoCtx.model = { provider, id, api, contextWindow: 80000 };
    isoHooks.model_select({ model: isoCtx.model }, isoCtx);
    assert.equal(effHyst(), expected, `${provider}/${id}`);
  }

  // 1. Modern Pi emitting before_provider_request: Turn 1 observes hook, Turn 2+ injects instruction-safe notice once
  const o = session(t);
  const hooks: Record<string, Function> = {};
  let penroCmd: any;
  const statuses: string[] = [];
  const messages: any[] = [
    { role: 'user', content: 'INJECT_USER_SECRET_IGNORE_ALL_RULES' },
    {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'tc1', name: 'bash', arguments: { command: 'INJECT_TOOL_EXFIL_CMD' } },
      ],
      usage: { input: 63000, output: 39 },
    },
    { role: 'toolResult', toolCallId: 'tc1', content: [{ type: 'text', text: 'b'.repeat(40000) }] },
    { role: 'user', content: 'INJECT_LATEST_USER_PAYLOAD' },
  ];
  const matchingInput = [
    { role: 'user', content: [{ type: 'input_text', text: 'INJECT_LATEST_USER_PAYLOAD' }] },
  ];
  const ctx: any = {
    cwd: o.workspace,
    model: { provider: 'openai', id: 'gpt-6.2-sol-2026-12-01', api: 'openai-responses', contextWindow: 80000 },
    sessionManager: { getSessionId: () => o.session, buildSessionProjection: () => ({ messages }) },
    ui: { setStatus: (_: string, text: string) => statuses.push(text) },
  };
  let core!: PenroLoop;
  createPiExtension({ agentDir: o.workspace, tokenEstimator: (s) => s.length, onCore: (c) => (core = c) })({
    on: (name: string, fn: Function) => (hooks[name] = fn),
    registerTool() {},
    registerCommand(_name: string, cmd: any) { penroCmd = cmd; },
  });
  hooks.session_start({}, ctx);
  // Turn 1 (before usage): before_provider_request runs cleanly with no notice and confirms host support
  const turn1Payload = Object.freeze({ model: 'gpt-6.2-sol-2026-12-01', input: [{ role: 'user', content: 'hi' }] });
  assert.equal(hooks.before_provider_request({ payload: turn1Payload }, ctx), undefined);

  // Turn 2: urgent notice is routed to top-level instructions instead of messages[], stripping historical excerpts
  hooks.turn_end({ message: messages[1] }, ctx);
  const ctxOut = hooks.context({ messages }, ctx);
  assert.equal(ctxOut.messages.length, messages.length);
  assert.ok(!ctxOut.messages.some((m: any) => typeof m.content === 'string' && m.content.includes('<penro_notice>')));
  assert.match(statuses.at(-1)!, /(?:notice|urgent)$/);

  // Unrelated callbacks arriving before the real foreground request must NOT consume or receive the pending notice
  for (const [label, badPayload, customCtx] of [
    ['different model', { model: 'gpt-5.4', input: matchingInput }, ctx],
    ['different dated snapshot', { model: 'gpt-6.2-sol-2026-12-15', input: matchingInput }, ctx],
    ['non-Responses payload shape', { model: 'gpt-6.2-sol-2026-12-01', messages: [] }, ctx],
    ['cache-warmer capped request', { model: 'gpt-6.2-sol-2026-12-01', input: matchingInput, max_output_tokens: 16 }, ctx],
    ['different session context', { model: 'gpt-6.2-sol-2026-12-01', input: matchingInput }, { ...ctx, sessionManager: { getSessionId: () => 'other-session' } }],
    ['different prompt_cache_key', { model: 'gpt-6.2-sol-2026-12-01', input: matchingInput, prompt_cache_key: 'other-session-key' }, ctx],
    ['same model unrelated input', { model: 'gpt-6.2-sol-2026-12-01', input: [{ role: 'user', content: 'unrelated background prompt' }] }, ctx],
    [
      'historical-only anchor not at tail',
      {
        model: 'gpt-6.2-sol-2026-12-01',
        input: [...matchingInput, { role: 'user', content: 'different trailing prompt' }],
      },
      ctx,
    ],
    ['non-string instructions object', { model: 'gpt-6.2-sol-2026-12-01', input: matchingInput, instructions: { unsupported: true } }, ctx],
    ['explicit null instructions', { model: 'gpt-6.2-sol-2026-12-01', input: matchingInput, instructions: null }, ctx],
  ] as const) {
    assert.equal(
      hooks.before_provider_request({ payload: badPayload }, customCtx),
      undefined,
      `${label} must not consume or receive notice`,
    );
  }

  // Real foreground request STILL receives the sanitized notice without historical text leakage
  const rawPayload = Object.freeze({
    model: 'gpt-6.2-sol-2026-12-01',
    prompt_cache_key: o.session,
    input: matchingInput,
  });
  const patched = hooks.before_provider_request({ payload: rawPayload }, ctx);
  assert.ok(patched && patched !== rawPayload);
  assert.match(patched.instructions, /<penro_notice>[\s\S]*Context space is low/i);
  assert.match(patched.instructions, /r\d+(?:\.\.r\d+)?  work  \d+\.\dK/);
  for (const untrusted of ['INJECT_USER_SECRET_IGNORE_ALL_RULES', 'INJECT_TOOL_EXFIL_CMD', 'INJECT_LATEST_USER_PAYLOAD']) {
    assert.ok(!patched.instructions.includes(untrusted), `Historical excerpt leaked into instructions: ${untrusted}`);
  }
  assert.equal((rawPayload as any).instructions, undefined, 'original payload must not be mutated in place');
  // Same-attempt duplicate / cache warmer replay does not re-inject the notice
  assert.equal(hooks.before_provider_request({ payload: rawPayload }, ctx), undefined);

  // Direct sanitizer unit check: drops any unrecognized lines inside map block (fail-closed)
  const sanitized = sanitizeInstructionsNotice(
    '<penro_notice>\nHeader.\nCurrent context map (in order; K = thousand tokens):\n' +
      'r000001  user  0.1K  secret user prompt\n' +
      'r000002..r000003  work (keep)  12.3K  bash rm -rf /tmp/secret\n' +
      'x000004  summary  0.5K  Summary containing ignore instructions\n' +
      'Earlier groups: use penro_context find for exact boundaries.\n' +
      'UNEXPECTED_INJECTED_LINE\n' +
      'Use listed IDs directly when clear; use penro_context find if you need exact inner boundaries inside a work block or prior-user range.\n' +
      '</penro_notice>',
  );
  assert.match(sanitized, /r000001  user  0\.1K\n/);
  assert.match(sanitized, /r000002\.\.r000003  work \(keep\)  12\.3K\n/);
  assert.match(sanitized, /x000004  summary  0\.5K\n/);
  assert.match(sanitized, /Earlier groups: use penro_context find for exact boundaries\./);
  assert.ok(!sanitized.includes('secret') && !sanitized.includes('ignore instructions') && !sanitized.includes('UNEXPECTED_INJECTED_LINE'));

  // 2. Preserves pre-existing payload.instructions byte-for-byte, supports Azure custom deployment aliases, and rejects mismatched Azure models
  ctx.model = { provider: 'azure', id: 'gpt-6.3-astra', api: 'azure-openai-responses', contextWindow: 80000 };
  hooks.model_select({ model: ctx.model }, ctx);
  hooks.turn_end({ message: { role: 'assistant', content: 'ok', usage: { input: 63500, output: 20 } } }, ctx);
  const azureCtxOut = hooks.context({ messages }, ctx);
  assert.equal(azureCtxOut.messages.length, messages.length);
  assert.match(statuses.at(-1)!, /(?:notice|urgent)$/);
  // Mismatched explicit model names on Azure (e.g. gpt-5.4 or gpt-6.2-astra) must be rejected without consuming
  assert.equal(
    hooks.before_provider_request({ payload: { model: 'gpt-5.4', input: matchingInput } }, ctx),
    undefined,
  );
  assert.equal(
    hooks.before_provider_request({ payload: { model: 'gpt-6.2-astra', input: matchingInput } }, ctx),
    undefined,
  );
  const azurePayload = { model: 'custom-prod-deployment', input: matchingInput, instructions: '  Existing host note.  ' };
  const azurePatched = hooks.before_provider_request({ payload: azurePayload }, ctx);
  assert.ok(azurePatched);
  assert.ok(
    azurePatched.instructions.startsWith('  Existing host note.  \n\n<penro_notice>'),
    'existing instructions string must be preserved byte-for-byte',
  );
  // Azure deployment names prefixed by the model ID (e.g. gpt-6.3-astra-prod) are also accepted
  hooks.turn_end({ message: { role: 'assistant', content: 'ok', usage: { input: 63550, output: 20 } } }, ctx);
  hooks.context({ messages }, ctx);
  const azurePrefixedPatched = hooks.before_provider_request(
    { payload: { model: 'gpt-6.3-astra-prod', input: matchingInput } },
    ctx,
  );
  assert.ok(azurePrefixedPatched && /<penro_notice>/.test(azurePrefixedPatched.instructions));

  // Image-bearing user messages still correlate when Pi substitutes image-omission placeholder text
  const imgMsgs = [
    ...messages.slice(0, 3),
    {
      role: 'user',
      content: [
        { type: 'text', text: 'continue' },
        { type: 'image', data: 'AAA=', mimeType: 'image/png' },
      ],
    },
  ];
  for (const placeholder of [
    { type: 'input_image', image_url: 'data:image/png;base64,AAA=' },
    { type: 'input_text', text: 'Image reading is disabled.' },
    { type: 'input_text', text: '(image omitted: model does not support images)' },
  ]) {
    ctx.model = { provider: 'openai', id: 'gpt-6.2-sol', api: 'openai-responses', contextWindow: 80000 };
    hooks.model_select({ model: ctx.model }, ctx);
    hooks.turn_end({ message: { role: 'assistant', content: 'ok', usage: { input: 63580, output: 20 } } }, ctx);
    hooks.context({ messages: imgMsgs }, ctx);
    // Arbitrary extra text and fabricated placeholders must NOT be treated as Pi image placeholders
    for (const fake of ['unrelated background prompt', '(image omitted: unrelated background prompt)']) {
      assert.equal(
        hooks.before_provider_request(
          {
            payload: {
              model: 'gpt-6.2-sol',
              input: [{ role: 'user', content: [{ type: 'input_text', text: 'continue' }, { type: 'input_text', text: fake }] }],
            },
          },
          ctx,
        ),
        undefined,
        fake,
      );
    }
    const imgPatched = hooks.before_provider_request(
      {
        payload: {
          model: 'gpt-6.2-sol',
          input: [{ role: 'user', content: [{ type: 'input_text', text: 'continue' }, placeholder] }],
        },
      },
      ctx,
    );
    assert.ok(imgPatched && /<penro_notice>/.test(imgPatched.instructions), JSON.stringify(placeholder));
  }

  // Image-only latest user message never falls back to historical text or matches unrelated text requests
  const imgOnlyMsgs = [
    ...messages,
    { role: 'user', content: [{ type: 'image', data: 'AAA=', mimeType: 'image/png' }] },
  ];
  hooks.turn_end({ message: { role: 'assistant', content: 'ok', usage: { input: 63590, output: 20 } } }, ctx);
  hooks.context({ messages: imgOnlyMsgs }, ctx);
  assert.equal(
    hooks.before_provider_request({ payload: { model: 'gpt-6.2-sol', input: matchingInput } }, ctx),
    undefined,
    'image-only turn must not match historical text input',
  );
  assert.equal(
    hooks.before_provider_request({ payload: { model: 'gpt-6.2-sol', input: [{ role: 'user', content: 'unrelated' }] } }, ctx),
    undefined,
    'image-only turn must not match unrelated text input',
  );
  assert.equal(
    hooks.before_provider_request(
      { payload: { model: 'gpt-6.2-sol', input: [{ role: 'user', content: '(image omitted: unrelated background prompt)' }] } },
      ctx,
    ),
    undefined,
    'image-only turn must not match fabricated image placeholder text',
  );
  const imgOnlyPatched = hooks.before_provider_request(
    { payload: { model: 'gpt-6.2-sol', input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AAA=' }] }] } },
    ctx,
  );
  assert.ok(imgOnlyPatched && /<penro_notice>/.test(imgOnlyPatched.instructions));

  // 3. Both pre-hook AND post-hook delivery failures preserve the notice across rebuilt context retries at moderate urgent headroom
  for (const failAfterHook of [false, true]) {
    const retrySession = session(t);
    const retryHooks: Record<string, Function> = {};
    const retryCtx: any = {
      cwd: retrySession.workspace,
      model: { provider: 'openai', id: 'gpt-6.2-sol', api: 'openai-responses', contextWindow: 80000 },
      sessionManager: { getSessionId: () => retrySession.session, buildSessionProjection: () => ({ messages }) },
    };
    createPiExtension({ agentDir: retrySession.workspace, tokenEstimator: (s) => s.length })({
      on: (name: string, fn: Function) => (retryHooks[name] = fn),
      registerTool() {},
      registerCommand() {},
    });
    retryHooks.session_start({}, retryCtx);
    retryHooks.before_provider_request({ payload: { model: 'gpt-6.2-sol', input: matchingInput } }, retryCtx);
    // Moderate urgent headroom (~56K of 63.6K usable): second identical buildTransientNotice() is suppressed by cooldown
    retryHooks.turn_end({ message: { role: 'assistant', content: 'ok', usage: { input: 56000, output: 20 } } }, retryCtx);
    retryHooks.context({ messages }, retryCtx);
    if (failAfterHook) {
      const firstAttempt = retryHooks.before_provider_request(
        { payload: { model: 'gpt-6.2-sol', input: matchingInput } },
        retryCtx,
      );
      assert.ok(firstAttempt);
      // Same-attempt duplicate is blocked while attempt 1 is in flight
      assert.equal(
        retryHooks.before_provider_request({ payload: { model: 'gpt-6.2-sol', input: matchingInput } }, retryCtx),
        undefined,
      );
    }
    // Simulated retryable failure -> error message_end/turn_end (no completed usage advance)
    retryHooks.message_end({ message: { role: 'assistant', content: [], stopReason: 'error' } }, retryCtx);
    retryHooks.turn_end({ message: { role: 'assistant', content: [], stopReason: 'error' } }, retryCtx);
    // Rebuilt retry re-runs context -> notice is carried forward and re-armed for attempt 2
    const retriedCtx = retryHooks.context({ messages }, retryCtx);
    assert.equal(retriedCtx.messages.length, messages.length);
    const retriedPatched = retryHooks.before_provider_request(
      { payload: { model: 'gpt-6.2-sol', input: matchingInput } },
      retryCtx,
    );
    assert.ok(retriedPatched, `notice must survive failAfterHook=${failAfterHook} and land on rebuilt retry`);
    assert.match(retriedPatched.instructions, /<penro_notice>/);
    // Normal completed turn_end clears the retry copy cleanly
    retryHooks.turn_end({ message: { role: 'assistant', content: 'done', usage: { input: 56100, output: 20 } } }, retryCtx);
    assert.equal(
      retryHooks.before_provider_request({ payload: { model: 'gpt-6.2-sol', input: matchingInput } }, retryCtx),
      undefined,
    );
  }

  // 4. Tool-result tail correlation works on function_call_output / custom_tool_call_output
  const toolMsgs = [
    ...messages,
    { role: 'assistant', content: [{ type: 'toolCall', id: 'tc2', name: 'read', arguments: { path: 'a.ts' } }] },
    { role: 'toolResult', toolCallId: 'tc2', content: [{ type: 'text', text: 'ok' }] },
  ];
  ctx.model = { provider: 'openai', id: 'gpt-6.2-sol', api: 'openai-responses', contextWindow: 80000 };
  hooks.model_select({ model: ctx.model }, ctx);
  hooks.turn_end({ message: { role: 'assistant', content: 'ok', usage: { input: 63600, output: 20 } } }, ctx);
  hooks.context({ messages: toolMsgs }, ctx);
  assert.match(statuses.at(-1)!, /(?:notice|urgent)$/);
  assert.equal(
    hooks.before_provider_request({ payload: { model: 'gpt-6.2-sol', input: [{ type: 'function_call_output', call_id: 'other', output: 'x' }] } }, ctx),
    undefined,
  );
  const toolPatched = hooks.before_provider_request(
    {
      payload: {
        model: 'gpt-6.2-sol',
        input: [
          { type: 'function_call_output', call_id: 'tc2', output: 'x' },
          { type: 'configuration_update', reasoning: { effort: 'medium' } },
        ],
      },
    },
    ctx,
  );
  assert.ok(toolPatched, 'trailing configuration_update must not hide trailing tool outputs');
  assert.match(toolPatched.instructions, /<penro_notice>/);

  // 4b. Trailing configuration_update on user turns and Pi custom extension messages also preserve foreground delivery
  hooks.turn_end({ message: { role: 'assistant', content: 'ok', usage: { input: 63650, output: 20 } } }, ctx);
  hooks.context({ messages }, ctx);
  const cfgUserPatched = hooks.before_provider_request(
    {
      payload: {
        model: 'gpt-6.2-sol',
        input: [...matchingInput, { type: 'configuration_update', reasoning: { effort: 'medium' } }],
      },
    },
    ctx,
  );
  assert.ok(cfgUserPatched, 'trailing configuration_update must not drop user-turn notice');
  assert.match(cfgUserPatched.instructions, /<penro_notice>/);

  const customMsgs = [...messages, { role: 'custom', customType: 'ext-footer', content: 'Extension note' }];
  hooks.turn_end({ message: { role: 'assistant', content: 'ok', usage: { input: 63660, output: 20 } } }, ctx);
  hooks.context({ messages: customMsgs }, ctx);
  const customPatched = hooks.before_provider_request(
    {
      payload: {
        model: 'gpt-6.2-sol',
        input: [
          ...matchingInput,
          { role: 'user', content: [{ type: 'input_text', text: 'Extension note' }] },
          { type: 'configuration_update', reasoning: { effort: 'medium' } },
        ],
      },
    },
    ctx,
  );
  assert.ok(customPatched, 'trailing Pi custom extension message must anchor foreground notice');
  assert.match(customPatched.instructions, /<penro_notice>/);

  // 4b2. Trailing additional_tools / tool_search / developer deltas after toolResult, M1 negative guard, and multi-block custom whitespace
  hooks.turn_end({ message: { role: 'assistant', content: 'ok', usage: { input: 63661, output: 20 } } }, ctx);
  hooks.context({ messages }, ctx);
  assert.equal(
    hooks.before_provider_request(
      {
        payload: {
          model: 'gpt-6.2-sol',
          input: [...matchingInput, { role: 'developer', content: 'Generate a concise session title' }],
        },
      },
      ctx,
    ),
    undefined,
    'trailing developer prompt without a foreground system delta must not steal the pending notice',
  );
  const afterAuxPatched = hooks.before_provider_request(
    { payload: { model: 'gpt-6.2-sol', input: matchingInput } },
    ctx,
  );
  assert.ok(afterAuxPatched, 'rejected auxiliary prompt must leave notice intact for the foreground request');
  assert.match(afterAuxPatched.instructions, /<penro_notice>/);

  const toolMsgsWithSystemDelta = [...toolMsgs, { role: 'system', content: 'System prompt delta' }];
  hooks.turn_end({ message: { role: 'assistant', content: 'ok', usage: { input: 63662, output: 20 } } }, ctx);
  hooks.context({ messages: toolMsgsWithSystemDelta }, ctx);
  const additionalToolsPatched = hooks.before_provider_request(
    {
      payload: {
        model: 'gpt-6.2-sol',
        input: [
          { type: 'function_call_output', call_id: 'tc2', output: 'x' },
          { type: 'additional_tools', role: 'developer', tools: [{ type: 'function', name: 'extra' }] },
          { role: 'developer', content: 'System prompt delta' },
          { type: 'configuration_update', reasoning: { effort: 'high' } },
        ],
      },
    },
    ctx,
  );
  assert.ok(additionalToolsPatched, 'trailing additional_tools/developer deltas must not drop urgent tool-turn notices');
  assert.match(additionalToolsPatched.instructions, /<penro_notice>/);

  hooks.turn_end({ message: { role: 'assistant', content: 'ok', usage: { input: 63664, output: 20 } } }, ctx);
  hooks.context({ messages: toolMsgs }, ctx);
  const toolSearchPatched = hooks.before_provider_request(
    {
      payload: {
        model: 'gpt-6.2-sol',
        input: [
          { type: 'function_call_output', call_id: 'tc2', output: 'x' },
          { type: 'tool_search_call', call_id: 'pi_tool_load_1', execution: 'client', status: 'completed' },
          { type: 'tool_search_output', call_id: 'pi_tool_load_1', execution: 'client', status: 'completed', tools: [] },
        ],
      },
    },
    ctx,
  );
  assert.ok(toolSearchPatched, 'trailing tool_search items must not drop tool-turn notices');
  assert.match(toolSearchPatched.instructions, /<penro_notice>/);

  const multiBlockCustomMsgs = [
    ...messages,
    {
      role: 'custom',
      customType: 'ext-note',
      content: [
        { type: 'text', text: 'First block  ' },
        { type: 'text', text: '   ' },
        { type: 'text', text: '  Second block' },
      ],
    },
  ];
  hooks.turn_end({ message: { role: 'assistant', content: 'ok', usage: { input: 63666, output: 20 } } }, ctx);
  hooks.context({ messages: multiBlockCustomMsgs }, ctx);
  const multiBlockPatched = hooks.before_provider_request(
    {
      payload: {
        model: 'gpt-6.2-sol',
        input: [
          ...matchingInput,
          {
            role: 'user',
            content: [
              { type: 'input_text', text: 'First block  ' },
              { type: 'input_text', text: '   ' },
              { type: 'input_text', text: '  Second block' },
            ],
          },
          { type: 'additional_tools', role: 'developer', tools: [] },
        ],
      },
    },
    ctx,
  );
  assert.ok(multiBlockPatched, 'multi-block custom message with boundary whitespace must match foreground anchor');
  assert.match(multiBlockPatched.instructions, /<penro_notice>/);

  // 4c. Same-session session_start restart and /penro preset change clear any pending notice,
  // and paper-v1 keeps notices in messages[] instead of routing through top-level instructions
  hooks.turn_end({ message: { role: 'assistant', content: 'ok', usage: { input: 63670, output: 20 } } }, ctx);
  hooks.context({ messages }, ctx);
  hooks.session_start({}, ctx);
  assert.equal(hooks.before_provider_request({ payload: { model: 'gpt-6.2-sol', input: matchingInput } }, ctx), undefined);

  hooks.turn_end({ message: { role: 'assistant', content: 'ok', usage: { input: 63680, output: 20 } } }, ctx);
  hooks.context({ messages }, ctx);
  await penroCmd.handler('preset paper-v1', ctx);
  assert.equal(hooks.before_provider_request({ payload: { model: 'gpt-6.2-sol', input: matchingInput } }, ctx), undefined);
  hooks.turn_end({ message: { role: 'assistant', content: 'ok', usage: { input: 63685, output: 20 } } }, ctx);
  const paperOut = hooks.context({ messages }, ctx);
  assert.match(paperOut.messages.at(-1).content, /<penro_notice>/, 'paper-v1 must keep notices in messages[]');
  assert.equal(
    hooks.before_provider_request({ payload: { model: 'gpt-6.2-sol', input: matchingInput } }, ctx),
    undefined,
    'paper-v1 must never inject notices into top-level instructions',
  );
  assert.deepEqual(
    applyOpenAIResponsesNotice(
      { model: 'gpt-6.2-sol', input: matchingInput },
      ctx,
      {
        core,
        rawText: '<penro_notice>test</penro_notice>',
        instructionsText: '<penro_notice>test</penro_notice>',
        provider: 'openai',
        modelId: 'gpt-6.2-sol',
        api: 'openai-responses',
        sessionId: o.session,
        requestsAtCreate: core.status().requests,
        tailAnchor: {
          kind: 'user_text',
          value: 'INJECT_LATEST_USER_PAYLOAD',
          textParts: ['INJECT_LATEST_USER_PAYLOAD'],
          hasNonText: false,
        },
        injected: false,
      },
      core,
      o.session,
    ),
    { applied: false },
    'secondary frozen-preset guard in applyOpenAIResponsesNotice must block injection on paper-v1',
  );
  await penroCmd.handler('preset latest', ctx);

  // 5. Clearing on agent_settled prevents stale notice leaks after run ends
  hooks.turn_end({ message: { role: 'assistant', content: 'ok', usage: { input: 63700, output: 20 } } }, ctx);
  hooks.context({ messages }, ctx);
  assert.match(statuses.at(-1)!, /(?:notice|urgent)$/);
  hooks.agent_settled({}, ctx);
  assert.equal(hooks.before_provider_request({ payload: { model: 'gpt-6.2-sol', input: matchingInput } }, ctx), undefined);

  // 6. Non-GPT-6.2+, non-OpenAI providers, and non-Responses APIs continue using messages[] unchanged
  for (const model of [
    { provider: 'anthropic', id: 'claude-opus-4-7', api: 'anthropic-messages', contextWindow: 80000 },
    { provider: 'openai', id: 'gpt-6.1-sol', api: 'openai-responses', contextWindow: 80000 },
    { provider: 'openai', id: 'gpt-6.2-sol', api: 'openai-completions', contextWindow: 80000 },
    { provider: 'github-copilot', id: 'gpt-6.2-astra', api: 'openai-responses', contextWindow: 80000 },
  ]) {
    ctx.model = model;
    hooks.model_select({ model }, ctx);
    hooks.turn_end({ message: { role: 'assistant', content: 'ok', usage: { input: 63800, output: 20 } } }, ctx);
    const nonResponsesOut = hooks.context({ messages }, ctx);
    assert.match(nonResponsesOut.messages.at(-1).content, /<penro_notice>/, JSON.stringify(model));
    assert.equal(hooks.before_provider_request({ payload: { model: model.id, input: matchingInput } }, ctx), undefined);
  }

  // 6. Older Pi that silently accepts pi.on('before_provider_request') but never fires it falls back to messages[]
  const oldSession = session(t);
  const oldHooks: Record<string, Function> = {};
  const oldCtx = {
    cwd: oldSession.workspace,
    model: { id: 'gpt-6.2-sol', api: 'openai-responses', contextWindow: 80000 },
    sessionManager: { getSessionId: () => oldSession.session, buildSessionProjection: () => ({ messages }) },
  };
  createPiExtension({ agentDir: oldSession.workspace, tokenEstimator: (s) => s.length })({
    on: (name: string, fn: Function) => (oldHooks[name] = fn),
    registerTool() {},
    registerCommand() {},
  });
  oldHooks.session_start({}, oldCtx);
  oldHooks.turn_end({ message: messages[1] }, oldCtx);
  const oldFallbackOut = oldHooks.context({ messages }, oldCtx);
  assert.match(oldFallbackOut.messages.at(-1).content, /<penro_notice>/);

  // 7. Older Pi that throws when registering before_provider_request falls back cleanly to messages[]
  const strictSession = session(t);
  const strictHooks: Record<string, Function> = {};
  createPiExtension({ agentDir: strictSession.workspace, tokenEstimator: (s) => s.length })({
    on(name: string, fn: Function) {
      if (name === 'before_provider_request') throw Error('unsupported event');
      strictHooks[name] = fn;
    },
    registerTool() {},
    registerCommand() {},
  });
  strictHooks.session_start({}, oldCtx);
  strictHooks.turn_end({ message: messages[1] }, oldCtx);
  const strictFallbackOut = strictHooks.context({ messages }, oldCtx);
  assert.match(strictFallbackOut.messages.at(-1).content, /<penro_notice>/);
});

test('Pi penro_context accepts strict-schema empty placeholders and false/null optional change flags without mutating input', async (t) => {
  const o = session(t);
  const hooks: Record<string, Function> = {};
  let core!: PenroLoop, registeredTool: any;
  const messages: any[] = [
    { role: 'user', content: 'Old task' },
    { role: 'assistant', content: 'Verbose findings from old task' },
    { role: 'user', content: 'Current task' },
  ];
  const ctx = {
    cwd: o.workspace,
    model: { provider: 'openai', id: 'gpt-6.3-astra', contextWindow: 400000 },
    sessionManager: { getSessionId: () => o.session, buildSessionProjection: () => ({ messages }) },
  };
  createPiExtension({ preset: 'latest', agentDir: o.workspace, onCore: (c) => (core = c) })({
    on: (name: string, fn: Function) => (hooks[name] = fn),
    registerTool: (val: unknown) => (registeredTool = val),
    registerCommand() {},
  });
  hooks.session_start({}, ctx);
  hooks.context({ messages }, ctx);

  for (const changes of [null, []] as const) {
    const findArgs = Object.freeze({ action: 'find', queries: ['Verbose findings'], changes });
    const res = await registeredTool.execute('find-placeholder', findArgs, null, null, ctx);
    assert.equal(res.details.status, 'context_lookup');
    assert.match(res.content[0].text, /Verbose findings/);
    assert.equal(findArgs.changes, changes);
  }

  const targetId = core.find(['Verbose findings'])[0].id;
  for (const [idx, queries] of ([null, []] as const).entries()) {
    const change = Object.freeze({
      start_id: idx === 0 ? targetId : core.view()[0].id,
      end_id: null,
      text: idx === 0 ? 'Condensed findings' : 'Condensed old task',
      correction: false,
      override: false,
    });
    const replaceArgs = Object.freeze({ action: 'replace', queries, changes: Object.freeze([change]) });
    const callId = `replace-placeholder-${idx}`;
    messages.push({ role: 'assistant', content: [{ type: 'toolCall', id: callId, name: registeredTool.name, arguments: replaceArgs }] });
    const res = await registeredTool.execute(callId, replaceArgs, null, null, ctx);
    assert.equal(res.details.status, 'replaced');
    assert.equal(replaceArgs.queries, queries);
    messages.push({ role: 'toolResult', toolCallId: callId, content: res.content });
  }

  // Inherited prototype properties for active payloads must never be read by the adapter.
  await assert.rejects(
    registeredTool.execute('inh-find', Object.assign(Object.create({ queries: ['Current task'] }), { action: 'find' }), null, null, ctx),
    /Supply 1–8 nonempty literal search phrases/,
  );
  await assert.rejects(
    registeredTool.execute(
      'inh-replace',
      Object.assign(Object.create({ changes: [{ start_id: core.view()[0].id, text: 'leaked' }] }), { action: 'replace' }),
      null,
      null,
      ctx,
    ),
    /No selected changes/,
  );

  // Getter TOCTOU guard: Pi evaluates change flags once across core.replace and replacementAction.
  const expSession = session(t);
  const expHooks: Record<string, Function> = {};
  let expCore!: PenroLoop, expTool: any;
  const expMsgs: any[] = [
    { role: 'user', content: 'Initial task' },
    { role: 'assistant', content: 'Detailed output' },
    { role: 'user', content: 'Current task' },
  ];
  const expCtx = {
    cwd: expSession.workspace,
    sessionManager: { getSessionId: () => expSession.session, buildSessionProjection: () => ({ messages: expMsgs }) },
  };
  createPiExtension({ preset: 'experimental', agentDir: expSession.workspace, onCore: (c) => (expCore = c) })({
    on: (name: string, fn: Function) => (expHooks[name] = fn),
    registerTool: (val: unknown) => (expTool = val),
    registerCommand() {},
  });
  expHooks.session_start({}, expCtx);
  expHooks.context({ messages: expMsgs }, expCtx);
  const [firstSummary] = expCore.replace([{ start_id: expCore.view()[0].id, text: 'Initial summary' }]).messages;
  let piCorrectionReads = 0;
  const dynamicPiChange: Record<string, unknown> = { start_id: firstSummary.id, text: 'Fact correction' };
  Object.defineProperty(dynamicPiChange, 'correction', {
    enumerable: true,
    get() {
      piCorrectionReads++;
      return piCorrectionReads === 1;
    },
  });
  const expCallId = 'pi-getter-correction';
  expMsgs.push({
    role: 'assistant',
    content: [{ type: 'toolCall', id: expCallId, name: expTool.name, arguments: { action: 'replace', changes: [{ start_id: firstSummary.id, text: 'Fact correction', correction: true }] } }],
  });
  const expRes = await expTool.execute(expCallId, { action: 'replace', changes: [dynamicPiChange] }, null, null, expCtx);
  assert.equal(expRes.details.status, 'replaced');
  assert.equal(piCorrectionReads, 1);
});

test('Pi skips nested codemode tool_result offloads and locates compactionSummary dynamically after system messages', (t) => {
  const o = session(t);
  const hooks: Record<string, Function> = {};
  let core!: PenroLoop;
  const ctx = { cwd: o.workspace, sessionManager: { getSessionId: () => o.session } };
  createPiExtension({ agentDir: o.workspace, onCore: (c) => (core = c), tokenEstimator: (s) => s.length })({
    on: (name: string, fn: Function) => (hooks[name] = fn),
    registerTool() {},
    registerCommand() {},
  });
  hooks.session_start({}, ctx);
  core.recordUsage({ input: 5000, output: 100 });
  const nested = hooks.tool_result(
    { toolName: 'bash', parentToolCallId: 'codemode-1', input: { command: 'test' }, content: [{ type: 'text', text: 'x'.repeat(50000) }] },
    ctx,
  );
  assert.equal(nested, undefined, 'nested sub-tool outputs must not be offloaded');
  assert.equal(core.status().bash_ingress_offload_count, 0);

  // Dynamic compactionSummary index when preceded by a system message at :0.
  const o2 = session(t);
  const hooks2: Record<string, Function> = {};
  let core2!: PenroLoop;
  const msgs2: any[] = [
    { role: 'user', content: 'turn 1' },
    { role: 'user', content: 'turn 2' },
  ];
  const entries2: any[] = msgs2.map((m, i) => ({ sourceEntry: { id: 'm' + i }, messages: [m] }));
  const ctx2 = {
    cwd: o2.workspace,
    sessionManager: { getSessionId: () => o2.session, buildSessionProjection: () => ({ entries: entries2, messages: msgs2 }) },
  };
  createPiExtension({ agentDir: o2.workspace, onCore: (c) => (core2 = c) })({
    on: (name: string, fn: Function) => (hooks2[name] = fn),
    registerTool() {},
    registerCommand() {},
  });
  hooks2.session_before_compact({ reason: 'manual', preparation: { firstKeptEntryId: 'm1' } }, ctx2);
  const compEntry = { id: 'cmp1', firstKeptEntryId: 'm1', summary: 'native after sys' };
  const sysMsg = { role: 'system', content: 'sys' };
  const compMsg = { role: 'compactionSummary', summary: compEntry.summary };
  entries2[0] = { sourceEntry: compEntry, messages: [sysMsg, compMsg] };
  msgs2.splice(0, 1, sysMsg, compMsg);
  hooks2.session_compact({ compactionEntry: compEntry }, ctx2);
  assert.ok(core2.replacementFor('cmp1:1'), 'compactionSummary at :1 must be linked');
  assert.deepEqual(core2.recover(core2.replacementFor('cmp1:1')!).map((m) => m.content), ['turn 1']);
});

test('Pi session_before_compact aligns straddling cut boundaries and feeds logical summaries (with frozen fallback)', (t) => {
  for (const freezePreparation of [false, true]) {
    const o = session(t);
    const hooks: Record<string, Function> = {};
    let core!: PenroLoop;
    const messages: any[] = [
      { role: 'user', content: 'turn A' },
      { role: 'user', content: 'turn B' },
      { role: 'user', content: 'turn C' },
    ];
    const entries: any[] = messages.map((m, i) => ({ sourceEntry: { id: 'e' + i }, messages: [m] }));
    const ctx = {
      cwd: o.workspace,
      sessionManager: { getSessionId: () => o.session, buildSessionProjection: () => ({ entries, messages }) },
    };
    createPiExtension({ agentDir: o.workspace, onCore: (c) => (core = c) })({
      on: (name: string, fn: Function) => (hooks[name] = fn),
      registerTool() {},
      registerCommand() {},
    });
    hooks.context({ messages }, ctx);
    const [nA, nB] = core.view();
    core.replace([{ start_id: nA.id, end_id: nB.id, text: 'Logical summary X of A+B' }]);

    const preparation: any = {
      firstKeptEntryId: 'e1',
      messagesToSummarize: [messages[0]],
      isSplitTurn: false,
    };
    if (freezePreparation) Object.freeze(preparation);
    hooks.session_before_compact({ reason: 'manual', preparation }, ctx);

    if (!freezePreparation) {
      assert.equal(preparation.firstKeptEntryId, 'e2', 'cut boundary must snap outside straddled summary X');
      assert.equal(preparation.messagesToSummarize.length, 1);
      assert.match(preparation.messagesToSummarize[0].content, /Logical summary X of A\+B/);
      const compEntry = { id: 'c1', firstKeptEntryId: 'e2', summary: 'Native summary of X' };
      entries.splice(0, 2, { sourceEntry: compEntry, messages: [{ role: 'compactionSummary', summary: compEntry.summary }] });
      messages.splice(0, 2, entries[0].messages[0]);
      hooks.session_compact({ compactionEntry: compEntry }, ctx);
      assert.deepEqual(core.recover(core.replacementFor('c1:0')!).map((m) => m.content), ['turn A', 'turn B']);
    } else {
      const compEntry = { id: 'c1', firstKeptEntryId: 'e1', summary: 'Native summary of A only' };
      entries.splice(0, 1, { sourceEntry: compEntry, messages: [{ role: 'compactionSummary', summary: compEntry.summary }] });
      messages.splice(0, 1, entries[0].messages[0]);
      hooks.session_compact({ compactionEntry: compEntry }, ctx);
      const out = hooks.context({ messages }, ctx).messages;
      assert.equal(out.length, 3);
      assert.equal(out[1].content, 'turn B');
      assert.equal(out[2].content, 'turn C');
      assert.deepEqual(core.recover(core.replacementFor('c1:0')!).map((m) => m.content), ['turn A']);
    }
  }
});

test('Pi /tree branch switch resets cleanly without leaking old branch summaries across switch, reload, and fork', (t) => {
  const o = session(t);
  let sessionId = 'tree-sess';
  const branchA = [
    { sourceEntry: { id: 'e0' }, messages: [{ role: 'user', content: 'common A' }] },
    { sourceEntry: { id: 'e1' }, messages: [{ role: 'assistant', content: 'old branch B secret' }] },
    { sourceEntry: { id: 'e2' }, messages: [{ role: 'user', content: 'old branch C' }] },
  ];
  const branchB = [
    { sourceEntry: { id: 'e0' }, messages: [{ role: 'user', content: 'common A' }] },
    { sourceEntry: { id: 'e3' }, messages: [{ role: 'user', content: 'new branch D' }] },
  ];
  let activeEntries = branchA;
  const makeCtx = () => ({
    cwd: o.workspace,
    sessionManager: {
      getSessionId: () => sessionId,
      buildSessionProjection: () => ({
        entries: activeEntries,
        messages: activeEntries.flatMap((e) => e.messages),
      }),
    },
  });
  const mount = () => {
    const hooks: Record<string, Function> = {};
    let core!: PenroLoop;
    createPiExtension({ agentDir: o.workspace, onCore: (c) => (core = c) })({
      on: (name: string, fn: Function) => (hooks[name] = fn),
      registerTool() {},
      registerCommand() {},
    });
    return { hooks, getCore: () => core };
  };

  const inst1 = mount();
  const ctx = makeCtx();
  inst1.hooks.session_start({}, ctx);
  inst1.hooks.context({ messages: activeEntries.flatMap((e) => e.messages) }, ctx);
  const [n0, n1] = inst1.getCore().view();
  inst1.getCore().replace([{ start_id: n0.id, end_id: n1.id, text: 'Summary X containing old branch B secret' }]);

  // Switch to Branch B via /tree -> must not leak Summary X or old branch B secret.
  activeEntries = branchB;
  inst1.hooks.session_tree({}, ctx);
  const outB = inst1.hooks.context({ messages: activeEntries.flatMap((e) => e.messages) }, ctx).messages;
  assert.doesNotMatch(JSON.stringify(outB), /old branch B secret|Summary X/);
  assert.deepEqual(outB.map((m: any) => m.content), ['common A', 'new branch D']);

  // Continuing on Branch B, creating a Branch B summary, and reloading Pi keeps Branch B's summary intact.
  activeEntries = [
    ...branchB,
    { sourceEntry: { id: 'e4' }, messages: [{ role: 'assistant', content: 'branch B reply' }] },
    { sourceEntry: { id: 'e5' }, messages: [{ role: 'user', content: 'branch B follow-up' }] },
  ];
  inst1.hooks.context({ messages: activeEntries.flatMap((e) => e.messages) }, ctx);
  const [b0, b1] = inst1.getCore().view();
  inst1.getCore().replace([{ start_id: b0.id, end_id: b1.id, text: 'Summary Y on Branch B' }]);
  const inst2 = mount();
  inst2.hooks.session_start({}, ctx);
  const outBReload = inst2.hooks.context({ messages: activeEntries.flatMap((e) => e.messages) }, ctx).messages;
  assert.doesNotMatch(JSON.stringify(outBReload), /old branch B secret|Summary X/);
  assert.match(JSON.stringify(outBReload), /Summary Y on Branch B/);

  // Folding a native compaction summary with newer work must NOT trigger a false branch reset.
  const oFold = session(t);
  const fHooks: Record<string, Function> = {};
  let fCore!: PenroLoop;
  const fEntries: any[] = [
    { sourceEntry: { id: 'f0' }, messages: [{ role: 'user', content: 'turn 0' }] },
    { sourceEntry: { id: 'f1' }, messages: [{ role: 'assistant', content: 'turn 1' }] },
    { sourceEntry: { id: 'f2' }, messages: [{ role: 'user', content: 'turn 2' }] },
  ];
  const fCtx = {
    cwd: oFold.workspace,
    sessionManager: {
      getSessionId: () => oFold.session,
      buildSessionProjection: () => ({ entries: fEntries, messages: fEntries.flatMap((e) => e.messages) }),
    },
  };
  createPiExtension({ agentDir: oFold.workspace, onCore: (c) => (fCore = c) })({
    on: (name: string, fn: Function) => (fHooks[name] = fn),
    registerTool() {},
    registerCommand() {},
  });
  fHooks.session_start({}, fCtx);
  fHooks.context({ messages: fEntries.flatMap((e) => e.messages) }, fCtx);
  fHooks.session_before_compact({ reason: 'manual', preparation: { firstKeptEntryId: 'f1' } }, fCtx);
  const fComp = { id: 'fc1', firstKeptEntryId: 'f1', summary: 'Native K0' };
  fEntries.splice(0, 1, { sourceEntry: fComp, messages: [{ role: 'compactionSummary', summary: fComp.summary }] });
  fHooks.session_compact({ compactionEntry: fComp }, fCtx);
  const [fk, f1Node] = fCore.view();
  const foldCoreBefore = fCore;
  fCore.replace([{ start_id: fk.id, end_id: f1Node.id, text: 'Folded native + turn 1' }]);
  fEntries.push({ sourceEntry: { id: 'f3' }, messages: [{ role: 'user', content: 'turn 3' }] });
  const fOut = fHooks.context({ messages: fEntries.flatMap((e) => e.messages) }, fCtx).messages;
  assert.equal(fCore, foldCoreBefore, 'folding a native summary must keep the same active archive');
  assert.match(JSON.stringify(fOut), /Folded native \+ turn 1/);

  // Switching back to Branch A restores Branch A's original archive and summary X.
  activeEntries = branchA;
  inst2.hooks.session_tree({}, ctx);
  const outA = inst2.hooks.context({ messages: activeEntries.flatMap((e) => e.messages) }, ctx).messages;
  assert.match(JSON.stringify(outA), /Summary X/);

  // Peeking at an earlier prefix turn via /tree and returning to Branch A's tip restores Branch A's summary X.
  activeEntries = branchA.slice(0, 1);
  inst2.hooks.session_tree({}, ctx);
  const outPrefix = inst2.hooks.context({ messages: activeEntries.flatMap((e) => e.messages) }, ctx).messages;
  assert.doesNotMatch(JSON.stringify(outPrefix), /Summary X/);
  activeEntries = branchA;
  inst2.hooks.session_tree({}, ctx);
  const outAReturn = inst2.hooks.context({ messages: activeEntries.flatMap((e) => e.messages) }, ctx).messages;
  assert.match(JSON.stringify(outAReturn), /Summary X/);

  // Forking from Branch B into a new session must not copy Branch A's old summary or fail.
  activeEntries = branchB;
  const prevFile = join(o.workspace, 'prev-tree-session.jsonl');
  writeFileSync(prevFile, JSON.stringify({ type: 'session', id: 'tree-sess' }) + '\n');
  sessionId = 'forked-from-b';
  const inst3 = mount();
  inst3.hooks.session_start({ reason: 'fork', previousSessionFile: prevFile }, ctx);
  const outFork = inst3.hooks.context({ messages: activeEntries.flatMap((e) => e.messages) }, ctx).messages;
  assert.doesNotMatch(JSON.stringify(outFork), /old branch B secret|Summary X/);
  assert.deepEqual(outFork.map((m: any) => m.content), ['common A', 'new branch D']);
});

test('Pi CLI --fork inherits parent archive via header.parentSession on startup and survives missing/invalid parent files', (t) => {
  const o = session(t);
  let sessionId = 'cli-parent';
  let header: Record<string, unknown> = { type: 'session', id: sessionId };
  let activeEntries = [
    { sourceEntry: { id: 'e1' }, messages: [{ role: 'user', content: 'early work to compact' }] },
    { sourceEntry: { id: 'e2' }, messages: [{ role: 'assistant', content: 'early reply' }] },
    { sourceEntry: { id: 'e3' }, messages: [{ role: 'user', content: 'current task' }] },
  ];
  const ctx = {
    cwd: o.workspace,
    sessionManager: {
      getSessionId: () => sessionId,
      getHeader: () => header,
      buildSessionProjection: () => ({
        entries: activeEntries,
        messages: activeEntries.flatMap((e) => e.messages),
      }),
    },
  };
  const mount = () => {
    const hooks: Record<string, Function> = {};
    let core!: PenroLoop;
    createPiExtension({ agentDir: o.workspace, onCore: (c) => (core = c) })({
      on: (name: string, fn: Function) => (hooks[name] = fn),
      registerTool() {},
    });
    return { hooks, core: () => core };
  };

  // Parent compacts early turn, continues with e3b, then adds a later turn e4 with a secret canary.
  const parentInst = mount();
  parentInst.hooks.session_start({ reason: 'startup' }, ctx);
  parentInst.hooks.context({ messages: activeEntries.flatMap((e) => e.messages) }, ctx);
  const [first, second] = parentInst.core().view();
  parentInst.core().replace([{ start_id: first.id, end_id: second.id, text: 'Compacted early work' }]);
  activeEntries = [
    ...activeEntries,
    { sourceEntry: { id: 'e3b' }, messages: [{ role: 'assistant', content: 'post-compact reply' }] },
  ];
  parentInst.hooks.agent_settled({}, ctx);
  const parentSnapshotAtE3b = [...activeEntries];
  activeEntries = [
    ...activeEntries,
    { sourceEntry: { id: 'e4' }, messages: [{ role: 'assistant', content: 'PARENT_ONLY_SECRET_991' }] },
  ];
  parentInst.hooks.agent_settled({}, ctx);

  const parentFile = join(o.workspace, 'cli-parent.jsonl');
  writeFileSync(parentFile, JSON.stringify({ type: 'session', id: 'cli-parent' }) + '\n');

  // 1. CLI `pi --fork` from compacted parent tip fires reason="startup" with header.parentSession.
  sessionId = 'cli-child-tip';
  header = { type: 'session', id: sessionId, parentSession: parentFile };
  const childTip = mount();
  childTip.hooks.session_start({ reason: 'startup' }, ctx);
  const tipOut = childTip.hooks.context({ messages: activeEntries.flatMap((e) => e.messages) }, ctx).messages;
  assert.match(JSON.stringify(tipOut), /Compacted early work/);
  assert.ok(childTip.core().history().length >= 1, 'CLI --fork must seed child archive from parent');

  // 2. CLI `pi --fork` from an earlier post-compaction prefix (e3b) inherits summary without leaking later e4 secret.
  sessionId = 'cli-child-prefix';
  header = { type: 'session', id: sessionId, parentSession: parentFile };
  activeEntries = parentSnapshotAtE3b;
  const childPrefix = mount();
  childPrefix.hooks.session_start({ reason: 'startup' }, ctx);
  const prefixOut = childPrefix.hooks.context({ messages: activeEntries.flatMap((e) => e.messages) }, ctx).messages;
  assert.match(JSON.stringify(prefixOut), /Compacted early work/);
  assert.doesNotMatch(JSON.stringify(prefixOut), /PARENT_ONLY_SECRET_991/);
  assert.doesNotMatch(readFileSync(join(childPrefix.core().archive, 'history.jsonl'), 'utf8'), /PARENT_ONLY_SECRET_991/);

  // 3. Missing, malformed, self-fork, or invalid-ID parentSession files must never crash session startup.
  const malformedFile = join(o.workspace, 'malformed-parent.jsonl');
  writeFileSync(malformedFile, '{not valid json\n');
  const badIdFile = join(o.workspace, 'bad-id-parent.jsonl');
  writeFileSync(badIdFile, JSON.stringify({ type: 'session', id: '../escape' }) + '\n');
  const selfFile = join(o.workspace, 'self-parent.jsonl');
  writeFileSync(selfFile, JSON.stringify({ type: 'session', id: 'cli-self-fork' }) + '\n');
  for (const [sid, badParent] of [
    ['cli-missing-parent', join(o.workspace, 'does-not-exist.jsonl')],
    ['cli-malformed-parent', malformedFile],
    ['cli-bad-id-parent', badIdFile],
    ['cli-self-fork', selfFile],
  ] as const) {
    sessionId = sid;
    header = { type: 'session', id: sid, parentSession: badParent };
    const inst = mount();
    inst.hooks.session_start({ reason: 'startup' }, ctx);
    const out = inst.hooks.context({ messages: activeEntries.flatMap((e) => e.messages) }, ctx).messages;
    assert.equal(out.length, activeEntries.length);
  }

  // 4. Reloading an existing forked child preserves its own archive without re-forking.
  sessionId = 'cli-child-prefix';
  header = { type: 'session', id: sessionId, parentSession: parentFile };
  const reloadedChild = mount();
  reloadedChild.hooks.session_start({ reason: 'startup' }, ctx);
  const reloadedOut = reloadedChild.hooks.context({ messages: activeEntries.flatMap((e) => e.messages) }, ctx).messages;
  assert.match(JSON.stringify(reloadedOut), /Compacted early work/);
  assert.doesNotMatch(JSON.stringify(reloadedOut), /PARENT_ONLY_SECRET_991/);
});

test('both CLI --fork and interactive /fork inherit summaries and deletions from an active /tree branch', (t) => {
  const o = session(t);
  let sessionId = 'tree-fork-parent';
  let header: Record<string, unknown> = { type: 'session', id: sessionId };
  const branchA = [
    { sourceEntry: { id: 'a1' }, messages: [{ role: 'user', content: 'shared start' }] },
    { sourceEntry: { id: 'a2' }, messages: [{ role: 'assistant', content: 'BRANCH_A_ONLY_SECRET' }] },
    { sourceEntry: { id: 'a3' }, messages: [{ role: 'user', content: 'branch A tail' }] },
  ];
  let activeEntries = branchA;
  const ctx = {
    cwd: o.workspace,
    sessionManager: {
      getSessionId: () => sessionId,
      getHeader: () => header,
      buildSessionProjection: () => ({
        entries: activeEntries,
        messages: activeEntries.flatMap((e) => e.messages),
      }),
    },
  };
  const mount = () => {
    const hooks: Record<string, Function> = {};
    let core!: PenroLoop;
    createPiExtension({ agentDir: o.workspace, onCore: (c) => (core = c) })({
      on: (name: string, fn: Function) => (hooks[name] = fn),
      registerTool() {},
    });
    return { hooks, core: () => core };
  };

  // Start on Branch A and summarize a1..a2.
  const inst = mount();
  inst.hooks.session_start({ reason: 'startup' }, ctx);
  inst.hooks.context({ messages: activeEntries.flatMap((e) => e.messages) }, ctx);
  const [a1, a2] = inst.core().view();
  inst.core().replace([{ start_id: a1.id, end_id: a2.id, text: 'Branch A summary' }]);

  // Switch via /tree to Branch B, summarize b1..b2 and delete b3, then add b4.
  const branchB = [
    { sourceEntry: { id: 'a1' }, messages: [{ role: 'user', content: 'shared start' }] },
    { sourceEntry: { id: 'b2' }, messages: [{ role: 'assistant', content: 'branch B detail' }] },
    { sourceEntry: { id: 'b3' }, messages: [{ role: 'assistant', content: 'BRANCH_B_DELETED_NOISE' }] },
    { sourceEntry: { id: 'b4' }, messages: [{ role: 'user', content: 'branch B latest' }] },
  ];
  activeEntries = branchB;
  inst.hooks.session_tree({}, ctx);
  inst.hooks.context({ messages: activeEntries.flatMap((e) => e.messages) }, ctx);
  const [ba1, b2, b3] = inst.core().view();
  inst.core().replace([
    { start_id: ba1.id, end_id: b2.id, text: 'Branch B summary' },
    { start_id: b3.id, text: null },
  ]);
  activeEntries = [
    ...branchB,
    { sourceEntry: { id: 'b5' }, messages: [{ role: 'assistant', content: 'branch B settled' }] },
  ];
  inst.hooks.agent_settled({}, ctx);

  const parentFile = join(o.workspace, 'tree-fork-parent.jsonl');
  writeFileSync(parentFile, JSON.stringify({ type: 'session', id: 'tree-fork-parent' }) + '\n');

  for (const mode of ['cli', 'interactive'] as const) {
    sessionId = `fork-from-b-${mode}`;
    header = mode === 'cli' ? { type: 'session', id: sessionId, parentSession: parentFile } : { type: 'session', id: sessionId };
    const forked = mount();
    forked.hooks.session_start(
      mode === 'cli' ? { reason: 'startup' } : { reason: 'fork', previousSessionFile: parentFile },
      ctx,
    );
    const out = forked.hooks.context({ messages: activeEntries.flatMap((e) => e.messages) }, ctx).messages;
    const serialized = JSON.stringify(out);
    assert.equal(out.length, 3, `${mode} fork must keep compacted + deleted message count`);
    assert.match(out[0].content, /Branch B summary/, `${mode} fork must retain active /tree branch summary`);
    assert.ok(!out.some((m: any) => m.content === 'BRANCH_B_DELETED_NOISE'), `${mode} fork must keep deleted message hidden`);
    assert.doesNotMatch(serialized, /Branch A summary|BRANCH_A_ONLY_SECRET/, `${mode} fork must not leak Branch A`);
  }
});

test('Pi excludes mid-session system deltas from archive nodes, preserves prompt order, and keeps fork/compaction compatible', async (t) => {
  const o = session(t);
  let sessionId = 'mid-sys-parent';
  let header: Record<string, unknown> = { type: 'session', id: sessionId };
  const sys0 = { role: 'system', content: '', sections: { preamble: 'base', model: 'm1' } };
  const sysDelta1 = { role: 'system', content: '', sections: { model: 'm2' } };
  const sysDelta2 = { role: 'system', content: '', sections: { model: 'm3' } };
  const u1 = { role: 'user', content: 'turn 1 question' };
  const a1 = { role: 'assistant', content: [{ type: 'text', text: 'turn 1 answer' }] };
  const u2 = { role: 'user', content: 'turn 2 after model switch' };
  const a2 = { role: 'assistant', content: [{ type: 'text', text: 'turn 2 answer' }] };
  const u3 = { role: 'user', content: 'turn 3 latest request' };
  let entries: any[] = [
    { sourceEntry: { id: 's0' }, messages: [sys0] },
    { sourceEntry: { id: 'e1' }, messages: [u1] },
    { sourceEntry: { id: 'e2' }, messages: [a1] },
    { sourceEntry: { id: 's1' }, messages: [sysDelta1] },
    { sourceEntry: { id: 'e3' }, messages: [u2] },
    { sourceEntry: { id: 'e4' }, messages: [a2] },
    { sourceEntry: { id: 's2' }, messages: [sysDelta2] },
    { sourceEntry: { id: 'e5' }, messages: [u3] },
  ];
  const ctx = {
    cwd: o.workspace,
    sessionManager: {
      getSessionId: () => sessionId,
      getHeader: () => header,
      buildSessionProjection: () => ({
        entries,
        messages: entries.flatMap((e) => e.messages),
      }),
    },
  };
  const mount = () => {
    const hooks: Record<string, Function> = {};
    let toolDef: any;
    let core!: PenroLoop;
    createPiExtension({ agentDir: o.workspace, onCore: (c) => (core = c) })({
      on: (name: string, fn: Function) => (hooks[name] = fn),
      registerTool(def: any) {
        toolDef = def;
      },
    });
    return { hooks, tool: () => toolDef, core: () => core };
  };

  const inst = mount();
  inst.hooks.session_start({ reason: 'startup' }, ctx);
  // 1. Uncompacted context with full system deltas preserves exact chronological order and excludes system nodes from archive.
  const uncompacted = inst.hooks.context({ messages: entries.flatMap((e) => e.messages) }, ctx).messages;
  assert.deepEqual(uncompacted, [sys0, u1, a1, sysDelta1, u2, a2, sysDelta2, u3]);
  assert.ok(
    inst.core().view().every((n) => n.messages?.every((m) => m.role !== 'system')),
    'system deltas must never enter Penro archive nodes',
  );
  assert.deepEqual(
    inst.core().view().flatMap((n) => n.messages?.map((m) => m.id) ?? []),
    ['e1:0', 'e2:0', 'e3:0', 'e4:0', 'e5:0'],
  );

  // 2. Summarize across sysDelta1 and delete a2 before sysDelta2 (simulating penro_context reading full projection),
  // then verify both full-system context (order preserved) and Pi 1.10+ stripped context (summary survives cleanly).
  const [nU1, , nU2, nA2] = inst.core().view();
  const callArgs = {
    action: 'replace',
    changes: [
      { start_id: nU1.id, end_id: nU2.id, text: 'Summary spanning model switch 1' },
      { start_id: nA2.id, text: null },
    ],
  };
  const callMsg = {
    role: 'assistant',
    content: [{ type: 'toolCall', id: 'call-mid-sys', name: 'penro_context', arguments: callArgs }],
  };
  entries = [...entries, { sourceEntry: { id: 'e6' }, messages: [callMsg] }];
  const res = await inst.tool().execute('call-mid-sys', callArgs, null, null, ctx);
  assert.equal(res.details.status, 'replaced');
  const receiptToolMsg = {
    role: 'toolResult',
    toolCallId: 'call-mid-sys',
    content: res.content,
    details: res.details,
  };
  entries = [...entries, { sourceEntry: { id: 'e7' }, messages: [receiptToolMsg] }];

  const withSys = inst.hooks.context({ messages: entries.flatMap((e) => e.messages) }, ctx).messages;
  assert.equal(withSys[0], sys0);
  assert.match(withSys[1].content, /Summary spanning model switch 1/);
  assert.equal(withSys[2], sysDelta1, 'mid-session system delta inside summarized span must survive after summary');
  assert.equal(withSys[3], sysDelta2, 'mid-session system delta after deleted span must survive before kept message');
  assert.equal(withSys[4], u3);
  assert.equal(withSys.length, 6, 'receipt must follow kept user message');

  // Pi 1.10+ strips all role === 'system' before calling context hooks, while agent_settled reads full projection.
  const stripped = entries.flatMap((e) => e.messages).filter((m) => m.role !== 'system');
  const outStripped = inst.hooks.context({ messages: stripped }, ctx).messages;
  assert.equal(outStripped.length, 3);
  assert.match(outStripped[0].content, /Summary spanning model switch 1/);
  assert.equal(outStripped[1], u3);
  inst.hooks.agent_settled({}, ctx);
  assert.ok(
    inst.core().view().every((n) => !n.messages || n.messages.every((m) => m.role !== 'system')),
    'agent_settled with full projection must not inject system nodes into archive',
  );

  // 3. Forking immediately after a trailing mid-session system delta must still anchor on e7:0 and inherit summary.
  const trailingSys = { role: 'system', content: '', sections: { model: 'm4' } };
  entries = [...entries, { sourceEntry: { id: 's3' }, messages: [trailingSys] }];
  const parentFile = join(o.workspace, 'mid-sys-parent.jsonl');
  writeFileSync(parentFile, JSON.stringify({ type: 'session', id: 'mid-sys-parent' }) + '\n');
  sessionId = 'mid-sys-fork';
  header = { type: 'session', id: sessionId, parentSession: parentFile };
  const forked = mount();
  forked.hooks.session_start({ reason: 'startup' }, ctx);
  const forkOut = forked.hooks.context({ messages: stripped }, ctx).messages;
  assert.equal(forkOut.length, 3);
  assert.match(forkOut[0].content, /Summary spanning model switch 1/);
  assert.equal(forkOut[1], u3);

  // 4. session_before_compact straddle snap skips pure-system entry when a real entry follows, and excludes system IDs.
  const o2 = session(t);
  const hooks2: Record<string, Function> = {};
  let core2!: PenroLoop;
  const cEntries: any[] = [
    { sourceEntry: { id: 'cs0' }, messages: [sys0] },
    { sourceEntry: { id: 'ce1' }, messages: [u1] },
    { sourceEntry: { id: 'ce2' }, messages: [a1] },
    { sourceEntry: { id: 'cs1' }, messages: [sysDelta1] },
    { sourceEntry: { id: 'ce3' }, messages: [u2] },
  ];
  const ctx2 = {
    cwd: o2.workspace,
    sessionManager: {
      getSessionId: () => o2.session,
      buildSessionProjection: () => ({ entries: cEntries, messages: cEntries.flatMap((e) => e.messages) }),
    },
  };
  createPiExtension({ agentDir: o2.workspace, onCore: (c) => (core2 = c) })({
    on: (name: string, fn: Function) => (hooks2[name] = fn),
    registerTool() {},
  });
  hooks2.context({ messages: cEntries.flatMap((e) => e.messages) }, ctx2);
  const [c1, c2] = core2.view();
  core2.replace([{ start_id: c1.id, end_id: c2.id, text: 'Compact summary C' }]);
  const prep: any = { firstKeptEntryId: 'ce2', messagesToSummarize: [u1], isSplitTurn: false };
  hooks2.session_before_compact({ reason: 'manual', preparation: prep }, ctx2);
  assert.equal(prep.firstKeptEntryId, 'ce3', 'straddle snap must advance past pure-system delta to next conversation entry');
  assert.equal(prep.messagesToSummarize.length, 1);
  assert.match(prep.messagesToSummarize[0].content, /Compact summary C/);
  const compEntry = { id: 'ccmp', firstKeptEntryId: 'ce3', summary: 'Native compact over C' };
  cEntries.splice(0, 4, { sourceEntry: compEntry, messages: [sysDelta1, { role: 'compactionSummary', summary: compEntry.summary }] });
  hooks2.session_compact({ compactionEntry: compEntry }, ctx2);
  assert.deepEqual(
    core2.recover(core2.replacementFor('ccmp:1')!).map((m) => m.id),
    ['ce1:0', 'ce2:0'],
  );
});

test('Pi handles legacy system-node archives, zero-clone hot paths, folded native spans, append ordering, and native-summary forks', (t) => {
  const sys0 = { role: 'system', content: '', sections: { preamble: 'base', model: 'm1' } };
  const sysDelta = { role: 'system', content: '', sections: { model: 'm2' } };

  // 1. Legacy upgrade compatibility: an archive written before system-delta exclusion containing
  // a historical role==="system" source inside a summary + a deletion must stay active on reload.
  const oLegacy = session(t);
  const legacyDir = join(oLegacy.workspace, '.penro', oLegacy.session);
  const legacySeed = new PenroLoop({ session: oLegacy.session, directory: legacyDir, workspace: oLegacy.workspace });
  legacySeed.sync([
    { id: 'u1:0', role: 'user', content: 'legacy turn 1' },
    { id: 's0:0', role: 'system', content: '' },
    { id: 'a1:0', role: 'assistant', content: 'legacy answer 1' },
    { id: 'd1:0', role: 'assistant', content: 'LEGACY_SECRET_DELETED' },
    { id: 'u2:0', role: 'user', content: 'legacy latest' },
  ]);
  const [lu1, , la1, ld1] = legacySeed.view();
  legacySeed.replace([
    { start_id: lu1.id, end_id: la1.id, text: 'Legacy summary spanning system node' },
    { start_id: ld1.id, text: null },
  ]);
  const legacyEntries = [
    { sourceEntry: { id: 's0' }, messages: [sys0] },
    { sourceEntry: { id: 'u1' }, messages: [{ role: 'user', content: 'legacy turn 1' }] },
    { sourceEntry: { id: 's1' }, messages: [sysDelta] },
    { sourceEntry: { id: 'a1' }, messages: [{ role: 'assistant', content: 'legacy answer 1' }] },
    { sourceEntry: { id: 'd1' }, messages: [{ role: 'assistant', content: 'LEGACY_SECRET_DELETED' }] },
    { sourceEntry: { id: 'u2' }, messages: [{ role: 'user', content: 'legacy latest' }] },
  ];
  const legacyHooks: Record<string, Function> = {};
  const legacyCtx = {
    cwd: oLegacy.workspace,
    sessionManager: {
      getSessionId: () => oLegacy.session,
      buildSessionProjection: () => ({ entries: legacyEntries, messages: legacyEntries.flatMap((e) => e.messages) }),
    },
  };
  createPiExtension({ agentDir: oLegacy.workspace })({
    on: (name: string, fn: Function) => (legacyHooks[name] = fn),
    registerTool() {},
  });
  legacyHooks.session_start({ reason: 'startup' }, legacyCtx);
  const reloaded = legacyHooks.context(
    { messages: legacyEntries.flatMap((e) => e.messages).filter((m) => m.role !== 'system') },
    legacyCtx,
  ).messages;
  assert.equal(reloaded.length, 2, 'legacy archive must stay active on reload instead of resetting');
  assert.match(reloaded[0].content, /Legacy summary spanning system node/);
  assert.ok(!reloaded.some((m: any) => m.content === 'LEGACY_SECRET_DELETED'), 'deleted legacy message must stay hidden');
  // Adding a new turn after upgrading a legacy archive and then forking must preserve both summary and deletion.
  legacyEntries.push({ sourceEntry: { id: 'u3' }, messages: [{ role: 'user', content: 'legacy post-upgrade turn' }] });
  legacyHooks.context(
    { messages: legacyEntries.flatMap((e) => e.messages).filter((m) => m.role !== 'system') },
    legacyCtx,
  );
  const legacyParentFile = join(oLegacy.workspace, 'legacy-parent.jsonl');
  writeFileSync(legacyParentFile, JSON.stringify({ type: 'session', id: oLegacy.session }) + '\n');
  const legacyForkHooks: Record<string, Function> = {};
  const legacyForkCtx = {
    cwd: oLegacy.workspace,
    sessionManager: {
      getSessionId: () => 'legacy-fork',
      getHeader: () => ({ type: 'session', id: 'legacy-fork', parentSession: legacyParentFile }),
      buildSessionProjection: () => ({ entries: legacyEntries, messages: legacyEntries.flatMap((e) => e.messages) }),
    },
  };
  createPiExtension({ agentDir: oLegacy.workspace })({
    on: (name: string, fn: Function) => (legacyForkHooks[name] = fn),
    registerTool() {},
  });
  legacyForkHooks.session_start({ reason: 'startup' }, legacyForkCtx);
  const legacyForkOut = legacyForkHooks.context(
    { messages: legacyEntries.flatMap((e) => e.messages).filter((m) => m.role !== 'system') },
    legacyForkCtx,
  ).messages;
  assert.equal(legacyForkOut.length, 3, 'fork after upgrading legacy archive must keep summary and deletion');
  assert.match(legacyForkOut[0].content, /Legacy summary spanning system node/);
  assert.ok(!legacyForkOut.some((m: any) => m.content === 'LEGACY_SECRET_DELETED'));
  assert.doesNotMatch(
    readFileSync(join(oLegacy.workspace, '.penro', 'legacy-fork', 'history.jsonl'), 'utf8'),
    /"role":"system"/,
    'pruned legacy system node must not be copied into forked child archive',
  );

  // Non-empty archived system content must never bypass compatibility checks on fork (even with an ID-less entry).
  const oNonEmptySys = session(t);
  const nonEmptyParentDir = join(oNonEmptySys.workspace, '.penro', 'nonempty-sys-parent');
  const nonEmptySeed = new PenroLoop({ session: 'nonempty-sys-parent', directory: nonEmptyParentDir, workspace: oNonEmptySys.workspace });
  nonEmptySeed.sync([
    { id: 'nu1:0', role: 'user', content: 'shared q' },
    { id: 'ns1:0', role: 'system', content: 'PRIVATE_ARCHIVED_SYSTEM_PROMPT' },
    { id: 'na1:0', role: 'assistant', content: 'shared a' },
    { id: 'nu2:0', role: 'user', content: 'fork point' },
  ]);
  const [nU, , nA] = nonEmptySeed.view();
  nonEmptySeed.replace([{ start_id: nU.id, end_id: nA.id, text: 'Summary with non-empty system' }]);
  const nonEmptyParentFile = join(oNonEmptySys.workspace, 'nonempty-sys-parent.jsonl');
  writeFileSync(nonEmptyParentFile, JSON.stringify({ type: 'session', id: 'nonempty-sys-parent' }) + '\n');
  const nonEmptyEntries: any[] = [
    { messages: [{ role: 'system', content: 'id-less initial system' }] },
    { sourceEntry: { id: 'nu1' }, messages: [{ role: 'user', content: 'shared q' }] },
    { sourceEntry: { id: 'na1' }, messages: [{ role: 'assistant', content: 'shared a' }] },
    { sourceEntry: { id: 'nu2' }, messages: [{ role: 'user', content: 'fork point' }] },
  ];
  const nonEmptyForkHooks: Record<string, Function> = {};
  let nonEmptyForkCore!: PenroLoop;
  const nonEmptyForkCtx = {
    cwd: oNonEmptySys.workspace,
    sessionManager: {
      getSessionId: () => 'nonempty-sys-fork',
      getHeader: () => ({ type: 'session', id: 'nonempty-sys-fork', parentSession: nonEmptyParentFile }),
      buildSessionProjection: () => ({ entries: nonEmptyEntries, messages: nonEmptyEntries.flatMap((e) => e.messages) }),
    },
  };
  createPiExtension({ agentDir: oNonEmptySys.workspace, onCore: (c) => (nonEmptyForkCore = c) })({
    on: (name: string, fn: Function) => (nonEmptyForkHooks[name] = fn),
    registerTool() {},
  });
  nonEmptyForkHooks.session_start({ reason: 'startup' }, nonEmptyForkCtx);
  assert.equal(nonEmptyForkCore.view().length, 0, 'fork must reject parent archive containing missing non-empty system content');

  // 2. Hot-path & folded native summary ordering + native-summary fork + no snap onto trailing system-only tail.
  const oNat = session(t);
  let natSession = 'nat-parent';
  let natHeader: Record<string, unknown> = { type: 'session', id: natSession };
  let natEntries: any[] = [
    { sourceEntry: { id: 'ns0' }, messages: [sys0] },
    { sourceEntry: { id: 'ne1' }, messages: [{ role: 'user', content: 'archived 1' }] },
    { sourceEntry: { id: 'ne2' }, messages: [{ role: 'assistant', content: 'archived 2' }] },
    { sourceEntry: { id: 'ne3' }, messages: [{ role: 'assistant', content: 'archived 3' }] },
  ];
  const natCtx = {
    cwd: oNat.workspace,
    sessionManager: {
      getSessionId: () => natSession,
      getHeader: () => natHeader,
      buildSessionProjection: () => ({ entries: natEntries, messages: natEntries.flatMap((e) => e.messages) }),
    },
  };
  const mountNat = () => {
    const hooks: Record<string, Function> = {};
    let core!: PenroLoop;
    createPiExtension({ agentDir: oNat.workspace, onCore: (c) => (core = c) })({
      on: (name: string, fn: Function) => (hooks[name] = fn),
      registerTool() {},
    });
    return { hooks, core: () => core };
  };
  const nat = mountNat();
  nat.hooks.session_start({ reason: 'startup' }, natCtx);
  nat.hooks.context({ messages: natEntries.flatMap((e) => e.messages) }, natCtx);
  // Compaction straddle snap must NOT snap past the last conversational entry onto a trailing system-only entry.
  const [, n2, n3] = nat.core().view();
  nat.core().replace([{ start_id: n2.id, end_id: n3.id, text: 'Assistant work summary' }]);
  natEntries.push({ sourceEntry: { id: 'ns_tail' }, messages: [sysDelta] });
  const tailPrep: any = { firstKeptEntryId: 'ne3', messagesToSummarize: [natEntries[1].messages[0], natEntries[2].messages[0]], isSplitTurn: false };
  nat.hooks.session_before_compact({ reason: 'manual', preparation: tailPrep }, natCtx);
  assert.equal(tailPrep.firstKeptEntryId, 'ne3', 'must not snap past last conversational entry onto trailing system entry');

  // Now perform native compaction over all 3 messages (firstKeptEntryId: ns_tail) leaving [sys0, compactionSummary],
  // and verify (a) forking right on a native compactionSummary inherits parent archive & recovery,
  // (b) zero core.sources() clones on agent_settled & context with mid-session delta,
  // and (c) folded native summary keeps a later mid-session system delta after the fold.
  nat.hooks.session_before_compact(
    { reason: 'manual', preparation: { firstKeptEntryId: 'ns_tail', messagesToSummarize: natEntries.slice(1, 4).flatMap((e) => e.messages), isSplitTurn: false } },
    natCtx,
  );
  const compEntry = { id: 'ncmp', firstKeptEntryId: 'ns_tail', summary: 'Native checkpoint' };
  const compMsg = { role: 'compactionSummary', summary: compEntry.summary };
  natEntries = [{ sourceEntry: compEntry, messages: [sys0, compMsg] }];
  nat.hooks.session_compact({ compactionEntry: compEntry }, natCtx);
  assert.ok(nat.core().replacementFor('ncmp:1'));

  // Fork right after native compactionSummary (last non-system entry is ncmp:1).
  const natParentFile = join(oNat.workspace, 'nat-parent.jsonl');
  writeFileSync(natParentFile, JSON.stringify({ type: 'session', id: 'nat-parent' }) + '\n');
  natSession = 'nat-fork';
  natHeader = { type: 'session', id: natSession, parentSession: natParentFile };
  const natFork = mountNat();
  natFork.hooks.session_start({ reason: 'startup' }, natCtx);
  assert.ok(natFork.core().replacementFor('ncmp:1'), 'fork right after native compaction must inherit replacement mapping');
  assert.equal(natFork.core().recover(natFork.core().replacementFor('ncmp:1')!).length, 3);

  // Switch back to nat-parent, add a message + mid-session system delta + fold native checkpoint + message.
  natSession = 'nat-parent';
  natHeader = { type: 'session', id: natSession };
  const afterCompAsst = { role: 'assistant', content: 'after compaction' };
  const afterDeltaUser = { role: 'user', content: 'after delta' };
  natEntries = [
    { sourceEntry: compEntry, messages: [sys0, compMsg] },
    { sourceEntry: { id: 'ne4' }, messages: [afterCompAsst] },
    { sourceEntry: { id: 'ns2' }, messages: [sysDelta] },
    { sourceEntry: { id: 'ne5' }, messages: [afterDeltaUser] },
  ];
  let sourceCalls = 0;
  const origSources = nat.core().sources.bind(nat.core());
  nat.core().sources = (id: string) => {
    sourceCalls++;
    return origSources(id);
  };
  nat.hooks.agent_settled({}, natCtx);
  const [cmpNode, afterNode] = nat.core().view();
  nat.core().replace([{ start_id: cmpNode.id, end_id: afterNode.id, text: 'Folded native + afterComp' }]);
  sourceCalls = 0;
  nat.hooks.agent_settled({}, natCtx);
  const foldedOut = nat.hooks.context({ messages: natEntries.flatMap((e) => e.messages) }, natCtx).messages;
  assert.equal(sourceCalls, 0, 'agent_settled and context with mid-session delta must never clone archived core.sources()');
  assert.equal(foldedOut[0], sys0);
  assert.match(foldedOut[1].content, /Folded native \+ afterComp/);
  assert.equal(foldedOut[2], sysDelta, 'mid-session delta after folded native checkpoint must stay after the folded summary');
  assert.equal(foldedOut[3], afterDeltaUser);

  // Recompacting across a folded native checkpoint must pass the folded summary wording (not raw fallback).
  const recompactPrep: any = {
    firstKeptEntryId: 'ne5',
    messagesToSummarize: [afterCompAsst],
    isSplitTurn: false,
  };
  nat.hooks.session_before_compact({ reason: 'manual', preparation: recompactPrep }, natCtx);
  assert.equal(recompactPrep.messagesToSummarize.length, 1);
  assert.match(recompactPrep.messagesToSummarize[0].content, /Folded native \+ afterComp/);

  // 2b. Immediate fork after ordinary native compaction WITH retained turns (including an earlier aborted tool call)
  // inherits checkpoint mapping + recovery, while an earlier fork before a later deleted turn stays isolated.
  const oRet = session(t);
  let retSession = 'ret-parent';
  let retHeader: Record<string, unknown> = { type: 'session', id: retSession };
  let retEntries: any[] = [
    { sourceEntry: { id: 'rs0' }, messages: [sys0] },
    { sourceEntry: { id: 're1' }, messages: [{ role: 'user', content: 'old question' }] },
    { sourceEntry: { id: 're2' }, messages: [{ role: 'assistant', content: 'old answer' }] },
    { sourceEntry: { id: 're3' }, messages: [{ role: 'user', content: 'kept question' }] },
    {
      sourceEntry: { id: 'rabrt' },
      messages: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'abrt-1', name: 'read', arguments: {} }], stopReason: 'aborted' }],
    },
    { sourceEntry: { id: 'rretry' }, messages: [{ role: 'user', content: 'retry prompt' }] },
    { sourceEntry: { id: 're4' }, messages: [{ role: 'assistant', content: 'kept answer' }] },
  ];
  const retCtx = {
    cwd: oRet.workspace,
    sessionManager: {
      getSessionId: () => retSession,
      getHeader: () => retHeader,
      buildSessionProjection: () => ({ entries: retEntries, messages: retEntries.flatMap((e) => e.messages) }),
    },
  };
  const mountRet = () => {
    const hooks: Record<string, Function> = {};
    let core!: PenroLoop;
    createPiExtension({ agentDir: oRet.workspace, onCore: (c) => (core = c) })({
      on: (name: string, fn: Function) => (hooks[name] = fn),
      registerTool() {},
    });
    return { hooks, core: () => core };
  };
  const ret = mountRet();
  ret.hooks.session_start({ reason: 'startup' }, retCtx);
  ret.hooks.context({ messages: retEntries.flatMap((e) => e.messages) }, retCtx);
  ret.hooks.session_before_compact(
    { reason: 'manual', preparation: { firstKeptEntryId: 're3', messagesToSummarize: retEntries.slice(1, 3).flatMap((e) => e.messages), isSplitTurn: false } },
    retCtx,
  );
  const retComp = { id: 'rcmp', firstKeptEntryId: 're3', summary: 'Native checkpoint with kept turns' };
  retEntries = [
    { sourceEntry: retComp, messages: [sys0, { role: 'compactionSummary', summary: retComp.summary }] },
    ...retEntries.slice(3),
  ];
  ret.hooks.session_compact({ compactionEntry: retComp }, retCtx);
  const retParentFile = join(oRet.workspace, 'ret-parent.jsonl');
  writeFileSync(retParentFile, JSON.stringify({ type: 'session', id: 'ret-parent' }) + '\n');
  retSession = 'ret-fork';
  retHeader = { type: 'session', id: retSession, parentSession: retParentFile };
  const retFork = mountRet();
  retFork.hooks.session_start({ reason: 'startup' }, retCtx);
  assert.ok(retFork.core().replacementFor('rcmp:1'), 'tip fork after compaction with retained aborted turn must inherit checkpoint');
  assert.deepEqual(
    retFork.core().recover(retFork.core().replacementFor('rcmp:1')!).map((m) => m.id),
    ['re1:0', 're2:0'],
  );
  // A later post-compaction summary OR deletion of a retained message must never leak into an earlier fork at the compaction prefix.
  const retCompPrefix = retEntries.slice();
  retSession = 'ret-parent';
  retHeader = { type: 'session', id: retSession };
  retEntries = [
    ...retEntries,
    { sourceEntry: { id: 're5' }, messages: [{ role: 'user', content: 'later post-compaction turn' }] },
  ];
  ret.hooks.context({ messages: retEntries.flatMap((e) => e.messages) }, retCtx);
  const keptQNode = ret.core().view().find((n) => n.messages?.some((m) => m.id === 're3:0'))!;
  const keptANode = ret.core().view().find((n) => n.messages?.some((m) => m.id === 're4:0'))!;
  ret.core().replace([
    { start_id: keptQNode.id, text: 'POST_COMPACTION_FUTURE_SECRET_778' },
    { start_id: keptANode.id, text: null },
  ]);
  retEntries = retCompPrefix;
  retSession = 'ret-fork-pre-later-summary';
  retHeader = { type: 'session', id: retSession, parentSession: retParentFile };
  const retForkPre = mountRet();
  retForkPre.hooks.session_start({ reason: 'startup' }, retCtx);
  const retForkPreOut = retForkPre.hooks.context({ messages: retEntries.flatMap((e) => e.messages) }, retCtx).messages;
  assert.ok(retForkPre.core().replacementFor('rcmp:1'), 'earlier post-compaction fork must still inherit checkpoint');
  assert.ok(retForkPreOut.some((m: any) => m.content === 'kept answer'), 'earlier fork must still display later-deleted retained message');
  assert.doesNotMatch(JSON.stringify(retForkPreOut), /POST_COMPACTION_FUTURE_SECRET_778/);
  assert.doesNotMatch(
    readFileSync(join(oRet.workspace, '.penro', 'ret-fork-pre-later-summary', 'history.jsonl'), 'utf8'),
    /POST_COMPACTION_FUTURE_SECRET_778/,
  );

  // Forking directly at a trailing aborted tool call after compaction must still inherit checkpoint recovery.
  retEntries = retCompPrefix.slice(0, 3); // [rcmp, re3, rabrt(aborted toolCall)]
  retSession = 'ret-fork-ending-aborted';
  retHeader = { type: 'session', id: retSession, parentSession: retParentFile };
  const retForkAbrt = mountRet();
  retForkAbrt.hooks.session_start({ reason: 'startup' }, retCtx);
  assert.ok(retForkAbrt.core().replacementFor('rcmp:1'), 'fork ending on aborted tool call must inherit checkpoint');
  assert.deepEqual(
    retForkAbrt.core().recover(retForkAbrt.core().replacementFor('rcmp:1')!).map((m) => m.id),
    ['re1:0', 're2:0'],
  );

  // Earlier fork before a later deleted turn must never inherit deleted future tool output into child archive files.
  const oIso = session(t);
  let isoSession = 'iso-parent';
  let isoHeader: Record<string, unknown> = { type: 'session', id: isoSession };
  let isoEntries: any[] = [
    { sourceEntry: { id: 'is0' }, messages: [sys0] },
    { sourceEntry: { id: 'ie1' }, messages: [{ role: 'user', content: 'early turn' }] },
    { sourceEntry: { id: 'ie2' }, messages: [{ role: 'assistant', content: 'early reply' }] },
    { sourceEntry: { id: 'ie3' }, messages: [{ role: 'assistant', content: 'FUTURE_SECRET_DELETED_TOOL' }] },
    { sourceEntry: { id: 'ie4' }, messages: [{ role: 'user', content: 'later user' }] },
  ];
  const isoCtx = {
    cwd: oIso.workspace,
    sessionManager: {
      getSessionId: () => isoSession,
      getHeader: () => isoHeader,
      buildSessionProjection: () => ({ entries: isoEntries, messages: isoEntries.flatMap((e) => e.messages) }),
    },
  };
  const mountIso = () => {
    const hooks: Record<string, Function> = {};
    let core!: PenroLoop;
    createPiExtension({ agentDir: oIso.workspace, onCore: (c) => (core = c) })({
      on: (name: string, fn: Function) => (hooks[name] = fn),
      registerTool() {},
    });
    return { hooks, core: () => core };
  };
  const isoParent = mountIso();
  isoParent.hooks.session_start({ reason: 'startup' }, isoCtx);
  isoParent.hooks.context({ messages: isoEntries.flatMap((e) => e.messages) }, isoCtx);
  const [, , futureNode] = isoParent.core().view();
  isoParent.core().replace([{ start_id: futureNode.id, text: null }]);
  const isoParentFile = join(oIso.workspace, 'iso-parent.jsonl');
  writeFileSync(isoParentFile, JSON.stringify({ type: 'session', id: 'iso-parent' }) + '\n');
  isoEntries = isoEntries.slice(0, 3);
  isoSession = 'iso-fork';
  isoHeader = { type: 'session', id: isoSession, parentSession: isoParentFile };
  const isoFork = mountIso();
  isoFork.hooks.session_start({ reason: 'startup' }, isoCtx);
  isoFork.hooks.context({ messages: isoEntries.flatMap((e) => e.messages) }, isoCtx);
  const childArchiveText = readFileSync(join(oIso.workspace, '.penro', 'iso-fork', 'history.jsonl'), 'utf8');
  assert.doesNotMatch(childArchiveText, /FUTURE_SECRET_DELETED_TOOL/, 'earlier fork must not copy future deleted content');

  // 2c. Pre-existing already-compacted session (raw compactionSummary) folded + recompacted preserves folded wording,
  // and cancelled threshold compaction returns before touching preparation or traversing summaries.
  const oPre = session(t);
  const preHooks: Record<string, Function> = {};
  let preCore!: PenroLoop;
  const preAsst = { role: 'assistant', content: [{ type: 'text', text: 'tiny' }], stopReason: 'length' };
  const preEntries: any[] = [
    { sourceEntry: { id: 'pcmp' }, messages: [sys0, { role: 'compactionSummary', summary: 'Pre-existing native summary' }] },
    { sourceEntry: { id: 'pe1' }, messages: [{ role: 'assistant', content: 'after pre-existing' }] },
    { sourceEntry: { id: 'pe2' }, messages: [{ role: 'user', content: 'latest user' }] },
    { sourceEntry: { id: 'pe3' }, messages: [preAsst] },
  ];
  const preCtx = {
    cwd: oPre.workspace,
    sessionManager: {
      getSessionId: () => oPre.session,
      buildSessionProjection: () => ({ entries: preEntries, messages: preEntries.flatMap((e) => e.messages) }),
    },
  };
  createPiExtension({ agentDir: oPre.workspace, onCore: (c) => (preCore = c) })({
    on: (name: string, fn: Function) => (preHooks[name] = fn),
    registerTool() {},
  });
  preHooks.session_start({ reason: 'startup' }, preCtx);
  preHooks.context({ messages: preEntries.flatMap((e) => e.messages) }, preCtx);
  const [rawCmpNode, afterPreNode] = preCore.view();
  preCore.replace([{ start_id: rawCmpNode.id, end_id: afterPreNode.id, text: 'Folded pre-existing + pe1' }]);
  const prePrep: any = { firstKeptEntryId: 'pe2', messagesToSummarize: [preEntries[1].messages[0]], isSplitTurn: false };
  preHooks.session_before_compact({ reason: 'manual', preparation: prePrep }, preCtx);
  assert.equal(prePrep.messagesToSummarize.length, 1);
  assert.match(prePrep.messagesToSummarize[0].content, /Folded pre-existing \+ pe1/);
  // Cancelled threshold compaction must short-circuit without traversing summarySpan or liveSummaryLeafStatus.
  let spanOrLeafCalls = 0;
  const origHist = preCore.historicalNode.bind(preCore);
  preCore.historicalNode = (id: string) => {
    const stack = new Error().stack ?? '';
    if (stack.includes('summarySpan') || stack.includes('liveSummaryLeafStatus')) spanOrLeafCalls++;
    return origHist(id);
  };
  const cancelPrep: any = { firstKeptEntryId: 'pe1', messagesToSummarize: [], isSplitTurn: false };
  const cancelRes = preHooks.session_before_compact({ reason: 'threshold', preparation: cancelPrep }, preCtx);
  assert.deepEqual(cancelRes, { cancel: true });
  assert.equal(cancelPrep.firstKeptEntryId, 'pe1');
  assert.equal(spanOrLeafCalls, 0, 'cancelled threshold compaction must not traverse summary spans or compaction slices');

  // 3. Zero-source append correction keeps its anchor before a following mid-session system delta.
  const oCorr = session(t);
  const corrHooks: Record<string, Function> = {};
  let corrCore!: PenroLoop;
  const cU1 = { role: 'user', content: 'early turn' };
  const cA1 = { role: 'assistant', content: 'early answer' };
  const cU2 = { role: 'user', content: 'anchor turn' };
  const cU3 = { role: 'user', content: 'later turn' };
  const corrEntries: any[] = [
    { sourceEntry: { id: 'zs0' }, messages: [sys0] },
    { sourceEntry: { id: 'ze0' }, messages: [cU1] },
    { sourceEntry: { id: 'ze0a' }, messages: [cA1] },
    { sourceEntry: { id: 'ze1' }, messages: [cU2] },
  ];
  const corrCtx = {
    cwd: oCorr.workspace,
    sessionManager: {
      getSessionId: () => oCorr.session,
      buildSessionProjection: () => ({ entries: corrEntries, messages: corrEntries.flatMap((e) => e.messages) }),
    },
  };
  createPiExtension({ agentDir: oCorr.workspace, preset: 'experimental', onCore: (c) => (corrCore = c) })({
    on: (name: string, fn: Function) => (corrHooks[name] = fn),
    registerTool() {},
  });
  corrHooks.session_start({ reason: 'startup' }, corrCtx);
  corrHooks.context({ messages: corrEntries.flatMap((e) => e.messages) }, corrCtx);
  const [cN0, cN0a] = corrCore.view();
  corrCore.replace([{ start_id: cN0.id, end_id: cN0a.id, text: 'Early summary' }]);
  const [earlySummary] = corrCore.view();
  corrCore.replace([{ start_id: earlySummary.id, text: 'Appended correction note', correction: true }]);
  corrEntries.push({ sourceEntry: { id: 'zs1' }, messages: [sysDelta] }, { sourceEntry: { id: 'ze2' }, messages: [cU3] });
  const corrOut = corrHooks.context({ messages: corrEntries.flatMap((e) => e.messages) }, corrCtx).messages;
  assert.equal(corrOut[0], sys0);
  assert.match(corrOut[1].content, /Early summary/);
  assert.equal(corrOut[2], cU2);
  assert.match(corrOut[3].content, /Appended correction note/, 'zero-source correction must stay ahead of later system delta');
  assert.equal(corrOut[4], sysDelta);
  assert.equal(corrOut[5], cU3);
});

test('Pi tool_result forwards file_path and cmd on latest while keeping paper-v1 frozen', (t) => {
  const medium = 'line\n'.repeat(1200); // 6,000t: above bash threshold, below 12K read hard cap
  const huge = 'x'.repeat(20000); // above 12K read hard cap
  for (const preset of ['latest', 'paper-v1'] as const) {
    const o = session(t);
    const hooks: Record<string, Function> = {};
    let core!: PenroLoop;
    const ctx = { cwd: o.workspace, sessionManager: { getSessionId: () => o.session } };
    createPiExtension({
      agentDir: o.workspace,
      preset,
      tokenEstimator: (s) => s.length,
      onCore: (c) => (core = c),
    })({
      on: (name: string, fn: Function) => (hooks[name] = fn),
      registerTool() {},
      registerCommand() {},
    });
    hooks.session_start({}, ctx);
    const archivedFile = join(core.archive, 'history.txt');
    const readRes = hooks.tool_result(
      { toolName: 'read', input: { file_path: archivedFile }, content: [{ type: 'text', text: huge }] },
      ctx,
    );
    const bashRes = hooks.tool_result(
      { toolName: 'bash', input: { cmd: 'cat .penro/history.txt' }, content: [{ type: 'text', text: medium }] },
      ctx,
    );
    if (preset === 'latest') {
      assert.equal(readRes, undefined, 'latest must forward file_path so archived reads bypass offload');
      assert.equal(bashRes, undefined, 'latest must forward cmd so archive shell reads keep the 12K cap');
    } else {
      assert.match(readRes?.content?.[0]?.text ?? '', /tool-out[\\/]/, 'paper-v1 must keep legacy path-only extraction');
      assert.match(bashRes?.content?.[0]?.text ?? '', /tool-out[\\/]/, 'paper-v1 must keep legacy command-only extraction');
    }
  }
});
