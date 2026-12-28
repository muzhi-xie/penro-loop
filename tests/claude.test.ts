import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { delimiter, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import test, { type TestContext } from 'node:test';
import {
  createAnthropicProxy, readRuntimeFile, writeRuntimeFile, type AnthropicProxyOptions,
} from '../integrations/anthropic-proxy.ts';
import {
  generatePluginFiles, installClaudePlugin, resolveUpstreamUrl, runClaudeCli, uninstallClaudePlugin,
} from '../integrations/claude-cli.ts';
import { handleClaudeHook, type HookClientOptions } from '../integrations/claude-hooks.ts';
import type { PenroLoop } from '../src/spi.ts';
import { session } from './session.ts';

const host = '127.0.0.1';
const penro = 'mcp__penro__penro_context';
const external = 'mcp__files__list';
const sessionId = 'sample';
const ids = { session_id: sessionId, tool_use_id: 'call' };
const base = { proxyUrl: 'https://proxy.invalid', controlToken: 'test' };
const manifest = '.claude-plugin/plugin.json';
const paths = [manifest, '.mcp.json', 'hooks/hooks.json', 'commands/penro.md', 'skills/penro-loop/SKILL.md', 'README.md'];
const read = (path: string) => readFileSync(path, 'utf8');
function assertMode(path: string, expected: number) {
  const stat = statSync(path);
  assert.ok(stat.isFile() || stat.isDirectory());
  if (process.platform !== 'win32') assert.equal(stat.mode & 0o777, expected);
}

function cleanEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  if (process.platform === 'win32') {
    for (const key of ['SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE']) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
  }
  return { ...env, ...extra };
}

function writeFakeClaude(dir: string, body: string) {
  if (process.platform === 'win32') {
    writeFileSync(join(dir, 'claude.mjs'), body);
    writeFileSync(join(dir, 'claude.cmd'),
      `@echo off\r\n"${process.execPath}" "%~dp0claude.mjs" %*\r\nexit /b %ERRORLEVEL%\r\n`);
  } else {
    writeFileSync(join(dir, 'claude'), '#!/usr/bin/env node\n' + body, { mode: 0o700 });
  }
}

function directories(t: TestContext) {
  const { workspace } = session(t);
  const stateDir = join(workspace, 'state');
  return {
    workspace, stateDir, pluginDir: join(workspace, "one user's plugin"), settingsPath: join(workspace, 'settings.json'),
    runtimeFile: join(stateDir, 'runtime.json'),
  };
}

async function fixture(t: TestContext, config: Pick<AnthropicProxyOptions,
  'contextWindow' | 'reserveTokens' | 'fetchImpl'> = {}) {
  const dirs = directories(t);
  const { workspace, stateDir, runtimeFile } = dirs;
  mkdirSync(stateDir);
  let core!: PenroLoop;
  let sessionKey!: string;
  const proxy = createAnthropicProxy({
    host, port: 0, storageDir: stateDir, workspace, upstreamUrl: 'https://upstream.invalid',
    fetchImpl: async () => Response.json({ type: 'message', content: [], usage: { input_tokens: 84 } }),
    ...config,
    onCore(key, value) { sessionKey = key; core = value; },
  });
  t.after(() => proxy.stop());
  const { url } = await proxy.start();
  const options = { proxyUrl: url, controlToken: proxy.controlToken };
  writeRuntimeFile(runtimeFile, { url, token: proxy.controlToken, pid: process.pid });
  function messages(content = 'current request', stream = false, signal?: AbortSignal) {
    return fetch(url + '/v1/messages', {
      method: 'POST', signal, headers: { 'x-claude-code-session-id': sessionId },
      body: JSON.stringify({
        model: 'test', tools: [{ name: penro }], messages: [{ role: 'user', content }], stream,
      }),
    });
  }
  async function send(content?: string, stream?: boolean, expectedStatus = 200) {
    const response = await messages(content, stream);
    assert.equal(response.status, expectedStatus);
    await response.text();
  }
  await send();
  assert.ok(core);
  return { ...dirs, options, proxy, core, sessionKey, url, send, messages };
}

function recorder(result: unknown = { ok: true }) {
  const calls: { url: string; method?: string; authorization: string | null; body: unknown }[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    calls.push({
      url: String(url), method: init?.method, authorization: new Headers(init?.headers).get('authorization'),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    return Response.json(result);
  };
  return { calls, options: { ...base, fetchImpl } };
}

test('SessionStart supplies compact context only for a healthy proxy', async (t) => {
  const { options, proxy } = await fixture(t);
  const output = await handleClaudeHook('session-start', {}, options);
  const detail = output.hookSpecificOutput as { hookEventName: string; additionalContext: string };
  assert.equal(detail.hookEventName, 'SessionStart');
  assert.match(detail.additionalContext, /penro_context.*"find".*"replace" alone.*<penro_directory>/);
  assert.ok(detail.additionalContext.length < 350);
  assert.doesNotMatch(detail.additionalContext, /Session ID/);
  const identified = await handleClaudeHook('session-start', ids, options);
  assert.match((identified.hookSpecificOutput as typeof detail).additionalContext, /Session ID: sample\./);
  await proxy.stop();
  assert.deepEqual(await handleClaudeHook('session-start', {}, options), {});
});

test('hooks fail open for invalid JSON, transport errors, timeouts and non-success responses', async (t) => {
  const transports: (typeof fetch)[] = [
    async () => new Response('not json'),
    async () => { throw Error('offline'); },
    async () => new Promise<Response>(() => {}),
    async () => Response.json({ offloaded: true, preview: 'bad' }, { status: 503 }),
  ];
  for (const fetchImpl of transports) {
    const options: HookClientOptions = { ...base, fetchImpl, timeoutMs: 10 };
    assert.deepEqual(await handleClaudeHook('session-start', {}, options), {});
    assert.deepEqual(await handleClaudeHook('pre-compact', { ...ids, trigger: 'auto' }, options), {});
    assert.deepEqual(await handleClaudeHook('post-tool-use', { tool_name: external, tool_response: 'x' }, options), {});
  }
  const server = createServer(() => {});
  t.after(() => { server.closeAllConnections(); server.close(); });
  server.listen(0, host);
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const proxyUrl = 'http://' + host + ':' + address.port;
  assert.deepEqual(await handleClaudeHook('session-start', {}, { ...base, proxyUrl, timeoutMs: 20 }), {});
});

test('PreToolUse binds only identified Penro calls and authenticates to the control route', async () => {
  const { calls, options } = recorder();
  for (const input of [
    { ...ids, tool_name: external }, { ...ids, tool_name: 'Read' }, { ...ids, tool_name: penro, session_id: ' ' },
    { session_id: sessionId, tool_name: penro }, { ...ids, tool_name: penro },
  ]) assert.deepEqual(await handleClaudeHook('pre-tool-use', input, options), {});
  assert.deepEqual(calls, [{
    url: base.proxyUrl + '/_penro/bind-call', method: 'POST', authorization: 'Bearer ' + base.controlToken,
    body: { sessionId, callId: ids.tool_use_id },
  }]);
});

test('PostToolUse replaces only large external MCP results and preserves archived text', async (t) => {
  const { options, core } = await fixture(t);
  const text = 'long output\n'.repeat(20000);
  const input = { ...ids, tool_name: external, tool_response: { content: [{ type: 'text', text }] } };
  const output = await handleClaudeHook('post-tool-use', input, options);
  const detail = output.hookSpecificOutput as { hookEventName: string; updatedMCPToolOutput: string };
  assert.equal(detail.hookEventName, 'PostToolUse');
  assert.ok(detail.updatedMCPToolOutput.length < text.length);
  const file = detail.updatedMCPToolOutput.match(/tool-out[\\/]t\d+\.\w+/);
  assert.ok(file);
  assert.equal(read(join(core.archive, file[0])), text);
  assert.deepEqual(await handleClaudeHook('post-tool-use', { ...input, tool_response: 'short' }, options), {});
  const ignored = recorder({ offloaded: true, preview: 'wrong' });
  for (const tool_name of [penro, 'Bash', 'Read', 'penro_context'])
    assert.deepEqual(await handleClaudeHook('post-tool-use', { ...input, tool_name }, ignored.options), {});
  await handleClaudeHook('post-tool-use', { ...input, tool_response: '' }, ignored.options);
  const link = { type: 'resource_link', uri: 'file:///demo' };
  const block = { type: 'text', text };
  for (const media of [
    link, [link], [block, link], { content: [block, link] }, { nested: [link] },
    [block, { type: 'resource', uri: 'file:///demo' }], { content: [block], structuredContent: { value: 1 } },
    { structuredContent: { value: 1 } }, [], { content: [] }, [block, { value: 7 }],
    { content: [{ value: 7 }] }, [{ type: 'text', text: 7 }], [{ type: 'unknown', text }],
    { content: [{ type: 'image', data: 'abc' }, { type: 'text', text }] },
    [{ type: 'audio', data: 'abc' }, { type: 'text', text }],
    { content: [{ type: 'resource', uri: 'file:///demo' }, { type: 'text', text }] },
  ]) assert.deepEqual(await handleClaudeHook('post-tool-use', { ...input, tool_response: media }, ignored.options), {});
  assert.equal(ignored.calls.length, 0);
});

test('PostToolUse serializes visible blocks and forwards both forms of error indicator', async () => {
  const { options, calls } = recorder({ offloaded: false });
  const blocks = [{ type: 'text', text: 'line' }, 'next'];
  const cases = [
    { tool_response: blocks, is_error: true }, { tool_response: { content: blocks, isError: true } },
    { tool_response: { value: 7 } }, { tool_response: 'plain' },
  ];
  for (const item of cases)
    assert.deepEqual(await handleClaudeHook('post-tool-use', { ...ids, tool_name: external, ...item }, options), {});
  const expected = ['line\nnext', 'line\nnext', '{"value":7}', 'plain'];
  assert.deepEqual(calls.map((call) => call.body), expected.map((value, i) => ({
    sessionId, callId: ids.tool_use_id, toolName: external, text: value, isError: i < 2,
  })));
  for (const call of calls) assert.equal(call.url, base.proxyUrl + '/_penro/offload');
  const invalid = recorder({ offloaded: true, preview: 1 });
  assert.deepEqual(await handleClaudeHook('post-tool-use', { tool_name: external, tool_response: 'x' }, invalid.options), {});
});

test('PreCompact checks only automatic requests, strictly below the floored threshold', async () => {
  const input = { session_id: 'a b&c', trigger: 'auto' };
  const block = { decision: 'block', reason: 'Penro Loop projected context is still below the compaction threshold.' };
  const skipped = recorder();
  for (const change of [{ trigger: 'manual' }, { session_id: '' }, { session_id: ' ' }, { trigger: undefined }])
    assert.deepEqual(await handleClaudeHook('pre-compact', { ...input, ...change }, skipped.options), {});
  assert.equal(skipped.calls.length, 0);
  for (const usableWindow of [101, 128000, 184_000, 1000000]) {
    const threshold = Math.floor(usableWindow * 0.85);
    for (const value of [threshold - 1, threshold, threshold + 1]) {
      const { options, calls } = recorder({ telemetry: { lastUsage: { input: value } } });
      const config = usableWindow === 184_000 ? options : { ...options, usableWindow };
      assert.deepEqual(await handleClaudeHook('pre-compact', input, config), value < threshold ? block : {});
      assert.equal(calls[0].url, base.proxyUrl + '/_penro/status?sessionId=a%20b%26c');
      assert.equal(calls[0].method, 'GET');
      assert.equal(calls[0].authorization, 'Bearer ' + base.controlToken);
    }
  }
  for (const data of [{}, { frozen: true, telemetry: { lastUsage: { input: 1 } } },
    { telemetry: { lastUsage: { input: '1' } } }])
    assert.deepEqual(await handleClaudeHook('pre-compact', input, recorder(data).options), {});
});

test('PreCompact checks projection safety and validates custom thresholds', async () => {
  const input = { ...ids, trigger: 'auto' };
  const telemetry = { lastUsage: { input: 50 } };
  const { options } = recorder({ telemetry, usableWindow: 100 });
  for (const compactBlockRatio of [0, -1, 1, 2, NaN, Infinity, 0.5])
    assert.deepEqual(await handleClaudeHook('pre-compact', input, { ...options, compactBlockRatio }), {});
  assert.equal((await handleClaudeHook('pre-compact', input, { ...options, compactBlockRatio: 0.51 })).decision, 'block');
  for (const flags of [{ conflicted: true }, { projectionActive: false }, { contextLimitError: true }, { usageFresh: false }]) {
    const mock = recorder({ telemetry, ...flags });
    assert.deepEqual(await handleClaudeHook('pre-compact', input, mock.options), {});
  }
});

for (const contextWindow of [128_000, 200_000, 400_000, 1_000_000]) {
  test('PreCompact allows recovery until a projected success at window ' + contextWindow, async (t) => {
    const success = () => Response.json({ usage: { input_tokens: 500 } });
    let reply: typeof fetch = async () => success();
    const f = await fixture(t, {
      contextWindow, reserveTokens: 0,
      fetchImpl: (url, init) => reply(url, init),
    });
    const compact = () => handleClaudeHook('pre-compact', { ...ids, trigger: 'auto' }, f.options);
    const status = () => f.proxy.status(f.sessionKey);
    assert.equal(status().usageFresh, true);
    assert.equal((await compact()).decision, 'block');
    reply = async () => Response.json({ error: { message: 'prompt is too long' } }, { status: 400 });
    await f.send('current request', false, 400);
    async function assertAllowsRecovery() {
      const { usageFresh, projectionActive, contextLimitError } = status();
      assert.deepEqual({ usageFresh, projectionActive, contextLimitError }, {
        usageFresh: false, projectionActive: false, contextLimitError: true,
      });
      const { telemetry } = await (await fetch(f.url + '/_penro/status?sessionId=' + sessionId, {
        headers: { authorization: 'Bearer ' + f.proxy.controlToken },
      })).json();
      assert.equal(telemetry.lastUsage.input, 500);
      assert.equal(telemetry.requests, 1);
      assert.deepEqual(await compact(), {});
    }
    await assertAllowsRecovery();

    const usageFrame = 'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},' +
      '"usage":{"input_tokens":900}}\n\n';
    const headers = { 'content-type': 'text/event-stream' };
    reply = async () => new Response(usageFrame + 'event: error\ndata: {"message":"stream failed"}\n\n', { headers });
    await f.send('current request', true);
    await assertAllowsRecovery();

    reply = async () => Response.json({ type: 'message', content: [] });
    await f.send();
    await assertAllowsRecovery();

    const cancellation = new EventTarget();
    const aborted = once(cancellation, 'abort');
    reply = async (_, init) => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(usageFrame));
        init!.signal!.addEventListener('abort', () => {
          try {
            controller.close();
          } catch {
            // Stream cancellation can close the controller first.
          }
          cancellation.dispatchEvent(new Event('abort'));
        }, { once: true });
      },
    }), { headers });
    const cancel = new AbortController();
    const partial = await f.messages('current request', true, cancel.signal);
    assert.equal(partial.status, 200);
    const reader = partial.body!.getReader();
    try {
      assert.equal((await reader.read()).done, false);
    } finally {
      cancel.abort();
    }
    await aborted;
    await assertAllowsRecovery();

    reply = async () => Response.json({ usage: { input_tokens: 700 } });
    await f.send();
    assert.equal(f.core.status().input, 700);
    assert.equal(status().usageFresh, true);
    assert.equal(status().projectionActive, true);
    assert.equal(status().contextLimitError, false);
    assert.equal((await compact()).decision, 'block');

    const response = await fetch(f.url + '/v1/messages', {
      method: 'POST',
      headers: { 'x-claude-code-session-id': sessionId, 'x-penro-stream-id': String(status().streamKey) },
      body: JSON.stringify({ tools: [{ name: penro }], messages: [{ role: 'user', content: 'different' }] }),
    });
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(status().conflicted, true);
    assert.equal(status().projectionActive, false);
    assert.deepEqual(await compact(), {});
  });
}

test('PreCompact uses the live proxy window after reserves unless explicitly overridden', async (t) => {
  let tokens = 95_000;
  const f = await fixture(t, {
    contextWindow: 128000, reserveTokens: 16000,
    fetchImpl: async () => Response.json({ type: 'message', content: [], usage: { input_tokens: tokens } }),
  });
  const input = { ...ids, trigger: 'auto' };
  assert.equal(f.proxy.status(f.sessionKey).usableWindow, 112_000);
  assert.equal((await handleClaudeHook('pre-compact', input, f.options)).decision, 'block');
  tokens = 96_000;
  await f.send();
  assert.equal(f.core.status().input, tokens);
  assert.deepEqual(await handleClaudeHook('pre-compact', input, f.options), {});
  const override = { ...f.options, usableWindow: 184_000 };
  assert.equal((await handleClaudeHook('pre-compact', input, override)).decision, 'block');
  for (const usableWindow of [0, -1, '112000', null]) {
    const mock = recorder({ usableWindow, telemetry: { lastUsage: { input: tokens } } });
    assert.equal((await handleClaudeHook('pre-compact', input, mock.options)).decision, 'block');
  }
});

test('hooks and CLI control the main stream without moving a subagent tool call', async (t) => {
  const stream = [
    { type: 'message_start', message: { usage: { input_tokens: 170_000 } } },
    { type: 'content_block_start', content_block: { type: 'tool_use', name: penro, id: ids.tool_use_id, input: {} } },
    { type: 'message_stop' },
  ].map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join('');
  const f = await fixture(t, {
    fetchImpl: async (_, init) => JSON.parse(String(init?.body)).stream
      ? new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
      : Response.json({ usage: { input_tokens: 84 } }),
  });
  await f.send('subagent request', true);
  const invoke = cli(f);
  const status = await invoke('proxy', 'status', '--session-id', sessionId);
  assert.equal(status.code, 0, status.error);
  assert.equal(JSON.parse(status.output).sessionKey, f.sessionKey);
  assert.equal((await handleClaudeHook('pre-compact', { ...ids, trigger: 'auto' }, f.options)).decision, 'block');
  assert.deepEqual(await handleClaudeHook('post-compact', ids, f.options), {});
  assert.equal(f.core.status().native_compaction_count, 1);

  // The hook fails open, so check the actual control response as well as the lookup.
  let bindingStatus: number | undefined;
  const fetchImpl: typeof fetch = async (url, init) => {
    const response = await fetch(url, init);
    bindingStatus = response.status;
    return response;
  };
  assert.deepEqual(await handleClaudeHook('pre-tool-use', { ...ids, tool_name: penro }, { ...f.options, fetchImpl }), {});
  assert.equal(bindingStatus, 200);
  const lookup = f.proxy.handleToolCall({ action: 'find', callId: ids.tool_use_id, queries: ['subagent'] });
  assert.match(lookup.text, /subagent request/);
  const freeze = await invoke('proxy', 'freeze', '--session-id', sessionId);
  assert.equal(freeze.code, 0, freeze.error);
  assert.equal(f.proxy.status(f.sessionKey).frozen, true);
});

test('PostCompact increments native compaction exactly once on the live proxy', async (t) => {
  const { core, options } = await fixture(t);
  assert.equal(core.status().native_compaction_count, 0);
  assert.deepEqual(await handleClaudeHook('post-compact', ids, options), {});
  assert.equal(core.status().native_compaction_count, 1);
  const { calls, options: mock } = recorder();
  await handleClaudeHook('post-compact', {}, mock);
  assert.equal(calls[0].url, base.proxyUrl + '/_penro/native-compact');
  assert.deepEqual(calls[0].body, {});
});

test('relative hook entry reads stdin, resolves runtime, accepts window overrides and fails open', async (t) => {
  const { runtimeFile, proxy, url } = await fixture(t);
  async function invoke(raw: string, args: string[], env: NodeJS.ProcessEnv = {}) {
    const child = spawn(process.execPath, ['integrations/claude-hooks.ts', ...args], { env: cleanEnv(env) });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdin.end(raw);
    const [code] = await once(child, 'close');
    assert.equal(code, 0, stderr);
    assert.ok(!stdout.includes(proxy.controlToken));
    assert.ok(stdout.endsWith('\n'));
    return JSON.parse(stdout);
  }
  const args = ['session-start', '--runtime-file', runtimeFile];
  assert.equal((await invoke('{}', args)).hookSpecificOutput.hookEventName, 'SessionStart');
  assert.deepEqual(await invoke('{bad', args), {});
  assert.deepEqual(await invoke('', args), {});
  assert.deepEqual(await invoke('{}', ['session-start']), {});
  const input = JSON.stringify({ ...ids, trigger: 'auto' });
  const env = { PENRO_RUNTIME_FILE: runtimeFile };
  const direct = { PENRO_PROXY_URL: url, PENRO_CONTROL_TOKEN: proxy.controlToken };
  const override = await invoke(input, ['pre-compact', '--runtime-file', runtimeFile + '.missing'], direct);
  assert.equal(override.decision, 'block');
  assert.equal((await invoke(input, ['pre-compact', '--usable-window', '100'], env)).decision, 'block');
  assert.deepEqual(await invoke(input, ['pre-compact', '--usable-window', '90'], env), {});
});

function shellArgs(command: string) {
  const tokens = [...command.matchAll(/(?:'[^']*'|\\'|[^\s'\\])+|\s+/gy)].map(([token]) => token);
  assert.equal(tokens.join(''), command);
  return tokens.filter((token) => !/^\s+$/.test(token))
    .map((token) => token.replace(/'([^']*)'|\\'/g, (_, quoted: string | undefined) => quoted ?? "'"));
}

test('plugin files are deterministic, use a top-level server map and quote every path for the shell', () => {
  const options = {
    nodePath: "node user's bin", mcpEntryPath: 'server path/mcp.js',
    hooksEntryPath: "dir's hooks/entry.js", runtimeFile: "one user's $state/runtime.json",
  };
  const files = generatePluginFiles(options);
  assert.deepEqual(files, generatePluginFiles(options));
  assert.deepEqual(Object.keys(files), paths);
  assert.deepEqual(JSON.parse(files[manifest]), {
    name: 'penro-loop', version: '1.2.1', author: { name: 'Penro Loop' },
    description: 'Cache-economic context self-management for Claude Code via local chaining proxy and MCP.',
    repository: 'https://github.com/muzhi-xie/penro-loop', license: 'Apache-2.0',
    keywords: ['context-management', 'kv-cache', 'mcp', 'claude-code'], mcpServers: './.mcp.json',
  });
  assert.deepEqual(JSON.parse(files['.mcp.json']), {
    penro: { command: options.nodePath, args: [options.mcpEntryPath], env: { PENRO_RUNTIME_FILE: options.runtimeFile } },
  });
  const { hooks } = JSON.parse(files['hooks/hooks.json']);
  const events = [
    ['SessionStart', 'session-start', undefined], ['PreToolUse', 'pre-tool-use', 'mcp__.*__penro_context'],
    ['PostToolUse', 'post-tool-use', 'mcp__.*'], ['PreCompact', 'pre-compact', ''], ['PostCompact', 'post-compact', ''],
  ] as const;
  assert.deepEqual(Object.keys(hooks), events.map(([name]) => name));
  for (const [name, event, matcher] of events) {
    const [registration] = hooks[name];
    assert.equal(registration.matcher, matcher);
    const [hook] = registration.hooks;
    assert.equal(hook.type, 'command');
    assert.equal(hook.timeout, 5);
    assert.deepEqual(shellArgs(hook.command),
      [options.nodePath, options.hooksEntryPath, event, '--runtime-file', options.runtimeFile]);
  }
  assert.match(files['commands/penro.md'], /^---\ndescription: .+\n---/);
  const skill = files['skills/penro-loop/SKILL.md'];
  assert.match(skill, /^---\nname: penro-loop\ndescription: .+\n---/);
  assert.ok(skill.split(/\s+/).length < 180);
  assert.match(files['commands/penro.md'], /penro-claude proxy status --runtime-file/);
  assert.match(skill, /penro-claude proxy freeze --runtime-file/);
  assert.match(files['README.md'], /install.*proxy start.*freeze.*unfreeze.*uninstall/s);
  assert.match(files['README.md'], /fixed .*--port.*proxy start.*--write-settings/s);
  assert.match(files['README.md'], /--write-settings.*claude --plugin-dir .*MCP tools and hooks.*penro-claude run/s);
});

test('generated commands and skill run the specified CLI with the configured runtime', () => {
  const nodePath = "node user's bin";
  const cliEntryPath = "one user's tools/claude-cli.js";
  const runtimeFile = "one user's $state/runtime.json";
  const files = generatePluginFiles({
    nodePath, cliEntryPath, runtimeFile, mcpEntryPath: 'mcp.js', hooksEntryPath: 'hooks.js',
  });
  const skill = files['skills/penro-loop/SKILL.md'];
  assert.match(skill, /^---\nname: penro-loop\ndescription: .+\n---\n/);
  assert.ok(skill.split(/\s+/).length < 180);
  function commands(text: string) {
    assert.match(text, /Session ID from SessionStart/);
    return [...text.matchAll(/`([^`]+ proxy [^`]+)`/g)].map((match) =>
      shellArgs(match[1].replace('<session-id>', sessionId)));
  }
  const expected = (action: string) => [nodePath, cliEntryPath, 'proxy', ...action.split(' '), '--runtime-file', runtimeFile];
  const selected = (action: string) => [...expected(action), '--session-id', sessionId];
  const common = [expected('status'), selected('status'), selected('freeze'), selected('unfreeze'), selected('preset latest')];
  assert.deepEqual(commands(files['commands/penro.md']), [...common, expected('doctor')]);
  assert.deepEqual(commands(skill), common);
});

test('fresh settings installs discard stale backup data without an active install state', async (t) => {
  const dirs = directories(t);
  mkdirSync(dirs.stateDir);
  const backup = join(dirs.stateDir, 'settings.backup.json');
  const original = { env: { ANTHROPIC_BASE_URL: 'https://current.invalid' }, theme: 'dark' };
  const source = JSON.stringify(original, null, 4) + '\n';
  for (const existing of [false, true]) {
    if (existing) writeFileSync(dirs.settingsPath, source);
    writeFileSync(backup, '{"env":{"ANTHROPIC_BASE_URL":"https://stale.invalid"}}');
    installClaudePlugin({ ...dirs, writeSettings: true, proxyUrl: base.proxyUrl });
    if (existing) {
      assert.equal(read(backup), source);
      assertMode(backup, 0o600);
    }
    await uninstallClaudePlugin(dirs);
    assert.deepEqual(JSON.parse(read(dirs.settingsPath)), existing ? original : {});
  }
});

test('install saves private original settings once and uninstall preserves subsequent unrelated edits', async (t) => {
  const dirs = directories(t);
  const { settingsPath, stateDir, pluginDir, runtimeFile } = dirs;
  const original = {
    env: { ANTHROPIC_BASE_URL: 'https://prior.invalid/api/', EXTRA: 'keep' },
    permissions: { allow: ['Read'] }, enabled: false,
  };
  const source = JSON.stringify(original, null, 4) + '\n';
  writeFileSync(settingsPath, source);
  const backup = join(stateDir, 'settings.backup.json');
  const state = join(stateDir, 'install-state.json');
  const first = installClaudePlugin({ ...dirs, writeSettings: true, proxyUrl: base.proxyUrl });
  assert.deepEqual(first, { pluginDir, runtimeFile, files: paths, settingsModified: true });
  assertMode(stateDir, 0o700);
  for (const path of [backup, state, settingsPath]) assertMode(path, 0o600);
  assert.equal(read(backup), source);
  for (const path of paths) assert.ok(existsSync(join(pluginDir, path)));
  const mcp = JSON.parse(read(join(pluginDir, '.mcp.json'))).penro;
  assert.equal(mcp.env.PENRO_RUNTIME_FILE, runtimeFile);
  assert.ok(mcp.args[0].endsWith(import.meta.url.endsWith('.ts') ? 'mcp.ts' : 'mcp.js'));
  const changed = JSON.parse(read(settingsPath));
  assert.deepEqual(changed, { ...original, env: { ...original.env, ANTHROPIC_BASE_URL: base.proxyUrl } });
  writeFileSync(settingsPath, JSON.stringify({ ...changed, newSetting: 42 }));
  const url = 'https://second.invalid';
  writeRuntimeFile(runtimeFile, { url, pid: process.pid, token: 'test' });
  installClaudePlugin({ ...dirs, writeSettings: true });
  assert.equal(JSON.parse(read(settingsPath)).env.ANTHROPIC_BASE_URL, url);
  assert.equal(installClaudePlugin(dirs).settingsModified, true);
  assert.equal(read(backup), source);
  const saved = JSON.parse(read(state));
  assert.equal(saved.previousBaseUrl, original.env.ANTHROPIC_BASE_URL);
  assert.equal(saved.hadBaseUrl, true);
  assert.equal(saved.settingsPath, settingsPath);
  assert.deepEqual(await uninstallClaudePlugin({ stateDir, stopProxy: false }),
    { removedPlugin: true, restoredSettings: true, stoppedProxy: false });
  assert.deepEqual(JSON.parse(read(settingsPath)), { ...original, newSetting: 42 });
  assert.ok(existsSync(runtimeFile));
  assert.ok(!existsSync(pluginDir));
  assert.ok(!existsSync(state));
});

test('uninstall removes only the env keys created by install, including across fresh install cycles', async (t) => {
  const dirs = directories(t);
  const options = { ...dirs, writeSettings: true, proxyUrl: base.proxyUrl };
  for (const original of [undefined, { theme: 'dark' }, { env: {} }, { env: { OTHER: 'keep' } }]) {
    if (original) writeFileSync(dirs.settingsPath, JSON.stringify(original));
    installClaudePlugin(options);
    installClaudePlugin(options);
    assert.equal((await uninstallClaudePlugin({ stateDir: dirs.stateDir })).restoredSettings, true);
    assert.deepEqual(JSON.parse(read(dirs.settingsPath)), original ?? {});
  }
  const before = read(dirs.settingsPath);
  const result = installClaudePlugin(dirs);
  assert.equal(result.settingsModified, false);
  assert.equal(read(dirs.settingsPath), before);
  assert.equal((await uninstallClaudePlugin(dirs)).restoredSettings, false);
});

test('uninstall preserves user URL edits and retains the undo record for a different settings path', async (t) => {
  for (const url of ['https://new.invalid', base.proxyUrl + '?custom=1', base.proxyUrl + '#custom', base.proxyUrl]) {
    const dirs = directories(t);
    const original = { env: { ANTHROPIC_BASE_URL: 'https://prior.invalid' }, theme: 'light' };
    writeFileSync(dirs.settingsPath, JSON.stringify(original));
    installClaudePlugin({ ...dirs, writeSettings: true, proxyUrl: base.proxyUrl });
    const state = join(dirs.stateDir, 'install-state.json');
    const backup = join(dirs.stateDir, 'settings.backup.json');
    const saved = read(state);
    const differentPath = url === base.proxyUrl;
    const target = differentPath ? join(dirs.workspace, 'other.json') : dirs.settingsPath;
    const source = JSON.stringify({ env: { ANTHROPIC_BASE_URL: url }, theme: 'dark' }, null, 4);
    writeFileSync(target, source);
    const prior = read(dirs.settingsPath);
    const result = await cli(dirs)('uninstall', '--settings', target);
    assert.equal(result.code, 0, result.error);
    assert.equal(JSON.parse(result.output).restoredSettings, false);
    assert.equal(read(target), source);
    assert.equal(read(dirs.settingsPath), prior);
    if (differentPath) {
      assert.equal(read(state), saved);
      assert.deepEqual(JSON.parse(read(backup)), original);
      const retry = await cli(dirs)('uninstall', '--settings', dirs.settingsPath);
      assert.equal(retry.code, 0, retry.error);
      assert.equal(JSON.parse(retry.output).restoredSettings, true);
      assert.deepEqual(JSON.parse(read(dirs.settingsPath)), original);
      assert.equal(read(target), source);
    }
    assert.ok(!existsSync(state));
    assert.ok(!existsSync(backup));
  }
});

test('missing proxy or malformed settings never clobber settings or a foreign plugin', async (t) => {
  const dirs = directories(t);
  const { pluginDir, settingsPath } = dirs;
  assert.throws(() => installClaudePlugin({ ...dirs, writeSettings: true }), /proxy-url/);
  writeFileSync(settingsPath, '{bad');
  assert.throws(() => installClaudePlugin({ ...dirs, writeSettings: true, proxyUrl: base.proxyUrl }));
  assert.equal(read(settingsPath), '{bad');
  mkdirSync(join(pluginDir, '.claude-plugin'), { recursive: true });
  for (const value of [undefined, '{bad', '{"name":"other"}']) {
    if (value) writeFileSync(join(pluginDir, manifest), value);
    await assert.rejects(uninstallClaudePlugin(dirs), /manifest/);
    assert.ok(existsSync(pluginDir));
  }
});

test('upstream priority includes settings, normalized loop prevention and protocol validation', (t) => {
  const { settingsPath } = directories(t);
  const upstreamUrl = 'https://explicit.invalid';
  const saved = 'https://saved.invalid/path/';
  const env = { PENRO_UPSTREAM_URL: 'https://preferred.invalid', ANTHROPIC_BASE_URL: 'https://env.invalid' };
  const fallback = { ANTHROPIC_BASE_URL: env.ANTHROPIC_BASE_URL };
  writeFileSync(settingsPath, JSON.stringify({ env: { ANTHROPIC_BASE_URL: saved } }));
  assert.equal(resolveUpstreamUrl({ settingsPath, upstreamUrl, env }), upstreamUrl);
  assert.equal(resolveUpstreamUrl({ settingsPath, env }), env.PENRO_UPSTREAM_URL);
  assert.equal(resolveUpstreamUrl({ settingsPath, env: fallback }), saved);
  const currentProxyUrl = 'https://SAVED.invalid:443/path?query=value';
  assert.equal(resolveUpstreamUrl({ settingsPath, env: fallback, currentProxyUrl }), env.ANTHROPIC_BASE_URL);
  assert.equal(resolveUpstreamUrl({ settingsPath, env: {}, currentProxyUrl: saved + 'next' }), 'https://api.anthropic.com');
  assert.equal(resolveUpstreamUrl({ settingsPath, env: {}, currentProxyUrl: 'https://saved.invalid:444' }), saved);
  assert.throws(() => resolveUpstreamUrl({ settingsPath, upstreamUrl: saved, currentProxyUrl }), /proxy/);
  for (const invalid of ['garbage', 'file:///path', 'ftp://example.invalid'])
    assert.throws(() => resolveUpstreamUrl({ settingsPath, upstreamUrl: invalid }), /HTTP/);
  writeFileSync(settingsPath, '{bad');
  assert.equal(resolveUpstreamUrl({ settingsPath, env: fallback }), env.ANTHROPIC_BASE_URL);
  assert.equal(resolveUpstreamUrl({ settingsPath, env: {} }), 'https://api.anthropic.com');
});

function cli(dirs: ReturnType<typeof directories>, env: NodeJS.ProcessEnv = {},
  options: { fetchImpl?: typeof fetch; shutdownTimeoutMs?: number } = {}) {
  return async (...args: string[]) => {
    let output = '';
    let error = '';
    const stdout = new Writable({ write(chunk, _, done) { output += chunk; done(); } });
    const stderr = new Writable({ write(chunk, _, done) { error += chunk; done(); } });
    const before = existsSync(dirs.runtimeFile) && readRuntimeFile(dirs.runtimeFile);
    const code = await runClaudeCli(args, { ...dirs, ...options, env: cleanEnv(env), stdout, stderr });
    const after = existsSync(dirs.runtimeFile) && readRuntimeFile(dirs.runtimeFile);
    for (const runtime of [before, after]) {
      if (runtime) assert.ok(!output.includes(runtime.token) && !error.includes(runtime.token));
    }
    return { code, output, error };
  };
}

test('proxy commands select live sessions, report health and keep runtime credentials private', async (t) => {
  const f = await fixture(t);
  const invoke = cli(f);
  async function action(...args: string[]) {
    const { code, output, error } = await invoke('proxy', ...args);
    assert.equal(code, 0, error);
    assert.ok(!output.includes('controlToken'));
    return JSON.parse(output);
  }
  const initial = await action('doctor');
  assert.equal(initial.pluginInstalled, false);
  assert.equal(initial.settingsOverride, false);
  assert.equal(initial.settingsMatchesProxy, null);
  writeFileSync(f.settingsPath, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://upstream.invalid' } }));
  assert.equal((await invoke('install', '--write-settings')).code, 0);
  const doctor = await action('doctor', '--settings', f.settingsPath, '--plugin-dir', f.pluginDir);
  assert.deepEqual(doctor, {
    pluginInstalled: true, runtimeExists: true, healthy: true, settingsOverride: true,
    upstreamUrl: 'https://upstream.invalid', settingsMatchesProxy: true,
  });
  const byId = ['--session-id', sessionId];
  const byKey = ['--session-key', f.sessionKey];
  assert.equal((await action('status')).sessions.length, 1);
  assert.equal((await action('status', ...byKey)).sessionId, sessionId);
  assert.equal((await action('status', ...byId)).sessionKey, f.sessionKey);
  assert.equal((await action('freeze', ...byId)).frozen, true);
  const compact = { ...ids, trigger: 'auto' };
  assert.deepEqual(await handleClaudeHook('pre-compact', compact, f.options), {});
  assert.equal((await action('unfreeze', ...byKey)).frozen, false);
  assert.equal((await handleClaudeHook('pre-compact', compact, f.options)).decision, 'block');
  for (const name of ['paper-v1', 'latest', 'experimental']) {
    assert.equal((await action('preset', name, ...byKey)).preset, name);
    assert.equal(f.core.preset, name);
  }
  assert.equal((await invoke('proxy', 'preset', 'invalid')).code, 1);
  assert.equal((await invoke('proxy', 'status', ...byId, ...byKey)).code, 1);
  assert.equal((await invoke('proxy', 'freeze', '--session-id', 'other')).code, 1);
  assert.equal((await action('start', '--runtime-file', f.runtimeFile)).alreadyRunning, true);
  await f.proxy.stop();
  const stopped = await action('doctor');
  assert.equal(stopped.healthy, false);
  assert.equal(stopped.settingsMatchesProxy, null);
});

test('doctor distinguishes normalized, stale and malformed settings URLs and missing runtimes', async (t) => {
  const f = await fixture(t);
  const invoke = cli(f);
  for (const [url, expected] of [[f.url + '/', true], ['https://stale.invalid', false], ['bad url', false]] as const) {
    writeFileSync(f.settingsPath, JSON.stringify({ env: { ANTHROPIC_BASE_URL: url } }));
    const result = await invoke('proxy', 'doctor');
    assert.equal(result.code, 0, result.error);
    const doctor = JSON.parse(result.output);
    assert.equal(doctor.settingsOverride, true);
    assert.equal(doctor.settingsMatchesProxy, expected);
    if (url === 'bad url') assert.equal(doctor.upstreamUrl, null);
  }
  const missing = await invoke('proxy', 'doctor', '--runtime-file', f.runtimeFile + '.missing');
  assert.equal(missing.code, 0, missing.error);
  assert.equal(JSON.parse(missing.output).settingsMatchesProxy, null);
  assert.match((await invoke('help')).output, /install --write-settings.*fixed --port.*proxy start/);
  assert.match((await invoke('help')).output, /claude --plugin-dir .*MCP tools and hooks/);
});

async function unusedPort() {
  const server = createServer();
  server.listen(0, host);
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const closed = once(server, 'close');
  server.close();
  await closed;
  return address.port;
}

test('serve rejects its own listener even with an upstream path suffix', async (t) => {
  const dirs = directories(t);
  const port = await unusedPort();
  const invoke = cli(dirs);
  try {
    const result = await invoke('proxy', 'serve', '--port', String(port),
      '--upstream', 'http://' + host + ':' + port + '/v1');
    assert.equal(result.code, 1);
    assert.match(result.error, /cannot point to this proxy/);
    assert.ok(!existsSync(dirs.runtimeFile));
  } finally {
    if (existsSync(dirs.runtimeFile)) await invoke('proxy', 'stop');
  }
});

test('doctor and serve omit upstream credentials, query data and fragments', async (t) => {
  const dirs = directories(t);
  const invoke = cli(dirs);
  const upstream = 'https://user:secret' + '@upstream.invalid/v1?api_key=' + 'topsecret';
  try {
    for (const command of ['doctor', 'serve']) {
      const result = await invoke('proxy', command, '--upstream', command === 'doctor' ? upstream + '#frag' : upstream);
      assert.equal(result.code, 0, result.error);
      assert.equal(JSON.parse(result.output).upstreamUrl, 'https://upstream.invalid/v1');
      const display = result.output.replace(JSON.stringify(dirs.runtimeFile), '');
      assert.doesNotMatch(display + result.error, /user|secret|api_key|topsecret|frag/);
    }
  } finally {
    if (existsSync(dirs.runtimeFile)) {
      const stopped = await invoke('proxy', 'stop');
      assert.equal(stopped.code, 0, stopped.error);
      assert.deepEqual(JSON.parse(stopped.output), { stopped: true });
    }
  }
  assert.ok(!existsSync(dirs.runtimeFile));
});

test('stop and uninstall clean stale runtime files without signaling an unrelated live process', async (t) => {
  const dirs = directories(t);
  const invoke = cli(dirs);
  installClaudePlugin(dirs);
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()']);
  const closed = once(child, 'close');
  try {
    await once(child, 'spawn');
    const pid = child.pid;
    assert.ok(pid);
    for (const args of [['proxy', 'stop'], ['uninstall']]) {
      const url = 'http://' + host + ':' + await unusedPort();
      writeRuntimeFile(dirs.runtimeFile, { url, pid, token: 'stale' });
      const result = await invoke(...args);
      assert.equal(result.code, 0, result.error);
      assert.deepEqual(JSON.parse(result.output), args[0] === 'proxy' ? { stopped: false } :
        { removedPlugin: true, restoredSettings: false, stoppedProxy: false });
      assert.ok(!existsSync(dirs.runtimeFile));
      assert.equal(child.exitCode, null);
      assert.equal(child.signalCode, null);
    }
    assert.deepEqual(JSON.parse((await invoke('proxy', 'stop')).output), { stopped: false });
  } finally {
    child.stdin.end();
    const [code, signal] = await closed;
    assert.equal(signal, null);
    assert.equal(code, 0);
  }
});

test('shutdown refusal and deadline expiry preserve the runtime and fail the command', async (t) => {
  const dirs = directories(t);
  mkdirSync(dirs.stateDir);
  const runtime = { url: base.proxyUrl, pid: process.pid, token: 'fixture' };
  writeRuntimeFile(dirs.runtimeFile, runtime);
  for (const status of [401, 200]) {
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      assert.ok(init?.signal);
      if (path === '/_penro/shutdown') {
        assert.equal(init.method, 'POST');
        assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + runtime.token);
        return Response.json({ ok: status === 200 }, { status });
      }
      assert.equal(path, '/_penro/health');
      return Response.json({ ok: true });
    };
    const invoke = cli(dirs, {}, { fetchImpl, shutdownTimeoutMs: 50 });
    const result = await invoke('proxy', 'stop');
    assert.equal(result.code, 1);
    assert.match(result.error, status === 401 ? /Failed to stop proxy: HTTP 401/ : /Proxy did not shut down within timeout/);
    assert.equal(calls[0], '/_penro/shutdown');
    assert.equal(calls.includes('/_penro/health'), status === 200);
    assert.deepEqual(readRuntimeFile(dirs.runtimeFile), runtime);
  }
});

test('uninstall bounds unresponsive transports and keeps the plugin and runtime on timeout', async (t) => {
  const dirs = directories(t);
  installClaudePlugin(dirs);
  const runtime = { url: base.proxyUrl, pid: process.pid, token: 'fixture' };
  writeRuntimeFile(dirs.runtimeFile, runtime);
  for (const stall of ['shutdown', 'health']) {
    const fetchImpl: typeof fetch = async (input) => String(input).endsWith('/' + stall)
      ? new Promise<Response>(() => {}) : Response.json({ ok: true });
    await assert.rejects(uninstallClaudePlugin({ ...dirs, fetchImpl, shutdownTimeoutMs: 20 }),
      /Proxy did not shut down within timeout/);
    assert.deepEqual(readRuntimeFile(dirs.runtimeFile), runtime);
    assert.ok(existsSync(join(dirs.pluginDir, manifest)));
  }
});

test('runtime cleanup preserves a new owner with the same PID', async (t) => {
  const dirs = directories(t);
  mkdirSync(dirs.stateDir);
  const runtime = { url: base.proxyUrl, pid: process.pid, token: 'first' };
  const replacement = { ...runtime, token: 'second' };
  for (const acknowledged of [false, true]) {
    writeRuntimeFile(dirs.runtimeFile, runtime);
    const invoke = cli(dirs, {}, {
      async fetchImpl(input) {
        if (acknowledged && String(input).endsWith('/shutdown')) return Response.json({ ok: true });
        writeRuntimeFile(dirs.runtimeFile, replacement);
        throw Error('Connection refused');
      },
    });
    const result = await invoke('proxy', 'stop');
    assert.equal(result.code, 0, result.error);
    assert.deepEqual(JSON.parse(result.output), { stopped: acknowledged });
    assert.deepEqual(readRuntimeFile(dirs.runtimeFile), replacement);
  }
});

test('runtime locks recover corrupt and expired records and release only their own inode and ID', async (t) => {
  const dirs = directories(t);
  mkdirSync(dirs.stateDir);
  const lock = dirs.runtimeFile + '.lock';
  const startLock = dirs.runtimeFile + '.start.lock';
  const expired = JSON.stringify({ pid: process.pid, id: 'expired', at: Date.now() - 31_000 });
  for (const raw of ['{broken', expired]) {
    writeFileSync(lock, raw);
    if (raw === '{broken') utimesSync(lock, 0, 0);
    const stopped = await cli(dirs)('proxy', 'stop');
    assert.equal(stopped.code, 0, stopped.error);
    assert.ok(!existsSync(lock));
  }
  const runtime = { url: base.proxyUrl, pid: process.pid, token: 'fixture' };
  writeRuntimeFile(dirs.runtimeFile, runtime);
  const replacement = { pid: process.pid, id: 'replacement', at: Date.now() };
  let observed: { pid: number; id: string; at: number } | undefined;
  const invoke = cli(dirs, {}, {
    async fetchImpl() {
      if (existsSync(startLock)) {
        observed = JSON.parse(read(startLock));
        assertMode(startLock, 0o600);
        writeFileSync(startLock, JSON.stringify(replacement));
      }
      return Response.json({ ok: true });
    },
  });
  const started = await invoke('proxy', 'start');
  assert.equal(started.code, 0, started.error);
  assert.equal(JSON.parse(started.output).alreadyRunning, true);
  assert.equal(observed?.pid, process.pid);
  assert.ok(observed?.id && observed.id !== replacement.id);
  assert.deepEqual(JSON.parse(read(startLock)), replacement);

  const sameId = cli(dirs, {}, {
    async fetchImpl() {
      const raw = read(startLock);
      writeFileSync(startLock + '.new', raw);
      renameSync(startLock + '.new', startLock);
      return Response.json({ ok: true });
    },
  });
  writeFileSync(startLock, expired);
  const reused = await sameId('proxy', 'start');
  assert.equal(reused.code, 0, reused.error);
  assert.ok(existsSync(startLock));
});

test('foreground serve prints public connection details and removes its runtime on shutdown', async (t) => {
  const { stateDir, settingsPath, runtimeFile } = directories(t);
  const upstreamUrl = 'https://upstream.invalid';
  const child = spawn(process.execPath, [
    'integrations/claude-cli.ts', 'proxy', 'serve', '--port', '0', '--upstream', upstreamUrl,
    '--state-dir', stateDir, '--settings', settingsPath,
  ], { env: cleanEnv() });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  let runtime: ReturnType<typeof readRuntimeFile> | undefined;
  try {
    const { value } = await lines[Symbol.asyncIterator]().next();
    assert.ok(value);
    runtime = readRuntimeFile(runtimeFile);
    const { url, pid, token } = runtime;
    assert.equal(pid, child.pid);
    assert.ok(!value.includes(token));
    assert.deepEqual(JSON.parse(value), { url, pid, runtimeFile, upstreamUrl });
    assert.equal((await fetch(url + '/_penro/health')).status, 200);
  } finally {
    lines.close();
    if (process.platform === 'win32' && runtime) {
      try {
        const response = await fetch(runtime.url + '/_penro/shutdown', {
          method: 'POST', headers: { authorization: 'Bearer ' + runtime.token },
        });
        assert.equal(response.status, 200);
        await response.text();
      } catch (error) {
        child.kill();
        throw error;
      }
    } else {
      child.kill('SIGINT');
    }
    const [code] = await closed;
    assert.equal(code, 0);
  }
  assert.ok(!existsSync(runtimeFile));
});

test('a second serve cannot replace a live proxy or its runtime', async (t) => {
  const dirs = directories(t);
  const invoke = cli(dirs);
  const args = ['proxy', 'serve', '--port', '0', '--runtime-file', dirs.runtimeFile,
    '--upstream', 'https://upstream.invalid'];
  try {
    const first = await invoke(...args);
    assert.equal(first.code, 0, first.error);
    const owner = readRuntimeFile(dirs.runtimeFile);
    const second = await invoke(...args);
    assert.equal(second.code, 1);
    assert.match(second.error, /already running/i);
    assert.deepEqual(readRuntimeFile(dirs.runtimeFile), owner);
    const health = owner.url + '/_penro/health';
    assert.equal((await fetch(health)).status, 200);
    const stopped = await invoke('proxy', 'stop');
    assert.equal(stopped.code, 0, stopped.error);
    assert.deepEqual(JSON.parse(stopped.output), { stopped: true });
    assert.ok(!existsSync(dirs.runtimeFile));
    await assert.rejects(fetch(health));
  } finally {
    if (existsSync(dirs.runtimeFile)) await invoke('proxy', 'stop');
  }
});

test('concurrent serve attempts recover a dead owner and leave one listener with no lock artifacts', async (t) => {
  const dirs = directories(t);
  mkdirSync(dirs.stateDir);
  const dead = spawnSync(process.execPath, ['--version']);
  assert.equal(dead.status, 0);
  writeFileSync(dirs.runtimeFile + '.lock', JSON.stringify({ pid: dead.pid, id: 'dead', at: Date.now() }));
  const invoke = cli(dirs);
  const serve = () => invoke('proxy', 'serve', '--port', '0', '--upstream', 'https://upstream.invalid');
  try {
    const results = await Promise.all([serve(), serve()]);
    const winner = results.find((r) => r.code === 0);
    const loser = results.find((r) => r.code === 1);
    assert.ok(winner && loser);
    assert.match(loser.error, /already running/i);
    const { pid, url } = readRuntimeFile(dirs.runtimeFile);
    assert.equal(JSON.parse(winner.output).pid, pid);
    assert.equal(JSON.parse(winner.output).url, url);
    assert.deepEqual(readdirSync(dirs.stateDir), ['runtime.json']);
    const health = url + '/_penro/health';
    assert.equal((await fetch(health)).status, 200);
    const stopped = await invoke('proxy', 'stop');
    assert.equal(stopped.code, 0, stopped.error);
    assert.deepEqual(JSON.parse(stopped.output), { stopped: true });
    await assert.rejects(fetch(health));
    assert.deepEqual(readdirSync(dirs.stateDir), []);
  } finally {
    if (existsSync(dirs.runtimeFile)) await invoke('proxy', 'stop');
  }
});

test('concurrent detached starts publish one private runtime and stop a single listener', async (t) => {
  const dirs = directories(t);
  const invoke = cli(dirs);
  const args = ['proxy', 'start', '--port', '0', '--runtime-file', dirs.runtimeFile, '--workspace', dirs.workspace,
    '--storage-dir', dirs.stateDir, '--context-window', '128000', '--reserve-tokens', '4096',
    '--upstream', 'https://upstream.invalid'];
  try {
    const results = await Promise.all([invoke(...args), invoke(...args)]);
    for (const result of results) assert.equal(result.code, 0, result.error);
    assertMode(dirs.runtimeFile, 0o600);
    const { pid, url } = readRuntimeFile(dirs.runtimeFile);
    assert.notEqual(pid, process.pid);
    const starts = results.map(({ output }) => JSON.parse(output));
    assert.deepEqual(starts.find((start) => !start.alreadyRunning), { pid, url, runtimeFile: dirs.runtimeFile });
    assert.deepEqual(starts.find((start) => start.alreadyRunning), {
      pid, url, runtimeFile: dirs.runtimeFile, alreadyRunning: true,
    });
    assert.ok(!existsSync(dirs.runtimeFile + '.start.lock'));
    assert.ok(!existsSync(dirs.runtimeFile + '.lock'));
    const reused = await invoke(...args);
    assert.equal(reused.code, 0, reused.error);
    assert.deepEqual(JSON.parse(reused.output), { pid, url, runtimeFile: dirs.runtimeFile, alreadyRunning: true });
    const stopped = await invoke('proxy', 'stop', '--runtime-file', dirs.runtimeFile);
    assert.equal(stopped.code, 0, stopped.error);
    assert.deepEqual(JSON.parse(stopped.output), { stopped: true });
    assert.ok(!existsSync(dirs.runtimeFile));
    await assert.rejects(fetch(url + '/_penro/health'));
    assert.equal((await invoke('proxy', 'status')).code, 1);
    // Immediately re-binding the exact same port must not race with old process shutdown.
    const samePort = new URL(url).port;
    const restarted = await invoke('proxy', 'start', '--port', samePort, '--runtime-file', dirs.runtimeFile,
      '--workspace', dirs.workspace, '--storage-dir', dirs.stateDir, '--upstream', 'https://upstream.invalid');
    assert.equal(restarted.code, 0, restarted.error);
    assert.equal(new URL(JSON.parse(restarted.output).url).port, samePort);
    const stoppedAgain = await invoke('proxy', 'stop', '--runtime-file', dirs.runtimeFile);
    assert.equal(stoppedAgain.code, 0, stoppedAgain.error);
    assert.deepEqual(JSON.parse(stoppedAgain.output), { stopped: true });
  } finally {
    if (existsSync(dirs.runtimeFile)) await invoke('proxy', 'stop');
  }
});

test('run refreshes existing plugin paths before launch and preserves the settings restore state', async (t) => {
  const dirs = directories(t);
  const { pluginDir, stateDir, settingsPath, workspace } = dirs;
  const original = { env: { ANTHROPIC_BASE_URL: 'https://original.invalid' }, theme: 'dark' };
  writeFileSync(settingsPath, JSON.stringify(original));
  installClaudePlugin({ ...dirs, writeSettings: true, proxyUrl: base.proxyUrl });
  const installed = read(settingsPath);
  const runtimeFile = join(stateDir, 'new runtime.json');
  const env = { PATH: [workspace, dirname(process.execPath)].join(delimiter), PLUGIN: pluginDir, EXPECTED: runtimeFile };
  writeFakeClaude(workspace, `import('node:fs').then((fs) => {
  const { PLUGIN, EXPECTED, PENRO_RUNTIME_FILE } = process.env;
  const temporary = process.argv[3];
  fs.accessSync(PENRO_RUNTIME_FILE);
  if (fs.existsSync(EXPECTED) || PLUGIN === temporary) process.exitCode = 2;
  for (const [dir, runtime] of [[PLUGIN, EXPECTED], [temporary, PENRO_RUNTIME_FILE]]) {
    const mcp = JSON.parse(fs.readFileSync(dir + '/.mcp.json', 'utf8')).penro;
    const { hooks } = JSON.parse(fs.readFileSync(dir + '/hooks/hooks.json', 'utf8'));
    if (mcp.env.PENRO_RUNTIME_FILE !== runtime || !hooks.SessionStart[0].hooks[0].command.includes(runtime))
      process.exitCode = 2;
  }
});
`);
  const invoke = cli(dirs, env);
  const result = await invoke('run', '--runtime-file', runtimeFile);
  assert.equal(result.code, 0, result.error);
  const mcp = JSON.parse(read(join(pluginDir, '.mcp.json'))).penro;
  assert.equal(mcp.env.PENRO_RUNTIME_FILE, runtimeFile);
  const { hooks } = JSON.parse(read(join(pluginDir, 'hooks/hooks.json')));
  for (const name of Object.keys(hooks)) {
    const args = shellArgs(hooks[name][0].hooks[0].command);
    assert.deepEqual(args.slice(-2), ['--runtime-file', runtimeFile]);
  }
  for (const name of ['commands/penro.md', 'skills/penro-loop/SKILL.md']) {
    const text = read(join(pluginDir, name));
    assert.match(text, /claude-cli\.(ts|js)' proxy freeze/);
    assert.ok(text.includes(runtimeFile));
  }
  // An entrypoint can move even if the runtime file stays in place.
  const hooksPath = join(pluginDir, 'hooks/hooks.json');
  const expectedHooks = read(hooksPath);
  installClaudePlugin({ ...dirs, runtimeFile, hooksEntryPath: 'old/hooks.js' });
  assert.notEqual(read(hooksPath), expectedHooks);
  const rerun = await invoke('run');
  assert.equal(rerun.code, 0, rerun.error);
  assert.equal(read(hooksPath), expectedHooks);
  assert.equal(read(settingsPath), installed);
  const state = JSON.parse(read(join(stateDir, 'install-state.json')));
  assert.equal(state.runtimeFile, runtimeFile);
  assert.equal(state.settingsModified, true);
  await uninstallClaudePlugin(dirs);
  assert.deepEqual(JSON.parse(read(settingsPath)), original);
});

test('run refuses to refresh a foreign plugin directory', async (t) => {
  const dirs = directories(t);
  const file = join(dirs.pluginDir, manifest);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, '{"name":"other"}');
  const result = await cli(dirs, { PATH: dirs.workspace })('run');
  assert.equal(result.code, 1);
  assert.match(result.error, /manifest/);
  assert.equal(read(file), '{"name":"other"}');
  assert.ok(!existsSync(join(dirs.pluginDir, '.mcp.json')));
});

test('run cleans up on spawn failure and uninstall leaves unrelated settings untouched', async (t) => {
  const dirs = directories(t);
  const invoke = cli(dirs, { PATH: dirs.workspace });
  writeFileSync(dirs.settingsPath, '{"theme":"dark"}');
  assert.equal((await invoke('run')).code, 1);
  assert.ok(!existsSync(dirs.runtimeFile));
  assert.deepEqual(readdirSync(join(dirs.stateDir, 'runs')), []);
  const result = await invoke('uninstall');
  assert.deepEqual(JSON.parse(result.output), { removedPlugin: true, restoredSettings: false, stoppedProxy: false });
  assert.equal(read(dirs.settingsPath), '{"theme":"dark"}');
});

test('concurrent run processes own separate plugins and proxies until each child exits', async (t) => {
  const dirs = directories(t);
  const runs = join(dirs.stateDir, 'runs');
  writeFakeClaude(dirs.workspace, `import('node:fs').then((fs) => {
  const runtime = process.env.PENRO_RUNTIME_FILE;
  const plugin = process.argv[3];
  const { url } = JSON.parse(fs.readFileSync(runtime, 'utf8'));
  const mcp = JSON.parse(fs.readFileSync(plugin + '/.mcp.json', 'utf8')).penro;
  if (mcp.env.PENRO_RUNTIME_FILE !== runtime) process.exit(2);
  console.log(JSON.stringify({ runtime, plugin, url }));
  process.stdin.once('data', () => process.exit(0));
});
`);
  function launch() {
    const child = spawn(process.execPath, [
      'integrations/claude-cli.ts', 'run', '--state-dir', dirs.stateDir, '--plugin-dir', dirs.pluginDir,
      '--settings', dirs.settingsPath, '--upstream', 'https://upstream.invalid',
    ], { env: cleanEnv({ PATH: [dirs.workspace, dirname(process.execPath)].join(delimiter) }) });
    const closed = once(child, 'close');
    const lines = createInterface({ input: child.stdout });
    let error = '';
    child.stderr.on('data', (chunk) => { error += chunk; });
    async function ready() {
      const { value } = await lines[Symbol.asyncIterator]().next();
      assert.ok(value, error || 'Claude exited before reporting its runtime');
      const info = JSON.parse(value);
      const dir = dirname(info.runtime);
      assert.equal(dirname(dir), runs);
      assertMode(dir, 0o700);
      assert.equal(info.plugin, join(dir, 'plugin'));
      assert.equal(readRuntimeFile(info.runtime).pid, child.pid);
      assert.equal((await fetch(info.url + '/_penro/health')).status, 200);
      return { dir, url: info.url };
    }
    function release() {
      if (!child.stdin.writableEnded && !child.stdin.destroyed) child.stdin.end('exit\n');
    }
    return { ready, release, closed };
  }
  const first = launch();
  const second = launch();
  try {
    const [a, b] = await Promise.all([first.ready(), second.ready()]);
    assert.notEqual(a.dir, b.dir);
    assert.notEqual(a.url, b.url);
    assert.ok(!existsSync(dirs.runtimeFile));
    first.release();
    assert.equal((await first.closed)[0], 0);
    assert.ok(!existsSync(a.dir));
    assert.ok(existsSync(b.dir));
    assert.equal((await fetch(b.url + '/_penro/health')).status, 200);
    second.release();
    assert.equal((await second.closed)[0], 0);
    assert.deepEqual(readdirSync(runs), []);
    assert.ok(!existsSync(dirs.runtimeFile));
  } finally {
    first.release();
    second.release();
    await Promise.all([first.closed, second.closed]);
  }
});

test('run passes literal arguments and settings to Claude and releases only its own proxy', async (t) => {
  const dirs = directories(t);
  const record = join(dirs.workspace, 'args.json');
  const env = { PATH: [dirs.workspace, dirname(process.execPath)].join(delimiter), RECORD: record };
  writeFakeClaude(dirs.workspace, `import('node:fs').then((fs) => {
  const runtime = process.env.PENRO_RUNTIME_FILE;
  const { url } = JSON.parse(fs.readFileSync(runtime, 'utf8'));
  fs.writeFileSync(process.env.RECORD, JSON.stringify({ runtime, url, args: process.argv.slice(2) }));
  process.exitCode = 7;
});
`);
  const invoke = cli(dirs, env);
  const forwarded = ['--print', 'literal $argument with spaces', '--help'];
  const result = await invoke('run', '--upstream', 'https://upstream.invalid', '--', ...forwarded);
  assert.equal(result.code, 7, result.error);
  const { runtime, url, args } = JSON.parse(read(record));
  const runDir = dirname(runtime);
  assert.equal(dirname(runDir), join(dirs.stateDir, 'runs'));
  assert.ok(!existsSync(runDir));
  assert.deepEqual(args, [
    '--plugin-dir', join(runDir, 'plugin'), '--settings', JSON.stringify({ env: { ANTHROPIC_BASE_URL: url } }), ...forwarded,
  ]);
  assert.ok(!existsSync(dirs.runtimeFile));
  for (const name of paths) assert.ok(existsSync(join(dirs.pluginDir, name)));
  const proxy = createAnthropicProxy({ storageDir: dirs.stateDir, workspace: dirs.workspace });
  t.after(() => proxy.stop());
  const active = await proxy.start();
  writeRuntimeFile(dirs.runtimeFile, { url: active.url, token: proxy.controlToken, pid: process.pid });
  assert.equal((await invoke('run')).code, 7);
  const reusedRun = JSON.parse(read(record));
  assert.equal(reusedRun.url, active.url);
  assert.equal(reusedRun.runtime, dirs.runtimeFile);
  assert.equal(reusedRun.args[1], dirs.pluginDir);
  // The persistent proxy becomes healthy on the final check before a temporary launch.
  let probes = 0;
  const race = cli(dirs, env, {
    async fetchImpl(input, init) {
      if (++probes === 1) return new Response(null, { status: 503 });
      return fetch(input, init);
    },
  });
  const reused = await race('run');
  assert.equal(reused.code, 7, reused.error);
  assert.equal(JSON.parse(read(record)).url, active.url);
  assert.equal(readRuntimeFile(dirs.runtimeFile).token, proxy.controlToken);
  assert.ok(existsSync(dirs.runtimeFile));
  assert.equal((await fetch(active.url + '/_penro/health')).status, 200);
});

test('run reuses only a matching persistent upstream when given an explicit override', async (t) => {
  const dirs = directories(t);
  async function provider(label: string) {
    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push(req.url!);
      res.end(label);
    });
    t.after(() => { server.closeAllConnections(); server.close(); });
    server.listen(0, host);
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    return { requests, url: 'http://' + host + ':' + address.port };
  }
  const [a, b] = await Promise.all([provider('a'), provider('b')]);
  const upstreamA = new URL('/api/?route=private-query#private-fragment', a.url);
  upstreamA.username = 'private-user';
  upstreamA.password = 'private' + '-password';
  const record = join(dirs.workspace, 'route.json');
  const env = { PATH: [dirs.workspace, dirname(process.execPath)].join(delimiter), RECORD: record };
  writeFakeClaude(dirs.workspace, `import('node:fs').then(async (fs) => {
  const runtime = process.env.PENRO_RUNTIME_FILE;
  const { url } = JSON.parse(fs.readFileSync(runtime, 'utf8'));
  const settings = JSON.parse(process.argv[5]);
  if (settings.env.ANTHROPIC_BASE_URL !== url) throw Error('Expected the runtime URL in Claude settings');
  const response = await fetch(url + '/probe');
  if (!response.ok) throw Error('Proxy request failed');
  fs.writeFileSync(process.env.RECORD, JSON.stringify({ runtime, url, provider: await response.text() }));
});
`);
  const invoke = cli(dirs, env);
  try {
    const started = await invoke('proxy', 'serve', '--port', '0', '--upstream', upstreamA.href);
    assert.equal(started.code, 0, started.error);
    const active = readRuntimeFile(dirs.runtimeFile);
    assert.match(active.upstreamHash ?? '', /^[0-9a-f]{64}$/);
    const raw = read(dirs.runtimeFile);
    assert.ok(!raw.includes(a.url));
    assert.doesNotMatch(raw, /private-(query|fragment|user|password)/);

    const equivalent = new URL(upstreamA);
    equivalent.pathname = '/api';
    for (const [extra, args] of [
      [{}, ['--upstream', equivalent.href]],
      [{ ANTHROPIC_BASE_URL: active.url }, []],
    ] as const) {
      const reused = await cli(dirs, { ...env, ...extra })('run', ...args);
      assert.equal(reused.code, 0, reused.error);
      assert.deepEqual(JSON.parse(read(record)), { runtime: dirs.runtimeFile, url: active.url, provider: 'a' });
    }
    assert.deepEqual(a.requests, ['/api/probe?route=private-query', '/api/probe?route=private-query']);
    assert.deepEqual(b.requests, []);

    async function assertIsolated(extra: NodeJS.ProcessEnv, args: string[]) {
      const persistent = read(dirs.runtimeFile);
      const isolated = await cli(dirs, { ...env, ...extra })('run', ...args);
      assert.equal(isolated.code, 0, isolated.error);
      const run = JSON.parse(read(record));
      const runs = join(dirs.stateDir, 'runs');
      assert.equal(run.provider, 'b');
      assert.notEqual(run.url, active.url);
      assert.equal(dirname(dirname(run.runtime)), runs);
      assert.match(run.runtime.slice(runs.length + 1), /^run-\d+-[0-9a-f]+[/\\]runtime\.json$/);
      assert.deepEqual(readdirSync(runs), []);
      assert.equal(read(dirs.runtimeFile), persistent);
      assert.equal((await fetch(active.url + '/_penro/health')).status, 200);
      assert.equal(a.requests.length, 2);
    }
    await assertIsolated({}, ['--upstream', b.url]);
    await assertIsolated({ PENRO_UPSTREAM_URL: b.url }, []);
    await assertIsolated({ ANTHROPIC_BASE_URL: b.url }, []);
    const { url, token, pid } = active;
    writeRuntimeFile(dirs.runtimeFile, { url, token, pid });
    await assertIsolated({}, ['--upstream', b.url]);
    assert.deepEqual(b.requests, Array(4).fill('/probe'));
  } finally {
    if (existsSync(dirs.runtimeFile)) await invoke('proxy', 'stop');
  }
});
