import test from 'node:test';
import assert from 'node:assert/strict';
import { PenroLoop, lightModel, resolvePreset, type Message } from '../src/spi.ts';
import { PolicyController, SessionEstimators, type PolicyNode } from '../src/policy.ts';
import { formatHits } from '../src/lookup.ts';
import { UnifiedExpectedValueEngine } from '../src/engine.ts';
import { readTargets } from '../src/read-targets.ts';
import { estimateTextTokens } from '../src/measure.ts';
import { session } from './session.ts';

const length = (s: string) => s.length;
const work: PolicyNode[] = [
  { id: 'old', kind: 'work', complete: true, tokens: 10000 },
  { id: 'now', kind: 'user', complete: true, tokens: 100 },
];
const config = { usableWindow: 128000, rates: [1, 1, 1] as [number, number, number], preset: 'latest' as const };

test('config takes priority over environment, switches preserve usage and paper ignores tuning', (t) => {
  const prior = process.env.PENRO_PRESET;
  t.after(() => {
    if (prior === undefined) delete process.env.PENRO_PRESET;
    else process.env.PENRO_PRESET = prior;
  });
  delete process.env.PENRO_PRESET;
  assert.equal(resolvePreset(), 'latest');
  process.env.PENRO_PRESET = 'vnext';
  assert.equal(resolvePreset(), 'latest');
  process.env.PENRO_PRESET = 'experimental';
  assert.equal(resolvePreset(), 'experimental');
  process.env.PENRO_PRESET = 'paper-v1';
  const options = session(t);
  assert.equal(new PenroLoop(options).preset, 'paper-v1');
  const loop = new PenroLoop({ ...options, ...lightModel });
  assert.equal(loop.status().lambda, 2);
  assert.equal(loop.fidelityContract?.split('\n').length, 5);
  loop.recordUsage({ input: 250, output: 1 });
  loop.setPreset('paper-v1');
  assert.equal(loop.fidelityContract, undefined);
  loop.setPreset('experimental');
  assert.equal(loop.status().policy_core, 'experimental');
  assert.equal(String(loop.fidelityContract).split('\n').length, 5);
  loop.setPreset('vnext');
  assert.equal(loop.status().policy_core, 'latest');
  assert.equal(loop.status().requests, 1);
  process.env.PENRO_PRESET = 'invalid';
  assert.throws(() => new PenroLoop(options), /Unknown preset/);
});

test('experimental counts archive misses once per turn and decays old misses while latest keeps mainline dynamics', (t) => {
  const loop = new PenroLoop({ ...session(t), preset: 'experimental', tokenEstimator: length });
  const raw = ['grep', 'read'].map((tool, i) => ({
    id: String(i), role: 'assistant', content: '',
    callContents: { a: tool + ' ' + JSON.stringify({ path: loop.archive + '/history.txt' }) },
  }));
  loop.sync(raw.slice(0, 1));
  loop.buildTransientNotice(true);
  loop.sync(raw);
  loop.buildTransientNotice();
  assert.equal(loop.status().archive_miss_count, 1);
  assert.equal(loop.status().policy_tau, 10.88);
  loop.buildTransientNotice(true);
  loop.recover(loop.view()[0].id);
  assert.equal(loop.status().archive_miss_count, 2);

  const exp = new SessionEstimators('experimental');
  const latest = new SessionEstimators('latest');
  for (let i = 0; i < 10000; i++) {
    exp.onUserTurn();
    latest.onUserTurn();
    exp.observeCompaction({ kind: 'append', removedTokens: 1000, summaryTokens: 50 });
    latest.observeCompaction({ kind: 'append', removedTokens: 1000, summaryTokens: 50 });
    if (i % 10 === 0) {
      exp.observeReuse(2, true);
      latest.observeReuse(2, true);
    }
  }
  assert.ok(exp.getDoneMissRate() > 0 && exp.getDoneMissRate() < 0.2);
  assert.equal(latest.getDoneMissRate(), 3);
  for (let i = 0; i < 100; i++) {
    exp.onUserTurn();
    latest.onUserTurn();
  }
  assert.ok(exp.getDoneMissRate() < 0.001);
  assert.equal(latest.getDoneMissRate(), 3);
});

test('pure and mixed folds learn independently, including expansion and incremental output', () => {
  const est = new SessionEstimators('latest');
  for (let i = 0; i < 8; i++)
    est.observeCompaction({ kind: 'fold', removedTokens: 1000, summaryTokens: 1500 });
  assert.ok(est.expectedFoldOut(1000) > 1000);
  assert.equal(est.expectedFoldOut(1000, true), 400);
  const pure = est.getFoldRatio();
  for (let i = 0; i < 30; i++)
    est.observeCompaction({ kind: 'fold', removedTokens: 11000, removedSummaryTokens: 1000, summaryTokens: 1000 });
  assert.equal(est.expectedFoldOut(1000, true), 200);
  assert.equal(est.getFoldRatio(), pure);
  assert.equal(est.getCompactOut(), 1000);
});

test('a mixed expansion suppresses piggyback even when a pure fold would save tokens', () => {
  const input: PolicyNode[] = [
    ...['a','b'].map(id => ({ id, kind: 'summary' as const, complete: true, tokens: 500 })),
    ...work,
  ];
  for (const expansion of [true, false]) {
    const policy = new PolicyController(config);
    for (let i = 0; i < 10; i++) policy.onCompacted({
      kind: 'fold', pool: 'done', removedTokens: 11000, removedSummaryCount: 2,
      removedSummaryTokens: 1000, summaryTokens: expansion ? 2300 : 1000,
    });
    policy.decide(input, 12000);
    const result = policy.decide(input, 12000);
    assert.equal(result.mode, 'done');
    assert.equal(result.piggybackFold, !expansion);
  }
});

test('experimental carry follows compaction intervals and late tool rereads revise one trial only', (t) => {
  const policy = new PolicyController({ ...config, preset: 'experimental' });
  for (let i = 0; i < 20; i++) policy.onReuseObserved(40);
  assert.equal(policy.getCarrySteps(), 10);
  for (let i = 0; i < 30; i++) policy.decide([], 200);
  policy.onCompacted({ kind: 'native', removedTokens: 0, summaryTokens: 0, removedSummaryCount: 0 });
  assert.equal(policy.getCarrySteps(), 16);
  const loop = new PenroLoop({ ...session(t), preset: 'experimental', tokenEstimator: length });
  const saved = loop.maybeOffloadToolOutput({ toolName: 'bash', text: 'x'.repeat(50000) })!;
  for (let i = 0; i < 200; i++) loop.buildTransientNotice(true);
  const raw: Message[] = [];
  for (const id of ['first', 'again']) {
    raw.push({ id, role: 'assistant', content: '', callContents: { a: 'read ' + JSON.stringify({ path: saved.file }) } });
    loop.sync(raw);
    loop.buildTransientNotice(true);
  }
  assert.equal(loop.status().offload_reread_count, 1);
  assert.equal(loop.status().offload_q, 0.1818);
});

test('experimental guards summary rewrites and supports tail corrections while latest keeps mainline rewrites', (t) => {
  const latestLoop = new PenroLoop({ ...session(t), preset: 'latest', tokenEstimator: length });
  const raw = [
    { id: 'prior', role: 'assistant', content: 'count is 42' },
    { id: 'tail', role: 'user', content: 'a'.repeat(110000) },
  ];
  const [oldLatest] = latestLoop.sync(raw);
  const beforeLatest = latestLoop.replace([{ start_id: oldLatest.id, text: 'count 41' }]).messages;
  assert.throws(
    () => latestLoop.replace([{ start_id: beforeLatest[0].id, text: 'count 42', correction: true }]),
    /requires the experimental preset/,
  );
  const afterLatest = latestLoop.replace([{ start_id: beforeLatest[0].id, text: 'count 42' }]).messages;
  assert.equal(afterLatest.length, beforeLatest.length);
  assert.match(afterLatest[0].text!, /^count 42/);

  const options = { ...session(t), preset: 'experimental' as const, tokenEstimator: length };
  const loop = new PenroLoop(options);
  const [old] = loop.sync(raw);
  const before = loop.replace([{ start_id: old.id, text: 'count 41' }]).messages;
  const edit = { start_id: before[0].id, text: 'count 42' };
  assert.throws(() => loop.replace([edit]), /No summary reduction/);
  assert.throws(() => loop.replace([{ ...edit, start_id: before[1].id, override: true }]), /protected/);
  loop.replace([{ ...edit, correction: true }]);
  const reopened = new PenroLoop(options);
  const after = reopened.sync(raw);
  assert.deepEqual(after.slice(0, 2).map(n => n.id), before.map(n => n.id));
  assert.equal(after[0].text, before[0].text);
  assert.match(after[2].text!, /Correction.*count 42/);
  assert.equal(reopened.status().compaction_count, 0);
  const rewritten = reopened.replace([{ ...edit, override: true }]).messages[0];
  assert.match(rewritten.text!, /^count 42/);
  assert.equal(reopened.sources(rewritten.id)[0].id, 'prior');
});

test('find returns a narrowing hint only on overflow, paper still rejects overflow', (t) => {
  const loop = new PenroLoop({ ...session(t), preset: 'latest', tokenEstimator: length });
  const raw = Array.from({ length: 21 }, (_, i) => ({ id: String(i), role: 'assistant', content: 'item ' + i }));
  loop.sync(raw.slice(0, 20));
  assert.equal(loop.find(['item']).hint, undefined);
  loop.sync(raw);
  const hits = loop.find(['item']);
  assert.equal(hits.length, 20);
  assert.match(formatHits(hits), /20 of 21.*Narrow/);
  loop.setPreset('paper-v1');
  assert.throws(() => loop.find(['item']), /refine/);
});

test('light-model conservatism delays economic notices, local rent changes decisions but cannot block braking', () => {
  const first = (options: Partial<ConstructorParameters<typeof PolicyController>[0]>) => {
    const controller = new PolicyController({ ...config, ...options });
    for (let i = 1; i <= 10; i++) if (controller.decide(work, 12000).shouldNotify) return i;
    return Infinity;
  };
  assert.equal(first({}), 2);
  assert.equal(first(lightModel), 3);
  assert.equal(first({ conservatism: 2 }), 3);
  assert.equal(first({ rentCost: ({ savedTokens }) => savedTokens * 5 }), 1);
  assert.equal(first({ rentCost: () => 0 }), Infinity);
  assert.equal(first({ preset: 'paper-v1', lambda: 2, rentCost: () => 0 }), 2);
  const controller = new PolicyController({ ...config, rentCost: () => 0, lambda: 100 });
  assert.equal(controller.decide(work, 127000).urgent, true);
  assert.throws(() => first({ rentCost: () => NaN }), /rentCost/);
  assert.throws(() => first({ lambda: -1 }), /conservatism/);
});

test('latest and experimental tune the first active-work notice and validate the multiplier', (t) => {
  const active: PolicyNode[] = Array.from({ length: 10 }, (_, i) => ({
    id: String(i), kind: i ? 'work' : 'user', complete: true, tokens: i === 1 ? 10000 : 100,
  }));
  function first(preset: 'latest' | 'paper-v1', activeWorkHysteresis?: number) {
    const policy = new PolicyController({ ...config, preset, activeWorkHysteresis });
    for (let step = 1; step <= 50; step++) {
      const decision = policy.decide(active, 12000);
      if (decision.shouldNotify) {
        assert.equal(decision.mode, 'active');
        return step;
      }
    }
    assert.fail('No active-work notice');
  }
  const standard = first('latest', 2);
  assert.equal(first('latest'), standard);
  assert.ok(first('latest', 1.5) < standard);
  assert.ok(first('latest', 3) > standard);
  for (const value of [undefined, 1.5, 3, 0, NaN]) assert.equal(first('paper-v1', value), standard);
  const options = session(t);
  for (const activeWorkHysteresis of [0, -1, Infinity, -Infinity, NaN]) {
    assert.throws(() => new PenroLoop({ ...options, preset: 'latest', activeWorkHysteresis }), /activeWorkHysteresis/);
  }
  const loop = new PenroLoop({ ...options, preset: 'paper-v1', activeWorkHysteresis: 0 });
  assert.throws(() => loop.setPreset('latest'), /activeWorkHysteresis/);
  assert.equal(loop.preset, 'paper-v1');
});

const shellTargets = (command: string) => readTargets('bash', JSON.stringify({ command }));

test('shell reads preserve Windows drive, relative, and UNC paths while respecting POSIX escapes and session scope', () => {
  const root = String.raw`C:\repo\.penro\own`;
  const file = root + String.raw`\tool-out\t01.txt`;
  const targets = (command: string) => readTargets('bash', JSON.stringify({ command }), root);
  for (const command of [
    `cat ${file}`, `head -n 20 "${file}"`, `cat '${file}'`,
    `python -c "open('${file}').read()"`,
    String.raw`cat .penro\own\tool-out\t01.txt`,
    String.raw`head -n 20 tool-out\t01.txt`,
    String.raw`cat .\tool-out\t01.txt`,
    String.raw`\cat tool-out/t01.txt`,
  ]) assert.deepEqual(targets(command), ['tool-out/t01.txt'], command);
  const uncRoot = String.raw`\\server\share\.penro\own`;
  assert.deepEqual(
    readTargets('bash', JSON.stringify({ command: `cat ${uncRoot}\\tool-out\\t01.txt` }), uncRoot),
    ['tool-out/t01.txt'],
  );
  assert.deepEqual(targets(`cat "${file.replace('own', 'other')}"`), []);
  assert.deepEqual(targets(`echo ${file} && cat other >${file}`), []);
  assert.deepEqual(targets(`echo ok \\&\\& cat ${file}`), []);
});

test('shell reads resolve commands after leading environment assignments', () => {
  assert.deepEqual(shellTargets('LC_ALL=C grep pat .penro/history.txt'), ['history.txt']);
  assert.deepEqual(shellTargets('FOO=1 cat tool-out/t01.txt'), ['tool-out/t01.txt']);
  assert.deepEqual(shellTargets('A= env _B2="x y" /bin/cat .penro/history.txt'), ['history.txt']);
  assert.deepEqual(shellTargets('A=1 false && cat .penro/history.txt'), []);
  assert.deepEqual(shellTargets('1A=x cat .penro/history.txt'), []);
});

test('shell reads skip every explicit pattern or program operand', () => {
  assert.deepEqual(shellTargets('grep -e foo -e .penro/history.txt other.txt'), []);
  assert.deepEqual(shellTargets('rg -f patterns -f .penro/history.txt tool-out/t01.txt'), ['tool-out/t01.txt']);
  assert.deepEqual(shellTargets('sed -e p -f .penro/history.txt other.txt'), []);
  assert.deepEqual(shellTargets('cut -f 1 .penro/history.txt'), ['history.txt']);
});

test('shell reads distinguish redirection ampersands from command separators', () => {
  assert.deepEqual(shellTargets('cat 2>&1 tool-out/t01.txt'), ['tool-out/t01.txt']);
  assert.deepEqual(shellTargets('cat &>/dev/null tool-out/t01.txt'), ['tool-out/t01.txt']);
  assert.deepEqual(shellTargets('grep 2>&1 .penro/history.txt other.txt'), []);
  assert.deepEqual(shellTargets('grep "2">&1 .penro/history.txt'), ['history.txt']);
  assert.deepEqual(shellTargets('cat 0<&3 tool-out/t01.txt'), ['tool-out/t01.txt']);
  assert.deepEqual(shellTargets('cat &>>.penro/history.txt other.txt & cat tool-out/t01.txt'), ['tool-out/t01.txt']);
});

test('latest learns only from input paths, leaving mentioned offloads pending within the turn', (t) => {
  const loop = new PenroLoop({ ...session(t), preset: 'latest', tokenEstimator: length });
  const saved = loop.maybeOffloadToolOutput({ toolName: 'bash', text: 'x'.repeat(50000) })!;
  const history = '.penro/history.txt';
  const catalog = '.penro/catalog/group.md';
  const raw: Message[] = [];
  const check = (tool: string, args: object, misses = 0, rereads = 0) => {
    const call = tool + ' ' + JSON.stringify(args);
    raw.push({ id: String(raw.length), role: 'assistant', content: '', callContents: { a: call } });
    loop.sync(raw);
    loop.buildTransientNotice(false);
    const status = loop.status();
    assert.deepEqual([status.archive_miss_count, status.offload_reread_count], [misses, rereads], call);
  };
  for (const command of [
    ...['echo', 'printf', 'ls', 'rm', 'stat', 'touch', 'mv', 'cp', 'sed -i s/a/b/', 'sed -ni.bak p', 'sed --in-place p']
      .map(cmd => cmd + ' ' + history + ' ' + saved.file),
    'false && cat ' + history, 'true || cat ' + saved.file,
    'ls .penro/catalog/', 'echo "ok && cat ' + history + '"',
    'cat other | echo ' + history + ' && rm ' + saved.file,
    'grep ' + history + ' other', 'rg -e ' + saved.file + ' other',
    'cat other >' + history, 'head other # cat ' + saved.file,
  ]) check('bash', { command });
  for (const tool of ['write', 'write_file', 'edit', 'edit_file', 'replace_file', 'delete', 'delete_file',
    'remove', 'rm', 'mv', 'move', 'mkdir']) check(tool, { path: history, text: saved.file });
  check('read', { path: history + '.bak' });
  check('search', { query: history, path: 'other' });
  check('penro_context', { action: 'find', queries: [history] });
  const fresh = loop.maybeOffloadToolOutput({ toolName: 'bash', text: 'y'.repeat(50000) })!;
  check('bash', { command: 'echo ok && head -n 20 "' + fresh.file + '"' }, 0, 1);
  let misses = 0;
  for (const command of [
    'echo ok && cat ' + history, 'false || grep -n needle ' + catalog,
    'echo ok; sed -n "1,2p" ' + history, 'echo ok | wc -l ' + history,
    'awk \'{print $1}\' ' + history, 'cat <' + history, 'rg needle .penro/catalog/',
  ]) check('bash', { command }, ++misses, 1);
  for (const tool of ['read', 'read_file', 'view', 'view_file', 'grep', 'rg', 'search', 'unknown', 'read_lines', 'inspect_file', 'fetch_text'])
    check(tool, { path: catalog }, ++misses, 1);
  check('penro_context', { action: 'read' }, ++misses, 1);
});

for (const preset of ['latest', 'paper-v1'] as const)
  test(preset + ' handles batched failures separately from successful sibling calls', (t) => {
    const loop = new PenroLoop({ ...session(t), preset, tokenEstimator: length });
    const saved = loop.maybeOffloadToolOutput({ toolName: 'bash', text: 'x'.repeat(50000) })!;
    const calls = { bad: 'read ' + JSON.stringify({ path: saved.file }), good: 'read {"path":".penro/history.txt"}' };
    loop.sync([
      { id: 'a', role: 'assistant', content: '', calls: Object.keys(calls), callContents: calls },
      { id: 'b', role: 'tool', content: '', resultContents: { good: 'ok', bad: 'error' }, resultErrors: { bad: true } },
    ]);
    loop.buildTransientNotice();
    assert.equal(loop.status().archive_miss_count, 1);
    assert.equal(loop.status().offload_reread_count, preset === 'latest' ? 0 : 1);
  });

test('script operands, heredocs and custom tools expose literal archive references', () => {
  assert.deepEqual(shellTargets(`python3 -c "open('.penro/tool-out/t01.json').read()"`), ['tool-out/t01.json']);
  assert.deepEqual(shellTargets(`python3 - <<'EOF'
print(open('tool-out/t01.txt').read())
EOF`), ['tool-out/t01.txt']);
  assert.deepEqual(shellTargets(`node -e "fs.readFileSync('.penro/history.txt')"`), ['history.txt']);
  assert.deepEqual(shellTargets(`env X=y python - <<END > tool-out/t02.txt
open('.penro/catalog/page.md').read()
END
cat .penro/history.txt`), ['catalog/page.md', 'history.txt']);
  assert.deepEqual(readTargets('mcp__files__fetch_text', JSON.stringify({
    input: [{ uri: 'file:///repo/.penro/history.txt' }],
  })), ['history.txt']);
  for (const op of ['>', '>>', '&>', '&>>'])
    assert.deepEqual(shellTargets('cat foo ' + op + ' tool-out/t01.txt'), []);
  for (const cmd of ['ll', 'la', 'dir', 'rmdir', 'mkdir', 'chmod', 'chown', 'ln', 'test', '[', '[[',
    'true', 'false', 'cd', 'pwd', 'export', 'unset', 'basename', 'dirname', 'realpath', 'readlink', 'find',
    'git', 'rg --files', 'awk -f', 'jq -f', 'sed --in-place p'])
    assert.deepEqual(shellTargets('env X=y ' + cmd + ' .penro/history.txt'), [], cmd);
});

test('experimental failed scripts leave trials pending and noisy reads count once per file and turn', (t) => {
  const loop = new PenroLoop({ ...session(t), preset: 'experimental', tokenEstimator: length });
  const raw: Message[] = [];
  for (let turn = 0; turn < 60; turn++) {
    const saved = loop.maybeOffloadToolOutput({ toolName: 'read', text: 'x'.repeat(50000) })!;
    const command = `python3 -c "open('${saved.file}').read(); open('.penro/history.txt').read()"`;
    for (let attempt = 0; attempt < 3; attempt++) {
      const id = 'call' + raw.length;
      raw.push(
        { id, role: 'assistant', content: '', calls: [id], callContents: { [id]: 'exec_command ' + JSON.stringify({ cmd: command }) } },
        { id: id + 'result', role: 'tool', content: '', resultFor: id, isError: attempt === 0 },
      );
      loop.sync(raw);
      loop.buildTransientNotice(attempt === 0);
      const status = loop.status();
      const count = turn + Number(attempt > 0);
      assert.equal(status.archive_miss_count, count);
      assert.equal(status.offload_reread_count, count);
      assert.ok(status.policy_tau >= 4 && status.policy_tau <= 40);
      assert.ok(status.offload_q <= 0.85);
    }
  }
  assert.equal(loop.status().policy_tau, 40);
  assert.equal(loop.status().offload_q, 0.85);
});

test('experimental damps reuse and discounts late rereads at the 20-sample cap', () => {
  const est = new SessionEstimators('experimental');
  est.observeReuse(8);
  assert.equal(est.getTau(), 0.75 * 10 + 0.25 * 8 / Math.LN2);
  for (const distance of [1000, 1]) {
    for (let i = 0; i < 100; i++) {
      const before = est.getTau();
      est.observeReuse(distance);
      assert.ok(Math.abs(est.getTau() - before) <= 8);
    }
    assert.equal(est.getTau(), distance === 1 ? 4 : 40);
  }
  for (let i = 0; i < 100; i++) {
    est.onUserTurn();
    est.observeReuse(10, true);
    assert.equal(est.observeReuse(10, true), false);
    assert.ok(est.getDoneMissRate() <= 3);
  }
  const oldest = est.registerOffload();
  for (let i = 1; i < 11; i++) est.registerOffload();
  est.registerReread(oldest);
  assert.ok(Math.abs(est.getOffloadPrior() - 1.9 / 20) < 1e-12);
  for (let i = 0; i < 200; i++) est.registerOffload();
  assert.ok(est.getOffloadPrior() >= 1 / 22 && est.getOffloadPrior() < 1 / 22 + 1e-12);
  est.registerReread(est.registerOffload());
  assert.ok(est.getOffloadPrior() >= 1 / 20);
});

test('here-strings, tee outputs, other-session offloads, inherited correction props and non-experimental registerOffload stay isolated', (t) => {
  assert.deepEqual(shellTargets('cat <<<tool-out/a.txt; cat 0<<< ".penro/history.txt"'), []);
  assert.deepEqual(shellTargets('cat <<<"tool-out/a.txt" && cat <tool-out/b.txt'), ['tool-out/b.txt']);
  assert.deepEqual(shellTargets('echo ok | tee tool-out/t01.txt'), []);
  assert.deepEqual(shellTargets('echo ok | command tee tool-out/t01.txt'), []);
  assert.deepEqual(readTargets('read', JSON.stringify({ path: '/other-session/tool-out/t01.txt' }), '/repo/.penro/own'), []);
  assert.deepEqual(readTargets('read', JSON.stringify({ path: '/repo/.penro/own/../tool-out/t01.txt' }), '/repo/.penro/own'), []);
  assert.deepEqual(readTargets('read', JSON.stringify({ path: '/repo/.penro/own/tool-out/t01.txt' }), '/repo/.penro/own'), ['tool-out/t01.txt']);
  assert.deepEqual(readTargets('read', JSON.stringify({ path: 'C:\\repo\\.penro\\own\\tool-out\\t01.txt' }), 'C:\\repo\\.penro\\own'), ['tool-out/t01.txt']);
  assert.deepEqual(readTargets('read', JSON.stringify({ path: 'C:\\other\\tool-out\\t01.txt' }), 'C:\\repo\\.penro\\own'), []);
  assert.deepEqual(readTargets('read', JSON.stringify({ path: 'C:\\repo\\.penro\\own\\..\\tool-out\\t01.txt' }), 'C:\\repo\\.penro\\own'), []);
  assert.deepEqual(readTargets('read', JSON.stringify({ path: '.penro\\history.txt' }), 'C:\\repo\\.penro\\own'), ['history.txt']);
  // Paths with spaces, case-insensitive Windows drives, workspace aliases, and foreign-session isolation.
  assert.deepEqual(
    readTargets('read', JSON.stringify({ path: 'C:\\Work Files\\.penro\\own\\tool-out\\t01.txt' }), 'C:\\Work Files\\.penro\\own'),
    ['tool-out/t01.txt'],
  );
  assert.deepEqual(
    readTargets('bash', JSON.stringify({ command: 'cat "c:/work files/.penro/own/history.txt"' }), 'C:\\Work Files\\.penro\\own'),
    ['history.txt'],
  );
  assert.deepEqual(
    readTargets('read', JSON.stringify({ path: 'C:\\other\\.penro\\two\\history.txt' }), 'C:\\work\\.penro\\one'),
    [],
  );
  assert.deepEqual(
    readTargets('read', JSON.stringify({ path: 'C:\\other\\.penro\\two\\catalog\\a.md' }), 'C:\\work\\.penro\\one'),
    [],
  );
  assert.deepEqual(
    readTargets('read', JSON.stringify({ path: '/repo/.penro/history.txt' }), '/opt/agent/penro-loop/sess-1'),
    ['history.txt'],
  );
  assert.deepEqual(
    readTargets('bash', JSON.stringify({ command: 'cat /repo/.penro/tool-out/t01.txt' }), '/opt/agent/penro-loop/sess-1'),
    ['tool-out/t01.txt'],
  );
  assert.deepEqual(
    readTargets('bash', JSON.stringify({ command: 'rg --context 2 -F ".penro/history.txt" src' }), '/opt/agent/penro-loop/sess-1'),
    [],
  );
  // Case-insensitive host tool names (e.g. Read/Bash/Write/Grep) and split Penro tools stay consistent.
  assert.deepEqual(readTargets('Read', JSON.stringify({ file_path: '.penro/history.txt' })), ['history.txt']);
  assert.deepEqual(readTargets('Bash', JSON.stringify({ cmd: 'head -n 20 .penro/tool-out/t01.txt' })), ['tool-out/t01.txt']);
  assert.deepEqual(readTargets('Write', JSON.stringify({ file_path: '.penro/history.txt' })), []);
  assert.deepEqual(readTargets('Grep', JSON.stringify({ pattern: '.penro/history.txt', path: 'src' })), []);
  assert.deepEqual(readTargets('penro_find', JSON.stringify({ queries: ['.penro/history.txt'] })), []);
  assert.deepEqual(readTargets('penro_replace', JSON.stringify({ changes: [{ start_id: 'r000001', text: '.penro/history.txt' }] })), []);
  // Windows backslash archive reads bypass bash ingress offload on latest while paper-v1 stays unchanged,
  // and non-string custom tool commands never throw.
  const winOffloadLoop = new PenroLoop({ ...session(t), preset: 'latest', tokenEstimator: length });
  assert.ok(winOffloadLoop.maybeOffloadToolOutput({ toolName: 'bash', command: 'echo ok', text: 'x'.repeat(8000) }));
  assert.equal(
    winOffloadLoop.maybeOffloadToolOutput({ toolName: 'bash', command: String.raw`type .penro\history.txt`, text: 'x'.repeat(8000) }),
    undefined,
  );
  assert.doesNotThrow(() =>
    winOffloadLoop.maybeOffloadToolOutput({ toolName: 'custom', command: ['arg'] as unknown as string, text: 'short' }),
  );
  const paperOffloadLoop = new PenroLoop({ ...session(t), preset: 'paper-v1', tokenEstimator: length });
  assert.ok(
    paperOffloadLoop.maybeOffloadToolOutput({ toolName: 'bash', command: String.raw`type .penro\history.txt`, text: 'x'.repeat(8000) }),
  );

  for (const preset of ['paper-v1', 'latest'] as const) {
    const est = new SessionEstimators(preset);
    const before = est.getOffloadPrior();
    est.registerOffload();
    est.registerReread();
    assert.equal(est.getOffloadPrior(), before);

    const loop = new PenroLoop({ ...session(t), preset, tokenEstimator: length });
    const [old] = loop.sync([{ id: 'p', role: 'assistant', content: 'old' }, { id: 'q', role: 'user', content: 'now' }]);
    const [sum] = loop.replace([{ start_id: old.id, text: 'sum' }]).messages;
    const inherited = Object.assign(Object.create({ correction: true }), { start_id: sum.id, text: 'updated' });
    const replaced = loop.replace([inherited]);
    assert.equal(replaced.messages.length, 2);
    assert.match(replaced.messages[0].text!, /^updated/);
    assert.doesNotMatch(replaced.receipt, /^Appended correction/);
    assert.equal(loop.status().compaction_count, 2);
  }
});

test('experimental multi-file script reads resolve each pending file once within the 256-entry window and 0.85 cap', () => {
  const engine = new UnifiedExpectedValueEngine({ preset: 'experimental', window: 128000, unified: {} });
  const paths = Array.from({ length: 300 }, (_, i) => 'tool-out/t' + i + '.txt');
  for (const path of paths) engine.recordBashIngressOffload(100, path);
  const calls: string[] = [];
  engine.setActiveNodesProvider(() => calls.map((call, i) => ({
    id: 'r' + i, complete: true, sources: [],
    messages: [{ id: String(i), role: 'assistant', content: '', callContents: { call } }],
  })));
  const read = (path: string) => 'read ' + JSON.stringify({ path });
  // Entry 43 was evicted by the 256-entry rolling window; entry 44 is retained.
  calls.push(read(paths[43]));
  engine.buildTransientNotice();
  assert.equal(engine.onlineStats().offload_reread_count, 0);
  // A script reading two pending files counts both once (no arbitrary 1-file drop).
  calls.push('bash ' + JSON.stringify({ command: `python3 -c "open('${paths[44]}').read(); open('${paths[45]}').read()"` }));
  engine.buildTransientNotice();
  assert.equal(engine.onlineStats().offload_reread_count, 2);
  // Re-reading the same two files does not double-count them.
  calls.push(read(paths[44]), read(paths[45]));
  engine.buildTransientNotice();
  assert.equal(engine.onlineStats().offload_reread_count, 2);
  // Even a noisy script mentioning 80 pending files remains bounded by mainline OFFLOAD_Q_MAX (0.85).
  calls.push('bash ' + JSON.stringify({ command: `python3 -c "print('${paths.slice(-80).join(' ')}')"` }));
  engine.buildTransientNotice();
  assert.equal(engine.onlineStats().offload_reread_count, 82);
  assert.ok(engine.onlineStats().offload_q <= 0.85);
});

test('only experimental decays archive tau boost on quiet turns while latest and paper-v1 keep mainline tau', () => {
  for (const preset of ['experimental', 'latest', 'paper-v1'] as const) {
    const est = new SessionEstimators(preset);
    est.observeReuse(12);
    const base = est.getDonePaybackTau();
    for (let turn = 0; turn < 50; turn++) {
      est.onUserTurn();
      est.observeReuse(10, true);
    }
    est.onUserTurn();
    assert.equal(est.getTau(), 40);
    for (let turn = 0; turn < 100; turn++) {
      const before = est.getTau();
      est.onUserTurn();
      if (preset === 'experimental') assert.ok(Math.abs(est.getTau() - base - (before - base) * 0.9) < 1e-12);
      else assert.equal(est.getTau(), 40);
    }
    if (preset === 'experimental') assert.ok(Math.abs(est.getTau() - base) < 0.001);
  }
});

test('preset switches isolate old calls and offloads while preserving history and usage', (t) => {
  const loop = new PenroLoop({ ...session(t), preset: 'latest', tokenEstimator: length });
  loop.recordUsage({ input: 200, output: 50 });
  const saved = loop.maybeOffloadToolOutput({ toolName: 'read', text: 'x'.repeat(50000) })!;
  const raw = [{ id: 'a', role: 'assistant', content: '', callContents: { a: 'read {"path":".penro/history.txt"}' } }];
  loop.sync(raw);
  loop.buildTransientNotice();
  assert.ok(loop.status().policy_tau > 10);
  loop.setPreset('paper-v1');
  raw.push({ id: 'b', role: 'assistant', content: '', callContents: { a: 'read ' + JSON.stringify({ path: saved.file }) } });
  loop.sync(raw);
  loop.buildTransientNotice();
  assert.equal(loop.status().offload_reread_count, 0);
  assert.equal(loop.status().policy_tau, 10);
  loop.setPreset('experimental');
  loop.buildTransientNotice();
  assert.equal(loop.status().policy_core, 'experimental');
  assert.equal(loop.status().offload_q, 0.1);
  loop.setPreset('latest');
  loop.buildTransientNotice();
  assert.equal(loop.status().offload_q, 0.1);
  assert.equal(loop.status().requests, 1);
  assert.deepEqual(loop.view().flatMap(n => n.messages), raw);
});

test('experimental excess reread reports cannot borrow weight from future offloads', () => {
  const est = new SessionEstimators('experimental');
  const trial = est.registerOffload();
  for (let i = 0; i < 100; i++) est.registerReread(trial);
  est.registerReread(NaN);
  for (let i = 0; i < 9; i++) est.registerOffload();
  assert.equal(est.getOffloadPrior(), 11 / 20);
});

test('buildTransientNotice skips context map work when shouldNotify is false and estimateTextTokens avoids repeated-char stalls', (t) => {
  let estimatorCalls = 0;
  const countingEstimator = (s: string) => {
    estimatorCalls++;
    return s.length;
  };
  const loop = new PenroLoop({ ...session(t), usableWindow: 128000, tokenEstimator: countingEstimator });
  const msgs = Array.from({ length: 120 }, (_, i) => ({
    id: `m${i}`,
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `turn message number ${i} with ordinary text`,
  }));
  loop.sync(msgs);
  loop.recordUsage({ input: 5000, output: 100 });
  estimatorCalls = 0;
  const notice = loop.buildTransientNotice();
  assert.equal(notice, undefined);
  // Only toPolicyNodes should run (120 nodes); map building and iterative trimming must not execute.
  assert.ok(estimatorCalls <= 125, `expected <= 125 estimator calls when !shouldNotify, got ${estimatorCalls}`);

  // Time repeated-run encoding, not lazy construction of the o200k vocabulary.
  // Use different text so the measured input still misses the estimate cache.
  estimateTextTokens('warm up');
  const t0 = performance.now();
  const repTokens = estimateTextTokens('A'.repeat(8192));
  const elapsedMs = performance.now() - t0;
  assert.equal(repTokens, 1024);
  assert.ok(elapsedMs < 500, `expected bounded encoding time for 8192 repeated chars, took ${elapsedMs.toFixed(1)}ms`);
});
