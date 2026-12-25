import test from 'node:test';
import assert from 'node:assert/strict';
import { createPiExtension } from '../integrations/pi.ts';
import { createDshPlugin } from '../integrations/dsh.ts';
import { PenroLoop, type PenroLoop as PenroLoopType } from '../src/spi.ts';
import { estimateTextTokens } from '../src/measure.ts';
import { session } from './session.ts';

/**
 * Offline Mock Scenario & Prompt-Budget Guard Suite
 *
 * Replays real-world community scenarios against deterministic mock hosts (zero API cost)
 * and guards always-on prompt/tool token budgets against silent bloat.
 */

test('Scenario 1 · Always-on tool schema and system instructions stay within compact token budget', (t) => {
  const o = session(t);
  const hooks: Record<string, Function> = {};
  let registeredTool: any;
  createPiExtension({ agentDir: o.workspace })({
    on: (name: string, fn: Function) => (hooks[name] = fn),
    registerTool: (definition: unknown) => (registeredTool = definition),
    registerCommand() {},
  });
  const ctx = { cwd: o.workspace, sessionManager: { getSessionId: () => o.session } };
  hooks.session_start({}, ctx);
  const sections: Record<string, string> = { custom: 'keep' };
  const event = { systemPromptOptions: { sections } };
  const sysResult = hooks.before_agent_start(event, ctx);
  assert.equal(sysResult, undefined);
  assert.equal(event.systemPromptOptions.sections, sections);
  assert.equal(sections.custom, 'keep');
  assert.match(sections['penro-loop'], /history\.txt/);
  assert.ok(registeredTool.promptSnippet && !/\n/.test(registeredTool.promptSnippet));
  assert.ok(Array.isArray(registeredTool.promptGuidelines) && registeredTool.promptGuidelines.length > 0);
  for (const guideline of registeredTool.promptGuidelines) assert.match(guideline, /penro_context/);
  const combinedToolText = registeredTool.description + '\n' + JSON.stringify(registeredTool.parameters);
  const toolTokens = estimateTextTokens(combinedToolText);
  const sysTokens = estimateTextTokens(
    [registeredTool.promptSnippet, ...registeredTool.promptGuidelines, sections['penro-loop']].join('\n'),
  );
  // Previous baseline: tool ~364t, system instructions ~85t; measured after redesign: tool ~411t, system ~120t
  assert.ok(
    toolTokens <= 450,
    `penro_context always-on definition grew too large (~${toolTokens} tokens; previous baseline ~364t, measured ~411t, ceiling 450t)`,
  );
  assert.ok(
    sysTokens <= 150,
    `always-on system instructions grew too large (~${sysTokens} tokens; previous baseline ~85t, measured ~120t, ceiling 150t)`,
  );
  assert.match(registeredTool.description, /Call penro_context alone/i);
  assert.match(registeredTool.description, /omit end_id/i);
  assert.match(registeredTool.description, /text: null/i);
  const props = registeredTool.parameters.properties;
  assert.match(props.queries.description, /1–8 literal phrases/i);
  assert.match(props.queries.description, /omit for "replace"/i);
  assert.match(props.changes.description, /omit for "find"/i);
  for (const field of ['action', 'queries', 'changes']) assert.ok(props[field].description);
  for (const field of ['start_id', 'end_id', 'text', 'correction', 'override'])
    assert.ok(props.changes.items.properties[field].description);
  assert.equal(registeredTool.parameters.additionalProperties, false);
  assert.equal(props.changes.items.additionalProperties, false);
});

test('Scenario 2 · Pi offline replay: 400K window + reserveTokens=36768 + mixed queries/changes 1-turn self-heal', async (t) => {
  const o = session(t);
  const hooks: Record<string, Function> = {};
  const messages: any[] = [];
  let registeredTool: any;
  let core!: PenroLoopType;

  const ctx = {
    cwd: o.workspace,
    model: { provider: 'deepseek', id: 'deepseek-chat', contextWindow: 400000 },
    sessionManager: {
      getSessionId: () => o.session,
      buildSessionProjection: () => ({ messages }),
    },
  };

  createPiExtension({
    preset: 'latest',
    agentDir: o.workspace,
    onCore: (c) => (core = c),
    tokenEstimator: (s) => s.length,
  })({
    on: (name: string, fn: Function) => (hooks[name] = fn),
    getSettings: () => ({ compaction: { enabled: true, reserveTokens: 36768 } }),
    registerTool: (val: unknown) => (registeredTool = val),
    registerCommand() {},
  });

  hooks.session_start({}, ctx);

  // Turn 1: heavy completed work pushing usage to 360K (< Pi's 363,232 native threshold, > Penro urgent line)
  messages.push(
    { role: 'user', content: 'Analyze the full legacy dataset.' },
    { role: 'assistant', content: 'Detailed intermediate dump: ' + 'record '.repeat(3500), usage: { input: 360000, output: 120 } },
    { role: 'user', content: 'Now summarize findings and move to phase 2.' },
  );
  hooks.turn_end({ message: messages[1] }, ctx);
  const preCall = hooks.context({ messages }, ctx).messages;
  assert.match(
    preCall.at(-1).content,
    /Context space is low/i,
    'Penro must emit an urgent notice BEFORE Pi native compaction at 400,000 - 36,768 = 363,232',
  );

  // Turn 2a: Model mistakenly passes queries alongside changes on replace -> actionable error tells it to omit queries
  const targetId = core.find(['Detailed intermediate dump'])[0].id;
  await assert.rejects(
    registeredTool.execute(
      'bad_call',
      { action: 'replace', queries: ['Detailed'], changes: [{ start_id: targetId, text: 'Phase 1 done.' }] },
      null,
      null,
      ctx,
    ),
    /omit "queries" when action is "replace"/,
  );

  // Turn 2b: Model self-heals on the very next call by dropping queries -> replacement commits cleanly
  const okArgs = { action: 'replace', changes: [{ start_id: targetId, text: 'Phase 1 done.' }] };
  messages.push({
    role: 'assistant',
    content: [{ type: 'toolCall', id: 'good_call', name: registeredTool.name, arguments: okArgs }],
    usage: { input: 360500, output: 80 },
  });
  const res = await registeredTool.execute('good_call', okArgs, null, null, ctx);
  messages.push({ role: 'toolResult', toolCallId: 'good_call', content: res.content });
  const after = hooks.context({ messages }, ctx).messages;
  assert.ok(after.some((m: any) => typeof m.content === 'string' && m.content.includes('Phase 1 done.')));
  assert.equal(core.status().local_compaction_count, 1);
  assert.equal(core.status().native_compaction_count, 0);
});

test('Scenario 3 · Windows cross-format archive rereads stay counted across relative and backslash paths', (t) => {
  const o = session(t);
  const loop = new PenroLoop({
    preset: 'latest',
    session: o.session,
    directory: o.directory,
    workspace: o.workspace,
    tokenEstimator: (s) => s.length,
  });

  const builders = [
    (fileName: string) => `cat tool-out\\${fileName}`,
    (fileName: string) => `head -n 20 .\\tool-out\\${fileName}`,
    (fileName: string) => `python -c "open('tool-out\\\\${fileName}').read()"`,
  ];
  const msgs: any[] = [{ id: 'u0', role: 'user', content: 'Inspect offloaded logs on Windows' }];
  builders.forEach((buildCmd, idx) => {
    const saved = loop.maybeOffloadToolOutput({
      toolName: 'bash',
      command: `dir part_${idx}`,
      text: `payload_${idx} `.repeat(6000),
    });
    assert.ok(saved, `large bash output #${idx} should offload`);
    const fileName = saved.file.split(/[\\/]/).at(-1)!;
    const command = buildCmd(fileName);
    const callId = `c${idx}`;
    msgs.push(
      {
        id: `a${idx}`,
        role: 'assistant',
        content: [{ type: 'tool_call', name: 'bash', arguments: { command } }],
        calls: [callId],
        callContents: { [callId]: `bash ${JSON.stringify({ command })}` },
      },
      { id: `r${idx}`, role: 'toolResult', content: 'ok', resultFor: callId },
    );
    loop.sync(msgs);
    loop.buildTransientNotice(false);
  });

  assert.equal(loop.status().offload_reread_count, 3, 'all three Windows backslash reread shapes must be counted');
});

test('Scenario 4 · DSH offline plugin registration exposes freeze/unfreeze and actionable tool validation', async (t) => {
  const { workspace, directory } = session(t);
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const ctx: any = {
    on: () => () => {},
    inject: (_deps: string[], fn: (c: any) => void) => fn(ctx),
    effect: (fn: () => any) => fn(),
    systemPrompt: { section: () => () => {} },
    tools: { register: (def: any) => { tools.set(def.name, def); return () => {}; } },
    commands: { register: (def: any) => { commands.set(def.name, def); return () => {}; } },
    webServer: { register: () => () => {} },
  };
  createDshPlugin({ dshHome: directory }).apply(ctx);
  assert.ok(tools.has('penro_context'), 'DSH plugin must register penro_context');
  assert.ok(commands.has('penro'), 'DSH plugin must register /penro command');
  const penroTool = tools.get('penro_context');
  const fakeSession: any = {
    id: 'scenario-dsh-1',
    header: { id: 'scenario-dsh-1', cwd: workspace },
    surface: { nodes: [] },
    requestContext: () => ({ provider: 'mock', model: 'deepseek-v4-flash', contextWindow: 400000 }),
    requestHeader: () => ({ config: { provider: 'mock', model: 'deepseek-v4-flash' } }),
    readEvents: async () => [],
    snapshotEvents: () => [],
    append: () => {},
  };
  await assert.rejects(
    penroTool.execute(
      { action: 'replace', queries: ['oops'], changes: [{ start_id: 'r000001', text: 'x' }] },
      { callId: 'call1', agent: { session: fakeSession, options: { provider: 'mock', model: 'deepseek-v4-flash' } } },
    ),
    /omit "queries" when action is "replace"/,
  );
  // Exercise /penro freeze -> replace blocked -> /penro unfreeze
  const penroCmd = commands.get('penro');
  const agent = { session: fakeSession, options: { provider: 'mock', model: 'deepseek-v4-flash' } };
  await penroCmd.handler({ agent, rawInput: 'freeze' });
  await assert.rejects(
    penroTool.execute(
      { action: 'replace', changes: [{ start_id: 'r000001', text: 'x' }] },
      { callId: 'call2', agent },
    ),
    /frozen/i,
  );
  await penroCmd.handler({ agent, rawInput: 'unfreeze' });
  const afterUnfreeze = await penroTool.execute(
    { action: 'find', queries: ['anything'] },
    { callId: 'call3', agent },
  );
  assert.equal(afterUnfreeze.status, 'context_lookup', 'find must work cleanly after /penro unfreeze');
  await assert.rejects(
    penroTool.execute(
      { action: 'replace', changes: [{ start_id: 'r000001', text: 'x' }] },
      { callId: 'call4', agent },
    ),
    (err: Error) => !/frozen/i.test(err.message),
    'unfrozen session must no longer fail with frozen guard',
  );
});

test('Scenario 5 · Multi-scale window & reserve matrix (128K, 272K, 400K, 500K, 1M) matches exact usableWindow', (t) => {
  const matrix = [
    { window: 128000, reserve: 16384 },
    { window: 272000, reserve: 16384 },
    { window: 400000, reserve: 36768 },
    { window: 500000, reserve: 40000 },
    { window: 1000000, reserve: 65536 },
  ];
  for (const { window, reserve } of matrix) {
    const o = session(t);
    const hooks: Record<string, Function> = {};
    let core!: PenroLoopType;
    const hostThreshold = window - reserve;
    const nearThreshold = hostThreshold - 3000;
    const messages: any[] = [
      { role: 'user', content: `Task on ${window}` },
      { role: 'assistant', content: 'work '.repeat(3000), usage: { input: nearThreshold, output: 100 } },
      { role: 'user', content: 'Continue' },
    ];
    const ctx = {
      cwd: o.workspace,
      model: { provider: 'mock', id: `model-${window}`, contextWindow: window },
      sessionManager: { getSessionId: () => `${o.session}-${window}`, buildSessionProjection: () => ({ messages }) },
    };
    createPiExtension({
      preset: 'latest',
      agentDir: o.workspace,
      onCore: (c) => (core = c),
      tokenEstimator: (s) => s.length,
    })({
      on: (name: string, fn: Function) => (hooks[name] = fn),
      getSettings: () => ({ compaction: { enabled: true, reserveTokens: reserve } }),
      registerTool() {},
      registerCommand() {},
    });
    hooks.session_start({}, ctx);
    hooks.turn_end({ message: messages[1] }, ctx);
    const out = hooks.context({ messages }, ctx).messages;
    // Exact usableWindow assertion (catches even a 1-token reserve mismatch)
    assert.equal(
      (core as any).engine.policy.cfg.usableWindow,
      hostThreshold,
      `Matrix case ${window}/${reserve} must set exact usableWindow=${hostThreshold}`,
    );
    assert.match(
      out.at(-1).content,
      /Context space is low/i,
      `Matrix case ${window}/${reserve} (host threshold ${hostThreshold}) must trigger Penro urgent notice at ${nearThreshold}`,
    );
  }
});

test('Scenario 6 · Scaling guard: long-session sync and repeated-fold depth scale sub-quadratically', (t) => {
  const measureRepeatedFoldMs = (depth: number) => {
    const o = session(t);
    const loop = new PenroLoop({
      preset: 'latest',
      session: `${o.session}-d${depth}`,
      directory: `${o.directory}-d${depth}`,
      workspace: o.workspace,
      usableWindow: 450000,
      tokenEstimator: (s) => Math.ceil(s.length / 4),
    });
    const history: any[] = [
      { id: 'fu0', role: 'user', content: 'Seed' },
      { id: 'fa0', role: 'assistant', content: 'Initial detailed work '.repeat(40) },
      { id: 'fu1', role: 'user', content: 'Keep going' },
    ];
    loop.sync(history);
    for (let d = 1; d <= depth; d++) {
      const target = loop.view()[0].id;
      loop.replace([{ start_id: target, text: `Folded summary depth ${d}` }]);
      history.push(
        { id: `fa${d}`, role: 'assistant', content: `Work ${d} ` + 'data '.repeat(20) },
        { id: `fu${d + 1}`, role: 'user', content: `Next ${d}` },
      );
      loop.sync(history);
    }
    const start = performance.now();
    for (let i = 0; i < 15; i++) loop.sync(history);
    return (performance.now() - start) / 15;
  };

  // 1) Long-session steady-state hot-path check (240 messages)
  const longSess = session(t);
  const longLoop = new PenroLoop({
    preset: 'latest',
    session: `${longSess.session}-long`,
    directory: `${longSess.directory}-long`,
    workspace: longSess.workspace,
    usableWindow: 450000,
    tokenEstimator: (s) => Math.ceil(s.length / 4),
  });
  const longHistory: any[] = [{ id: 'lu0', role: 'user', content: 'Long kickoff' }];
  for (let i = 1; i <= 100; i++) {
    longHistory.push(
      { id: `la${i}`, role: 'assistant', content: `Step ${i} notes: ` + 'detail '.repeat(30) },
      { id: `lu${i}`, role: 'user', content: `Follow-up ${i}` },
    );
  }
  longLoop.sync(longHistory);
  const longStart = performance.now();
  for (let i = 101; i <= 120; i++) {
    longHistory.push(
      { id: `la${i}`, role: 'assistant', content: `Inc ${i}: ` + 'result '.repeat(25) },
      { id: `lu${i}`, role: 'user', content: `Next ${i}` },
    );
    longLoop.sync(longHistory);
    longLoop.recordUsage({ input: 20000 + i * 200, output: 120, cached: 18000 + i * 180 });
    longLoop.buildTransientNotice(true);
  }
  const longAvgMs = (performance.now() - longStart) / 20;
  assert.ok(longAvgMs < 50, `Long-session hot path regressed: ${longAvgMs.toFixed(2)} ms/step`);

  // 2) Relative scaling ratio (4x fold depth: 10 -> 40) stays well below quadratic 16x blowup
  const smallMs = measureRepeatedFoldMs(10);
  const largeMs = measureRepeatedFoldMs(40);
  assert.ok(
    largeMs < Math.max(smallMs * 8, 25),
    `Repeated-fold sync scaled super-linearly: depth 10=${smallMs.toFixed(2)}ms vs depth 40=${largeMs.toFixed(2)}ms`,
  );
});
