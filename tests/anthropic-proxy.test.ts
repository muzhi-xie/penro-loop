import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  createAnthropicProxy,
  readRuntimeFile,
  writeRuntimeFile,
  type AnthropicProxyOptions,
} from '../integrations/anthropic-proxy.ts';
import { deriveStreamKey, type AnthropicRequest } from '../integrations/anthropic-translate.ts';
import { session } from './session.ts';

interface CapturedUpstream {
  method: string;
  url: string;
  bodyText: string;
  json?: AnthropicRequest;
}

type MockHandler = (req: IncomingMessage, res: ServerResponse, captured: CapturedUpstream) => void | Promise<void>;

async function startMockUpstream(t: TestContext, handler: MockHandler) {
  const captured: CapturedUpstream[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer));
    const bodyText = Buffer.concat(chunks).toString('utf8');
    let json: AnthropicRequest | undefined;
    try {
      json = bodyText ? (JSON.parse(bodyText) as AnthropicRequest) : undefined;
    } catch {
      json = undefined;
    }
    const entry: CapturedUpstream = { method: req.method ?? 'GET', url: req.url ?? '/', bodyText, json };
    captured.push(entry);
    await handler(req, res, entry);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { url, port: address.port, captured };
}

async function startProxy(t: TestContext, options: AnthropicProxyOptions) {
  const proxy = createAnthropicProxy(options);
  const info = await proxy.start();
  t.after(async () => {
    await proxy.close();
  });
  return { proxy, ...info };
}

function penroReq(messages: AnthropicRequest['messages'], extra: Partial<AnthropicRequest> = {}): AnthropicRequest {
  return {
    model: 'claude-sonnet-4-5',
    max_tokens: 1024,
    tools: [{ name: 'mcp__penro__penro_context' }, { name: 'Bash' }],
    messages,
    ...extra,
  };
}

function postJson(url: string, body: unknown, auth?: string, extraHeaders: Record<string, string> = {}) {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(auth ? { 'x-penro-token': auth } : {}), ...extraHeaders },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function sseResponse(
  res: ServerResponse,
  opts: {
    input?: number;
    cached?: number;
    cacheWrite?: number;
    output?: number;
    toolCalls?: { id: string; name: string }[];
    errorAfterStart?: boolean;
    omitStop?: boolean;
  } = {},
) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  res.write(
    `event: message_start\ndata: ${JSON.stringify({
      type: 'message_start',
      message: {
        usage: {
          input_tokens: opts.input ?? 100,
          cache_creation_input_tokens: opts.cacheWrite ?? 0,
          cache_read_input_tokens: opts.cached ?? 0,
          output_tokens: 1,
        },
      },
    })}\n\n`,
  );
  for (const [index, call] of (opts.toolCalls ?? []).entries()) {
    res.write(
      `event: content_block_start\ndata: ${JSON.stringify({
        type: 'content_block_start',
        index,
        content_block: { type: 'tool_use', id: call.id, name: call.name, input: {} },
      })}\n\n`,
    );
  }
  if (opts.errorAfterStart) {
    res.write(
      `event: error\ndata: ${JSON.stringify({
        type: 'error',
        error: { type: 'overloaded_error', message: 'upstream overloaded' },
      })}\n\n`,
    );
    res.end();
    return;
  }
  res.write(
    `event: message_delta\ndata: ${JSON.stringify({
      type: 'message_delta',
      delta: { stop_reason: opts.toolCalls?.length ? 'tool_use' : 'end_turn' },
      usage: { output_tokens: opts.output ?? 20 },
    })}\n\n`,
  );
  if (!opts.omitStop) res.write(`event: message_stop\ndata: {"type":"message_stop"}\n\n`);
  res.end();
}

test('writeRuntimeFile and readRuntimeFile persist loopback metadata with 0600 permissions', (t) => {
  const { workspace } = session(t);
  const file = join(workspace, 'runtime', 'proxy.json');
  const sample = ['unit', 'check'].join('-');
  writeRuntimeFile(file, {
    url: 'http://127.0.0.1:49152',
    token: sample,
    pid: process.pid,
    upstreamHash: '0123456789abcdef',
  });
  const loaded = readRuntimeFile(file);
  assert.equal(loaded.url, 'http://127.0.0.1:49152');
  assert.equal(loaded.token, sample);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('Anthropic proxy handles SSE/JSON turns, control auth, find/replace, solo-call guard, freeze/preset, and receipt compaction', async (t) => {
  const { directory: dir, workspace } = session(t);
  const storageRoot = join(dir, 'proxy-store');
  mkdirSync(storageRoot, { recursive: true });
  let turn = 0;

  const upstream = await startMockUpstream(t, (_req, res) => {
    turn++;
    if (turn === 1) {
      sseResponse(res, {
        input: 200,
        cached: 300,
        output: 40,
        toolCalls: [{ id: 'toolu_solo', name: 'mcp__penro__penro_context' }],
      });
      return;
    }
    if (turn === 2) {
      sseResponse(res, {
        input: 150,
        cached: 100,
        output: 30,
        toolCalls: [
          { id: 'toolu_pair_1', name: 'mcp__penro__penro_context' },
          { id: 'toolu_pair_2', name: 'Bash' },
        ],
      });
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        type: 'message',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'all done' }],
        usage: { input_tokens: 80, cache_read_input_tokens: 120, output_tokens: 15 },
      }),
    );
  });

  const { proxy, url, token } = await startProxy(t, { upstreamUrl: upstream.url, storageRoot, workspace });

  // Control API rejects missing or wrong tokens, and explicit missing/empty selectors return 404.
  assert.equal((await fetch(`${url}/_penro/status`)).status, 401);
  assert.equal((await fetch(`${url}/_penro/status`, { headers: { 'x-penro-token': 'wrong' } })).status, 401);
  assert.equal((await fetch(`${url}/_penro/status?callId=unknown`, { headers: { 'x-penro-token': token } })).status, 404);

  // Turn 1: SSE response requesting penro_context replace.
  const m1: AnthropicRequest['messages'] = [
    { role: 'user', content: 'Audit auth middleware carefully\nRAW_AUTH_PAYLOAD_TO_FOLD' },
    { role: 'assistant', content: 'Checked auth middleware routes and tokens.\nRAW_AUTH_REPLY_TO_FOLD' },
    { role: 'user', content: 'Now check billing module' },
  ];
  const r1 = await postJson(`${url}/v1/messages`, penroReq(m1, { stream: true }));
  assert.equal(r1.status, 200);
  await r1.text();

  const streamKey = deriveStreamKey(penroReq(m1));
  const core = proxy.getSession(streamKey);
  assert.ok(core);
  assert.equal(core.status().requests, 1);
  assert.equal(core.status().input, 500);
  assert.equal(core.status().lastCached, 300);

  // /_penro/find locates the archived group IDs.
  const findRes = await postJson(`${url}/_penro/find`, { callId: 'toolu_solo', queries: ['auth middleware'] }, token);
  assert.equal(findRes.status, 200);
  const findJson = (await findRes.json()) as { ok: boolean; text: string };
  assert.equal(findJson.ok, true);
  assert.match(findJson.text, /auth middleware/i);
  const [firstId, secondId] = core.view().map((n) => n.id);

  // /_penro/replace commits replacement for solo tool_use and rejects duplicate callId.
  const replacePayload = {
    callId: 'toolu_solo',
    changes: [{ start_id: firstId, end_id: secondId, text: 'Auth middleware audited cleanly.' }],
  };
  const replaceRes = await postJson(`${url}/_penro/replace`, replacePayload, token);
  assert.equal(replaceRes.status, 200);
  const replaceJson = (await replaceRes.json()) as { ok: boolean; receipt: string };
  assert.equal(replaceJson.ok, true);
  assert.equal((await postJson(`${url}/_penro/replace`, replacePayload, token)).status, 409);

  // Turn 2: projects summary & compacts consumed penro_context call into receipt.
  const m2: AnthropicRequest['messages'] = [
    ...m1,
    {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'toolu_solo', name: 'mcp__penro__penro_context', input: { action: 'replace' } }],
    },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_solo', content: replaceJson.receipt }] },
  ];
  const r2 = await postJson(`${url}/v1/messages`, penroReq(m2, { stream: true }));
  assert.equal(r2.status, 200);
  await r2.text();

  const forwarded2Text = JSON.stringify(upstream.captured[1].json!.messages);
  assert.match(forwarded2Text, /Auth middleware audited cleanly\./);
  assert.match(forwarded2Text, /<penro_receipt>/);
  assert.doesNotMatch(forwarded2Text, /RAW_AUTH_PAYLOAD_TO_FOLD/);
  assert.doesNotMatch(forwarded2Text, /RAW_AUTH_REPLY_TO_FOLD/);
  assert.doesNotMatch(forwarded2Text, /toolu_solo/);

  // Turn 2 emitted sibling tool calls (toolu_pair_1 + Bash); replace must be rejected.
  const siblingReplace = await postJson(
    `${url}/_penro/replace`,
    { callId: 'toolu_pair_1', changes: [{ start_id: core.view()[0].id, text: 'Blocked due to sibling' }] },
    token,
  );
  assert.equal(siblingReplace.status, 400);
  assert.match(await siblingReplace.text(), /Run replace alone/);

  // Freeze blocks replace with 409 while still projecting existing summaries; preset updates cleanly.
  assert.equal((await postJson(`${url}/_penro/freeze`, { streamKey }, token)).status, 200);
  assert.equal(
    (await postJson(`${url}/_penro/replace`, { streamKey, changes: [{ start_id: core.view()[0].id, text: 'x' }] }, token)).status,
    409,
  );
  assert.equal((await postJson(`${url}/_penro/preset`, { streamKey, preset: 'paper-v1' }, token)).status, 200);

  // Turn 3 (non-streaming JSON): still projects existing fold while frozen.
  const m3: AnthropicRequest['messages'] = [
    ...m2,
    { role: 'assistant', content: 'Billing module looks healthy.' },
    { role: 'user', content: 'Summarize findings' },
  ];
  const r3 = await postJson(`${url}/v1/messages`, penroReq(m3));
  assert.equal(r3.status, 200);
  await r3.json();
  assert.match(JSON.stringify(upstream.captured[2].json!.messages), /Auth middleware audited cleanly\./);
  assert.equal(core.status().requests, 3);
  assert.equal(core.preset, 'paper-v1');
});

test('warm HTTP 500, network 502, SSE errors, and truncated SSE streams never mutate archive or break corrected retries', async (t) => {
  const { directory: dir, workspace } = session(t);
  const storageRoot = join(dir, 'proxy-err');
  mkdirSync(storageRoot, { recursive: true });
  let mode: 'ok' | 'http500' | 'drop' | 'sse_error' | 'sse_eof_no_stop' = 'ok';

  const upstream = await startMockUpstream(t, (_req, res) => {
    if (mode === 'http500') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'boom' } }));
      return;
    }
    if (mode === 'drop') {
      res.destroy();
      return;
    }
    if (mode === 'sse_error') {
      sseResponse(res, { input: 999, output: 10, errorAfterStart: true });
      return;
    }
    if (mode === 'sse_eof_no_stop') {
      sseResponse(res, { input: 999, output: 10, omitStop: true });
      return;
    }
    sseResponse(res, { input: 400, cached: 200, output: 25 });
  });

  const { proxy, url, token } = await startProxy(t, {
    upstreamUrl: upstream.url,
    storageRoot,
    workspace,
    usableWindow: 4000,
  });

  const m1: AnthropicRequest['messages'] = [
    { role: 'user', content: 'Old large context\nRAW_OLD_LARGE_PAYLOAD ' + 'alpha '.repeat(200) },
    { role: 'assistant', content: 'Old response\nRAW_OLD_RESPONSE_PAYLOAD ' + 'beta '.repeat(200) },
    { role: 'user', content: 'Keep this current task' },
  ];
  const r1 = await postJson(`${url}/v1/messages`, penroReq(m1, { stream: true }));
  assert.equal(r1.status, 200);
  await r1.text();

  const streamKey = deriveStreamKey(penroReq(m1));
  const core = proxy.getSession(streamKey)!;
  const [firstId, secondId] = core.view().map((n) => n.id);
  assert.equal(
    (
      await postJson(
        `${url}/_penro/replace`,
        { streamKey, changes: [{ start_id: firstId, end_id: secondId, text: 'Folded alpha/beta work.' }] },
        token,
      )
    ).status,
    200,
  );

  const archiveDir = core.archive;
  const historyJsonlBefore = readFileSync(join(archiveDir, 'history.jsonl'), 'utf8');
  const historyTxtBefore = readFileSync(join(archiveDir, 'history.txt'), 'utf8');
  const reqCountBefore = core.status().requests;

  const failingMessages: AnthropicRequest['messages'] = [
    ...m1,
    { role: 'assistant', content: 'Intermediate answer' },
    { role: 'user', content: 'Triggering upstream failure' },
  ];
  for (const [nextMode, expectedStatus] of [
    ['http500', 500],
    ['drop', 502],
    ['sse_error', 200],
    ['sse_eof_no_stop', 200],
  ] as const) {
    mode = nextMode;
    const res = await postJson(`${url}/v1/messages`, penroReq(failingMessages, { stream: true }));
    assert.equal(res.status, expectedStatus);
    await res.text();
    assert.equal(readFileSync(join(archiveDir, 'history.jsonl'), 'utf8'), historyJsonlBefore);
    assert.equal(readFileSync(join(archiveDir, 'history.txt'), 'utf8'), historyTxtBefore);
    assert.equal(core.status().requests, reqCountBefore);
  }

  // Corrected/shortened retry after SSE error must STILL project the existing fold cleanly.
  mode = 'ok';
  const correctedMessages: AnthropicRequest['messages'] = [
    ...m1,
    { role: 'assistant', content: 'Corrected intermediate answer' },
    { role: 'user', content: 'Short retry after error' },
  ];
  const rRetry = await postJson(`${url}/v1/messages`, penroReq(correctedMessages, { stream: true }));
  assert.equal(rRetry.status, 200);
  await rRetry.text();

  const retryBody = JSON.stringify(upstream.captured.at(-1)!.json!.messages);
  assert.match(retryBody, /Folded alpha\/beta work\./);
  assert.doesNotMatch(retryBody, /RAW_OLD_LARGE_PAYLOAD/);
  assert.doesNotMatch(retryBody, /RAW_OLD_RESPONSE_PAYLOAD/);
  assert.equal(core.status().requests, reqCountBefore + 1);

  // Buffered client disconnect before final SSE bytes flush must never commit the turn.
  const bufferedBefore = readFileSync(join(archiveDir, 'history.jsonl'), 'utf8');
  const reqCountAfterRetry = core.status().requests;
  mode = 'ok';
  await new Promise<void>((resolve) => {
    const req = Object.assign(
      Readable.from([
        Buffer.from(
          JSON.stringify(
            penroReq([...correctedMessages, { role: 'assistant', content: 'next' }, { role: 'user', content: 'buffered disconnect' }], {
              stream: true,
            }),
          ),
        ),
      ]),
      { method: 'POST', url: '/v1/messages', headers: { 'content-type': 'application/json' } },
    );
    const emitter = new EventEmitter();
    const fakeRes = Object.assign(emitter, {
      headersSent: false,
      writableEnded: false,
      writableFinished: false,
      destroyed: false,
      writeHead() {
        this.headersSent = true;
      },
      write() {
        return true;
      },
      end() {
        this.writableEnded = true;
        // Simulate client disconnecting while final bytes are still buffered (writableFinished stays false).
        this.destroyed = true;
        emitter.emit('close');
        setImmediate(resolve);
      },
      destroy() {
        this.destroyed = true;
        emitter.emit('close');
        setImmediate(resolve);
      },
    });
    proxy.server.emit('request', req as unknown as IncomingMessage, fakeRes as unknown as ServerResponse);
  });
  assert.equal(readFileSync(join(archiveDir, 'history.jsonl'), 'utf8'), bufferedBefore);
  assert.equal(core.status().requests, reqCountAfterRetry);
});

test('cold proxy restart projects persisted folds for read-only count_tokens without mutating disk', async (t) => {
  const { directory: dir, workspace } = session(t);
  const storageRoot = join(dir, 'proxy-cold');
  mkdirSync(storageRoot, { recursive: true });

  const upstream = await startMockUpstream(t, (req, res) => {
    if (req.url === '/v1/messages/count_tokens') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ input_tokens: 123 }));
      return;
    }
    sseResponse(res, { input: 300, cached: 100, output: 20 });
  });

  const p1 = createAnthropicProxy({ upstreamUrl: upstream.url, storageRoot, workspace });
  const info1 = await p1.start();
  const m1: AnthropicRequest['messages'] = [
    { role: 'user', content: 'Cold start original task details\nRAW_COLD_TASK_BODY' },
    { role: 'assistant', content: 'Cold start original response details\nRAW_COLD_REPLY_BODY' },
    { role: 'user', content: 'Latest follow-up' },
  ];
  const r1 = await postJson(`${info1.url}/v1/messages`, penroReq(m1, { stream: true }));
  assert.equal(r1.status, 200);
  await r1.text();

  const streamKey = deriveStreamKey(penroReq(m1));
  const core1 = p1.getSession(streamKey)!;
  const archiveDir = core1.archive;
  const [firstId, secondId] = core1.view().map((n) => n.id);
  assert.equal(
    (
      await postJson(
        `${info1.url}/_penro/replace`,
        { streamKey, changes: [{ start_id: firstId, end_id: secondId, text: 'Persisted cold-start summary.' }] },
        info1.token,
      )
    ).status,
    200,
  );
  await p1.close();

  const historyJsonlBefore = readFileSync(join(archiveDir, 'history.jsonl'), 'utf8');
  const historyTxtBefore = readFileSync(join(archiveDir, 'history.txt'), 'utf8');
  const stateBefore = readFileSync(join(archiveDir, 'proxy-state.json'), 'utf8');

  // Instance 2 (cold memory): count_tokens must load existing archive read-only and project persisted folds.
  const { url: url2 } = await startProxy(t, { upstreamUrl: upstream.url, storageRoot, workspace });
  const countRes = await postJson(
    `${url2}/v1/messages/count_tokens`,
    penroReq([
      ...m1,
      { role: 'assistant', content: 'Unsynced reply' },
      { role: 'user', content: 'Estimate tokens for next prompt' },
    ]),
  );
  assert.equal(countRes.status, 200);
  await countRes.json();

  const forwardedCount = JSON.stringify(upstream.captured.at(-1)!.json!.messages);
  assert.match(forwardedCount, /Persisted cold-start summary\./);
  assert.doesNotMatch(forwardedCount, /RAW_COLD_TASK_BODY/);
  assert.doesNotMatch(forwardedCount, /RAW_COLD_REPLY_BODY/);
  assert.equal(readFileSync(join(archiveDir, 'history.jsonl'), 'utf8'), historyJsonlBefore);
  assert.equal(readFileSync(join(archiveDir, 'history.txt'), 'utf8'), historyTxtBefore);
  assert.equal(readFileSync(join(archiveDir, 'proxy-state.json'), 'utf8'), stateBefore);

  // Unknown session count_tokens passes through untouched without creating files on disk.
  const unknownReq = penroReq([{ role: 'user', content: 'Brand new unknown conversation' }]);
  const unknownRes = await postJson(`${url2}/v1/messages/count_tokens`, unknownReq);
  assert.equal(unknownRes.status, 200);
  await unknownRes.json();
  assert.equal(upstream.captured.at(-1)!.bodyText, JSON.stringify(unknownReq));
});

test('divergent branch under same opening fails safe, probes pass through untouched, and self-loop upstream is rejected', async (t) => {
  const { directory: dir, workspace } = session(t);
  const storageRoot = join(dir, 'proxy-edge');
  mkdirSync(storageRoot, { recursive: true });

  const upstream = await startMockUpstream(t, (_req, res) => {
    sseResponse(res, { input: 200, cached: 50, output: 10 });
  });
  const { proxy, url, token } = await startProxy(t, { upstreamUrl: upstream.url, storageRoot, workspace });

  // Self-referencing upstream URL must fail on start() with a clean self-loop error.
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', () => resolve()));
  const probeAddr = probe.address();
  assert.ok(probeAddr && typeof probeAddr !== 'string');
  const freePort = probeAddr.port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const selfLoop = createAnthropicProxy({
    upstreamUrl: `http://127.0.0.1:${freePort}`,
    port: freePort,
    storageRoot,
    workspace,
  });
  await assert.rejects(() => selfLoop.start(), /cannot point to this proxy/);

  // Probe request (max_tokens: 1) passes through byte-for-byte untouched without creating a session.
  const probePayload = JSON.stringify(penroReq([{ role: 'user', content: 'ping' }], { max_tokens: 1 }));
  const probeRes = await postJson(`${url}/v1/messages`, probePayload);
  assert.equal(probeRes.status, 200);
  await probeRes.text();
  assert.equal(upstream.captured[0].bodyText, probePayload);
  assert.equal(proxy.getSession(deriveStreamKey(penroReq([{ role: 'user', content: 'ping' }]))), undefined);

  // Commit main conversation [U1, A1, U2].
  const m1: AnthropicRequest['messages'] = [
    { role: 'user', content: 'Shared opening question' },
    { role: 'assistant', content: 'Original assistant reply' },
    { role: 'user', content: 'Original second question' },
  ];
  const r1 = await postJson(`${url}/v1/messages`, penroReq(m1, { stream: true }));
  assert.equal(r1.status, 200);
  await r1.text();

  const core = proxy.getSession(deriveStreamKey(penroReq(m1)))!;
  const historyBefore = readFileSync(join(core.archive, 'history.jsonl'), 'utf8');
  assert.equal(existsSync(join(core.archive, 'proxy-state.json')), true);

  // Rewound / divergent conversation sharing only U1 passes through without mutating parent archive,
  // and an untracked divergent callId must never fall back to the parent session.
  const divergent = penroReq(
    [
      { role: 'user', content: 'Shared opening question' },
      { role: 'assistant', content: 'Completely different branch reply' },
      { role: 'user', content: 'Diverged question' },
    ],
    { stream: true },
  );
  const rDiv = await postJson(`${url}/v1/messages`, divergent);
  assert.equal(rDiv.status, 200);
  await rDiv.text();
  assert.equal(upstream.captured.at(-1)!.bodyText, JSON.stringify(divergent));
  assert.equal(readFileSync(join(core.archive, 'history.jsonl'), 'utf8'), historyBefore);

  const divReplace = await postJson(
    `${url}/_penro/replace`,
    { callId: 'untracked_branch_call', changes: [{ start_id: core.view()[0].id, text: 'must not mutate parent' }] },
    token,
  );
  assert.equal(divReplace.status, 404);
  assert.equal(
    (
      await postJson(
        `${url}/_penro/replace`,
        { callId: '', changes: [{ start_id: core.view()[0].id, text: 'empty callId must not fall back' }] },
        token,
      )
    ).status,
    404,
  );
  assert.equal(
    (
      await postJson(
        `${url}/_penro/replace?streamKey=unknown`,
        { changes: [{ start_id: core.view()[0].id, text: 'query streamKey must not fall back' }] },
        token,
      )
    ).status,
    404,
  );
  assert.equal(readFileSync(join(core.archive, 'history.jsonl'), 'utf8'), historyBefore);

  // Warm count_tokens and divergent requests with another model must not mutate live session policy settings.
  const lambdaBefore = core.status().lambda;
  const ctModelRes = await postJson(`${url}/v1/messages/count_tokens`, penroReq(m1, { model: 'deepseek-v4-flash' }));
  assert.equal(ctModelRes.status, 200);
  await ctModelRes.text();
  assert.equal(core.status().lambda, lambdaBefore);
  const divModelRes = await postJson(`${url}/v1/messages`, { ...divergent, model: 'deepseek-v4-flash' });
  assert.equal(divModelRes.status, 200);
  await divModelRes.text();
  assert.equal(core.status().lambda, lambdaBefore);

  // Updating or dropping a standalone leading <system-reminder> preserves existing folds.
  const streamKey = deriveStreamKey(penroReq(m1));
  const [firstId, secondId] = core.view().map((n) => n.id);
  assert.equal(
    (
      await postJson(
        `${url}/_penro/replace`,
        { streamKey, changes: [{ start_id: firstId, end_id: secondId, text: 'Reminder-safe summary.' }] },
        token,
      )
    ).status,
    200,
  );
  // Out-of-band replace after upstream already generated a signed thinking + Bash response (index === committed length)
  // must fail closed on the immediate tool-loop request rather than forwarding a stale signature with a rewritten prefix.
  const activeThinkingTurn = await postJson(
    `${url}/v1/messages`,
    penroReq(
      [
        ...m1,
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'already generated before replace', signature: 'sig_oob' },
            { type: 'tool_use', id: 'tc_oob', name: 'Bash', input: { command: 'ls' } },
          ],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc_oob', content: 'ok' }] },
      ],
      { stream: true, thinking: { type: 'enabled', budget_tokens: 1024 } },
    ),
  );
  assert.equal(activeThinkingTurn.status, 200);
  await activeThinkingTurn.text();
  const forwardedOob = JSON.stringify(upstream.captured.at(-1)!.json!.messages);
  assert.doesNotMatch(forwardedOob, /Reminder-safe summary\./);
  assert.match(forwardedOob, /already generated before replace/);

  const withUpdatedReminder = penroReq(
    [
      { role: 'user', content: '<system-reminder>Updated deferred tool list</system-reminder>' },
      ...m1,
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'already generated before replace', signature: 'sig_oob' },
          { type: 'tool_use', id: 'tc_oob', name: 'Bash', input: { command: 'ls' } },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc_oob', content: 'ok' }] },
      { role: 'assistant', content: 'Reply after reminder update' },
      { role: 'user', content: 'Continue task' },
    ],
    { stream: true },
  );
  const rRem = await postJson(`${url}/v1/messages`, withUpdatedReminder);
  assert.equal(rRem.status, 200);
  await rRem.text();
  assert.match(JSON.stringify(upstream.captured.at(-1)!.json!.messages), /Reminder-safe summary\./);

  // Deferred tool continuation keeps projecting even after standalone reminder is dropped.
  const deferredDropped = await postJson(
    `${url}/v1/messages`,
    {
      model: 'claude-sonnet-4-5',
      max_tokens: 1024,
      tools: [{ name: 'ToolSearch' }, { name: 'Bash' }],
      stream: true,
      messages: [
        ...m1,
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'already generated before replace', signature: 'sig_oob' },
            { type: 'tool_use', id: 'tc_oob', name: 'Bash', input: { command: 'ls' } },
          ],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc_oob', content: 'ok' }] },
        { role: 'assistant', content: 'Reply after reminder update' },
        { role: 'user', content: 'Continue task' },
        { role: 'assistant', content: 'Done' },
        { role: 'user', content: 'Final step' },
      ],
    },
  );
  assert.equal(deferredDropped.status, 200);
  await deferredDropped.text();
  assert.match(JSON.stringify(upstream.captured.at(-1)!.json!.messages), /Reminder-safe summary\./);

  // Claude Code session headers isolate distinct sessions with identical openings and exclude subagent forks.
  const ccMainHeaders = { 'x-claude-code-session-id': 'cc-sess-1', 'x-claude-code-request-class': 'main' };
  const ccOtherHeaders = { 'x-claude-code-session-id': 'cc-sess-2', 'x-claude-code-request-class': 'main' };
  const ccSubagentHeaders = {
    'x-claude-code-session-id': 'cc-sess-1',
    'x-claude-code-agent-id': 'fork-1',
    'x-claude-code-request-class': 'subagent',
  };
  const ccMainRes = await postJson(`${url}/v1/messages`, penroReq(m1, { stream: true }), undefined, ccMainHeaders);
  assert.equal(ccMainRes.status, 200);
  await ccMainRes.text();
  const ccKey1 = deriveStreamKey(penroReq(m1), 'cc-sess-1');
  const ccKey2 = deriveStreamKey(penroReq(m1), 'cc-sess-2');
  assert.notEqual(ccKey1, ccKey2);
  const ccCore1 = proxy.getSession(ccKey1)!;
  const ccHistoryBefore = readFileSync(join(ccCore1.archive, 'history.jsonl'), 'utf8');
  const subRes = await postJson(
    `${url}/v1/messages`,
    penroReq([...m1, { role: 'assistant', content: 'fork reply' }, { role: 'user', content: 'fork next' }], { stream: true }),
    undefined,
    ccSubagentHeaders,
  );
  assert.equal(subRes.status, 200);
  await subRes.text();
  assert.equal(readFileSync(join(ccCore1.archive, 'history.jsonl'), 'utf8'), ccHistoryBefore);
  const ccOtherRes = await postJson(`${url}/v1/messages`, penroReq(m1, { stream: true }), undefined, ccOtherHeaders);
  assert.equal(ccOtherRes.status, 200);
  await ccOtherRes.text();
  const ccCore2 = proxy.getSession(ccKey2)!;
  assert.notEqual(ccCore1.archive, ccCore2.archive);
});
