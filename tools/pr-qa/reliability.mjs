// Thin review entry point: run the checkout's own fault tests, never a second copy of test logic.
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

const suites = {
  journal: ['journal-io', 'storage-delta'],
  host: ['dsh'],
  projection: ['catalog-interruption', 'optimization-readable', 'red-integration'],
};
const usage = 'Usage: node tools/pr-qa/reliability.mjs <checkout> [all|journal|host|projection]';
// An unpacked source snapshot may have read-only directories; cpSync preserves those modes.
// Limit permission normalization to real directories in our own disposable tree (never follow links).
function allowRemoval(dir) {
  chmodSync(dir, 0o700);
  for (const item of readdirSync(dir, {withFileTypes:true}))
    if (item.isDirectory()) allowRemoval(join(dir, item.name));
}
function run() {
  const [repo, suite = 'all', ...extra] = process.argv.slice(2);
  if (repo === '--help') { console.log(usage); return 0; }
  if (!repo || extra.length || (suite !== 'all' && !Object.hasOwn(suites, suite))) throw Error(usage);
  // The original catalog-interruption fixture matches POSIX paths; do not silently skip it.
  if (process.platform === 'win32') throw Error('Use a POSIX system (e.g. Linux in WSL); the original fixtures expect POSIX paths.');
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 18)) throw Error('Requires Node >=22.18 with native TypeScript stripping and node:sqlite.');
  const root = resolve(repo), names = suite === 'all' ? Object.values(suites).flat() : suites[suite];
  const files = names.map(s => 'tests/' + s + '.test.ts');
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  if (manifest.name !== 'penro-loop') throw Error('Expected a penro-loop source checkout, not an installed npm package.');
  const deps = ['node_modules/base64-js', 'node_modules/js-tiktoken'];
  const inputs = ['package.json', 'src', 'integrations', 'tests/session.ts', ...files, ...deps];
  for (const path of inputs) {
    if (!existsSync(join(root, path))) throw Error('Missing ' + path + (deps.includes(path)
        ? '; install the lockfile dependencies first: npm ci --ignore-scripts --no-audit --no-fund'
        : '; this entry point requires the candidate source and its tests.'));
  }
  const work = mkdtempSync(join(tmpdir(), 'penro-pr-faults-'));
  try {
    for (const path of ['tests', 'node_modules', 'home', 'scratch']) mkdirSync(join(work,path));
    // Both the test helper and a child-process fixture rely on the working directory.
    // Copy only the tested source, selected fixtures and locked production deps; never copy .git or user archives.
    for (const path of inputs) cpSync(join(root,path), join(work,path), {recursive:true, dereference:true});
    console.error('Running ' + names.length + ' source test files (' + suite + '), Node ' + process.version + '.');
    const res = spawnSync(process.execPath, ['--test', ...files], {cwd:work, stdio:'inherit', env:{
      HOME:join(work,'home'), TMPDIR:join(work,'scratch'), PATH:process.env.PATH ?? '',
    }});
    if (res.error) throw res.error;
    if (res.signal) throw Error('Test runner terminated by ' + res.signal);
    return res.status ?? 1;
  } finally { allowRemoval(work); rmSync(work, {recursive:true, force:true}); }
}
try { process.exitCode = run(); }
catch (err) { console.error('reliability: ' + err.message); process.exitCode = 1; }
