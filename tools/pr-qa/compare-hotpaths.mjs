// Convenience wrapper added for review; not a source of historical timings.
// Usage: node tools/pr-qa/compare-hotpaths.mjs BASE CANDIDATE render|find|map|notice SIZE [REPS]
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const [base, candidate, op, size, reps = '15', ...extra] = process.argv.slice(2);
if (!base || !candidate || !['render', 'find', 'map', 'notice'].includes(op) ||
    ![size, reps].every(x => Number.isSafeInteger(Number(x)) && Number(x) > 0) || extra.length) {
  console.error('Usage: node tools/pr-qa/compare-hotpaths.mjs BASE CANDIDATE render|find|map|notice SIZE [REPS]');
  process.exit(2);
}
const driver = fileURLToPath(new URL('../../scripts/bench_hotpaths.ts', import.meta.url));
function measure(checkout) {
  return JSON.parse(execFileSync(process.execPath, [driver, checkout, op, size, reps],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }));
}
const baseline = measure(base), proposed = measure(candidate);
// The original driver prints the first 16 hex characters of SHA-256; this is a smoke check only.
if (!/^[0-9a-f]{16}$/.test(baseline.digest) || baseline.digest !== proposed.digest) {
  throw Error('Fixture output differs (or its digest is missing); do not compare these timings.');
}
console.log(JSON.stringify({ baseline, candidate: proposed }, null, 2));
