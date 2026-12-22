// Summarize this PR's bench-storage JSONL without pooling percentile samples.
// Usage: node summarize-storage.mjs DIRECTORY
// Inputs: {baseline,candidate}-SHORTSHA-MEDIUM-{1,2,3}.jsonl. No npm dependencies or writes.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2];
if (!dir || process.argv.length !== 3) throw Error('Usage: node summarize-storage.mjs DIRECTORY');
const measures = ['appendTotalMs', 'appendP50Ms', 'appendP95Ms', 'openPlusLoadMs',
  'latePrefixP50Ms', 'latePrefixP95Ms', 'journalBytes'];
const versions = new Map(), groups = new Map();
let expectedEnv;
for (const name of readdirSync(dir).filter(n => n.endsWith('.jsonl')).sort()) {
  const m = /^(baseline|candidate)-([a-f0-9]{7,40})-([A-Za-z0-9_][A-Za-z0-9_-]*)-([123])\.jsonl$/.exec(name);
  assert.ok(m, 'Unexpected JSONL filename: ' + name);
  const [, role, sha, medium, run] = m;
  if (versions.has(role)) assert.equal(versions.get(role), sha, 'Mixed version labels for ' + role);
  versions.set(role, sha);
  const group = groups.get(medium) ?? { baseline: new Map(), candidate: new Map() };
  groups.set(medium, group);
  assert.ok(!group[role].has(run), 'Duplicate repetition: ' + name);
  const rows = new Map();
  group[role].set(run, rows);
  for (const [idx, line] of readFileSync(join(dir, name), 'utf8').trimEnd().split(/\r?\n/).entries()) {
    const r = JSON.parse(line), where = name + ':' + (idx + 1);
    const env = [r.node, r.platform, r.arch];
    assert.ok(env.every(v => typeof v === 'string' && v.length), 'Missing platform ' + where);
    if (!expectedEnv) expectedEnv = env;
    assert.deepEqual(env, expectedEnv, 'Mixed runtime or platform ' + where);
    assert.ok(Number.isSafeInteger(r.n) && r.n > 0 && !rows.has(r.n), 'Invalid or duplicate size ' + where);
    for (const k of measures) assert.ok(Number.isFinite(r[k]) && r[k] >= 0, 'Invalid ' + k + ' ' + where);
    assert.ok(Number.isSafeInteger(r.journalBytes) && r.journalBytes > 0, 'Invalid byte count ' + where);
    assert.ok(r.appendP95Ms >= r.appendP50Ms && r.latePrefixP95Ms >= r.latePrefixP50Ms, 'Reversed percentiles ' + where);
    const checksum = Array.from({length:51}, (_, i) => r.n - Math.floor((i * 3571 % 1000) / 1000 * r.n * .1))
      .reduce((a,b) => a+b, 0);
    assert.equal(r.checksum, checksum, 'Prefix-position checksum disagrees ' + where);
    rows.set(r.n, r);
  }
}
assert.equal(versions.size, 2, 'Need both baseline and candidate files');
const median3 = xs => xs.toSorted((a, b) => a - b)[1];
const summary = [];
for (const [medium, pair] of [...groups.entries()].sort(([a], [b])=>a.localeCompare(b))) {
  for (const role of ['baseline','candidate']) assert.equal(pair[role].size, 3, 'Need runs 1, 2 and 3 for ' + role + ' ' + medium);
  const sizes = [...pair.baseline.get('1').keys()].sort((a,b)=>a-b);
  for (const role of ['baseline','candidate']) for (const trial of pair[role].values())
    assert.deepEqual([...trial.keys()].sort((a,b)=>a-b), sizes, 'Incomparable sizes: ' + role + ' ' + medium);
  for (const n of sizes) {
    const metrics = {};
    for (const key of measures) {
      const med = role => median3([...pair[role].values()].map(trial => trial.get(n)[key]));
      const before = med('baseline'), after = med('candidate');
      metrics[key] = { before, after, beforeOverAfter: after > 0 ? before/after : null };
    }
    summary.push({ medium, n, metrics });
  }
}
console.log(JSON.stringify({ versions: Object.fromEntries(versions), environment: expectedEnv,
  method: 'Three independent run-level summaries; median of each metric, including each run’s p95. Not pooled. SHA and medium are filename labels, not independent attestations.', summary }, null, 2));
