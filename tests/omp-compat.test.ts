import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  agentDirectory, applyNotice, ompArguments, ompOutputPath, pendingNotice, replacesPrefix, retainedBudget, sideReminder,
} from '../integrations/omp-compat.ts';
import { PenroLoop } from '../src/spi.ts';
import { session } from './session.ts';

test('OMP read and grep strip range lists only from local targets', () => {
  const file = String.raw`C:\repo\.penro\own\tool-out\run:log.txt`;
  for (const suffix of [':RAW', ':l8', ':L2..l4:Raw', ':RAW:L3+L5', ':L7-', ':L7..', ':-8',
    ':L1-L5,9,:-3:raw', ':raw:L2,10..15:RAW', ':1-32:raw,48-50:raw', ':raw:5,raw:9-12', ':20:40,85:100']) {
    for (const tool of ['read', 'grep']) {
      const args = Object.freeze({ path: file + suffix, pattern: 'needle:10' });
      assert.deepEqual(ompArguments(tool, args), { ...args, path: file }, suffix);
    }
  }
  assert.equal(ompArguments('read', { path: 'tool-out/run:2:L5' }).path, 'tool-out/run:2');
  for (const path of [file, 'notes:part', 'notes:10+', 'https://host:443', 'git://show/x:file:10', null, ['file:1']]) {
    const args = { path };
    assert.equal(ompArguments('grep', args), args);
  }
  const args = { path: 'notes:5' };
  assert.equal(ompArguments('bash', args), args);
});

test('OMP replays literal names, exclusions, missing targets and successful no-match searches', () => {
  const args = Object.freeze({ path: '!important:2;!**/history.txt;src; !tool-out/*', pattern: '!needle' });
  const grep = { files: ['!important', 'src/main.ts'] };
  assert.deepEqual(ompArguments('grep', args, grep), { ...args, path: '!important;src' });
  assert.equal(ompArguments('grep', { path: 'a;!b' }, { searchPath: '/project/a;!b' }).path, 'a;!b');
  assert.equal(ompArguments('grep', { path: 'a;b:3' }, { missingPaths: ['b'] }).path, 'a');
  const cwd = process.cwd();
  assert.equal(ompArguments('grep', { path: 'a;b:1;c' }, {
    cwd, files: [], scopePath: 'a, b', searchPath: cwd, missingPaths: ['c'],
  }).path, `${join(cwd, 'a')};${join(cwd, 'b')}`);
  const read = { meta: { source: { type: 'path', value: '/project/notes:5' } } };
  assert.equal(ompArguments('read', { path: 'notes:5' }, read).path, 'notes:5');
  assert.equal(ompArguments('read', { path: 'notes:5' }, { resolvedPath: '/project/notes' }).path, 'notes');
  const suffix = { resolvedPath: '/project/sub/notes', suffixResolution: { from: 'notes', to: 'sub/notes' } };
  for (const path of ['notes', 'notes:5'])
    assert.equal(ompArguments('read', { path }, suffix).path, suffix.resolvedPath);
});

test('OMP protects a whole mixed read through aliases, file URLs and normalized paths, not siblings', t => {
  const { directory, workspace } = session(t);
  mkdirSync(directory, { recursive: true });
  const file = join(directory, 'history.txt'), alias = join(workspace, 'alias');
  writeFileSync(file, 'saved');
  symlinkSync(directory, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const sibling = `${directory}-other/notes`;
  for (const link of [join(alias, 'history.txt'), pathToFileURL(file).href, `${directory}/a/../history.txt`, sibling]) {
    const details = { displayReadTargetLinks: [sibling, null, 'git://show/x', link] };
    const input = { path: 'other;missing;x;history.txt:2' };
    assert.equal(ompArguments('read', input, details).path, `${sibling};git://show/x;${link}`);
    const path = ompOutputPath({ toolName: 'read', input, details }, directory);
    assert.equal(path, link === sibling ? undefined : link.startsWith(alias) ? link : file);
  }
  const input = { path: 'history.txt?q=.items[0]' }, details = { resolvedPath: file };
  assert.equal(ompOutputPath({ toolName: 'read', input, details }, directory), file);
  assert.equal(ompArguments('read', input, details).path, file);
  assert.equal(ompOutputPath({ toolName: 'read', input: { path: '~/x:raw' } }), join(homedir(), 'x'));
});

test('OMP uses the active settings scope and distinguishes prefix replacement from a delta', async () => {
  const sdk = {
    Settings: {}, getAgentDir: () => '/global',
    findScopedSettings: (cwd: string) => cwd === '/project' ? {
      getAgentDir: () => '/local', rawValue: ({ segments }: { segments: string[] }) =>
        segments.join('.') === 'compaction.v2RetainedMessageBudget' ? 512 : undefined,
    } : undefined,
  };
  assert.equal(await agentDirectory(sdk, { cwd: '/project' }), '/local');
  assert.equal(retainedBudget(sdk, { cwd: '/project' }), 512);
  await assert.rejects(agentDirectory(sdk, { cwd: '/other' }), /settings scope/);
  assert.equal(replacesPrefix({ type: 'openaiResponsesHistory' }), true);
  assert.equal(replacesPrefix({ type: 'openaiResponsesHistory', dt: true }), false);
  assert.equal(replacesPrefix({ type: 'other' }), false);
});

test('OMP binds settings to the live agent and fails closed on stale or unsupported scopes', async () => {
  const ctx = { cwd: '/project', agent: { id: 'main' }, sessionManager: {} };
  const settings = { getAgentDir: () => '/local', get: (id: string) => id === 'compaction.v2RetainedMessageBudget' ? 0 : undefined };
  const live = { sessionManager: ctx.sessionManager, settings };
  const sdk = {
    AgentRegistry: { global: () => ({ get: (id: string) => id === 'main' ? { session: live } : undefined }) },
    findScopedSettings: () => ({ getAgentDir: () => '/other', get: () => 512 }),
  };
  assert.equal(await agentDirectory(sdk, ctx), '/local');
  assert.equal(retainedBudget(sdk, ctx), 0);
  for (const stale of [{ ...ctx, sessionManager: {} }, { ...ctx, agent: { id: 'other' } }]) {
    await assert.rejects(agentDirectory(sdk, stale), /Unsupported OMP version/);
    assert.throws(() => retainedBudget(sdk, stale), /Unsupported OMP version/);
  }
  for (const unsupported of [{ settings, getAgentDir: () => '/global' }, { findScopedSettings: () => ({}) }]) {
    await assert.rejects(agentDirectory(unsupported, ctx), /Unsupported OMP version/);
    assert.throws(() => retainedBudget(unsupported, ctx), /Unsupported OMP version/);
  }
});

const reminder = "<system-reminder>\nToday: 2026-12-27; current working directory: '/project'. Do not repeat this information in your reply.\n</system-reminder>";
const model = 'gpt-6.2-sol';
const notice = '<penro_notice>\nCurrent context map (in order; K = thousand tokens):\nr1  user  1.0K  unsafe-hint\n</penro_notice>';

for (const codex of [false, true]) {
  test(`OMP ${codex ? 'Codex after /clear' : 'OpenAI'} guards foreground retries and does not duplicate instructions`, t => {
    const core = new PenroLoop(session(t));
    const key = codex ? 'rotated' : 'pinned';
    const ctx = {
      model: { id: model, provider: codex ? 'openai-codex' : 'openai', api: codex ? 'openai-codex-responses' : 'openai-responses' },
      sessionManager: { getSessionId: () => 'journal', getHeader: () => codex ? {} : { providerPromptCacheKey: key } },
    };
    const sdk = {
      wrapSteeringForModel: ([m]: { content: string }[]) => [{ role: 'user', content: `<steering>${m.content}</steering>` }],
      convertToLlm: (messages: object[]) => messages,
    };
    const pending = pendingNotice(sdk, ctx, core, [{ role: 'user', content: 'next', steering: true }], notice, 2)!;
    const side = new Set(['aside', 'btw'].map(content => sideReminder({ role: 'developer', content })!));
    const input = [{ role: 'user', content: `${reminder}\n\n<steering>next</steering>` }];
    const metadata = { session_id: key, turn_id: 'turn' };
    const send = (patch = {}) => applyNotice({
      model, input, instructions: 'base', prompt_cache_key: key, client_metadata: codex ? metadata : undefined, ...patch,
    }, ctx, pending, core, side);
    for (const content of side) {
      assert.equal(send({ input: [{ role: 'developer', content }, ...input] }), undefined);
      if (codex) assert.equal(send({ client_metadata: { ...metadata, session_id: `${key}:side:${content}` } }), undefined);
    }
    assert.equal(send({ prompt_cache_key: 'unrelated' }), undefined);
    assert.equal(send({ max_output_tokens: 16 }), undefined);
    assert.equal(send({ model: 'gpt-6.1' }), undefined);
    assert.equal(send({ input: [{ role: 'user', content: 'other\n\n<steering>next</steering>' }] }), undefined);
    const sent = send()!;
    assert.equal(sent.input, input);
    assert.equal(sent.instructions, 'base\n\n' + notice.replace('  unsafe-hint', ''));
    assert.equal(send(sent), undefined);
    assert.equal(send()!.instructions, sent.instructions);
    if (codex) assert.equal(send({ client_metadata: { ...metadata, turn_id: 'later' } }), undefined);
  });
}

test('OMP recognizes date/cwd controls alongside media, tool batches and paused replies only at the tail', t => {
  const core = new PenroLoop(session(t));
  const ctx = {
    model: { id: model, provider: 'openai', api: 'openai-responses' },
    sessionManager: { getSessionId: () => 'session', getHeader: () => ({}) },
  };
  function send(tail: object, input: object[], previous_response_id?: string) {
    const pending = pendingNotice({}, ctx, core, [tail], notice, 0)!;
    return applyNotice({ model, input, previous_response_id }, ctx, pending, core, new Set());
  }
  const image = { role: 'user', content: [{ type: 'image' }] };
  const first = { type: 'input_text', text: reminder };
  const config = { type: 'configuration_update' };
  const text = { role: 'user', content: 'next' };
  const decorated = { ...text, content: `${reminder}\n\nnext` };
  const configured = [{ ...decorated }, config, config];
  assert.equal(send(text, configured)?.input, configured);
  assert.deepEqual(configured, [decorated, config, config]);
  assert.equal(send(text, [decorated, config, { role: 'user', content: 'other' }, config]), undefined);
  for (const block of [{ type: 'input_image', file_id: 'f' }, { type: 'input_text', text: 'Image reading is disabled.' }]) {
    const input = [{ role: 'user', content: [first, block] }];
    assert.equal(send(image, input)?.input, input);
    const configured = [...input, config];
    assert.equal(send(image, configured)?.input, configured);
  }
  assert.equal(send(image, [{ role: 'user', content: [first, { type: 'input_text', text: 'unrelated' }] }]), undefined);
  const tool = { role: 'toolResult', toolCallId: 'a|fc_1' };
  const output = { type: 'function_call_output', call_id: 'a' };
  assert.ok(send(tool, [output, { role: 'developer', content: reminder }])?.instructions);
  const batch = [output, { role: 'developer', content: reminder }, config, config];
  assert.equal(send(tool, batch)?.input, batch);
  assert.equal(send(tool, [output, config, { type: 'function_call_output', call_id: 'b' }, config]), undefined);
  assert.equal(send(tool, [output, { role: 'developer', content: reminder + '\n\nother' }]), undefined);
  const pause = { role: 'assistant', stopDetails: { type: 'pause_turn' }, content: 'working', responseId: 'resp' };
  assert.ok(send(pause, [], 'resp')?.instructions);
  assert.equal(send(pause, [], 'elsewhere'), undefined);
});

test('OMP binds pause_turn notices to the assistant tail or an exact empty-input continuation', t => {
  const core = new PenroLoop(session(t));
  const ctx = {
    model: { id: model, provider: 'openai-codex', api: 'openai-codex-responses' },
    sessionManager: { getSessionId: () => 'session', getHeader: () => ({}) },
  };
  const pause = { role: 'assistant', stopDetails: { type: 'pause_turn' }, responseId: 'resp' };
  const progress = ['starting', 'working'].map(text => ({ type: 'text', text }));
  const assistant = { role: 'assistant', content: progress.map(({ text }) => ({ type: 'output_text', text })) };
  const metadata = { session_id: 'session', turn_id: 'turn' };
  const side = new Set(['aside']);
  for (const resumed of [false, true]) {
    // Hosted web search can pause without any visible text.
    const tail = { ...pause, content: resumed ? [] : progress };
    const pending = pendingNotice({}, ctx, core, [{ role: 'user', content: 'earlier' }, tail], notice, 1)!;
    const input = Object.freeze(resumed ? [] : [assistant]);
    const payload = { model, input, instructions: 'base', client_metadata: metadata, previous_response_id: resumed ? 'resp' : undefined };
    const send = (patch = {}) => applyNotice({ ...payload, ...patch }, ctx, pending, core, side);
    for (const patch of [
      { input: [{ role: 'user', content: 'earlier' }] },
      { input: [{ ...assistant, role: 'user' }] },
      { input: [{ ...assistant, content: assistant.content.slice(1) }], previous_response_id: 'resp' },
      { input: [{ ...assistant, content: assistant.content.slice(0, 1) }] },
      { input: [{ type: 'configuration_update' }], previous_response_id: 'resp' },
      { input: [{ role: 'assistant', content: 'other' }] },
      { input: [{ ...assistant, content: [{ type: 'output_text', text: 'other' }, ...assistant.content] }] },
      { input: [{ role: 'developer', content: reminder }], previous_response_id: 'resp' },
      { input: [assistant, { role: 'user', content: 'later' }] },
      { input: [{ role: 'developer', content: 'aside' }, assistant] },
      { input: [], previous_response_id: 'resp ' },
      { input: [], previous_response_id: undefined },
      { client_metadata: { ...metadata, session_id: 'session:side:aside' } },
      { model: 'gpt-6.1' }, { max_output_tokens: 16 }, { prompt_cache_key: 'other' },
    ]) assert.equal(send(patch), undefined);
    const sent = send()!;
    assert.equal(sent.input, input);
    assert.equal(sent.instructions, 'base\n\n' + notice.replace('  unsafe-hint', ''));
    assert.equal(send(sent), undefined);
    assert.equal(send()!.instructions, sent.instructions);
    assert.equal(send({ client_metadata: { ...metadata, turn_id: 'later' } }), undefined);
  }
});
