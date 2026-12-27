import test from 'node:test';
import assert from 'node:assert/strict';
import { statSync, readlinkSync, symlinkSync, writeFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { PenroLoop, type Message, type Replacement } from '../src/spi.ts';
import { tool } from '../src/tool.ts';
import { recoverBody, readable } from '../src/structure-view.ts';
import { session } from './session.ts';

test('inline spans survive mixed deletion, fold and reopen', (t) => {
  const o = session(t);
  const core = new PenroLoop({ ...o, preset: 'paper-v1' });
  const raw = ['one', 'two', 'three'].map((id) => ({ id, content: id, role: 'user' }));
  const [a, b] = core.sync(raw);
  assert.equal(core.find(['two'])[0].id, b.id);
  const first = core.replace([
    { start_id: a.id, text: null },
    { start_id: b.id, text: 'notes' },
  ]).messages[0];
  assert.match(first.text!, /<penro_directory>/);
  const folded = core.replace([{ start_id: first.id, text: 'reconciled' }]).messages[0];
  assert.equal(folded.text!.match(/history\.txt:/g)?.length, 2);
  assert.ok(folded.text!.includes(o.directory));
  assert.equal(new PenroLoop(o).sync(raw)[0].id, folded.id);
  assert.equal(core.historicalNode(a.id)?.messages?.[0].content, 'one');
  assert.ok(!existsSync(join(o.workspace, '.penro')));
});
test('optional alias, Git exclusion and paginated references never exceed chunk budget', (t) => {
  const o = session(t);
  mkdirSync(join(o.workspace, '.git'));
  const opts = { ...o, workspaceLink: true, tokenEstimator: (s: string) => s.length };
  const core = new PenroLoop(opts);
  const body = '猫'.repeat(110000);
  const [a] = core.sync([{ id: 'long', content: body, role: 'assistant' }]);
  const result = core.replace([{ start_id: a.id, text: 'keep' }]).messages[0];
  assert.match(result.text!, /\.penro\/catalog/);
  const catalog = readFileSync(join(o.directory, 'catalog', result.id + '.md'), 'utf8');
  const lines = readFileSync(join(o.directory, 'history.txt'), 'utf8').split('\n');
  // Windows stat modes do not represent Unix owner/group/other permissions.
  for (const dir of [o.directory, join(o.directory, 'catalog'), join(o.directory, 'tool-out')]) {
    const stat = statSync(dir);
    assert.ok(stat.isDirectory());
    if (process.platform !== 'win32') assert.equal(stat.mode & 0o777, 0o700);
  }
  for (const name of ['history.jsonl', 'history.txt', 'active.json', 'catalog/' + result.id + '.md']) {
    const stat = statSync(join(o.directory, name));
    assert.ok(stat.isFile());
    if (process.platform !== 'win32') assert.equal(stat.mode & 0o777, 0o600);
  }
  const refs = [...catalog.matchAll(/history\.txt:(\d+)-(\d+)/g)];
  assert.ok(refs.length > 40);
  assert.ok(catalog.includes('## 2:'));
  for (const [, from, to] of refs) assert.ok(lines.slice(+from - 1, +to).join('\n').length + 1 <= 2048);
  assert.equal(recoverBody(readable(body)), body);
  assert.equal(realpathSync(join(o.workspace, '.penro')), realpathSync(o.directory));
  new PenroLoop(opts);
  assert.equal(readFileSync(join(o.workspace, '.git/info/exclude'), 'utf8'), '/.penro\n');
});
test('original tool bytes retained, feedback counted once and archive reads bypass offload', (t) => {
  const o = session(t);
  const loop = new PenroLoop({ ...o, tokenEstimator: (s) => s.length });
  const text = '{"id":9007199254740993,"id":2,"v":"' + 'x'.repeat(40000) + '"}';
  const saved = loop.maybeOffloadToolOutput({ toolName: 'bash', text })!;
  assert.equal(readFileSync(saved.file, 'utf8'), text);
  assert.ok(saved.preview.includes(saved.file));
  assert.equal(loop.maybeOffloadToolOutput({ toolName: 'read', path: saved.file, text }), undefined);
  const raw: Message[] = [saved.file, join(o.directory, 'history.txt')].map((path, i) => ({
    id: String(i),
    role: 'assistant',
    content: '',
    callContents: { a: 'read ' + JSON.stringify({ path }) },
  }));
  loop.sync(raw);
  loop.buildTransientNotice();
  loop.buildTransientNotice();
  const stats = loop.status();
  assert.equal(stats.archive_miss_count, 1);
  assert.equal(stats.offload_reread_count, 1);
  assert.ok(stats.offload_q > 0.1);
  assert.ok(stats.policy_tau > 10);
});

test('unwritable Git exclude does not block archive startup', (t) => {
  const o = session(t);
  mkdirSync(join(o.workspace, '.git'));
  writeFileSync(join(o.workspace, '.git', 'info'), 'blocked');
  const core = new PenroLoop({ ...o, workspaceLink: true });
  assert.equal(core.archive, '.penro');
  assert.equal(realpathSync(join(o.workspace, '.penro')), realpathSync(o.directory));
});

test('dangling aliases are preserved and the session uses its absolute archive path', (t) => {
  const o = session(t);
  const alias = join(o.workspace, '.penro');
  const target = process.platform === 'win32' ? join(o.workspace, 'missing') : 'missing';
  symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const core = new PenroLoop({ ...o, workspaceLink: true });
  assert.equal(core.archive, o.directory);
  assert.equal(readlinkSync(alias), target);
});

test('ordinary prose about edits remains a protected request', (t) => {
  const loop = new PenroLoop(session(t));
  for (const content of ['Deleted r123 yesterday...', 'Replaced r123 with a draft', 'Deleted preparation notes',
    '<penro_receipt>unfinished', '<penro_receipt>Deleted r1.</penro_receipt> follow up']) {
    const [request] = loop.sync([
      { id: 'request', role: 'user', content },
      { id: 'receipt', role: 'user', content: '<penro_receipt>Deleted r123.</penro_receipt>' },
    ]);
    assert.throws(() => loop.replace([{ start_id: request.id, text: null }]), /Latest user request/);
  }
});

test('replace normalizes false/null optional change fields without mutation and splits invalid change errors', (t) => {
  const raw = (value: unknown) => value as Replacement;
  for (const preset of ['paper-v1', 'latest', 'experimental'] as const) {
    const loop = new PenroLoop({ ...session(t), preset });
    const [a, b] = loop.sync([
      { id: 'u1', role: 'user', content: 'old prompt' },
      { id: 'a1', role: 'assistant', content: 'old verbose answer' },
      { id: 'u2', role: 'user', content: 'current request' },
    ]);

    const strictChange = Object.freeze({
      start_id: a.id,
      end_id: null,
      text: 'summary one',
      correction: false,
      override: false,
    });
    const first = loop.replace([raw(strictChange)]).messages;
    assert.match(first[0].text!, /^summary one/);
    assert.deepEqual(strictChange, { start_id: a.id, end_id: null, text: 'summary one', correction: false, override: false });

    const nullFlags = Object.freeze({ start_id: b.id, text: 'summary two', correction: null, override: null });
    const second = loop.replace([raw(nullFlags)]).messages;
    assert.match(second[1].text!, /^summary two/);

    for (const [bad, pattern] of [
      [null, /Invalid change: expected an object with start_id and text \(got null\)/],
      [['r000001'], /Invalid change: expected an object with start_id and text \(got array\)/],
      [{ start_id: second[0].id, text: 'x', reason: 'cleanup' }, /Invalid change: unknown field\(s\) "reason" \(allowed: start_id, end_id, text/],
      [{ start_id: 'r12', text: 'x' }, /Invalid change: start_id must be a current ID such as r000123 \(got "r12"\)/],
      [{ start_id: second[0].id, end_id: 'r12', text: 'x' }, /Invalid change: end_id must be a current ID such as r000123 \(got "r12"\)/],
      [{ start_id: second[0].id, text: 'x', correction: 'yes' }, /Invalid change: expected boolean "correction" \(got "yes"\)/],
      [{ start_id: second[0].id, text: 'x', override: 1 }, /Invalid change: expected boolean "override" \(got 1\)/],
    ] as const) assert.throws(() => loop.replace([raw(bad)]), pattern);

    if (preset !== 'experimental') {
      for (const field of ['correction', 'override'] as const) {
        assert.throws(
          () => loop.replace([{ start_id: second[0].id, text: 'x', [field]: true }]),
          new RegExp(`Invalid change: "${field}: true" requires the experimental preset \\(active preset: "${preset}"\\)`),
        );
      }
    } else {
      assert.throws(
        () => loop.replace([{ start_id: second[0].id, text: 'x', correction: true, override: true }]),
        /Choose one correction mode for a single summary/,
      );
      const corrected = loop.replace([{ start_id: second[0].id, text: 'fact fix', correction: true, override: false }]).messages;
      assert.match(corrected.at(-1)!.text!, /Correction.*fact fix/);
      const rewritten = loop.replace([{ start_id: second[0].id, text: 'longer rewrite text', correction: false, override: true }]).messages;
      assert.match(rewritten[0].text!, /^longer rewrite text/);
    }
  }
});

function matchesJsonSchema(schema: Record<string, unknown>, value: unknown): boolean {
  if (Array.isArray(schema.anyOf)) {
    return schema.anyOf.some((branch) => matchesJsonSchema(branch as Record<string, unknown>, value));
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return false;
  switch (schema.type) {
    case 'null':
      return value === null;
    case 'boolean':
      return typeof value === 'boolean';
    case 'string':
      if (typeof value !== 'string') return false;
      if (typeof schema.minLength === 'number' && value.length < schema.minLength) return false;
      if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern).test(value)) return false;
      return true;
    case 'array':
      if (!Array.isArray(value)) return false;
      if (typeof schema.minItems === 'number' && value.length < schema.minItems) return false;
      if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) return false;
      return !schema.items || value.every((item) => matchesJsonSchema(schema.items as Record<string, unknown>, item));
    case 'object': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
      const rec = value as Record<string, unknown>;
      const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
      if (Array.isArray(schema.required) && schema.required.some((k) => !Object.hasOwn(rec, k as string))) return false;
      for (const [k, v] of Object.entries(rec)) {
        if (!Object.hasOwn(props, k)) {
          if (schema.additionalProperties === false) return false;
          continue;
        }
        if (!matchesJsonSchema(props[k], v)) return false;
      }
      return true;
    }
    default:
      return true;
  }
}

test('penro_context JSON Schema accepts strict-schema placeholders and rejects invalid shapes', () => {
  const schema = tool.schema as Record<string, unknown>;
  for (const valid of [
    { action: 'find', queries: ['needle'] },
    { action: 'find', queries: ['needle'], changes: null },
    { action: 'find', queries: ['needle'], changes: [] },
    { action: 'replace', changes: [{ start_id: 'r000001', text: 'summary' }] },
    { action: 'replace', queries: null, changes: [{ start_id: 'r000001', end_id: null, text: 'summary', correction: false, override: false }] },
    { action: 'replace', queries: [], changes: [{ start_id: 'r000001', end_id: 'r000002', text: null, correction: null, override: null }] },
  ]) {
    assert.equal(matchesJsonSchema(schema, valid), true, `schema must accept ${JSON.stringify(valid)}`);
  }
  for (const invalid of [
    { action: 'read', queries: ['x'] },
    { action: 'find', queries: ['x'], extra: true },
    { action: 'find', queries: [''] },
    { action: 'find', queries: Array(9).fill('x') },
    { action: 'replace', changes: [{ start_id: 'r12', text: 'x' }] },
    { action: 'replace', changes: [{ start_id: 'r000001', end_id: 'r12', text: 'x' }] },
    { action: 'replace', changes: [{ start_id: 'r000001', text: 'x', correction: 'yes' }] },
    { action: 'replace', changes: [{ start_id: 'r000001', text: 'x', reason: 'extra' }] },
    { action: 'replace', changes: [{ start_id: 'r000001' }] },
  ]) {
    assert.equal(matchesJsonSchema(schema, invalid), false, `schema must reject ${JSON.stringify(invalid)}`);
  }
});
