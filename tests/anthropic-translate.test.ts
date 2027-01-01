import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PenroLoop } from '../src/spi.ts';
import { AnthropicSseTap, anthropicUsageToPenro, observeAnthropicJson } from '../integrations/anthropic-sse.ts';
import {
  canonicalJson,
  deriveStreamKey,
  enforceCacheControlBudget,
  isMainPenroRequest,
  projectAnthropicRequest,
  toPenroMessages,
  validateAnthropicMessages,
  type AnthropicMessage,
  type AnthropicRequest,
} from '../integrations/anthropic-translate.ts';
import { session } from './session.ts';

test('AnthropicSseTap parses chunk-split SSE frames, tool calls, usage, and mid-stream errors', () => {
  const seen: string[] = [];
  const tap = new AnthropicSseTap((call) => seen.push(`${call.id}:${call.name}`));
  const stream = [
    'event: message_start\r\n',
    'data: {"type":"message_start","message":{"usage":{"input_tokens":120,"cache_creation_input_tokens":30,"cache_read_input_tokens":450,"output_tokens":1}}}\r\n\r\n',
    'event: content_block_start\n',
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_01","name":"mcp__penro__penro_context"}}\n\n',
    'event: message_delta\r\n',
    'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":88}}\r\n\r\n',
    'event: message_stop\n',
    'data: {"type":"message_stop"}\n\n',
  ].join('');
  // Feed in tiny odd-sized byte slices to exercise CRLF/LF boundary splitting.
  const bytes = Buffer.from(stream, 'utf8');
  for (let i = 0; i < bytes.length; i += 5) {
    tap.push(bytes.subarray(i, i + 5));
  }
  assert.equal(tap.isCompleted, true);
  const res = tap.finish();
  assert.equal(res.completed, true);
  assert.equal(res.errored, false);
  assert.equal(res.stopReason, 'tool_use');
  assert.deepEqual(seen, ['toolu_01:mcp__penro__penro_context']);
  assert.deepEqual(res.toolCalls, [{ id: 'toolu_01', name: 'mcp__penro__penro_context' }]);
  assert.deepEqual(res.usage, { input: 600, output: 88, cached: 450 });

  const errTap = new AnthropicSseTap();
  errTap.push('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":100}}}\n\n');
  errTap.push('event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"busy"}}\n\n');
  errTap.push('event: message_stop\ndata: {"type":"message_stop"}\n\n');
  assert.equal(errTap.isCompleted, false);
  const errRes = errTap.finish();
  assert.equal(errRes.errored, true);
  assert.equal(errRes.completed, false);
  assert.equal(errRes.usage, undefined);

  const okJson = observeAnthropicJson({
    type: 'message',
    stop_reason: 'end_turn',
    content: [{ type: 'tool_use', id: 'toolu_02', name: 'penro_context', input: {} }],
    usage: { input_tokens: 50, cache_read_input_tokens: 200, output_tokens: 25 },
  });
  assert.equal(okJson.completed, true);
  assert.equal(okJson.errored, false);
  assert.deepEqual(okJson.usage, { input: 250, output: 25, cached: 200 });
  assert.equal(okJson.toolCalls.length, 1);

  const errJson = observeAnthropicJson({ type: 'error', error: { type: 'invalid_request_error' } });
  assert.equal(errJson.errored, true);
  assert.equal(errJson.completed, false);
  const incompleteJson = observeAnthropicJson({ type: 'message', content: [], stop_reason: null });
  assert.equal(incompleteJson.errored, false);
  assert.equal(incompleteJson.completed, false);
  assert.equal(incompleteJson.usage, undefined);
  assert.equal(anthropicUsageToPenro({}), undefined);

  // Truncated SSE stream ending after message_delta without message_stop must not report completion or usage.
  const truncTap = new AnthropicSseTap();
  truncTap.push('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":100}}}\n\n');
  truncTap.push('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":10}}\n\n');
  assert.equal(truncTap.isCompleted, false);
  const truncRes = truncTap.finish();
  assert.equal(truncRes.completed, false);
  assert.equal(truncRes.usage, undefined);
});

test('toPenroMessages distinguishes extra human instructions next to a tool_result', () => {
  const base: AnthropicMessage[] = [
    { role: 'user', content: 'Check app version' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'tc_read', name: 'Bash', input: { command: 'ver' } }] },
  ];
  const a = toPenroMessages([...base, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc_read', content: '1.2' }] }]);
  const b = toPenroMessages([
    ...base,
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'tc_read', content: '1.2' },
        { type: 'text', text: 'Also add regression tests' },
      ],
    },
  ]);
  const c = toPenroMessages([
    ...base,
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'tc_read', content: '1.2' },
        { type: 'text', text: 'Cancel deployment' },
      ],
    },
  ]);
  assert.notEqual(a.records[2].id, b.records[2].id);
  assert.notEqual(b.records[2].id, c.records[2].id);
  assert.equal(b.hasNewUserTurn, true);

  // Structured non-text tool_result payloads (image URLs, tool_reference names) produce distinct IDs.
  const img1 = toPenroMessages([
    ...base,
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc_read', content: [{ type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } }] }] },
  ]);
  const img2 = toPenroMessages([
    ...base,
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc_read', content: [{ type: 'image', source: { type: 'url', url: 'https://example.com/b.png' } }] }] },
  ]);
  assert.notEqual(img1.records[2].id, img2.records[2].id);

  const refRead = toPenroMessages([
    ...base,
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc_read', content: [{ type: 'tool_reference', tool_name: 'Read' }] }] },
  ]);
  const refWrite = toPenroMessages([
    ...base,
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc_read', content: [{ type: 'tool_reference', tool_name: 'Write' }] }] },
  ]);
  assert.notEqual(refRead.records[2].id, refWrite.records[2].id);

  // Interleaved <system-reminder> text block does not drift message ID.
  const noRem = toPenroMessages([
    ...base,
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc_read', content: '1.2' }, { type: 'text', text: 'Please' }, { type: 'text', text: 'continue' }] },
  ]);
  const withRem = toPenroMessages([
    ...base,
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'tc_read', content: '1.2' },
        { type: 'text', text: 'Please' },
        { type: 'text', text: '<system-reminder>updated</system-reminder>' },
        { type: 'text', text: 'continue' },
      ],
    },
  ]);
  assert.equal(noRem.records[2].id, withRem.records[2].id);

  // Nested <system-reminder> inside tool_result.content array also keeps ID stable.
  const nestedPlain = toPenroMessages([
    ...base,
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc_read', content: [{ type: 'text', text: 'file contents' }] }] },
  ]);
  const nestedWithRem = toPenroMessages([
    ...base,
    {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'tc_read',
          content: [
            { type: 'text', text: 'file contents' },
            { type: 'text', text: '<system-reminder>ephemeral tool note</system-reminder>' },
          ],
        },
      ],
    },
  ]);
  assert.equal(nestedPlain.records[2].id, nestedWithRem.records[2].id);
});

test('isMainPenroRequest filters main Penro requests from probes and subagents', () => {
  const base: AnthropicRequest = {
    model: 'claude-sonnet-4-5',
    messages: [{ role: 'user', content: 'Hello' }],
    tools: [{ name: 'mcp__penro__penro_context' }],
  };
  assert.equal(isMainPenroRequest('/v1/messages', base), true);
  assert.equal(isMainPenroRequest('/v1/messages/count_tokens', base), true);
  assert.equal(isMainPenroRequest('/v1/other', base), false);
  assert.equal(isMainPenroRequest('/v1/messages', { ...base, max_tokens: 1 }), false);
  assert.equal(isMainPenroRequest('/v1/messages', { ...base, tools: [{ name: 'Bash' }] }), false);
  // Deferred tool loading via ToolSearch + <system-reminder>.
  assert.equal(
    isMainPenroRequest('/v1/messages', {
      messages: [
        { role: 'user', content: '<system-reminder>Available deferred tool: mcp__penro__penro_context</system-reminder>' },
        { role: 'user', content: 'Work on repo' },
      ],
      tools: [{ name: 'ToolSearch' }, { name: 'Bash' }],
    }),
    true,
  );
  // Unrelated Bash/Read subagent without Penro mention stays untouched.
  assert.equal(
    isMainPenroRequest('/v1/messages', {
      messages: [{ role: 'user', content: 'Summarize diff' }],
      tools: [{ name: 'Bash' }, { name: 'Read' }],
    }),
    false,
  );
});

test('canonicalJson strips block cache_control but keeps tool arguments intact, and deriveStreamKey ignores reminders', () => {
  const a = [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }];
  const b = [{ type: 'text', text: 'hi' }];
  assert.equal(canonicalJson(a), canonicalJson(b));
  assert.notEqual(
    canonicalJson({ type: 'tool_use', input: { cache_control: 'keep' } }, false),
    canonicalJson({ type: 'tool_use', input: {} }, false),
  );
  const k1 = deriveStreamKey({
    messages: [
      { role: 'user', content: '<system-reminder>env info</system-reminder>' },
      { role: 'user', content: [{ type: 'text', text: 'First prompt', cache_control: { type: 'ephemeral' } }] },
    ],
  });
  const k2 = deriveStreamKey({
    messages: [{ role: 'user', content: 'First prompt' }],
  });
  assert.equal(k1, k2);
});

test('toPenroMessages and projectAnthropicRequest compact consumed penro_context calls and keep preview read-only', (t) => {
  const { directory: dir, workspace } = session(t);
  const core = new PenroLoop({ session: 'anthropic-unit', directory: dir, workspace });

  const initial: AnthropicMessage[] = [
    { role: 'user', content: 'Inspect module A\nRAW_BODY_ONLY_IN_MODULE_A_PAYLOAD' },
    { role: 'assistant', content: [{ type: 'text', text: 'Reading module A now.\nRAW_ASSISTANT_DETAIL_A' }] },
    { role: 'user', content: 'Inspect module B' },
  ];
  const initialRecords = toPenroMessages(initial).records;
  core.sync(initialRecords);
  const [firstId, secondId] = core.view().map((n) => n.id);
  const replaced = core.replace([{ start_id: firstId, end_id: secondId, text: 'Completed module A inspection.' }]);
  const historyBefore = readFileSync(join(dir, 'history.jsonl'), 'utf8');
  const receipts = { toolu_penro_1: replaced.receipt };

  // Include blank whitespace text + thinking alongside consumed penro_context call (common Claude pattern).
  const nextReq: AnthropicRequest = {
    model: 'claude-sonnet-4-5',
    tools: [{ name: 'mcp__penro__penro_context' }],
    messages: [
      ...initial,
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Let me compact older context.' },
          { type: 'text', text: '  \n  ' },
          { type: 'tool_use', id: 'toolu_penro_1', name: 'mcp__penro__penro_context', input: { action: 'replace' } },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_penro_1', content: replaced.receipt }],
      },
    ],
  };

  const result = projectAnthropicRequest(nextReq, core, { readOnly: true, receipts });
  assert.equal(result.projected, true);
  assert.equal(result.synced, false);
  // Read-only preview must not mutate history.jsonl on disk.
  assert.equal(readFileSync(join(dir, 'history.jsonl'), 'utf8'), historyBefore);
  // Adjacent user blocks (summary + Inspect module B + receipt) merge into a valid user turn with no dangling tool blocks.
  assert.equal(validateAnthropicMessages(result.body.messages).valid, true);
  assert.equal(result.body.messages.length, 1);
  assert.equal(result.body.messages[0].role, 'user');
  const joined = (result.body.messages[0].content as { text?: string }[]).map((b) => b.text ?? '').join('\n');
  assert.match(joined, /Completed module A inspection\./);
  assert.match(joined, /Inspect module B/);
  assert.match(joined, /<penro_receipt>/);
  assert.doesNotMatch(joined, /RAW_BODY_ONLY_IN_MODULE_A_PAYLOAD/);
  assert.doesNotMatch(joined, /RAW_ASSISTANT_DETAIL_A/);
});

test('enforceCacheControlBudget strips transient notice markers and trims oldest breakpoints to stay within 4', () => {
  const tools = [{ name: 'Bash', cache_control: { type: 'ephemeral' } }];
  const system = [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }];
  const messages: AnthropicMessage[] = [
    { role: 'user', content: [{ type: 'text', text: 'old-1', cache_control: { type: 'ephemeral' } }] },
    { role: 'assistant', content: [{ type: 'text', text: 'old-2', cache_control: { type: 'ephemeral' } }] },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'recent', cache_control: { type: 'ephemeral' } },
        { type: 'text', text: '<penro_notice>compact</penro_notice>', cache_control: { type: 'ephemeral' } },
      ],
    },
  ];
  // Remaining message budget = 4 - 1(tools) - 1(system) = 2 breakpoints, never on notice.
  const out = enforceCacheControlBudget(tools, system, messages, 4);
  const msg0 = out[0].content as { cache_control?: unknown }[];
  const msg1 = out[1].content as { cache_control?: unknown }[];
  const msg2 = out[2].content as { cache_control?: unknown }[];
  assert.equal('cache_control' in msg0[0], false);
  assert.equal('cache_control' in msg1[0], true);
  assert.equal('cache_control' in msg2[0], true);
  assert.equal('cache_control' in msg2[1], false);
});

test('validateAnthropicMessages rejects broken tool pairing and projectAnthropicRequest fails closed', (t) => {
  assert.equal(validateAnthropicMessages([]).valid, false);
  assert.equal(validateAnthropicMessages([{ role: 'assistant', content: 'hi' }]).valid, false);
  assert.equal(
    validateAnthropicMessages([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tc1', name: 'Bash', input: {} }] },
      { role: 'user', content: 'missing tool result' },
    ]).valid,
    false,
  );
  assert.equal(
    validateAnthropicMessages([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: [{ type: 'text', text: '   ' }] },
    ]).valid,
    false,
  );
  // tool_result blocks must precede non-tool_result blocks in a user message.
  assert.equal(
    validateAnthropicMessages([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tc1', name: 'Bash', input: {} }] },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'before result' },
          { type: 'tool_result', tool_use_id: 'tc1', content: 'ok' },
        ],
      },
    ]).valid,
    false,
  );

  const { directory: dir, workspace } = session(t);
  const core = new PenroLoop({ session: 'fail-closed', directory: dir, workspace });
  const badReq: AnthropicRequest = {
    tools: [{ name: 'penro_context' }],
    messages: [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tc1', name: 'Bash', input: {} }] },
      { role: 'user', content: 'no result block' },
    ],
  };
  const res = projectAnthropicRequest(badReq, core, { readOnly: true });
  assert.equal(res.projected, false);
  assert.equal(res.body, badReq);
});

test('projectAnthropicRequest strips stale historical signed thinking after prefix edits and protects active-turn thinking', (t) => {
  const { directory: dir, workspace } = session(t);
  const core = new PenroLoop({ session: 'thinking-prefix', directory: dir, workspace });

  const historyMsgs: AnthropicMessage[] = [
    { role: 'user', content: 'Turn 1 prompt\nRAW_TURN_1_BODY' },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'turn 1 thought', signature: 'sig1' },
        { type: 'text', text: 'Turn 1 answer' },
      ],
    },
    { role: 'user', content: 'Turn 2 prompt' },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'turn 2 thought', signature: 'sig2' },
        { type: 'redacted_thinking', data: 'opaque' },
        { type: 'text', text: 'Turn 2 answer' },
      ],
    },
    { role: 'user', content: 'Turn 3 prompt' },
  ];
  core.sync(toPenroMessages(historyMsgs).records);
  const [g1, g2] = core.view().map((n) => n.id);
  core.replace([{ start_id: g1, end_id: g2, text: 'Summarized Turn 1.' }]);

  // Historical Turn 2 thinking comes after the new summary -> must be stripped so prefix checks never HTTP 400.
  const histRes = projectAnthropicRequest(
    {
      model: 'claude-sonnet-5-6',
      thinking: { type: 'enabled', budget_tokens: 1024 },
      tools: [{ name: 'penro_context' }],
      messages: historyMsgs,
    },
    core,
    { readOnly: true, editWatermark: 5 },
  );
  assert.equal(histRes.projected, true);
  assert.equal(validateAnthropicMessages(histRes.body.messages).valid, true);
  const histJson = JSON.stringify(histRes.body.messages);
  assert.doesNotMatch(histJson, /turn 2 thought|redacted_thinking|sig2/);
  assert.match(histJson, /Turn 2 answer/);
  assert.match(histJson, /Summarized Turn 1\./);

  // Active-turn thinking generated AFTER the summary (recordIdx >= editWatermark) is preserved intact,
  // including when the trailing tool_result carries a sibling <system-reminder> block.
  const postFoldActive = projectAnthropicRequest(
    {
      model: 'claude-sonnet-5-6',
      thinking: { type: 'enabled', budget_tokens: 1024 },
      tools: [{ name: 'penro_context' }, { name: 'Bash' }],
      messages: [
        ...historyMsgs,
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'post-fold active thought', signature: 'sig3' },
            { type: 'tool_use', id: 'tc_post', name: 'Bash', input: { command: 'ls' } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tc_post', content: 'ok' },
            { type: 'text', text: '<system-reminder>cwd unchanged</system-reminder>' },
          ],
        },
      ],
    },
    core,
    { readOnly: true, editWatermark: 5 },
  );
  assert.equal(postFoldActive.projected, true);
  assert.match(JSON.stringify(postFoldActive.body.messages), /post-fold active thought/);

  // Active-turn thinking predating an out-of-band fold with thinking enabled fails closed cleanly
  // even when the trailing tool_result carries a <system-reminder> block.
  const { directory: dir2, workspace: ws2 } = session(t);
  const core2 = new PenroLoop({ session: 'thinking-active-pre', directory: dir2, workspace: ws2 });
  const preFoldMsgs: AnthropicMessage[] = [
    { role: 'user', content: 'Old task' },
    { role: 'assistant', content: 'Old answer' },
    { role: 'user', content: 'Current task' },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'pre-fold active thought', signature: 'sig_pre' },
        { type: 'tool_use', id: 'tc_pre', name: 'Bash', input: { command: 'pwd' } },
      ],
    },
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'tc_pre', content: '/repo' },
        { type: 'text', text: '<system-reminder>note</system-reminder>' },
      ],
    },
  ];
  core2.sync(toPenroMessages(preFoldMsgs).records);
  const [p1, p2] = core2.view().map((n) => n.id);
  core2.replace([{ start_id: p1, end_id: p2, text: 'Folded old task.' }]);
  const activeReq: AnthropicRequest = {
    model: 'claude-sonnet-5-6',
    thinking: { type: 'enabled', budget_tokens: 1024 },
    tools: [{ name: 'penro_context' }, { name: 'Bash' }],
    messages: preFoldMsgs,
  };
  const activeRes = projectAnthropicRequest(activeReq, core2, { readOnly: true, editWatermark: 5 });
  assert.equal(activeRes.projected, false);
  assert.equal(activeRes.body, activeReq);

  // Untouched leading array-form user prefix keeps leading assistant thinking intact even when later receipts exist.
  const { directory: dir3, workspace: ws3 } = session(t);
  const core3 = new PenroLoop({ session: 'leading-thinking-intact', directory: dir3, workspace: ws3 });
  const leadMsgs: AnthropicMessage[] = [
    { role: 'user', content: [{ type: 'text', text: 'Lead prompt' }] },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'leading thought', signature: 'sig_lead' },
        { type: 'text', text: 'Lead reply' },
      ],
    },
    { role: 'user', content: 'Middle prompt' },
    { role: 'assistant', content: 'Middle reply' },
    { role: 'user', content: 'Tail prompt' },
  ];
  core3.sync(toPenroMessages(leadMsgs).records);
  const ids3 = core3.view().map((n) => n.id);
  const rep3 = core3.replace([{ start_id: ids3[2], end_id: ids3[3], text: 'Folded middle.' }]);
  const leadRes = projectAnthropicRequest(
    {
      model: 'claude-sonnet-5-6',
      thinking: { type: 'enabled', budget_tokens: 1024 },
      tools: [{ name: 'penro_context' }],
      messages: [
        ...leadMsgs,
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tc_lead_penro', name: 'penro_context', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc_lead_penro', content: rep3.receipt }] },
      ],
    },
    core3,
    { readOnly: true, receipts: { tc_lead_penro: rep3.receipt }, editWatermark: 6 },
  );
  assert.equal(leadRes.projected, true);
  assert.match(JSON.stringify(leadRes.body.messages), /leading thought/);
});
