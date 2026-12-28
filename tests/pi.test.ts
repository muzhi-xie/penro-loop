import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createPiExtension, deferStaleThreshold, phantomLengthThreshold, resolvePiReserveTokens } from '../integrations/pi.ts';
import { hostInternals } from '../src/host-internals.ts';
import type { HostOptions, PenroLoop } from '../src/spi.ts';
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
  const { readFileSync, writeFileSync } = await import('node:fs');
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
    const image = { type: 'image', data: 'abc' };
    const output = fire('tool_result', {
      toolName: 'bash',
      content: [{ type: 'text', text: 'test'.repeat(10000) }, image],
    });
    assert.equal(output.content[1], image);
    assert.match(output.content[0].text, /tool-out/);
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
    fire('session_shutdown');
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
test('Pi forks at the original entry revision after a downgrade and a same-ID edit', async (t) => {
  const { readFileSync, writeFileSync } = await import('node:fs');
  const o = session(t);
  const hooks: Record<string, Function> = {};
  let loop!: PenroLoop;
  let sessionId = 'parent';
  const messages = [{ role: 'user', content: 'Original entry' }];
  const entries = [{ sourceEntry: { id: 'stable' }, messages }];
  const ctx = {
    cwd: o.workspace,
    sessionManager: { getSessionId: () => sessionId, buildSessionProjection: () => ({ entries, messages }) },
  };
  createPiExtension({ agentDir: o.workspace, onCore: (c) => (loop = c) })({
    on: (name: string, fn: Function) => (hooks[name] = fn),
    registerTool: () => {},
  });
  hooks.context({ messages }, ctx);
  const [first] = loop.view();
  hostInternals.get(loop)!.sync([{ ...first.messages![0], content: 'Pruned entry' }], new Set([first.messages![0].id]));
  assert.equal(loop.view()[0].id, first.id);
  messages[0].content = 'Corrected entry';
  hooks.context({ messages }, ctx);
  assert.notEqual(loop.view()[0].id, first.id);
  const previousSessionFile = o.workspace + '/parent.jsonl';
  writeFileSync(previousSessionFile, JSON.stringify({ type: 'session', id: sessionId }) + '\n');
  sessionId = 'child';
  messages[0].content = 'Original entry';
  hooks.session_start({ reason: 'fork', previousSessionFile }, ctx);
  assert.equal(loop.view()[0].messages?.[0].content, 'Original entry');
  assert.equal(loop.sources(first.id)[0].content, 'Original entry');
  for (const file of ['history.jsonl', 'history.txt'])
    assert.doesNotMatch(readFileSync(loop.archive + '/' + file, 'utf8'), /Pruned entry|Corrected entry/);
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

  // Getter TOCTOU guard: Pi evaluates change flags once across core.replace and action label handling.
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

test('Pi thinking redaction keeps a consumed replacement call out of the receipt projection', async (t) => {
  const o = session(t);
  const hooks: Record<string, Function> = {};
  let core!: PenroLoop, tool: any;
  const messages: any[] = [
    { role: 'assistant', content: 'Evidence' },
    { role: 'user', content: 'Continue' },
  ];
  const ctx = {
    cwd: o.workspace,
    sessionManager: {
      getSessionId: () => o.session,
      buildSessionProjection: () => ({
        messages,
        entries: messages.map((message, i) => ({ sourceEntry: { id: 'entry' + i }, messages: [message] })),
      }),
    },
  };
  createPiExtension({ agentDir: o.workspace, onCore: (c) => core = c })({
    on: (name: string, handler: Function) => hooks[name] = handler,
    registerTool: (value: unknown) => tool = value,
  });
  const project = () => hooks.context({ messages }, ctx).messages;
  project();
  const args = { action: 'replace', changes: [{ start_id: core.view()[0].id, text: 'Saved' }] };
  const call = { type: 'toolCall', name: tool.name, id: 'replace', arguments: args };
  messages.push({ role: 'assistant', content: [{ type: 'thinking', thinking: 'Review' }, call] });
  const result = await tool.execute(call.id, args, null, null, ctx);
  messages.push({ role: 'toolResult', toolCallId: call.id, content: result.content });
  const original = project();
  assert.match(original.at(-1).content, /<penro_receipt>/);
  messages[2] = { role: 'assistant', content: [call] };
  const redacted = project();
  assert.deepEqual(redacted, original);
  assert.deepEqual(redacted.map((m: any) => m.role), ['user', 'user', 'user']);
  assert.ok(core.view().every((node) => node.complete));
});

for (const mode of ['stored redaction', 'projection redaction', 'reordered keys']) {
  test('M1 M3 Pi business pair and receipt survive ' + mode, async (t) => {
    const o = session(t);
    const hooks: Record<string, Function> = {};
    let core!: PenroLoop, tool: any;
    const thinking = { type: 'thinking', thinking: 'Check evidence' };
    const read = { type: 'toolCall', id: 'read', name: 'read', arguments: { path: 'file', offset: 2 } };
    const messages: any[] = [
      { role: 'assistant', content: [thinking, { type: 'text', text: 'Read' }, read] },
      { role: 'toolResult', toolCallId: read.id, content: 'Evidence' },
      { role: 'user', content: 'Continue' },
    ];
    const ctx = {
      cwd: o.workspace,
      sessionManager: {
        getSessionId: () => o.session,
        buildSessionProjection: () => ({
          messages,
          entries: messages.map((message, i) => ({ sourceEntry: { id: 'entry' + i }, messages: [message] })),
        }),
      },
    };
    createPiExtension({ agentDir: o.workspace, onCore: (c) => core = c })({
      on: (name: string, handler: Function) => hooks[name] = handler,
      registerTool: (value: unknown) => tool = value,
    });
    const project = (projection = messages) => hooks.context({ messages: projection }, ctx).messages;
    project();
    const args = { action: 'replace', changes: [{ start_id: core.view()[0].id, text: 'Saved evidence' }] };
    const replace = { type: 'toolCall', id: 'replace', name: tool.name, arguments: args };
    messages.push({ role: 'assistant', content: [thinking, replace] });
    const out = await tool.execute(replace.id, args, null, null, ctx);
    messages.push({ role: 'toolResult', toolCallId: replace.id, content: out.content });
    const before = project();
    assert.match(before[0].content, /Saved evidence/);
    assert.match(before.at(-1).content, /<penro_receipt>/);
    const projection = structuredClone(messages);
    if (mode === 'reordered keys') {
      projection[0].content[1] = { text: 'Read', type: 'text' };
      projection[0].content[2].arguments = { offset: 2, path: 'file' };
    } else {
      projection[0].content.shift();
      projection[3].content.shift();
      if (mode === 'stored redaction') messages.splice(0, messages.length, ...projection);
    }
    assert.deepEqual(project(projection), before);
    assert.ok(core.view().every((node) => node.complete));
    const changed = structuredClone(projection);
    changed[0].content.at(-1).arguments.offset = 3;
    assert.equal(project(changed)[0].role, 'assistant');
  });
}

test('C1 legacy Pi fallback hash IDs stay compatible with upstream JSON.stringify ordering', async (t) => {
  const o = session(t);
  const hooks: Record<string, Function> = {};
  let core!: PenroLoop;
  const messages: any[] = [
    { role: 'assistant', content: [{ type: 'text', text: 'Legacy evidence' }] },
    { role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: 'Legacy tool output' }] },
  ];
  const expectedId = (m: any, occurrence = 0) =>
    createHash('sha256')
      .update(JSON.stringify({
        role: m.role,
        content: m.content,
        toolCallId: 'toolCallId' in m ? m.toolCallId : undefined,
      }))
      .digest('hex') + ':' + occurrence;
  const ctx = {
    cwd: o.workspace,
    sessionManager: {
      getSessionId: () => o.session,
      getBranch: () => messages.map((message) => ({ type: 'message', message })),
    },
  };
  createPiExtension({ agentDir: o.workspace, onCore: (c) => (core = c) })({
    on: (name: string, handler: Function) => (hooks[name] = handler),
    registerTool() {},
    registerCommand() {},
  });
  hooks.context({ messages }, ctx);
  const view = core.view();
  assert.equal(view[0].messages?.[0].id, expectedId(messages[0]));
  assert.equal(view[1].messages?.[0].id, expectedId(messages[1]));
});

for (const mode of ['projection redaction', 'stored redaction', 'stored redaction after restart'] as const) {
  test('R4-B5 Pi getBranch fallback thinking redaction keeps summary and hides consumed call: ' + mode, async (t) => {
    const o = session(t);
    const messages: any[] = [
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'Review' }, { type: 'text', text: 'Evidence' }] },
      { role: 'user', content: 'Continue' },
    ];
    const install = () => {
      const hooks: Record<string, Function> = {};
      let core!: PenroLoop;
      let tool: any;
      const ctx = {
        cwd: o.workspace,
        sessionManager: {
          getSessionId: () => o.session,
          getBranch: () => messages.map((message) => ({ type: 'message', message })),
        },
      };
      createPiExtension({ agentDir: o.workspace, onCore: (c) => (core = c) })({
        on: (name: string, handler: Function) => (hooks[name] = handler),
        registerTool: (value: unknown) => (tool = value),
      });
      return {
        get core() { return core; },
        get tool() { return tool; },
        ctx,
        project: (proj = messages) => hooks.context({ messages: proj }, ctx).messages,
      };
    };
    let ext = install();
    ext.project();
    const args = { action: 'replace', changes: [{ start_id: ext.core.view()[0].id, text: 'Saved evidence' }] };
    const replaceCall = { type: 'toolCall', id: 'pc_fallback', name: ext.tool.name, arguments: args };
    messages.push({ role: 'assistant', content: [{ type: 'thinking', thinking: 'Plan' }, replaceCall] });
    const out = await ext.tool.execute(replaceCall.id, args, null, null, ext.ctx);
    messages.push({ role: 'toolResult', toolCallId: replaceCall.id, content: out.content });
    const before = ext.project();
    assert.match(before[0].content, /Saved evidence/);
    assert.match(before.at(-1).content, /<penro_receipt>/);

    const redacted = structuredClone(messages);
    redacted[0].content.shift();
    redacted[2].content.shift();
    if (mode !== 'projection redaction') messages.splice(0, messages.length, ...redacted);
    if (mode === 'stored redaction after restart') ext = install();
    const after = ext.project(redacted);
    assert.deepEqual(after, before);
    assert.deepEqual(after.map((m: any) => m.role), ['user', 'user', 'user']);
    assert.ok(ext.core.view().every((node) => node.complete));
  });
}

test('R4-M2 Pi redacted earlier message cannot swap entry ID with later duplicate across user request', async (t) => {
  const o = session(t);
  const hooks: Record<string, Function> = {};
  let core!: PenroLoop;
  let tool: any;
  const messages: any[] = [
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'First thought' }, { type: 'text', text: 'Done' }] },
    { role: 'user', content: 'Next request' },
    { role: 'assistant', content: [{ type: 'text', text: 'Done' }] },
  ];
  const ctx = {
    cwd: o.workspace,
    sessionManager: {
      getSessionId: () => o.session,
      buildSessionProjection: () => ({
        messages,
        entries: messages.map((message, i) => ({ sourceEntry: { id: 'entry' + i }, messages: [message] })),
      }),
    },
  };
  createPiExtension({ agentDir: o.workspace, onCore: (c) => (core = c) })({
    on: (name: string, handler: Function) => (hooks[name] = handler),
    registerTool: (value: unknown) => (tool = value),
  });
  const project = (proj = messages) => hooks.context({ messages: proj }, ctx).messages;
  project();
  const [first, , third] = core.view();
  assert.equal(first.messages?.[0].id, 'entry0:0');
  assert.equal(third.messages?.[0].id, 'entry2:0');
  const args = { action: 'replace', changes: [{ start_id: first.id, text: 'Condensed first Done' }] };
  const call = { type: 'toolCall', id: 'pc_dup', name: tool.name, arguments: args };
  messages.push({ role: 'assistant', content: [call] });
  const out = await tool.execute(call.id, args, null, null, ctx);
  messages.push({ role: 'toolResult', toolCallId: call.id, content: out.content });
  const before = project();
  assert.match(before[0].content, /Condensed first Done/);
  assert.equal(before[1].content, 'Next request');
  assert.equal(before[2].role, 'assistant');

  const redacted = structuredClone(messages);
  redacted[0] = { role: 'assistant', content: [{ type: 'text', text: 'Done' }] };
  const after = project(redacted);
  assert.deepEqual(after, before);
  assert.ok(core.view().some((n) => n.messages?.[0].id === 'entry2:0'));
});

test('R5-M1 Pi partial native compaction of A retains local A+B summary instead of dropping B', (t) => {
  const o = session(t);
  const hooks: Record<string, Function> = {};
  let core!: PenroLoop;
  const messages: any[] = [
    { role: 'user', content: 'Work A' },
    { role: 'assistant', content: 'Important B' },
    { role: 'user', content: 'Latest C' },
  ];
  const entries: any[] = messages.map((message, i) => ({ sourceEntry: { id: 'id' + i }, messages: [message] }));
  const ctx = {
    cwd: o.workspace,
    sessionManager: { getSessionId: () => o.session, buildSessionProjection: () => ({ entries, messages }) },
  };
  createPiExtension({ agentDir: o.workspace, onCore: (c) => (core = c) })({
    on: (name: string, fn: Function) => (hooks[name] = fn),
    registerTool: () => {},
  });
  hooks.context({ messages }, ctx);
  const [nA, nB] = core.view();
  const [localSummary] = core.replace([{ start_id: nA.id, end_id: nB.id, text: 'Summary of A+B' }]).messages;

  hooks.session_before_compact({ reason: 'manual', preparation: { firstKeptEntryId: 'id1' } }, ctx);
  const compactionEntry = { id: 'saved', firstKeptEntryId: 'id1', summary: 'Native summary of A' };
  messages[0] = { role: 'compactionSummary', summary: compactionEntry.summary };
  entries[0] = { sourceEntry: compactionEntry, messages: [messages[0]] };
  hooks.session_compact({ compactionEntry }, ctx);

  const projected = hooks.context({ messages }, ctx).messages;
  assert.equal(projected.length, 3);
  assert.equal(projected[0].summary, 'Native summary of A');
  assert.match(projected[1].content, /Summary of A\+B/);
  assert.equal(projected[2].content, 'Latest C');
  assert.equal(core.sources(localSummary.id)[1].content, 'Important B');
});

for (const mode of ['projection redaction', 'stored redaction', 'stored redaction after restart'] as const) {
  test('R5-M2 Pi getBranch fallback thinking redaction with duplicate replies keeps summary: ' + mode, async (t) => {
    const o = session(t);
    const messages: any[] = [
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'First thought' }, { type: 'text', text: 'Done' }] },
      { role: 'user', content: 'Next request' },
      { role: 'assistant', content: [{ type: 'text', text: 'Done' }] },
    ];
    const install = () => {
      const hooks: Record<string, Function> = {};
      let core!: PenroLoop;
      let tool: any;
      const ctx = {
        cwd: o.workspace,
        sessionManager: {
          getSessionId: () => o.session,
          getBranch: () => messages.map((message) => ({ type: 'message', message })),
        },
      };
      createPiExtension({ agentDir: o.workspace, onCore: (c) => (core = c) })({
        on: (name: string, fn: Function) => (hooks[name] = fn),
        registerTool: (value: unknown) => (tool = value),
      });
      return {
        get core() { return core; },
        get tool() { return tool; },
        ctx,
        project: (proj = messages) => hooks.context({ messages: proj }, ctx).messages,
      };
    };
    let ext = install();
    ext.project();
    const [first, , third] = ext.core.view();
    const thirdId = third.messages![0].id;
    const args = { action: 'replace', changes: [{ start_id: first.id, text: 'Condensed first Done' }] };
    const call = { type: 'toolCall', id: 'pc_dup_fb', name: ext.tool.name, arguments: args };
    messages.push({ role: 'assistant', content: [call] });
    const out = await ext.tool.execute(call.id, args, null, null, ext.ctx);
    messages.push({ role: 'toolResult', toolCallId: call.id, content: out.content });
    const before = ext.project();
    assert.match(before[0].content, /Condensed first Done/);
    assert.equal(before[1].content, 'Next request');
    assert.equal(before[2].role, 'assistant');

    const redacted = structuredClone(messages);
    redacted[0] = { role: 'assistant', content: [{ type: 'text', text: 'Done' }] };
    if (mode !== 'projection redaction') messages.splice(0, messages.length, ...redacted);
    if (mode === 'stored redaction after restart') ext = install();
    const after = ext.project(redacted);
    assert.deepEqual(after, before);
    assert.ok(ext.core.view().some((n) => n.messages?.[0].id === thirdId));
  });
}
