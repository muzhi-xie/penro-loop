import test from 'node:test';
import assert from 'node:assert/strict';
import { statSync, readlinkSync, symlinkSync, writeFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { PenroLoop, type Message, type Replacement } from '../src/spi.ts';
import { buildToolIngressPreviewDetails } from '../src/tool-ingress.ts';
import { parsePenroContextArgs, tool } from '../src/tool.ts';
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

test('direct-read, edit/write, and shell aliases align with read-targets while paper-v1 stays frozen', (t) => {
  const o = session(t);
  const loop = new PenroLoop({ ...o, preset: 'latest', workspaceLink: true, tokenEstimator: (s) => s.length });
  const mediumSource = 'const line = 1;\n'.repeat(400); // 6,400t: above bash threshold, below 12K read hard cap
  const hugeText = 'x'.repeat(20000); // above 12K read hard cap

  // Direct-read aliases (read_file, view_file, Read, grep) stay below the 12K read hard cap instead of bash threshold.
  for (const toolName of ['read_file', 'view_file', 'read_lines', 'Read', 'grep']) {
    assert.equal(
      loop.maybeOffloadToolOutput({ toolName, path: 'src/hook.c', text: mediumSource }),
      undefined,
      `${toolName} must not be truncated below DEFAULT_READ_HARD_CAP`,
    );
  }
  // Above 12K, non-archive direct reads still offload cleanly.
  const offloaded = loop.maybeOffloadToolOutput({ toolName: 'read_file', path: 'src/big.c', text: hugeText })!;
  assert.ok(offloaded);
  assert.equal(readFileSync(offloaded.file, 'utf8'), hugeText);

  // Archive rereads via direct-read aliases (absolute path, archive root dir, and real workspace .penro symlink/junction) never re-offload.
  assert.equal(loop.maybeOffloadToolOutput({ toolName: 'read_file', path: offloaded.file, text: hugeText }), undefined);
  assert.equal(loop.maybeOffloadToolOutput({ toolName: 'grep', path: o.directory, text: hugeText }), undefined);
  assert.equal(loop.maybeOffloadToolOutput({ toolName: 'read_file', path: '.penro/tool-out/t01.txt', text: hugeText }), undefined);

  // Edit/write and Penro tool aliases skip offload completely.
  for (const toolName of ['edit_file', 'write_file', 'replace_file', 'Edit', 'Write', 'penro_find', 'penro_replace']) {
    assert.equal(loop.maybeOffloadToolOutput({ toolName, text: hugeText }), undefined, `${toolName} must skip offload`);
  }

  // Shell aliases use readTargets so true archive reads get the 12K cap while search patterns and foreign paths still offload.
  assert.equal(
    loop.maybeOffloadToolOutput({ toolName: 'run_command', command: 'sed -n 1,50p .penro/history.txt', text: mediumSource }),
    undefined,
  );
  assert.ok(loop.maybeOffloadToolOutput({ toolName: 'run_command', command: 'cat src/hook.c', text: mediumSource }));
  assert.ok(loop.maybeOffloadToolOutput({ toolName: 'exec_command', command: 'rg -F ".penro/history.txt" src', text: mediumSource }));
  assert.ok(loop.maybeOffloadToolOutput({ toolName: 'exec_command', command: 'cat ../other/tool-out/test.log', text: mediumSource }));

  // Frozen paper-v1 preserves exact legacy literal tool matching and archive-path matching.
  const paperOpts = session(t);
  const paper = new PenroLoop({ ...paperOpts, preset: 'paper-v1', tokenEstimator: (s) => s.length });
  assert.equal(paper.maybeOffloadToolOutput({ toolName: 'read', path: 'src/hook.c', text: mediumSource }), undefined);
  assert.ok(paper.maybeOffloadToolOutput({ toolName: 'read_file', path: 'src/hook.c', text: mediumSource }));
  assert.ok(
    paper.maybeOffloadToolOutput({ toolName: 'read', path: paperOpts.directory, text: hugeText }),
    'paper-v1 keeps strict startsWith(root + sep) archive check',
  );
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
    '<penro_receipt>unfinished', '<penro_receipt>Deleted r1.</penro_receipt> follow up',
    '<penro_receipt>please explain this tag</penro_receipt>']) {
    const [request] = loop.sync([
      { id: 'request', role: 'user', content },
      { id: 'receipt', role: 'user', content: '<penro_receipt>Deleted r123.</penro_receipt>' },
    ]);
    assert.throws(() => loop.replace([{ start_id: request.id, text: null }]), /Latest user request/);
  }
});

test('JSON tool ingress preview preserves 16+ digit integer IDs without IEEE-754 rounding', () => {
  const arrText = JSON.stringify([
    { id: 1, pad: 'x'.repeat(200) },
    { id: 2, pad: 'y'.repeat(200) },
  ])
    .replace('"id":1', '"id":9007199254740993')
    .replace('"id":2', '"id":9007199254740992');
  const arrPreview = buildToolIngressPreviewDetails(arrText, '.penro/tool-out/t01.json', 5000, 'json').preview;
  assert.ok(arrPreview.includes('9007199254740993'), 'array preview must keep exact 64-bit integer');
  assert.ok(arrPreview.includes('9007199254740992'), 'distinct 64-bit integers must not collide');

  const objText = '{"order_id":9007199254740993,"note":"ok"}';
  const objPreview = buildToolIngressPreviewDetails(objText, '.penro/tool-out/t02.json', 5000, 'json').preview;
  assert.ok(objPreview.includes('9007199254740993'), 'object preview must display exact big integer digits');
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

test('replace snapshots change inputs once so getters cannot diverge between validation and SPI handling', (t) => {
  const loop = new PenroLoop({ ...session(t), preset: 'experimental' });
  const [a] = loop.sync([
    { id: 'u1', role: 'user', content: 'old prompt' },
    { id: 'u2', role: 'user', content: 'current request' },
  ]);
  const [summary] = loop.replace([{ start_id: a.id, text: 'old summary' }]).messages;
  let startReads = 0;
  let correctionReads = 0;
  const dynamicChange = {} as Replacement;
  Object.defineProperties(dynamicChange, {
    start_id: {
      enumerable: true,
      get() {
        startReads++;
        return startReads === 1 ? summary.id : 'r999999';
      },
    },
    text: { enumerable: true, value: 'updated fact' },
    correction: {
      enumerable: true,
      get() {
        correctionReads++;
        return correctionReads === 1;
      },
    },
  });
  const res = loop.replace([dynamicChange]);
  assert.equal(startReads, 1);
  assert.equal(correctionReads, 1);
  assert.equal(res.receipt, 'Appended correction to ' + summary.id);
  assert.match(res.messages.at(-1)!.text!, /Correction.*updated fact/);

  // A getter deleting a sibling own key must never expose an inherited __proto__ endpoint across presets.
  for (const preset of ['paper-v1', 'latest', 'experimental'] as const) {
    const l = new PenroLoop({ ...session(t), preset });
    const [g1, g2, g3] = l.sync([
      { id: 'm1', role: 'user', content: 'first' },
      { id: 'm2', role: 'assistant', content: 'second' },
      { id: 'm3', role: 'assistant', content: 'third' },
      { id: 'm4', role: 'user', content: 'current' },
    ]);
    const deletingChange = Object.create({ end_id: g3.id }) as Record<string, unknown>;
    Object.defineProperties(deletingChange, {
      start_id: {
        enumerable: true,
        get() {
          delete deletingChange.end_id;
          return g1.id;
        },
      },
      end_id: { enumerable: true, configurable: true, value: g1.id },
      text: { enumerable: true, value: null },
    });
    const after = l.replace([deletingChange as unknown as Replacement]).messages;
    assert.deepEqual(
      after.map((n) => n.id),
      [g2.id, g3.id, l.view().at(-1)!.id],
    );
  }

  // Repeated references to the same change object deduplicate to a single snapshot, and unknown getters are never invoked.
  const l2 = new PenroLoop({ ...session(t), preset: 'latest' });
  const [n1, n2] = l2.sync([
    { id: 'd1', role: 'user', content: 'one' },
    { id: 'd2', role: 'assistant', content: 'two' },
    { id: 'd3', role: 'user', content: 'latest' },
  ]);
  let dupReads = 0;
  const dupChange = {} as Replacement;
  Object.defineProperty(dupChange, 'start_id', {
    enumerable: true,
    get() {
      dupReads++;
      return dupReads === 1 ? n1.id : n2.id;
    },
  });
  Object.defineProperty(dupChange, 'text', { enumerable: true, value: null });
  assert.throws(() => l2.replace([dupChange, dupChange]), /Overlapping or incomplete groups/);
  assert.equal(dupReads, 1);

  let unknownGetterCalled = false;
  const badFieldChange: Record<string, unknown> = { start_id: n1.id, text: null };
  Object.defineProperty(badFieldChange, 'evil', {
    enumerable: true,
    get() {
      unknownGetterCalled = true;
      return 'boom';
    },
  });
  assert.throws(() => l2.replace([badFieldChange as unknown as Replacement]), /unknown field\(s\) "evil"/);
  assert.equal(unknownGetterCalled, false);

  let ninthQueryCalled = false;
  const bigQueries = Array.from({ length: 8 }, () => 'q');
  Object.defineProperty(bigQueries, 8, {
    enumerable: true,
    get() {
      ninthQueryCalled = true;
      return 'ninth';
    },
  });
  const parsedBig = parsePenroContextArgs({ action: 'find', queries: bigQueries });
  assert.equal(parsedBig.action, 'find');
  assert.equal(ninthQueryCalled, false);
});

test('replace explains reserved <penro_directory> tag conflicts with the offending range', (t) => {
  const loop = new PenroLoop(session(t));
  const [a, b] = loop.sync([
    { id: 'u1', role: 'user', content: 'The parser reads the <penro_directory> suffix.' },
    { id: 'a1', role: 'assistant', content: 'Explained directory suffix.' },
    { id: 'u2', role: 'user', content: 'latest request' },
  ]);
  assert.throws(
    () => loop.replace([{ start_id: a.id, text: 'Summarized <penro_directory> suffix.' }]),
    new RegExp(`Invalid summary for ${a.id}: <penro_directory> tags are reserved`),
  );
  assert.throws(
    () => loop.replace([{ start_id: a.id, end_id: b.id, text: 'Ends with </penro_directory>.' }]),
    new RegExp(`Invalid summary for ${a.id}–${b.id}: <penro_directory> tags are reserved`),
  );
  assert.throws(
    () => loop.replace([{ start_id: a.id, text: '   ' }]),
    /Supply nonempty plain summary text or null/,
  );
});
