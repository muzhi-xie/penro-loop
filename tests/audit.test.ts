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
  mkdirSync(join(root, 'integrations'));
  write('integrations/omp.ts', '');
  const manifest = {
    files: ['entry.js', 'skills', 'integrations'],
    exports: { '.': './entry.js' },
    pi: { extensions: ['./entry.js'], skills: ['./skills'] },
    omp: { extensions: ['./integrations/omp.ts'] },
  };
  write('package.json', JSON.stringify(manifest));
  write('package-lock.json', JSON.stringify({ packages: { '': {} } }));
  function run(history = '', args: string[] = [], terms?: string) {
    return runPython(['-B', '-c', `
import sys
from pathlib import Path
from scripts import security_audit as audit
audit.ROOT = Path(sys.argv[1]).resolve()
audit.git = lambda *args: "" if args[0] == "ls-files" else sys.argv[2]
sys.exit(audit.main(sys.argv[3:]))
`, root, history, ...args], {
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

test('publication requires exactly the OMP extension, not another existing entry', (t) => {
  const { run, write, manifest } = fixture(t);
  for (const omp of [undefined, { extensions: ['./entry.js'] }, { extensions: ['./integrations/omp.ts', './entry.js'] }]) {
    write('package.json', JSON.stringify({ ...manifest, omp }));
    const result = run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /package\.json \[omp manifest\]/);
  }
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

test('git commit attribution emails are allowed while code emails and denylist terms still fail', (t) => {
  const { root, workspace } = fixture(t);
  const contributor = 'contributor@' + 'external-mail.invalid';
  const git = (args: string[], env: NodeJS.ProcessEnv = {}) => {
    const res = spawnSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, ...env },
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
  git(['add', '.']);
  git(['commit', '-q', '-m', 'External contributor commit\n\nCo-authored-by: Partner <' + contributor + '>'], {
    GIT_AUTHOR_NAME: 'External Contributor',
    GIT_AUTHOR_EMAIL: contributor,
    GIT_COMMITTER_NAME: 'External Contributor',
    GIT_COMMITTER_EMAIL: contributor,
  });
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

test('loopback allowlist permits IPv4 loopback only in allowlisted proxy paths and still rejects other local addresses', (t) => {
  const { root, run } = fixture(t);
  const loopback = '127' + '.0.0.1';
  const localName = 'local' + 'host';
  const ipv6Loopback = '::' + '1';
  mkdirSync(join(root, 'integrations'), { recursive: true });
  writeFileSync(join(root, 'integrations', 'anthropic-proxy.ts'), `const HOST = '${loopback}';\n`);
  const allowedHistory = [
    'diff --git a/integrations/anthropic-proxy.ts b/integrations/anthropic-proxy.ts',
    `+const HOST = '${loopback}';`,
  ].join('\n');
  assert.equal(run(allowedHistory).status, 0);

  // Non-allowlisted paths must still fail for IPv4 loopback.
  writeFileSync(join(root, 'entry.js'), `const HOST = '${loopback}';\n`);
  const nonAllowed = run(`diff --git a/entry.js b/entry.js\n+const HOST = '${loopback}';`);
  assert.equal(nonAllowed.status, 1);
  assert.match(nonAllowed.stderr, /entry\.js:1 \[network\]/);
  assert.match(nonAllowed.stderr, /history:2 \[network\]/);

  // Allowlisted paths must still reject local hostnames, IPv6 loopback, and private IPs.
  const privateIp = '192.168' + '.1.5';
  writeFileSync(join(root, 'entry.js'), '');
  writeFileSync(
    join(root, 'integrations', 'anthropic-proxy.ts'),
    `const a = '${localName}';\nconst b = '${ipv6Loopback}';\nconst c = '${privateIp}';\n`,
  );
  const badLocal = run();
  assert.equal(badLocal.status, 1);
  assert.match(badLocal.stderr, /integrations\/anthropic-proxy\.ts:1 \[network\]/);
  assert.match(badLocal.stderr, /integrations\/anthropic-proxy\.ts:2 \[network\]/);
  assert.match(badLocal.stderr, /integrations\/anthropic-proxy\.ts:3 \[network\]/);
});
