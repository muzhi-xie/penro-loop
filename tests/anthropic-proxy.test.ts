import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { lookup } from 'node:dns/promises';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createAnthropicProxy, readRuntimeFile, writeRuntimeFile, type AnthropicProxyHandle, type AnthropicProxyOptions,
} from '../integrations/anthropic-proxy.ts';
import { deriveStreamKey, type AnthropicContentBlock, type AnthropicRequest } from '../integrations/anthropic-translate.ts';
import { AnthropicSseTap } from '../integrations/anthropic-sse.ts';
import { createMcpDispatcher } from '../integrations/mcp.ts';
import { POLICY_PRIORS } from '../src/context-policy.ts';
import { receiptMessage } from '../src/prompts.ts';
import type { PenroLoop, TokenEstimator } from '../src/spi.ts';
import { tool } from '../src/tool.ts';
import { session } from './session.ts';

const host = '127.0.0.1';
const name = 'mcp__local__penro_context';
const path = '/v1/messages';
const sessionId = 'shared';
const auth = 'Bearer ' + 'fixture';
const frame = (data: unknown) => 'data: ' + JSON.stringify(data) + '\n\n';
const usage = { input_tokens: 12, cache_creation_input_tokens: 7, cache_read_input_tokens: 8, output_tokens: 9 };
const toolBlock = (id: string) => ({ type: 'tool_use', id, name, input: {} });
const result = (id: string, content: string) => ({ type: 'tool_result', tool_use_id: id, content });
function request(first = 'old question'): AnthropicRequest {
  return {
    model: 'model-a', tools: [{ name }], max_tokens: 100,
    messages: [
      { role: 'user', content: first }, { role: 'assistant', content: 'old answer' },
      { role: 'user', content: 'current work' },
    ],
  };
}

interface Incoming { url: string; method: string; headers: http.IncomingHttpHeaders; raw: string }
type Respond = (res: http.ServerResponse, input: Incoming) => void;
async function fixture(t: TestContext, tokenEstimator?: TokenEstimator, baseQuery = '',
  limits: Pick<AnthropicProxyOptions, 'maxBodyBytes' | 'maxSessions' | 'maxBindings'> = {}) {
  const { workspace } = session(t);
  const received: Incoming[] = [];
  const cores = new Map<string, PenroLoop>();
  const turns: boolean[] = [];
  let respond: Respond = (res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ type: 'message', content: [], usage }));
  };
  const upstream = http.createServer(async (req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    for await (const chunk of req) raw += chunk;
    const input = { url: req.url!, method: req.method!, headers: req.headers, raw };
    received.push(input);
    respond(res, input);
  });
  upstream.listen(0, host);
  await once(upstream, 'listening');
  const addr = upstream.address();
  assert.ok(addr && typeof addr === 'object');
  const upstreamUrl = 'http://' + host + ':' + addr.port + '/base/' + baseQuery;
  let proxy: AnthropicProxyHandle;
  let url: string;
  async function start() {
    proxy = createAnthropicProxy({
      storageDir: workspace, workspace, upstreamUrl, tokenEstimator, ...limits,
      onCore(key, core) {
        cores.set(key, core);
        const notice = core.buildTransientNotice.bind(core);
        core.buildTransientNotice = (turn = false) => {
          turns.push(turn);
          return notice(turn);
        };
      },
    });
    assert.equal(proxy.address(), undefined);
    const address = await proxy.start();
    assert.deepEqual(proxy.address(), address);
    url = address.url;
  }
  t.after(async () => {
    await proxy?.stop();
    upstream.closeAllConnections();
    upstream.close();
  });
  await start();
  function sendRaw(raw: string, route = path, extra: Record<string, string> = {}, signal?: AbortSignal) {
    return fetch(url + route, {
      method: 'POST', signal, body: raw,
      headers: { 'content-type': 'application/json', authorization: auth, 'x-claude-code-session-id': sessionId, ...extra },
    });
  }
  function send(body: AnthropicRequest, route = path, id = sessionId, signal?: AbortSignal) {
    return sendRaw(JSON.stringify(body), route, { 'x-claude-code-session-id': id }, signal);
  }
  async function control(route: string, body?: unknown, expectedStatus = 200) {
    const response = await fetch(url + '/_penro/' + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + proxy.controlToken },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json();
    assert.equal(response.status, expectedStatus, JSON.stringify(data));
    return data;
  }
  return {
    workspace, cores, received, send, sendRaw, control, turns, upstreamUrl,
    get url() { return url; },
    get proxy() { return proxy; },
    reply(fn: Respond) { respond = fn; },
    async restart() { await proxy.stop(); cores.clear(); await start(); },
    dispatch() { return createMcpDispatcher({ proxyUrl: url, controlToken: proxy.controlToken }); },
  };
}

type Reply = { content: { text: string }[]; isError?: boolean };
function mcpCall(dispatch: ReturnType<typeof createMcpDispatcher>, id: string, args: unknown) {
  return dispatch('tools/call', {
    name: 'penro_context', arguments: args, _meta: { 'claudecode/toolUseId': id },
  }) as Promise<Reply>;
}

test('chaining routes streaming find and JSON replace by call ID across two streams', async (t) => {
  const f = await fixture(t);
  const body = request();
  const side = request('side task');
  await (await f.send(side)).text();
  const stream = [
    { type: 'message_start', message: { usage: { input_tokens: 0 } } },
    { type: 'content_block_start', content_block: toolBlock('lookup') },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage },
    { type: 'message_stop' },
  ].map(frame).join('');
  f.reply((res) => {
    res.writeHead(200, {
      'content-type': 'text/event-stream', 'request-id': 'trace', 'anthropic-test': 'yes',
      'cache-control': 'no-cache', 'x-private': 'omit',
    });
    res.write(stream.slice(0, 12));
    res.end(stream.slice(12));
  });
  const response = await f.send({ ...body, stream: true }, path + '?beta=true');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('request-id'), 'trace');
  assert.equal(response.headers.get('anthropic-test'), 'yes');
  assert.equal(response.headers.get('x-private'), null);
  assert.equal(await response.text(), stream);
  assert.equal(f.received[1].url, '/base/v1/messages?beta=true');
  assert.equal(f.received[1].headers.authorization, auth);
  assert.ok(!JSON.stringify(f.received).includes(f.proxy.controlToken));
  assert.equal(f.cores.size, 2);
  const key = sessionId + '.' + deriveStreamKey(body);
  const core = f.cores.get(key)!;
  const bound = await f.control('bind-call', { sessionId, callId: 'lookup' });
  assert.equal(bound.sessionKey, key);
  assert.equal((await f.control('status?sessionKey=' + key)).primary, false);
  assert.equal(core.status().input, 27);
  assert.equal(core.status().lastCached, 8);
  const dispatch = f.dispatch();
  const lookup = await mcpCall(dispatch, 'lookup', { action: 'find', queries: ['old question'] });
  assert.ok(!lookup.isError);
  const hit = lookup.content[0].text.match(/r\d{6,}/)?.[0];
  assert.ok(hit);
  assert.equal(hit, core.view()[0].id);
  assert.throws(() => f.proxy.handleToolCall({ action: 'find', queries: ['old'], sessionId }), /sessionKey/);
  const invalid = await mcpCall(dispatch, 'lookup', {
    action: 'find', queries: ['old'], changes: [{ start_id: hit, text: null }],
  });
  assert.ok(invalid.isError);
  assert.match(invalid.content[0].text, /omit "changes" when action is "find"/);

  body.messages.push({ role: 'assistant', content: [toolBlock('lookup')] },
    { role: 'user', content: [result('lookup', 'lookup complete')] });
  body.model = 'model-b';
  const updates: unknown[] = [];
  const update = core.updateModel.bind(core);
  core.updateModel = (change) => { updates.push(change); update(change); };
  f.reply((res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ type: 'message', content: [toolBlock('fold')], usage }));
  });
  await (await f.send(body)).text();
  assert.deepEqual(updates, [{ model: 'model-b', usableWindow: 200000 - 16000 }]);
  assert.deepEqual(f.turns, [true, true, false]);
  const changes = [{ start_id: hit, end_id: core.view()[1].id, text: 'folded state' }];
  const rejected = await mcpCall(dispatch, 'fold', { action: 'replace', queries: ['old'], changes });
  assert.match(rejected.content[0].text, /omit "queries" when action is "replace"/);
  const reply = await mcpCall(dispatch, 'fold', { action: 'replace', queries: [], changes });
  assert.ok(!reply.isError, reply.content[0].text);
  assert.equal(core.receipts.fold, reply.content[0].text);
  assert.match(reply.content[0].text, /Replaced/);
  assert.equal(f.cores.get(sessionId + '.' + deriveStreamKey(side))!.history().length, 0);
  body.messages.push({ role: 'assistant', content: [toolBlock('fold')] },
    { role: 'user', content: [result('fold', 'verbose tool output')] });
  const before = core.view();
  const history = join(core.archive, 'history.jsonl');
  const saved = readFileSync(history, 'utf8');
  const stateFile = join(core.archive, 'proxy-state.json');
  const state = readFileSync(stateFile, 'utf8');
  await (await f.send(body, path + '/count_tokens?beta=true')).text();
  assert.equal(f.received.at(-1)!.url, '/base/v1/messages/count_tokens?beta=true');
  const count = f.received.at(-1)!.raw;
  assert.match(count, /<penro_summary/);
  assert.match(count, /folded state/);
  assert.match(count, /<penro_receipt>/);
  assert.doesNotMatch(count, /verbose tool output|penro_notice/);
  assert.deepEqual(core.view(), before);
  assert.equal(readFileSync(history, 'utf8'), saved);
  assert.equal(readFileSync(stateFile, 'utf8'), state);
  assert.equal(core.status().requests, 2);
  assert.equal(f.turns.length, 3);

  f.reply((res) => res.end('{}'));
  await (await f.send(body)).text();
  assert.deepEqual(JSON.parse(f.received.at(-1)!.raw).messages, JSON.parse(count).messages);
  assert.ok(core.view().every((node) => node.complete));
  assert.equal(f.turns.at(-1), false);
  body.messages.push({ role: 'assistant', content: 'more' }, { role: 'user', content: 'current work' });
  await (await f.send(body)).text();
  assert.equal(f.turns.at(-1), true);
  const status = await f.control('status?sessionKey=' + key);
  assert.equal(status.sessionKey, key);
  assert.deepEqual(status.telemetry.lastUsage, { input: 27, cached: 8, output: 9 });
  assert.ok(!JSON.stringify(status).includes(auth));
  assert.ok(!JSON.stringify(status).includes(f.proxy.controlToken));
});

test('session controls and unbound offloads prefer the primary while bound calls keep their stream', async (t) => {
  const f = await fixture(t);
  const main = request();
  const side = request('side task');
  await (await f.send(main)).text();
  await (await f.send(side)).text();
  const mainKey = sessionId + '.' + deriveStreamKey(main);
  const sideKey = sessionId + '.' + deriveStreamKey(side);
  const primary = f.cores.get(mainKey)!;
  const secondary = f.cores.get(sideKey)!;
  const status = await f.control('status?sessionId=' + sessionId);
  assert.equal(status.sessionKey, mainKey);
  assert.equal(status.primary, true);
  assert.equal(status.usableWindow, 184_000);
  assert.throws(() => f.proxy.handleToolCall({ action: 'find', queries: ['old'], sessionId }), /sessionKey/);
  assert.throws(() => f.proxy.handleToolCall({ action: 'replace', changes: [], sessionId }), /sessionKey/);
  const callId = 'manual';
  assert.equal((await f.control('bind-call', { sessionId, callId })).sessionKey, mainKey);
  assert.equal((await f.control('bind-call', { sessionId, callId, streamKey: deriveStreamKey(side) })).sessionKey, sideKey);
  assert.equal((await f.control('bind-call', { sessionId, callId })).sessionKey, sideKey);
  const frozen = await f.control('freeze', { sessionId });
  assert.equal(frozen.sessionKey, mainKey);
  assert.equal(frozen.frozen, true);
  assert.equal(frozen.primary, true);
  assert.equal(frozen.usableWindow, status.usableWindow);
  assert.equal(f.proxy.status(sideKey).frozen, false);
  const large = { toolName: 'Bash', text: 'large output\n'.repeat(20000) };
  assert.deepEqual(await f.control('offload', { sessionId, ...large }), { offloaded: false });
  for (const selector of [{ sessionId, callId }, { sessionKey: sideKey }]) {
    const saved = await f.control('offload', { ...selector, ...large });
    assert.equal(saved.offloaded, true);
    assert.ok(saved.file.startsWith(secondary.archive));
  }
  const resumed = await f.control('unfreeze', { sessionId });
  assert.equal(resumed.sessionKey, mainKey);
  assert.equal(resumed.frozen, false);
  const original = secondary.preset;
  const preset = original === 'experimental' ? 'latest' : 'experimental';
  assert.equal((await f.control('preset', { sessionId, preset })).sessionKey, mainKey);
  assert.equal(primary.preset, preset);
  assert.equal(secondary.preset, original);
  await f.control('native-compact', { sessionId });
  assert.equal(primary.status().native_compaction_count, 1);
  assert.equal(secondary.status().native_compaction_count, 0);

  await (await f.send(main, path, 'other')).text();
  const rebound = await f.control('bind-call', { sessionId: 'other', callId });
  assert.equal(rebound.sessionKey, 'other.' + deriveStreamKey(main));
  for (const [route, body] of [['freeze', {}], ['offload', {}]] as const) {
    const response = await fetch(f.url + '/_penro/' + route, {
      method: 'POST', headers: { authorization: 'Bearer ' + f.proxy.controlToken }, body: JSON.stringify(body),
    });
    assert.equal(response.status, 400);
    assert.match(await response.text(), /sessionKey/);
  }
});

test('upstream query defaults survive forwarding and request values override matching keys', async (t) => {
  const f = await fixture(t, undefined, '?api_version=1');
  for (const [query, expected] of [
    ['?beta=true', '?api_version=1&beta=true'],
    ['?api_version=2&beta=a&beta=b', '?api_version=2&beta=a&beta=b'],
    ['', '?api_version=1'],
  ]) {
    await (await f.send(request(), path + query)).text();
    assert.equal(f.received.at(-1)!.url, '/base/v1/messages' + expected);
  }
});

test('native fetch forwards decoded upstream userinfo as a fallback authorization header', async (t) => {
  const f = await fixture(t);
  const upstream = new URL(f.upstreamUrl);
  upstream.username = 'us%65r';
  upstream.password = 'secr%65t';
  upstream.search = '?api_key=k';
  const proxy = createAnthropicProxy({ upstreamUrl: upstream.href, storageDir: f.workspace, workspace: f.workspace });
  t.after(() => proxy.stop());
  const { url } = await proxy.start();
  const basic = 'Basic ' + Buffer.from('user:secret').toString('base64');
  for (const explicit of [false, true]) {
    const response = await fetch(url + path, {
      method: 'POST', headers: explicit ? { authorization: auth } : {}, body: JSON.stringify(request()),
    });
    assert.equal(response.status, 200);
    await response.text();
    const input = f.received.at(-1)!;
    assert.equal(input.url, '/base/v1/messages?api_key=k');
    assert.equal(input.headers.authorization, explicit ? auth : basic);
  }
});

async function unusedPort() {
  const reservation = http.createServer();
  reservation.listen(0, host);
  await once(reservation, 'listening');
  const address = reservation.address();
  assert.ok(address && typeof address === 'object');
  const closed = once(reservation, 'close');
  reservation.close();
  await closed;
  return address.port;
}

test('direct proxy start closes its listener when the upstream shares its origin', async (t) => {
  const port = await unusedPort();
  const proxy = createAnthropicProxy({ port, upstreamUrl: 'http://' + host + ':' + port + '/v1' });
  t.after(() => proxy.stop());
  await assert.rejects(proxy.start(), /upstream URL cannot point to this proxy/i);
  assert.equal(proxy.address(), undefined);
});

test('same-port upstream aliases cannot resolve to the proxy listener', async (t) => {
  const port = await unusedPort();
  const upstreamUrl = 'http://alias.invalid:' + port + '/v1';
  const lookups: string[] = [];
  for (const address of [host, '::ffff:' + host]) {
    const lookupImpl = (async (hostname: string, options: unknown) => {
      lookups.push(hostname);
      assert.deepEqual(options, { all: true });
      return [{ address, family: address === host ? 4 : 6 }];
    }) as typeof lookup;
    const proxy = createAnthropicProxy({ port, upstreamUrl, lookupImpl });
    t.after(() => proxy.stop());
    await assert.rejects(proxy.start(), /upstream URL cannot point to this proxy/i);
    assert.equal(proxy.address(), undefined);
    const other = createAnthropicProxy({ port, upstreamUrl: 'http://alias.invalid/v1', lookupImpl });
    t.after(() => other.stop());
    assert.equal((await other.start()).port, port);
    await other.stop();
  }
  assert.deepEqual(lookups, ['alias.invalid', 'alias.invalid']);
});

async function replayDeletion(t: TestContext, startId: string, prefix: AnthropicContentBlock[]) {
  const f = await fixture(t);
  const body = request();
  const input = { action: 'replace', changes: [{ start_id: startId, text: null }] };
  const content = [...prefix, { ...toolBlock('fold'), input }];
  f.reply((res) => res.end(JSON.stringify({ type: 'message', content, usage })));
  await (await f.send(body)).text();
  const core = [...f.cores.values()][0];
  const reply = await mcpCall(f.dispatch(), 'fold', input);
  assert.ok(!reply.isError, reply.content[0].text);
  body.messages.push({ role: 'assistant', content }, { role: 'user', content: [result('fold', 'raw output')] });

  f.reply((res) => res.end(JSON.stringify({ usage: { input_tokens: 42, output_tokens: 5 } })));
  await (await f.send(body, path + '/count_tokens')).text();
  const counted = JSON.parse(f.received.at(-1)!.raw).messages;
  assert.equal(core.status().requests, 1);
  await (await f.send(body)).text();
  const sent = JSON.parse(f.received.at(-1)!.raw).messages;
  assert.deepEqual(sent, counted);
  assert.equal(core.status().requests, 2);
  const { telemetry } = await f.control('status?sessionId=' + sessionId);
  assert.equal(telemetry.requests, 2);
  assert.deepEqual(telemetry.lastUsage, { input: 42, cached: 0, output: 5 });
  const live = core.view().flatMap((node) => node.messages ?? []);
  assert.ok(!live.some((message) => message.id === 'a:pending:fold'));
  return { sent, live, receipt: { type: 'text', text: receiptMessage(reply.content[0].text) } };
}

test('MCP deletion of the leading user keeps both projections active and records usage', async (t) => {
  const { sent, live, receipt } = await replayDeletion(t, 'r000001', [{ type: 'redacted_thinking', data: 'opaque' }]);
  assert.deepEqual(sent, [
    { role: 'user', content: [{ type: 'text', text: receiptMessage('Earlier context removed.') }] },
    { role: 'assistant', content: 'old answer' },
    { role: 'user', content: [{ type: 'text', text: 'current work' }, receipt] },
  ]);
  assert.ok(!live.some((message) => message.id === 'a:tu:fold'));
});

test('a consumed pending call preserves its explanation identically in counts and messages', async (t) => {
  const explanation = { type: 'text', text: 'important explanation' };
  const { sent, live, receipt } = await replayDeletion(t, 'r000002', [explanation]);
  assert.deepEqual(sent, [
    { role: 'user', content: [{ type: 'text', text: 'old question' }, { type: 'text', text: 'current work' }] },
    { role: 'assistant', content: [explanation] },
    { role: 'user', content: [receipt] },
  ]);
  assert.deepEqual(live.find((message) => message.id === 'a:tu:fold')?.content, [explanation]);
});

test('helpers, probes, unknown counts, errors and unrelated routes stay transparent', async (t) => {
  const f = await fixture(t);
  const body = request();
  const helpers: [string, AnthropicRequest][] = [
    [path + '/count_tokens', body], [path, { ...body, tools: [] }],
    [path, { ...body, max_tokens: 1 }], ['/other?param=1', body],
  ];
  for (const [route, payload] of helpers) {
    await (await f.send(payload, route)).text();
    assert.equal(f.received.at(-1)!.raw, JSON.stringify(payload));
  }
  assert.equal(f.cores.size, 0);
  f.reply((res) => { res.writeHead(429, { 'retry-after': '3' }); res.end('wait'); });
  const get = await fetch(f.url + '/models?mode=list%20all&raw=~');
  assert.equal(get.status, 429);
  assert.equal(get.headers.get('retry-after'), '3');
  assert.equal(await get.text(), 'wait');
  assert.equal(f.received.at(-1)!.method, 'GET');
  assert.equal(f.received.at(-1)!.url, '/base/models?mode=list%20all&raw=~');
  await (await f.send(body, path, '../unsafe')).text();
  const [key, core] = [...f.cores][0];
  assert.match(key, /^h_[0-9a-f]{64}\.[0-9a-f]{16}$/);
  assert.equal(core.archive, join(f.workspace, '.penro', key));
  assert.deepEqual(f.proxy.status(), { sessions: [] });
  for (const file of ['history.jsonl', 'history.txt', 'active.json', 'proxy-state.json'])
    assert.ok(!existsSync(join(core.archive, file)));
  assert.equal(core.status().requests, 0);
});

for (const failure of ['HTTP 500', 'network failure']) {
  test(failure + ' rolls back the transcript and leaves a pending primary handoff retryable', async (t) => {
    const f = await fixture(t);
    const main = request();
    await (await f.send(main)).text();
    const [key, core] = [...f.cores][0];
    const file = join(core.archive, 'proxy-state.json');
    const before = readFileSync(file, 'utf8');
    const view = core.view();
    const update = t.mock.method(core, 'updateModel');
    const next = structuredClone(main);
    next.model = 'model-b';
    next.messages.push({ role: 'assistant', content: 'done' }, { role: 'user', content: 'new work' });
    const errorBytes = Buffer.from([0, 255, 13, 10]);
    async function reject(body: AnthropicRequest) {
      const snapshot = readFileSync(file, 'utf8');
      let pending: { snapshot: string; primary: unknown; updates: number } | undefined;
      const updates = update.mock.callCount();
      f.reply((res) => {
        pending = {
          snapshot: readFileSync(file, 'utf8'), primary: f.proxy.status(key).primary, updates: update.mock.callCount(),
        };
        if (failure === 'network failure') return res.destroy();
        res.writeHead(500, { 'retry-after': '7' });
        res.end(errorBytes);
      });
      const response = await f.send(body);
      assert.deepEqual(pending, { snapshot, primary: true, updates });
      if (failure === 'network failure') {
        assert.equal(response.status, 502);
        assert.deepEqual(await response.json(), { error: 'Upstream request failed' });
      } else {
        assert.equal(response.status, 500);
        assert.equal(response.headers.get('retry-after'), '7');
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), errorBytes);
      }
      f.reply((res) => res.end(JSON.stringify({ usage })));
    }
    await reject(next);
    assert.equal(update.mock.callCount(), 0);
    assert.deepEqual(core.view(), view);
    assert.equal(readFileSync(file, 'utf8'), before);
    const status = await f.control('status?sessionId=' + sessionId);
    assert.equal(status.projectionActive, false);
    assert.equal(status.contextLimitError, false);
    assert.deepEqual(status.telemetry, JSON.parse(before).telemetry);
    assert.equal(status.sessionKey, key);
    await (await f.send(main, path + '/count_tokens')).text();
    assert.deepEqual(core.view(), view);
    await (await f.send(next)).text();
    assert.deepEqual(f.turns, [true, true, true]);
    assert.equal(update.mock.callCount(), 1);
    assert.equal(f.proxy.status(key).conflicted, false);
    assert.equal(f.proxy.status(key).projectionActive, true);
    const after = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(after.recordIds.length, next.messages.length);
    assert.notEqual(after.telemetry.lastUserHash, JSON.parse(before).telemetry.lastUserHash);

    await f.control('native-compact', { sessionId });
    const marker = join(f.workspace, '.penro', '.primary', sessionId + '.json');
    const pending = readFileSync(marker, 'utf8');
    const committed = readFileSync(file, 'utf8');
    const rewritten = request('rewritten opening');
    const candidate = sessionId + '.' + deriveStreamKey(rewritten);
    await reject(rewritten);
    assert.equal(readFileSync(marker, 'utf8'), pending);
    assert.equal(readFileSync(file, 'utf8'), committed);
    const primary = await f.control('status?sessionId=' + sessionId);
    assert.equal(primary.sessionKey, key);
    assert.equal(primary.projectionActive, false);
    assert.throws(() => f.proxy.status(candidate), /Unknown sessionKey/);
    assert.ok(!existsSync(join(f.cores.get(candidate)!.archive, 'proxy-state.json')));
    assert.deepEqual(f.turns, [true, true, true]);
    await (await f.send(rewritten)).text();
    assert.deepEqual(f.turns, [true, true, true, true]);
    assert.equal((await f.control('status?sessionId=' + sessionId)).sessionKey, candidate);
    assert.equal(f.proxy.status(key).primary, false);
    assert.deepEqual(JSON.parse(readFileSync(marker, 'utf8')), { primarySessionKey: candidate });
  });
}

const responses = [
  { route: path, stream: false, body: JSON.stringify({ content: [toolBlock('answer')], usage }) },
  { route: path, stream: true, body: frame({ type: 'message_start', message: { usage } }) +
    frame({ type: 'message_stop' }) },
  { route: path + '/count_tokens', stream: false, body: JSON.stringify({ input_tokens: 42 }) },
];

test('corrupt saved state preserves request bytes and complete JSON, SSE and count responses', async (t) => {
  const f = await fixture(t);
  await (await f.send(request())).text();
  const file = join([...f.cores.values()][0].archive, 'proxy-state.json');
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  for (const corrupt of ['{broken', 'null', '[]', '{"telemetry":false}',
    JSON.stringify({ ...saved, profile: 42 }),
    JSON.stringify({ ...saved, recordIds: [1] }), JSON.stringify({ ...saved, recordIds: 'invalid' })]) {
    for (const { route, stream, body } of responses) {
      await f.restart();
      writeFileSync(file, corrupt);
      f.reply((res) => {
        res.setHeader('content-type', stream ? 'text/event-stream' : 'application/json');
        res.end(body);
      });
      const raw = JSON.stringify({ ...request(), stream }, null, 2) + '\n';
      const response = await f.sendRaw(raw, route);
      assert.equal(response.status, 200);
      assert.equal(await response.text(), body);
      assert.equal(f.received.at(-1)!.raw, raw);
    }
  }
});

test('corrupt frozen state never registers a writable session on retries', async (t) => {
  const f = await fixture(t);
  await (await f.send(request())).text();
  const [sessionKey, core] = [...f.cores][0];
  await f.control('freeze', { sessionKey });
  const file = join(core.archive, 'proxy-state.json');
  const corrupt = readFileSync(file, 'utf8').trimEnd().slice(0, -1);
  assert.match(corrupt, /"frozen":true/);
  writeFileSync(file, corrupt);
  await f.restart();
  const raw = JSON.stringify(request(), null, 2) + '\n';
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await f.sendRaw(raw);
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(f.received.at(-1)!.raw, raw);
    assert.deepEqual(f.proxy.status(), { sessions: [] });
    assert.throws(() => f.proxy.handleToolCall({
      sessionKey, action: 'replace', changes: [{ start_id: 'r000001', text: null }],
    }), /Unknown sessionKey/);
    assert.equal(readFileSync(file, 'utf8'), corrupt);
  }
});

test('request and response persistence failures never truncate successful upstream replies', async (t) => {
  const f = await fixture(t);
  await (await f.send(request())).text();
  const core = [...f.cores.values()][0];
  const file = join(core.archive, 'proxy-state.json');
  function blockWrites() {
    rmSync(file, { force: true });
    mkdirSync(file);
  }
  for (const beforeRequest of [true, false]) {
    for (const { route, stream, body } of responses) {
      if (beforeRequest) blockWrites();
      f.reply((res) => {
        // Fail telemetry persistence only after the request has been synced.
        if (!beforeRequest) blockWrites();
        res.setHeader('content-type', stream ? 'text/event-stream' : 'application/json');
        res.end(body);
      });
      const raw = JSON.stringify({ ...request(), stream }, null, 2);
      const response = await f.sendRaw(raw, route);
      assert.equal(response.status, 200);
      assert.equal(await response.text(), body);
      if (route === path) assert.equal(f.proxy.status([...f.cores.keys()][0]).projectionActive, true);
      rmSync(file, { recursive: true });
    }
  }
  assert.equal(core.status().requests, 5);
});

test('context limits on non-success replies suspend projection without changing saved usage', async (t) => {
  const f = await fixture(t);
  const main = request();
  await (await f.send(main)).text();
  const [key, core] = [...f.cores][0];
  const file = join(core.archive, 'proxy-state.json');
  const saved = readFileSync(file, 'utf8');
  for (const [status, message, limited] of [
    [413, 'maximum context exceeded', true], [422, 'context_length_exceeded', true],
    [400, 'too many tokens', true], [413, 'payload too large', false],
  ] as const) {
    f.reply((res) => { res.writeHead(status); res.end(message); });
    const response = await f.send(main);
    assert.equal(response.status, status);
    assert.equal(await response.text(), message);
    assert.equal(f.proxy.status(key).projectionActive, false);
    assert.equal(f.proxy.status(key).contextLimitError, limited);
    assert.equal(readFileSync(file, 'utf8'), saved);
  }
});

test('projection status requires a live success after restart and after an unprojected turn', async (t) => {
  const f = await fixture(t);
  const main = request();
  await (await f.send(main)).text();
  const [key, core] = [...f.cores][0];
  const file = join(core.archive, 'proxy-state.json');
  const saved = readFileSync(file, 'utf8');
  assert.equal(f.proxy.status(key).projectionActive, true);
  await f.restart();
  let beforeHeaders: unknown;
  f.reply((res) => {
    beforeHeaders = f.proxy.status(key).projectionActive;
    res.end(JSON.stringify({ usage }));
  });
  await (await f.send(main)).text();
  assert.equal(beforeHeaders, false);
  assert.equal(f.proxy.status(key).projectionActive, true);
  const accepted = readFileSync(file, 'utf8');
  assert.equal(JSON.parse(accepted).telemetry.requests, JSON.parse(saved).telemetry.requests + 1);
  const raw = JSON.stringify({ ...main, tools: [] }, null, 2);
  await (await f.sendRaw(raw)).text();
  assert.equal(f.received.at(-1)!.raw, raw);
  assert.equal(f.proxy.status(key).projectionActive, false);
  assert.equal(readFileSync(file, 'utf8'), accepted);
  await (await f.send(main, path + '/count_tokens')).text();
  assert.equal(f.proxy.status(key).projectionActive, false);
  await (await f.send(main)).text();
  assert.equal(f.proxy.status(key).projectionActive, true);
});

for (const failure of [400, 500, 'network'] as const) {
  test('a rejected turn after restart leaves no archive trace on ' + failure, async (t) => {
    const f = await fixture(t);
    const main = request();
    const phrase = 'rejected after restart';
    const rejected: AnthropicRequest = { ...main, messages: [...main.messages,
      { role: 'assistant', content: phrase }, { role: 'user', content: 'another question' }] };
    await (await f.send(main)).text();
    const [key, core] = [...f.cores][0];
    const deleted = failure === 400;
    if (deleted) core.replace([{ start_id: core.view()[0].id, text: null }]);
    const archive = () => ['history.jsonl', 'history.txt', 'active.json', 'proxy-state.json']
      .map((file) => readFileSync(join(core.archive, file)));
    const baseline = archive();
    const visible = core.view();
    const turns = f.turns.length;
    function assertUnchanged() {
      const restored = f.cores.get(key)!;
      assert.equal(restored.status().requests, 0);
      assert.deepEqual(restored.view(), visible);
      assert.deepEqual(restored.find([phrase]), []);
      assert.deepEqual(archive(), baseline);
      assert.equal(f.turns.length, turns);
      if (deleted) assert.deepEqual(restored.find(['old question']), []);
    }

    let atUpstream: Buffer[] | undefined;
    f.reply((res, input) => {
      if (input.url.endsWith('/count_tokens')) return res.end('{"input_tokens":7}');
      atUpstream = archive();
      if (failure === 'network') return res.destroy();
      res.writeHead(failure);
      res.end('Rejected by upstream');
    });
    async function reject(body: AnthropicRequest) {
      const response = await f.send(body);
      assert.equal(response.status, failure === 'network' ? 502 : failure);
      await response.text();
      assert.deepEqual(atUpstream, baseline);
      assertUnchanged();
    }

    await f.restart();
    if (deleted) {
      // Restore the session through Messages while leaving the accepted baseline on disk.
      await reject(main);
      await (await f.send(main, path + '/count_tokens')).text();
      const count = f.received.at(-1)!.raw;
      assert.match(count, /Earlier context removed/);
      assert.doesNotMatch(count, /old question/);
      assertUnchanged();
    }
    await reject(rejected);
    const sent = f.received.at(-1)!.raw;
    assert.ok(sent.includes(phrase));
    if (deleted) assert.doesNotMatch(sent, /old question/);

    await f.restart();
    await reject(main);
  });
}

test('a deferred sync failure relays the accepted response without advancing the session', async (t) => {
  const f = await fixture(t);
  const main = request();
  await (await f.send(main)).text();
  await f.restart();
  f.reply((res) => { res.writeHead(500); res.end(); });
  await (await f.send(main)).text();
  const [key, core] = [...f.cores][0];
  const baseline = core.view();
  const sync = t.mock.method(core, 'sync', () => { throw Error('Injected deferred sync failure'); });
  const failed: AnthropicRequest = { ...main, messages: [...main.messages, { role: 'assistant', content: 'unsynced' }] };
  const reply = JSON.stringify({ usage });
  f.reply((res) => res.end(reply));
  const response = await f.send(failed);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), reply);
  assert.equal(sync.mock.callCount(), 1);
  sync.mock.restore();
  assert.deepEqual(core.view(), baseline);
  assert.equal(core.status().requests, 0);
  assert.equal(f.proxy.status(key).usageFresh, false);
  assert.equal(f.proxy.status(key).projectionActive, false);

  await (await f.send(main)).text();
  assert.equal(f.proxy.status(key).conflicted, false);
  assert.equal(f.proxy.status(key).projectionActive, true);
});

test('projection, usage and stream parser exceptions stay local', async (t) => {
  const f = await fixture(t);
  await (await f.send(request())).text();
  const core = [...f.cores.values()][0];
  const fail = (): never => { throw Error('Injected failure'); };
  for (const [method, route] of [['sync', path], ['view', path + '/count_tokens']] as const) {
    const mock = t.mock.method(core, method, fail);
    const raw = JSON.stringify(request(), null, 2);
    const response = await f.sendRaw(raw, route);
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(f.received.at(-1)!.raw, raw);
    assert.equal(mock.mock.callCount(), 1);
    mock.mock.restore();
    assert.equal(f.proxy.status([...f.cores.keys()][0]).projectionActive, false);
  }
  const record = t.mock.method(core, 'recordUsage', fail);
  for (const { stream, body } of responses.slice(0, 2)) {
    f.reply((res) => {
      res.setHeader('content-type', stream ? 'text/event-stream' : 'application/json');
      res.end(body);
    });
    const response = await f.send({ ...request(), stream });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), body);
  }
  assert.equal(record.mock.callCount(), 2);
  record.mock.restore();
  for (const method of ['push', 'finish'] as const) {
    const mock = t.mock.method(AnthropicSseTap.prototype, method, fail);
    const response = await f.send({ ...request(), stream: true });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), responses[1].body);
    assert.ok(mock.mock.callCount() > 0);
    mock.mock.restore();
  }
});

test('non-origin request targets are rejected before forwarding', async (t) => {
  const f = await fixture(t);
  const { port } = f.proxy.address()!;
  for (const target of ['//example.invalid/v1/messages', 'http://example.invalid/v1/messages',
    '/\\example.invalid/v1/messages', '/\\example.invalid/_penro/health']) {
    const req = http.request({ host, port, path: target });
    const response = once(req, 'response');
    req.end();
    const [res] = await response;
    let raw = '';
    for await (const chunk of res) raw += chunk;
    assert.equal(res.statusCode, 400);
    assert.deepEqual(JSON.parse(raw), { error: 'Invalid request path' });
  }
  assert.equal(f.received.length, 0);
});

test('only public health bypasses control authorization and non-loopback binds fail', async (t) => {
  assert.throws(() => createAnthropicProxy({ host: [0, 0, 0, 0].join('.') }), /loopback/);
  const f = await fixture(t);
  assert.deepEqual(await (await fetch(f.url + '/_penro/health')).json(), { ok: true });
  for (const route of ['status', 'tool', 'freeze', 'bind-call', 'native-compact', 'unknown']) {
    const response = await fetch(f.url + '/_penro/' + route, {
      method: route === 'status' ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + 'x'.repeat(f.proxy.controlToken.length) },
    });
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: 'Unauthorized' });
  }
  assert.equal((await fetch(f.url + '/_penro/status')).status, 401);
  assert.equal(f.received.length, 0);
});

test('shutdown requires authorization and delivers its acknowledgment before closing', async (t) => {
  const f = await fixture(t);
  const endpoint = f.url + '/_penro/shutdown';
  for (const authorization of ['', auth]) {
    const denied = await fetch(endpoint, { method: 'POST', headers: authorization ? { authorization } : {} });
    assert.equal(denied.status, 401);
    assert.ok(f.proxy.server.listening);
  }
  const closed = once(f.proxy.server, 'close');
  const response = await fetch(endpoint, {
    method: 'POST', headers: { authorization: 'Bearer ' + f.proxy.controlToken },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  await closed;
  assert.equal(f.proxy.address(), undefined);
  assert.equal(f.received.length, 0);
});

test('freeze, preset and telemetry persist; explicit bindings and host controls target one session', async (t) => {
  const f = await fixture(t);
  const body = request();
  await (await f.send(body)).text();
  const [key, first] = [...f.cores][0];
  const file = join(first.archive, 'proxy-state.json');
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  await f.control('preset', { sessionId, preset: 'experimental' });
  assert.equal((await f.control('freeze', { sessionKey: key })).frozen, true);
  await f.restart();
  await (await f.send(body)).text();
  assert.deepEqual(f.turns, [true]);
  const status = await f.control('status?sessionId=' + sessionId);
  assert.equal(status.frozen, true);
  assert.equal(status.preset, 'experimental');
  assert.equal(status.telemetry.requests, 2);
  const large = { sessionId, toolName: 'Bash', command: 'list', text: 'long output\n'.repeat(20000) };
  assert.deepEqual(await f.control('offload', large), { offloaded: false });
  assert.throws(() => f.proxy.handleToolCall({ action: 'replace', changes: [], sessionId }), /frozen/);
  await f.control('unfreeze', { sessionId });
  await f.restart();
  await (await f.send(body)).text();
  assert.equal((await f.control('status?sessionKey=' + key)).frozen, false);
  const offloaded = await f.control('offload', large);
  assert.equal(offloaded.offloaded, true);
  assert.ok(offloaded.savedTokens > 0);
  assert.ok(offloaded.preview.length < large.text.length);
  assert.equal(readFileSync(offloaded.file, 'utf8'), large.text);
  assert.deepEqual(await f.control('offload', {
    sessionId, toolName: 'Read', path: offloaded.file, text: large.text,
  }), { offloaded: false });
  const core = f.cores.get(key)!;
  const prefixIds = core.view()[0].messages!.map((m) => m.id);
  await f.control('native-compact', { sessionId, key: 'native', prefixIds, summary: 'host state' });
  assert.equal(core.view()[0].text, 'host state');
  assert.equal(core.status().native_compaction_count, 1);
  await (await f.send(request('another stream'))).text();
  assert.equal((await f.control('status')).sessions.length, 2);
  const bound = await f.control('bind-call', { sessionId, streamKey: deriveStreamKey(body), callId: 'manual' });
  assert.equal(bound.sessionKey, key);
  const lookup = f.proxy.handleToolCall({ action: 'find', callId: 'manual', queries: ['host state'] });
  assert.match(lookup.text, /host state/);
});

test('offload applies the higher error threshold to otherwise identical Bash output', async (t) => {
  const f = await fixture(t, (text) => text.length);
  await (await f.send(request())).text();
  const output = { sessionId, toolName: 'Bash', text: 'x\n'.repeat(POLICY_PRIORS.ERROR_INGRESS_FLOOR_TOKENS / 2) };
  assert.deepEqual(await f.control('offload', { ...output, isError: true }), { offloaded: false });
  const saved = await f.control('offload', { ...output, isError: false });
  assert.equal(saved.offloaded, true);
  assert.equal(saved.savedTokens, output.text.length - saved.preview.length);
});

test('a live SSE call is immediately routable and disconnect cancels upstream without billing', async (t) => {
  const f = await fixture(t);
  await (await f.send(request('other stream'))).text();
  let closed!: () => void;
  const disconnected = new Promise<void>((resolve) => { closed = resolve; });
  f.reply((res) => {
    res.on('close', closed);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(frame({ type: 'message_start', message: { usage } }) +
      frame({ type: 'content_block_start', content_block: toolBlock('live') }) +
      frame({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage }));
  });
  const controller = new AbortController();
  const body = request();
  const response = await f.send({ ...body, stream: true }, path, sessionId, controller.signal);
  const reader = response.body!.getReader();
  let received = '';
  while (!received.includes('message_delta')) {
    const chunk = await reader.read();
    assert.ok(!chunk.done);
    received += new TextDecoder().decode(chunk.value);
  }
  const lookup = await mcpCall(f.dispatch(), 'live', { action: 'find', queries: ['old question'] });
  assert.match(lookup.content[0].text, /old question/);
  controller.abort();
  await disconnected;
  const core = f.cores.get(sessionId + '.' + deriveStreamKey(body))!;
  assert.equal(core.status().requests, 0);
  assert.equal((await f.control('status?sessionKey=' + sessionId + '.' + deriveStreamKey(body))).telemetry.requests, 0);
});

test('failed replacements restore the live transcript; parallel calls cannot consume siblings', async (t) => {
  const f = await fixture(t);
  f.reply((res) => res.end(JSON.stringify({ content: [toolBlock('one'), toolBlock('two')] })));
  await (await f.send(request())).text();
  const core = [...f.cores.values()][0];
  const before = core.view();
  const changes = [{ start_id: before[0].id, end_id: before[1].id, text: null }];
  assert.throws(() => f.proxy.handleToolCall({ action: 'replace', callId: 'one', changes }), /alone/);
  assert.throws(() => f.proxy.handleToolCall({
    action: 'replace', callId: 'single', changes: [{ start_id: before.at(-1)!.id, text: null }],
  }), /protected/);
  assert.deepEqual(core.view(), before);
  assert.deepEqual(core.receipts, {});
  assert.equal(core.history().length, 0);
  f.proxy.handleToolCall({ action: 'replace', callId: 'single', changes });
  await (await f.send(request(), path + '/count_tokens')).text();
  assert.doesNotMatch(f.received.at(-1)!.raw, /old question/);
});

test('MCP uses the shared tool schema and metadata priorities and surfaces control errors', async () => {
  const requests: unknown[] = [];
  let denied = true;
  const dispatch = createMcpDispatcher({
    proxyUrl: 'http://' + host + '/', controlToken: 'demo',
    async fetchImpl(input, init) {
      requests.push({ url: String(input), body: JSON.parse(String(init?.body)),
        authorization: new Headers(init?.headers).get('authorization') });
      return denied ? Response.json({ error: 'denied' }, { status: 401 }) : Response.json({ text: 'accepted' });
    },
  });
  assert.deepEqual(await dispatch('initialize'), {
    protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'penro-loop', version: '1.2.1' },
  });
  assert.deepEqual(await dispatch('tools/list'), {
    tools: [{ name: 'penro_context', description: tool.description, inputSchema: tool.schema }],
  });
  assert.deepEqual(await dispatch('ping'), {});
  assert.deepEqual(await dispatch('resources/list'), { resources: [] });
  assert.deepEqual(await dispatch('resources/templates/list'), { resourceTemplates: [] });
  const args = { action: 'find', queries: ['phrase'] };
  for (const _meta of [
    { 'claudecode/toolUseId': 'a', toolUseId: 'b', callId: 'c', sessionId: 's', threadId: 't' },
    { toolUseId: 'b', callId: 'c', threadId: 't' }, { callId: 'c' },
  ]) {
    assert.deepEqual(await dispatch('tools/call', { name: 'penro_context', arguments: args, _meta }),
      { isError: true, content: [{ type: 'text', text: 'denied' }] });
  }
  const expected = { url: 'http://' + host + '/_penro/tool', authorization: 'Bearer ' + 'demo' };
  assert.deepEqual(requests, [
    { ...expected, body: { ...args, callId: 'a', sessionId: 's' } },
    { ...expected, body: { ...args, callId: 'b', sessionId: 't' } },
    { ...expected, body: { ...args, callId: 'c' } },
  ]);
  const replacement = { action: 'replace', changes: [{ start_id: 'r000001', text: null }] };
  for (const invalid of [{ ...args, changes: replacement.changes }, { ...replacement, queries: ['old'] },
    { ...args, sessionKey: 'other' }, { action: 'invalid' }]) {
    const reply = await mcpCall(dispatch, 'invalid', invalid);
    assert.equal(reply.isError, true);
    assert.match(reply.content[0].text, /Invalid penro_context/);
  }
  const unknown = await dispatch('tools/call', { name: 'other' }) as Reply;
  assert.equal(unknown.isError, true);
  assert.equal(requests.length, 3);
  denied = false;
  for (const empty of [[], null]) {
    for (const [input, active] of [[{ ...args, changes: empty }, args], [{ ...replacement, queries: empty }, replacement]]) {
      assert.deepEqual(await mcpCall(dispatch, 'valid', input), { content: [{ text: 'accepted', type: 'text' }] });
      assert.deepEqual(requests.at(-1), { ...expected, body: { ...active, callId: 'valid' } });
    }
  }
});

test('proxy validates the shared envelope and every supplied selector before routing', async (t) => {
  const f = await fixture(t);
  await (await f.send(request())).text();
  const [sessionKey, core] = [...f.cores][0];
  const args = { action: 'find', queries: ['old'], sessionKey, sessionId, callId: 'test' };
  assert.equal((await f.control('tool', args)).status, 'context_lookup');
  const changes = [{ start_id: core.view()[0].id, text: null }];
  for (const extra of [{ changes }, { unknown: true }, { action: 'replace' }])
    assert.match((await f.control('tool', { ...args, ...extra }, 400)).error, /Invalid penro_context/);
  assert.match((await f.control('tool', { action: 'replace', changes, queries: ['old'], sessionKey }, 400)).error,
    /omit "queries" when action is "replace"/);
  for (const key of ['callId', 'sessionKey', 'sessionId']) {
    for (const invalid of [' ', null, 42])
      assert.equal((await f.control('tool', { ...args, [key]: invalid }, 400)).error, 'Expected ' + key);
  }
  for (const empty of [[], null]) {
    assert.equal((await f.control('tool', { ...args, changes: empty })).status, 'context_lookup');
    const changes = [{ start_id: core.view()[0].id, text: null }];
    assert.equal((await f.control('tool', { action: 'replace', changes, queries: empty, sessionKey })).status, 'replaced');
  }
});

test('one MCP deadline covers stalled headers and body reads and releases the next ping', async () => {
  for (const phase of ['headers', 'body']) {
    let signal: AbortSignal | null | undefined;
    const dispatch = createMcpDispatcher({
      proxyUrl: 'http://' + host, controlToken: 'demo', timeoutMs: 10,
      async fetchImpl(_, init) {
        signal = init?.signal;
        if (phase === 'headers') return new Promise<Response>(() => {});
        const response = new Response();
        response.text = () => new Promise<string>(() => {});
        return response;
      },
    });
    const reply = await mcpCall(dispatch, 'first', { action: 'find', queries: ['old'] });
    assert.equal(reply.isError, true);
    assert.equal(reply.content[0].text, 'Proxy request timed out');
    assert.ok(signal?.aborted);
    assert.deepEqual(await dispatch('ping'), {});
  }
});

const root = fileURLToPath(new URL('../', import.meta.url));

async function runStdio(args: string[], env: NodeJS.ProcessEnv, input: string) {
  const child = spawn(process.execPath, args, { cwd: root, env });
  const done = once(child, 'close');
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', (value) => { stdout += value; });
  child.stderr.setEncoding('utf8').on('data', (value) => { stderr += value; });
  child.stdin.end(input);
  const [code] = await done;
  assert.equal(code, 0, stderr);
  assert.ok(stdout.trim(), 'Expected a response on stdout');
  return stdout.trim().split('\n').map((line) => JSON.parse(line));
}

test('MCP rejects partial overrides before sending a runtime credential to a different URL', async (t) => {
  const f = await fixture(t);
  const file = join(f.workspace, 'runtime.json');
  writeRuntimeFile(file, { url: f.url, token: f.proxy.controlToken, pid: process.pid });
  let requests = 0;
  const other = http.createServer((_, res) => { requests++; res.end('{}'); });
  t.after(() => { other.closeAllConnections(); other.close(); });
  other.listen(0, host);
  await once(other, 'listening');
  const address = other.address();
  assert.ok(address && typeof address === 'object');
  const proxyUrl = 'http://' + host + ':' + address.port;
  for (const source of ['environment', 'options']) {
    const env: NodeJS.ProcessEnv = { ...process.env, PENRO_RUNTIME_FILE: file, PENRO_PROXY_URL: proxyUrl };
    delete env.PENRO_CONTROL_TOKEN;
    let args = ['integrations/mcp.ts'];
    if (source === 'options') {
      env.PENRO_PROXY_URL = f.url;
      env.PENRO_CONTROL_TOKEN = f.proxy.controlToken;
      args = ['--input-type=module', '--eval', [
        "import { serveStdioMcp } from './integrations/mcp.ts';",
        'await serveStdioMcp({ proxyUrl: ' + JSON.stringify(proxyUrl) + ' });',
      ].join('\n')];
    }
    const child = spawn(process.execPath, args, { cwd: root, env });
    const done = once(child, 'close');
    let error = '';
    child.stderr.on('data', (chunk) => { error += chunk; });
    child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'penro_context', arguments: { action: 'find', queries: ['question'] } } }) + '\n');
    const [code] = await done;
    assert.equal(code, 1);
    assert.match(error, /Configure PENRO_PROXY_URL and PENRO_CONTROL_TOKEN/);
    assert.ok(!error.includes(f.proxy.controlToken));
    assert.equal(requests, 0);
  }
});

test('relative MCP launch reads the runtime file and ignores blank lines and notifications', async (t) => {
  const f = await fixture(t);
  await (await f.send(request())).text();
  const file = join(f.workspace, 'runtime.json');
  const runtime = { url: f.url, token: f.proxy.controlToken, pid: process.pid };
  writeRuntimeFile(file, runtime);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readRuntimeFile(file), runtime);
  const env: NodeJS.ProcessEnv = { ...process.env, PENRO_RUNTIME_FILE: file };
  delete env.PENRO_PROXY_URL;
  delete env.PENRO_CONTROL_TOKEN;
  const lines = [
    { method: 'notifications/initialized' }, { method: 'ping', id: 0 },
    { method: 'unknown', id: 1 },
    { method: 'tools/call', id: 'two', params: { name: 'penro_context', arguments: { action: 'find', queries: ['current'] } } },
  ];
  const input = lines.map((line) => JSON.stringify({ jsonrpc: '2.0', ...line })).join('\n \t\n');
  const replies = await runStdio(['integrations/mcp.ts'], env, '\n' + input + '\n{\n\n');
  assert.equal(replies.length, 4);
  assert.deepEqual(replies[0], { jsonrpc: '2.0', id: 0, result: {} });
  assert.deepEqual(replies[1], { jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'Method not found' } });
  assert.equal(replies[2].id, 'two');
  assert.match(replies[2].result.content[0].text, /current work/);
  assert.deepEqual(replies[3], { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
});

test('a symlink to the MCP entrypoint serves stdio', async (t) => {
  const { workspace } = session(t);
  const link = join(workspace, 'server.ts');
  try {
    symlinkSync(join(root, 'integrations', 'mcp.ts'), link);
  } catch (error) {
    if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM')
      return t.skip('Windows denied symlink creation');
    throw error;
  }
  const env = { ...process.env, PENRO_PROXY_URL: 'http://' + host, PENRO_CONTROL_TOKEN: 'demo' };
  const replies = await runStdio([link], env, '{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
  assert.deepEqual(replies, [{ jsonrpc: '2.0', id: 1, result: {} }]);
});

test('unexpected MCP dispatch failures return an internal error without leaking details', async () => {
  const script = [
    "import { tool } from './src/tool.ts';",
    "import { serveStdioMcp } from './integrations/mcp.ts';",
    "Object.defineProperty(tool, 'schema', { get() { throw Error('private details'); } });",
    'await serveStdioMcp();',
  ].join('\n');
  const env = { ...process.env, PENRO_PROXY_URL: 'http://' + host, PENRO_CONTROL_TOKEN: 'demo' };
  const replies = await runStdio(['--input-type=module', '--eval', script], env,
    '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n{"jsonrpc":"2.0","id":2,"method":"ping"}\n');
  assert.deepEqual(replies, [
    { jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'Internal error' } },
    { jsonrpc: '2.0', id: 2, result: {} },
  ]);
});

test('fail-open sync still keeps state.records, bindings and usage accounting aligned', async (t) => {
  const f = await fixture(t);
  const body: AnthropicRequest = {
    model: 'model-a', tools: [{ name }], max_tokens: 100,
    messages: [
      { role: 'user', content: 'first task' },
      { role: 'assistant', content: [toolBlock('dangling')] },
    ],
  };
  f.reply((res) => res.end(JSON.stringify({ type: 'message', content: [toolBlock('next')], usage })));
  await (await f.send(body)).text();
  const core = [...f.cores.values()][0];
  assert.equal(core.status().requests, 1);
  assert.equal(f.proxy.status([...f.cores.keys()][0]).projectionActive, false);
  const lookup = await mcpCall(f.dispatch(), 'next', { action: 'find', queries: ['first task'] });
  assert.ok(!lookup.isError);
  assert.match(lookup.content[0].text, /r000001/);
});

function branch(id: string) {
  const body = request('same opening');
  body.messages[1].content = [{ ...toolBlock(id), name: 'Read' }];
  body.messages[2].content = [result(id, 'answer for ' + id)];
  return body;
}

for (const restart of [false, true]) {
  test('a reused tool ID cannot mask a changed result ' + (restart ? 'after restart' : 'in memory'), async (t) => {
    const f = await fixture(t);
    const main = branch('read');
    main.messages.push({ role: 'assistant', content: 'finished reading' }, { role: 'user', content: 'next task' });
    await (await f.send(main)).text();
    const [key, core] = [...f.cores][0];
    const group = core.view()[1];
    assert.deepEqual(group.messages?.map((m) => m.id), ['a:tu:read', 'u:tr:read']);
    core.replace([{ start_id: group.id, text: 'private tool summary' }]);
    const file = join(core.archive, 'proxy-state.json');
    const saved = readFileSync(file, 'utf8');
    assert.match(JSON.parse(saved).recordIds[2], /^u:tr:read#[0-9a-f]{12}$/);
    const status = f.proxy.status(key);
    const changed = structuredClone(main);
    changed.messages[2].content = [result('read', 'different output')];
    const failed = structuredClone(main);
    failed.messages[2].content = [{ ...result('read', 'answer for read'), is_error: true }];
    for (const body of [changed, failed]) {
      const raw = JSON.stringify(body, null, 2) + '\n';
      await (await f.sendRaw(raw, path + '/count_tokens')).text();
      assert.equal(f.received.at(-1)!.raw, raw);
      assert.doesNotMatch(f.received.at(-1)!.raw, /private tool summary|penro_summary/);
      assert.deepEqual(f.proxy.status(key), status);
      assert.equal(readFileSync(file, 'utf8'), saved);
    }
    await (await f.send(main, path + '/count_tokens')).text();
    assert.match(f.received.at(-1)!.raw, /private tool summary/);
    if (restart) await f.restart();
    const raw = JSON.stringify(changed, null, 2) + '\n';
    await (await f.sendRaw(raw)).text();
    assert.equal(f.received.at(-1)!.raw, raw);
    assert.equal(f.proxy.status(key).conflicted, true);
    assert.equal(readFileSync(file, 'utf8'), saved);
  });
}

for (const mutation of ['image', 'block order', 'tool input', 'assistant body']) {
  for (const restart of [false, true]) {
    test('continuity rejects changed ' + mutation + (restart ? ' after restart' : ' in memory'), async (t) => {
      const f = await fixture(t);
      const main = branch('read');
      const caption = { type: 'text', text: 'describe' };
      const image = { type: 'image', source: { data: 'A', format: 'raw' } };
      main.messages[0].content = [caption, image];
      const call = { ...toolBlock('read'), name: 'Read', input: { path: 'a', options: { b: 2, a: 1 } } };
      const explanation = { type: 'text', text: 'reading' };
      main.messages[1].content = [explanation, call];
      main.messages.push({ role: 'assistant', content: 'done' }, { role: 'user', content: 'next' });
      const headers = { 'x-penro-stream-id': 'fixed' };
      await (await f.sendRaw(JSON.stringify(main), path, headers)).text();
      const [key, core] = [...f.cores][0];
      core.replace([{ start_id: core.view()[1].id, text: 'private summary' }]);
      const file = join(core.archive, 'proxy-state.json');
      const saved = readFileSync(file, 'utf8');
      const ids = JSON.parse(saved).recordIds;
      assert.match(ids[0], /^u:txt:[0-9a-f]{16}:0#[0-9a-f]{12}$/);
      assert.match(ids[1], /^a:tu:read#[0-9a-f]{12}$/);
      const retry = structuredClone(main);
      const cache_control = { type: 'ephemeral' };
      retry.messages[0].content = [caption, { source: { format: 'raw', data: 'A' }, type: 'image', cache_control }];
      retry.messages[1].content = [{ ...explanation, cache_control },
        { ...call, input: { options: { a: 1, b: 2 }, path: 'a' } }];
      await (await f.sendRaw(JSON.stringify(retry), path + '/count_tokens', headers)).text();
      assert.match(f.received.at(-1)!.raw, /private summary/);
      if (restart) await f.restart();
      const changed = structuredClone(main);
      if (mutation === 'image') changed.messages[0].content = [caption, { ...image, source: { ...image.source, data: 'B' } }];
      if (mutation === 'block order') changed.messages[0].content = [image, caption];
      if (mutation === 'tool input') changed.messages[1].content = [explanation, { ...call, input: { ...call.input, path: 'b' } }];
      if (mutation === 'assistant body') changed.messages[1].content = [{ ...explanation, text: 'different' }, call];
      const raw = JSON.stringify(changed, null, 2) + '\n';
      for (const route of [path + '/count_tokens', path]) {
        await (await f.sendRaw(raw, route, headers)).text();
        assert.equal(f.received.at(-1)!.raw, raw);
        assert.doesNotMatch(f.received.at(-1)!.raw, /private summary|penro_summary/);
        assert.equal(readFileSync(file, 'utf8'), saved);
        if (!restart || route === path) assert.equal(f.proxy.status(key).conflicted, route === path);
      }
      assert.equal(f.proxy.status(key).projectionActive, false);
    });
  }
}

test('a divergent count before any conflict cannot borrow a summary or poison the original stream', async (t) => {
  const f = await fixture(t);
  const main = request();
  await (await f.send(main)).text();
  const [key, core] = [...f.cores][0];
  const [first, second] = core.view();
  core.replace([{ start_id: first.id, end_id: second.id, text: 'private summary for A' }]);
  const before = core.view();
  const status = f.proxy.status(key);
  const file = join(core.archive, 'proxy-state.json');
  const saved = readFileSync(file, 'utf8');
  const other = request();
  other.messages[1].content = 'different answer';
  const raw = JSON.stringify(other, null, 2) + '\n';
  await (await f.sendRaw(raw, path + '/count_tokens')).text();
  assert.equal(f.received.at(-1)!.raw, raw);
  assert.doesNotMatch(f.received.at(-1)!.raw, /private summary for A|penro_summary/);
  assert.deepEqual(f.proxy.status(key), status);
  assert.deepEqual(core.view(), before);
  assert.equal(readFileSync(file, 'utf8'), saved);
  for (const route of [path + '/count_tokens', path]) {
    await (await f.send(main, route)).text();
    assert.match(f.received.at(-1)!.raw, /private summary for A/);
  }
  assert.equal(f.proxy.status(key).conflicted, false);
  assert.equal(core.status().requests, 2);
});

for (const legacy of [false, true]) {
  test('first divergent request after restart protects ' + (legacy ? 'legacy sources' : 'saved IDs'), async (t) => {
    const f = await fixture(t);
    const main = request();
    await (await f.send(main)).text();
    const [key, core] = [...f.cores][0];
    const [first, second] = core.view();
    core.replace([{ start_id: first.id, end_id: second.id, text: legacy ? 'saved summary' : null }]);
    const file = join(core.archive, 'proxy-state.json');
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(saved.recordIds.length, main.messages.length);
    if (legacy) {
      delete saved.recordIds;
      writeFileSync(file, JSON.stringify(saved));
    }
    const history = join(core.archive, 'history.jsonl');
    const disk = readFileSync(history, 'utf8');
    const before = core.view();
    await f.restart();
    const other = request();
    other.messages[1].content = 'divergent first answer';
    const raw = JSON.stringify(other, null, 2) + '\n';
    await (await f.sendRaw(raw)).text();
    assert.equal(f.received.at(-1)!.raw, raw);
    assert.equal(f.proxy.status(key).conflicted, true);
    assert.throws(() => f.proxy.handleToolCall({
      sessionKey: key, action: 'replace', changes: [{ start_id: before[0].id, text: null }],
    }), /Ambiguous stream identity/);
    const reopened = f.cores.get(key)!;
    assert.equal(reopened.status().requests, 0);
    assert.deepEqual(reopened.view(), before);
    assert.equal(readFileSync(history, 'utf8'), disk);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), saved);
    await f.restart();
    await (await f.send(main)).text();
    assert.equal(f.proxy.status(key).conflicted, false);
    assert.equal(f.cores.get(key)!.status().requests, 1);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).recordIds.length, main.messages.length);
    if (legacy) assert.match(f.received.at(-1)!.raw, /saved summary/);
    else assert.doesNotMatch(f.received.at(-1)!.raw, /old question|old answer/);
  });
}

test('literal session IDs cannot impersonate a hashed session or steal its bindings', async (t) => {
  const f = await fixture(t);
  const unsafe = '../unsafe';
  const digest = createHash('sha256').update(unsafe).digest('hex');
  const body = request();
  const keys = new Set<string>();
  for (const id of [unsafe, digest, 'h_' + digest]) {
    await (await f.send(body, path, id)).text();
    const { sessionKey } = await f.control('status?sessionId=' + encodeURIComponent(id));
    const bound = await f.control('bind-call', { sessionId: id, callId: 'call-' + keys.size });
    assert.equal(bound.sessionKey, sessionKey);
    keys.add(sessionKey);
  }
  assert.equal(keys.size, 3);
  assert.equal(f.cores.size, 3);
});

test('dots in explicit IDs cannot move the session and stream delimiter', async (t) => {
  const f = await fixture(t);
  for (const [id, stream, callId] of [['a.b', 'c', 'alpha'], ['a', 'b.c', 'beta']]) {
    await (await f.sendRaw(JSON.stringify(branch(callId)), path, {
      'x-claude-code-session-id': id, 'x-penro-stream-id': stream,
    })).text();
    const bound = await f.control('bind-call', { sessionId: id, streamKey: stream, callId });
    assert.equal(bound.sessionKey, (await f.control('status?sessionId=' + id)).sessionKey);
    const lookup = f.proxy.handleToolCall({ action: 'find', callId, queries: ['answer for'] });
    assert.ok(lookup.text.includes('answer for ' + callId));
  }
  assert.equal(f.cores.size, 2);
  const [[a, first], [b, second]] = [...f.cores];
  assert.match(a, /^h_[0-9a-f]{64}\.c$/);
  assert.match(b, /^a\.h_[0-9a-f]{64}$/);
  assert.notEqual(first.archive, second.archive);
  assert.equal(f.proxy.status(a).conflicted, false);
  assert.equal(f.proxy.status(b).conflicted, false);
});

for (const shrink of [false, true]) {
  test('same opening protects the first stream against ' + (shrink ? 'shrinkage' : 'divergence'), async (t) => {
    const f = await fixture(t);
    const a = branch('alpha');
    const b = branch('beta');
    if (shrink) b.messages.length = 1;
    // A second session prevents an unbound call from resolving by accident.
    await (await f.send(request('unrelated'))).text();
    const callId = 'bound';
    f.reply((res) => res.end(JSON.stringify({ content: [toolBlock(callId)], usage })));
    await (await f.send(a)).text();
    const key = sessionId + '.' + deriveStreamKey(a);
    const core = f.cores.get(key)!;
    const live = core.view();
    const history = join(core.archive, 'history.jsonl');
    const disk = readFileSync(history, 'utf8');
    const sync = t.mock.method(core, 'sync');
    f.reply((res) => res.end(JSON.stringify({ usage })));
    for (const [body, route] of [[b, path], [a, path], [a, path + '/count_tokens']] as const) {
      const raw = JSON.stringify(body, null, 2);
      const response = await f.sendRaw(raw, route);
      assert.equal(response.status, 200);
      assert.equal(await response.text(), JSON.stringify({ usage }));
      assert.equal(f.received.at(-1)!.raw, raw);
      assert.equal(f.proxy.status(key).conflicted, true);
    }
    assert.equal(f.cores.size, 2);
    assert.equal(core.status().requests, 1);
    const dispatch = f.dispatch();
    for (const args of [{ action: 'find', queries: ['alpha'] },
      { action: 'replace', changes: [{ start_id: live[0].id, text: null }] }]) {
      const reply = await mcpCall(dispatch, callId, args);
      assert.equal(reply.isError, true);
      assert.match(reply.content[0].text, /Ambiguous stream identity/);
    }
    const offload = await fetch(f.url + '/_penro/offload', {
      method: 'POST', headers: { authorization: 'Bearer ' + f.proxy.controlToken },
      body: JSON.stringify({ callId, toolName: 'Read', text: 'contents' }),
    });
    assert.equal(offload.status, 400);
    assert.match(await offload.text(), /Ambiguous stream identity/);
    assert.equal(sync.mock.callCount(), 0);
    assert.deepEqual(core.view(), live);
    assert.equal(readFileSync(history, 'utf8'), disk);
  });
}

test('explicit stream IDs take priority over agent IDs and isolate identical openings', async (t) => {
  const f = await fixture(t);
  for (const id of ['alpha', 'beta', 'agent']) {
    f.reply((res) => res.end(JSON.stringify({ content: [toolBlock('find-' + id)], usage })));
    const response = await f.sendRaw(JSON.stringify(branch(id)), path, {
      'x-penro-stream-id': id === 'agent' ? '' : id, 'x-claude-code-agent-id': 'agent',
    });
    assert.equal(response.status, 200);
    await response.text();
  }
  assert.equal(f.cores.size, 3);
  for (const id of ['alpha', 'beta', 'agent']) {
    assert.equal(f.proxy.status(sessionId + '.' + id).conflicted, false);
    const reply = await mcpCall(f.dispatch(), 'find-' + id, { action: 'find', queries: ['answer for'] });
    assert.ok(!reply.isError, reply.content[0].text);
    assert.ok(reply.content[0].text.includes('answer for ' + id), reply.content[0].text);
  }
});

test('retries ignore host notices and consumed calls, and native compaction permits one rewrite', async (t) => {
  const f = await fixture(t);
  const body = request();
  body.messages.unshift({ role: 'user', content: '<system-reminder>temporary</system-reminder>' });
  body.messages.push({ role: 'assistant', content: [toolBlock('fold')] },
    { role: 'user', content: [result('fold', 'folded')] });
  await (await f.send(body)).text();
  const [key, core] = [...f.cores][0];
  Object.defineProperty(core, 'receipts', { value: { fold: 'done' } });
  body.messages.shift();
  await (await f.send(body)).text();
  await (await f.send(body)).text();
  assert.equal(core.status().requests, 3);
  await f.control('native-compact', { sessionId });
  const compact = request();
  await (await f.send(compact, path + '/count_tokens')).text();
  await (await f.send(compact)).text();
  assert.equal(core.status().requests, 4);
  assert.equal(f.proxy.status(key).conflicted, false);
  compact.messages.length = 1;
  await (await f.send(compact)).text();
  assert.equal(f.proxy.status(key).conflicted, true);
});

test('a lone returning secondary cannot receive primary controls after restart', async (t) => {
  const f = await fixture(t);
  const main = request('initial task');
  const sub = request('side task');
  const mainKey = sessionId + '.' + deriveStreamKey(main);
  const subKey = sessionId + '.' + deriveStreamKey(sub);
  await (await f.send(main)).text();
  await (await f.send(sub)).text();
  await f.restart();
  await (await f.send(sub)).text();
  const secondary = f.cores.get(subKey)!;
  const before = f.proxy.status(subKey);
  const preset = secondary.preset === 'experimental' ? 'latest' : 'experimental';
  const status = 'status?sessionId=' + sessionId;
  assert.equal(before.primary, false);
  assert.match((await f.control(status, undefined, 400)).error, /active primary/);
  for (const selector of [{ sessionId }, {}]) {
    await f.control('freeze', selector, 400);
    await f.control('preset', { ...selector, preset }, 400);
    await f.control('native-compact', selector, 400);
  }
  assert.deepEqual(f.proxy.status(subKey), before);
  assert.equal(secondary.status().native_compaction_count, 0);
  await (await f.send(main)).text();
  assert.equal((await f.control(status)).sessionKey, mainKey);
  assert.equal((await f.control('freeze', { sessionId })).sessionKey, mainKey);
  assert.equal((await f.control('preset', { sessionId, preset })).sessionKey, mainKey);
  await f.control('native-compact', { sessionId });
  assert.equal(f.cores.get(mainKey)!.status().native_compaction_count, 1);
  assert.equal(f.proxy.status(mainKey).frozen, true);
  assert.equal(f.proxy.status(mainKey).preset, preset);
  assert.deepEqual(f.proxy.status(subKey), before);
  assert.equal(secondary.status().native_compaction_count, 0);
});

for (const restart of [false, true]) {
  test('native compaction hands off a rewritten opening ' + (restart ? 'across restart' : 'in memory'), async (t) => {
    const f = await fixture(t);
    const main = request('initial task');
    const sub = request('side task');
    const next = request('This session is being continued from a previous conversation...');
    main.system = [{ type: 'text', text: 'main prompt', cache_control: { type: 'ephemeral' } }];
    main.tools = [{ name }, { name: 'Read' }];
    next.system = 'main prompt';
    next.tools = [{ name: 'Read' }, { name }, { name }];
    sub.system = main.system;
    sub.tools = main.tools;
    const mainKey = sessionId + '.' + deriveStreamKey(main);
    const subKey = sessionId + '.' + deriveStreamKey(sub);
    const nextKey = sessionId + '.' + deriveStreamKey(next);
    const marker = join(f.workspace, '.penro', '.primary', sessionId + '.json');
    const status = 'status?sessionId=' + sessionId;
    await (await f.send(main)).text();
    await (await f.send(sub)).text();
    const preset = f.proxy.status(mainKey).preset === 'experimental' ? 'latest' : 'experimental';
    await f.control('preset', { sessionId, preset });
    await f.control('freeze', { sessionId });
    await f.control('native-compact', { sessionId });
    const file = join(f.cores.get(mainKey)!.archive, 'proxy-state.json');
    const { profile } = JSON.parse(readFileSync(file, 'utf8'));
    assert.match(profile, /^[0-9a-f]{64}$/);
    const pending = { primarySessionKey: mainKey, pendingCompactionFrom: mainKey, pendingProfile: profile };
    await (await f.send(main)).text();
    assert.deepEqual(JSON.parse(readFileSync(marker, 'utf8')), pending);
    if (restart) await f.restart();
    await (await f.send(sub)).text();
    const agents: [AnthropicRequest, string?][] = [
      [{ ...request('other prompt'), system: 'side prompt', tools: main.tools }],
      [{ ...request('fewer tools'), system: main.system }],
      [{ ...request('agent task'), system: main.system, tools: main.tools }, 'agent'],
    ];
    for (const [agent, id] of agents) {
      await (await f.sendRaw(JSON.stringify(agent), path, id ? { 'x-claude-code-agent-id': id } : {})).text();
      const secondary = f.proxy.status(sessionId + '.' + (id ?? deriveStreamKey(agent)));
      assert.equal(secondary.primary, false);
      assert.equal(secondary.frozen, false);
      assert.deepEqual(JSON.parse(readFileSync(marker, 'utf8')), pending);
    }
    await (await f.send(next, path + '/count_tokens')).text();
    assert.equal(f.proxy.status(subKey).primary, false);
    assert.equal(f.cores.has(nextKey), false);
    assert.deepEqual(JSON.parse(readFileSync(marker, 'utf8')), pending);
    await (await f.send(next)).text();
    assert.deepEqual(JSON.parse(readFileSync(marker, 'utf8')), { primarySessionKey: nextKey });
    const active = await f.control(status);
    assert.equal(active.sessionKey, nextKey);
    assert.equal(active.primary, true);
    assert.equal(active.preset, preset);
    assert.equal(active.frozen, true);
    if (restart) await (await f.send(main)).text();
    assert.equal(f.proxy.status(mainKey).primary, false);
    assert.equal((await f.control('unfreeze', { sessionId })).sessionKey, nextKey);
    assert.equal(f.proxy.status(mainKey).frozen, true);
    assert.equal(f.proxy.status(nextKey).frozen, false);
    assert.equal((await f.control('freeze', { sessionId })).sessionKey, nextKey);
    assert.equal(f.proxy.status(subKey).frozen, false);
    await f.restart();
    for (const body of [main, sub, next]) await (await f.send(body)).text();
    assert.equal((await f.control(status)).sessionKey, nextKey);
    assert.equal(f.proxy.status(mainKey).primary, false);
    assert.equal(f.proxy.status(subKey).primary, false);
    assert.equal(f.proxy.status(nextKey).primary, true);
    assert.equal(f.proxy.status(nextKey).preset, preset);
  });
}

test('in-place compaction survives restart and consumes the pending rewrite exactly once', async (t) => {
  const f = await fixture(t);
  const main = request();
  const key = sessionId + '.' + deriveStreamKey(main);
  await (await f.send(main)).text();
  await f.control('native-compact', { sessionId });
  await f.restart();
  await (await f.send(main)).text();
  main.messages[1].content = 'compacted answer';
  await (await f.send(main)).text();
  assert.equal(f.proxy.status(key).conflicted, false);
  const marker = join(f.workspace, '.penro', '.primary', sessionId + '.json');
  assert.deepEqual(JSON.parse(readFileSync(marker, 'utf8')), { primarySessionKey: key });
  await (await f.send(request('new side task'))).text();
  assert.equal((await f.control('status?sessionId=' + sessionId)).sessionKey, key);
  await (await f.send(request())).text();
  assert.equal(f.proxy.status(key).conflicted, true);
});

test('primary role persists across proxy restart even when secondary stream arrives first', async (t) => {
  const f = await fixture(t);
  const main = request('main stream');
  const sub = request('sub stream');
  await (await f.send(main)).text();
  await (await f.send(sub)).text();
  const mainKey = sessionId + '.' + deriveStreamKey(main);
  const subKey = sessionId + '.' + deriveStreamKey(sub);
  assert.equal((await f.control('status?sessionKey=' + mainKey)).primary, true);
  assert.equal((await f.control('status?sessionKey=' + subKey)).primary, false);
  const marker = join(f.workspace, '.penro', '.primary', sessionId + '.json');
  if (process.platform !== 'win32') assert.equal(statSync(marker).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(marker, 'utf8')), { primarySessionKey: mainKey });
  await f.restart();
  const sub2 = request('unseen stream');
  await (await f.send(sub2)).text();
  const sub2Key = sessionId + '.' + deriveStreamKey(sub2);
  assert.equal((await f.control('status?sessionKey=' + sub2Key)).primary, false);
  // Subagent arrives before main after restart, yet main keeps primary=true.
  await (await f.send(sub)).text();
  await (await f.send(main)).text();
  assert.equal((await f.control('status?sessionId=' + sessionId)).sessionKey, mainKey);
  assert.equal((await f.control('status?sessionKey=' + mainKey)).primary, true);
  assert.equal((await f.control('status?sessionKey=' + subKey)).primary, false);
  assert.equal((await f.control('status?sessionKey=' + sub2Key)).primary, false);
});

test('body limits reject oversized messages and authenticated controls without forwarding', async (t) => {
  const f = await fixture(t, undefined, '', { maxBodyBytes: 32 });
  const boundary = 'x'.repeat(32);
  assert.equal((await f.sendRaw(boundary)).status, 200);
  assert.equal(f.received[0].raw, boundary);
  const expected = { error: 'Request body too large' };
  const response = await f.sendRaw(boundary + 'x');
  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), expected);
  assert.deepEqual(await f.control('offload', { text: boundary }, 413), expected);
  assert.equal(f.received.length, 1);
  assert.equal(f.cores.size, 0);
});

test('LRU retirement respects control hits and restores frozen state and telemetry from disk', async (t) => {
  const f = await fixture(t, undefined, '', { maxSessions: 2 });
  const body = request();
  const key = (id: string) => id + '.' + deriveStreamKey(body);
  for (const id of ['first', 'second']) await (await f.send(body, path, id)).text();
  const second = f.cores.get(key('second'))!;
  const file = join(second.archive, 'proxy-state.json');
  await f.control('freeze', { sessionId: 'second' });
  const saved = readFileSync(file, 'utf8');
  await f.control('status?sessionId=first');
  await (await f.send(body, path, 'third')).text();
  assert.equal((await f.control('status')).sessions.length, 2);
  assert.throws(() => f.proxy.status(key('second')), /Unknown sessionKey/);
  assert.equal(readFileSync(file, 'utf8'), saved);
  await (await f.send(body, path, 'second')).text();
  assert.notEqual(f.cores.get(key('second')), second);
  const restored = await f.control('status?sessionId=second');
  assert.equal(restored.frozen, true);
  assert.equal(restored.telemetry.requests, 2);
  assert.equal(restored.conflicted, false);
  assert.equal(restored.primary, true);
  assert.throws(() => f.proxy.status(key('first')), /Unknown sessionKey/);
  assert.equal((await f.control('status')).sessions.length, 2);
});

test('a configured binding cap retains only the newest call', async (t) => {
  const f = await fixture(t, undefined, '', { maxBindings: 1 });
  await (await f.send(request('side task'))).text();
  f.reply((res) => res.end(JSON.stringify({ content: [toolBlock('first'), toolBlock('last')] })));
  await (await f.send(request())).text();
  const find = (callId: string) => f.proxy.handleToolCall({ callId, action: 'find', queries: ['old question'] });
  assert.throws(() => find('first'), /sessionKey/);
  assert.match(find('last').text, /old question/);
});

test('the binding index evicts oldest calls and never forwards the control credential', async (t) => {
  const f = await fixture(t);
  await (await f.send(request('another stream'))).text();
  f.reply((res) => {
    const content = Array.from({ length: 2049 }, (_, index) => toolBlock('batch-' + index));
    res.end(JSON.stringify({ content }));
  });
  await (await f.send(request())).text();
  const find = (callId: string) => f.proxy.handleToolCall({ callId, action: 'find', queries: ['old question'] });
  assert.throws(() => find('batch-0'), /sessionKey/);
  assert.match(find('batch-1').text, /old question/);
  assert.match(find('batch-2048').text, /old question/);
  f.reply((res) => res.end('ok'));
  await (await fetch(f.url + '/other', { headers: { authorization: 'Bearer ' + f.proxy.controlToken } })).text();
  assert.equal(f.received.at(-1)!.headers.authorization, undefined);
});
