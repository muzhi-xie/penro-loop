import test from 'node:test';
import assert from 'node:assert/strict';
import { ompArguments, ompToolArgs } from '../integrations/omp-compat.ts';
import { PenroLoop, type Message } from '../src/spi.ts';
import { session } from './session.ts';

test('OMP read and grep strip selectors only from file paths', () => {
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
  assert.equal(ompArguments('rg', args), args);
});

test('OMP resolves literal paths and exclusions from recorded tool results', () => {
  const args = Object.freeze({ path: '!important:2;!**/history.txt;src; !tool-out/*', pattern: '!needle' });
  const grep = { files: ['!important', 'src/main.ts'] };
  assert.deepEqual(ompArguments('grep', args, grep), { ...args, path: '!important;src' });
  assert.equal(ompArguments('grep', { path: 'a;!b' }, { searchPath: '/project/a;!b' }).path, 'a;!b');
  const read = { meta: { source: { type: 'path', value: '/project/notes:5' } } };
  assert.equal(ompArguments('read', { path: 'notes:5' }, read).path, 'notes:5');
  assert.equal(ompArguments('read', { path: 'notes:5' }, { resolvedPath: '/project/notes' }).path, 'notes');
});

test('OMP ranged reads and multi-file grep count archive misses and offload rereads', (t) => {
  const loop = new PenroLoop({ ...session(t), preset: 'latest', tokenEstimator: s => s.length });
  const saved = loop.maybeOffloadToolOutput({ toolName: 'bash', text: 'z'.repeat(50000) })!;
  const history = '.penro/history.txt';
  const raw: Message[] = [];
  const check = (tool: string, args: object, misses: number, rereads: number) => {
    const call = tool + ' ' + JSON.stringify(ompArguments(tool, args));
    raw.push({ id: String(raw.length), role: 'assistant', content: '', callContents: { a: call } });
    loop.sync(raw);
    loop.buildTransientNotice(false);
    const status = loop.status();
    assert.deepEqual([status.archive_miss_count, status.offload_reread_count], [misses, rereads], call);
  };
  check('read', { path: saved.file + ':raw:10+2' }, 0, 1);
  check('read', { path: history + ':68-122:raw' }, 1, 1);
  check('grep', { path: history + ':3-50', pattern: 'needle' }, 2, 1);
  check('read', { path: history + '.bak:1' }, 2, 1);
  check('bash', { command: 'cat ' + history + ':68-122:raw' }, 2, 1);
  const fresh = loop.maybeOffloadToolOutput({ toolName: 'bash', text: 'y'.repeat(50000) })!;
  check('grep', { path: `src;!${history};!${fresh.file}:3-5`, pattern: 'needle' }, 2, 1);
  check('grep', { path: `${history}:20:40,85:100;${fresh.file}:3-5`, pattern: 'needle' }, 3, 2);
});

test('only Codex ignores inactive arrays and explicit false replacement flags', () => {
  const api = 'openai-codex-responses';
  const change = Object.freeze({ start_id: 'a', correction: false, override: false, extra: false });
  const changes = Object.freeze([change, null, { correction: true, override: 0 }]);
  const args = Object.freeze({ action: 'replace', queries: ['unused'], changes, extra: true });
  for (const other of [undefined, 'openai-responses', 'anthropic-messages'])
    assert.equal(ompToolArgs(other, args), args);
  assert.deepEqual(ompToolArgs(api, args), {
    action: 'replace', changes: [{ start_id: 'a', extra: false }, null, { correction: true, override: 0 }], extra: true,
  });
  assert.deepEqual(ompToolArgs(api, { ...args, action: 'find' }), { action: 'find', queries: ['unused'], extra: true });
  for (const invalid of [{ action: 'find', changes: false }, { action: 'replace', queries: null, changes: {} },
    { ...args, action: 'other' }]) assert.deepEqual(ompToolArgs(api, invalid), invalid);
});
