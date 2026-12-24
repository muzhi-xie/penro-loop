import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runPython } from '../scripts/python.ts';
import { session } from './session.ts';

function fixture(t: TestContext) {
  const { workspace } = session(t);
  const root = join(workspace, 'package');
  mkdirSync(root);
  const write = (name: string, text: string) => writeFileSync(join(root, name), text);
  write('entry.js', '');
  mkdirSync(join(root, 'skills'));
  const manifest = {
    files: ['entry.js', 'skills'],
    exports: { '.': './entry.js' },
    pi: { extensions: ['./entry.js'], skills: ['./skills'] },
  };
  write('package.json', JSON.stringify(manifest));
  write('package-lock.json', JSON.stringify({ packages: { '': {} } }));
  function run(history = '', args: string[] = [], terms?: string) {
    return runPython(['-B', '-c', `
import json
import sys
from pathlib import Path
from scripts import security_audit as audit
audit.ROOT = Path(sys.argv[1]).resolve()
audit.git = lambda *args: "" if args[0] == "ls-files" else json.loads(sys.argv[2])
sys.exit(audit.main(sys.argv[3:]))
`, root, JSON.stringify(history), ...args], {
      env: { ...process.env, PENRO_AUDIT_DENYLIST_FILE: terms },
    });
  }
  return { root, workspace, run, write, manifest };
}

test('generic leaks are flagged in files and history without echoing values', (t) => {
  const { run, write } = fixture(t);
  const clean = '123+person@users.noreply.github.com person@example.com';
  write('clean', clean + '\n{"tokens":4173}');
  assert.equal(run(clean).status, 0);
  const samples = [
    'sk-' + 'A'.repeat(24),
    '-----BEGIN ' + 'PRIVATE KEY-----',
    ...['127', '10', '172.16', '172.31', '192.168', '100.64', '100.127'].map(
      (prefix) => prefix + (prefix.includes('.') ? '.1.2' : '.0.1.2'),
    ),
    ...[4173, 18000, 18999, 8080, 7890, 1080, 11434].map((port) => 'host:' + port),
    ...['Users', 'home'].map((dir) => '/' + dir + '/person/test'),
    'person@' + 'private.invalid',
    'h3Tt9Lw8' + '1VqUAnZ5fG' + 'yEmzC2jXlP467bR',
  ];
  write('leaks', samples.join('\n'));
  write('.env', '');
  const result = run(samples.map((s) => '+' + s).join('\n') + '\nnew file mode 120000');
  assert.equal(result.status, 1);
  samples.forEach((sample, i) => {
    assert.ok(result.stderr.includes('leaks:' + (i + 1) + ' ['), result.stderr);
    assert.ok(result.stderr.includes('history:' + (i + 1) + ' ['), result.stderr);
    assert.ok(!result.stderr.includes(sample));
  });
  assert.match(result.stderr, /\[artifact\]/);
  assert.match(result.stderr, /history:\d+ \[symlink\]/);
});

test('working tree symlinks are flagged even when dangling', (t) => {
  const { root, run } = fixture(t);
  try {
    symlinkSync('missing', join(root, 'link'));
  } catch (error) {
    if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    return t.skip('Windows denied symlink creation');
  }
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /link \[symlink\]/);
});

test('external terms support CLI and environment, reject local files and redact matches', (t) => {
  const { root, workspace, write, run } = fixture(t);
  const path = join(workspace, 'terms');
  writeFileSync(path, 'literal:forbidden-codename-test.1\nsynthetic-[0-9]+\n');
  write('sample', 'forbidden-codename-testX1');
  assert.equal(run('', ['--extra-terms', path]).status, 0);
  write('sample', 'forbidden-codename-test.1');
  for (const result of [run('+synthetic-42', ['--extra-terms', path]), run('+synthetic-42', [], path)]) {
    assert.equal(result.status, 1);
    assert.match(result.stderr, /sample:1 \[extra term\]/);
    assert.match(result.stderr, /history:1 \[extra term\]/);
    assert.doesNotMatch(result.stderr, /forbidden|synthetic/);
  }
  assert.equal(run('', ['--extra-terms', join(root, 'sample')]).status, 2);
  writeFileSync(path, '[invalid');
  assert.equal(run('', [], path).status, 2);
});

test('publication checks validate both manifests and nested registry sources', (t) => {
  const { run, write, manifest } = fixture(t);
  const dependencies = { '@earendil-works/pi-ai': '*' };
  write('package.json', JSON.stringify({
    ...manifest, dependencies, pi: {}, files: ['missing'], exports: { '.': { import: './missing' } },
  }));
  write('package-lock.json', JSON.stringify({
    packages: { '': { dependencies }, other: { resolved: 'https://registry.npmjs.org.invalid/pkg' } },
  }));
  const result = run();
  assert.equal(result.status, 1);
  for (const name of ['package.json', 'package-lock.json'])
    assert.ok(result.stderr.includes(name + ' [host dependency]'));
  for (const category of ['pi manifest', 'files', 'exports', 'registry'])
    assert.ok(result.stderr.includes('[' + category + ']'));
});

function historyFixture(t: TestContext) {
  const { root, workspace, write } = fixture(t);
  const contributor = 'contributor@' + 'external-mail.invalid';
  const git = (args: string[]) => {
    const res = spawnSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env, GIT_AUTHOR_NAME: 'External Contributor', GIT_AUTHOR_EMAIL: contributor,
        GIT_COMMITTER_NAME: 'External Contributor', GIT_COMMITTER_EMAIL: contributor,
      },
    });
    assert.equal(res.status, 0, res.stderr);
  };
  const audit = (args: string[] = []) =>
    runPython(['-B', '-c', `
import sys
from pathlib import Path
from scripts import security_audit as audit
audit.ROOT = Path(sys.argv[1]).resolve()
sys.exit(audit.main(sys.argv[2:]))
`, root, ...args]);

  git(['init', '-q']);
  return { root, workspace, write, git, audit, contributor };
}

test('a rename into an allowed path cannot hide the original network finding in history', (t) => {
  const { root, write, git, audit } = historyFixture(t);
  write('other.ts', [127, 0, 0, 1].join('.') + '\n');
  git(['add', 'other.ts']);
  git(['commit', '-q', '-m', 'Add original file']);
  mkdirSync(join(root, 'integrations'));
  git(['mv', 'other.ts', 'integrations/anthropic-proxy.ts']);
  git(['commit', '-q', '-m', 'Move file']);
  const result = audit();
  assert.equal(result.status, 1);
  // Both the initial addition and the deletion at the old path must be scanned.
  assert.equal(result.stderr.match(/history:\d+ \[network\]/g)?.length, 2, result.stderr);
  assert.doesNotMatch(result.stderr, /anthropic-proxy\.ts:\d+ \[network\]/);
});

test('git commit attribution emails are allowed while code emails and denylist terms still fail', (t) => {
  const { root, workspace, git, audit, contributor } = historyFixture(t);
  git(['add', '.']);
  git(['commit', '-q', '-m', 'External contributor commit\n\nCo-authored-by: Partner <' + contributor + '>']);
  assert.equal(audit().status, 0);

  const terms = join(workspace, 'terms');
  writeFileSync(terms, 'literal:' + 'external-mail.invalid\n');
  const blocked = audit(['--extra-terms', terms]);
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /history:1 \[extra term\]/);
  assert.ok(!blocked.stderr.includes('external-mail'));

  writeFileSync(join(root, 'entry.js'), '// ' + contributor + '\n');
  const leaked = audit();
  assert.equal(leaked.status, 1);
  assert.match(leaked.stderr, /entry\.js:1 \[identity\]/);
});

test('loopback exception follows exact working paths and individual diff headers', (t) => {
  const { root, run, write } = fixture(t);
  mkdirSync(join(root, 'integrations'));
  mkdirSync(join(root, 'dist', 'integrations'), { recursive: true });
  mkdirSync(join(root, 'dist', 'tests'), { recursive: true });
  mkdirSync(join(root, 'tests'));
  const ip = [127, 0, 0, 1].join('.');
  const diff = (path: string, value: string) => `diff --git a/${path} b/${path}\n+${value}`;
  const proxy = 'integrations/anthropic-proxy.ts';
  const built = 'dist/integrations/anthropic-proxy.js';
  const builtTest = 'dist/tests/anthropic-proxy.test.js';
  const allowed = [proxy, 'tests/anthropic-proxy.test.ts', 'tests/claude.test.ts'];
  for (const path of [...allowed, built, builtTest, 'dist/tests/claude.test.js']) write(path, ip);
  const patches = allowed.map((path) => diff(path, ip)).join('\n');
  const headerLine = patches.split('\n').length + 1;
  const networkHit = 'history:' + (headerLine + 1) + ' [network]';
  const clean = run(patches);
  assert.equal(clean.status, 0, clean.stderr);
  const renamed = run('diff --git a/other.ts b/' + proxy + '\n+' + ip);
  assert.equal(renamed.status, 1);
  assert.match(renamed.stderr, /history:2 \[network\]/);
  const nextCommit = run(patches + '\n\x00commit abc\n' + ip);
  assert.equal(nextCommit.status, 1);
  assert.ok(nextCommit.stderr.includes(networkHit));

  const builtHistory = run(patches + '\n' + diff(built, ip));
  assert.equal(builtHistory.status, 1);
  assert.ok(builtHistory.stderr.includes('history:' + headerLine + ' [artifact]'));
  assert.ok(builtHistory.stderr.includes(networkHit));

  write('entry.js', ip);
  const rejected = run(patches + '\n' + diff('entry.js', ip));
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /entry\.js:1 \[network\]/);
  assert.ok(rejected.stderr.includes(networkHit));

  write('entry.js', '');
  const blocked = [
    [127, 0, 1, 2].join('.'), [127, 0, 0, 1, 2].join('.'), 'local' + 'host', ':' + ':1',
    [10, 0, 1, 2].join('.'), [192, 168, 1, 2].join('.'), 'host:' + (8000 + 80),
  ].map((value) => ip + ' ' + value);
  write(proxy, blocked.join('\n'));
  const result = run(diff(proxy, blocked.join('\n+')));
  assert.equal(result.status, 1);
  blocked.forEach((_, i) => {
    assert.ok(result.stderr.includes(proxy + ':' + (i + 1) + ' [network]'));
    assert.ok(result.stderr.includes('history:' + (i + 2) + ' [network]'));
  });
});
