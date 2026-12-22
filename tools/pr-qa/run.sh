#!/usr/bin/env bash
# bash run.sh BASELINE_CHECKOUT CANDIDATE_CHECKOUT [OUTPUT_DIR]
set -euo pipefail
if [ "$#" -lt 2 ] || [ "$#" -gt 3 ]; then echo "usage: bash run.sh BASELINE_CHECKOUT CANDIDATE_CHECKOUT [OUTPUT_DIR]" >&2; exit 2; fi
here="$(cd "$(dirname "$0")" && pwd)"; out="${3:-./qa-replay-results}"; umask 077; mkdir -- "$out" || { echo "Choose a new results directory; refusing to reuse one." >&2; exit 2; }; out="$(cd "$out" && pwd)"
for name in baseline candidate; do
 if [ "$name" = baseline ]; then root="$(cd "$1" && pwd)"; else root="$(cd "$2" && pwd)"; fi
 if [ ! -d "$root/node_modules/js-tiktoken" ]; then echo "Install package-lock dependencies first: (cd \"$root\" && npm ci --ignore-scripts)" >&2; exit 2; fi
 for op in loc correctness bench cold lifecycle; do
   node "$here/independent.mjs" "$root" "$op" > "$out/$name-$op.json"
 done
 SIZES=256,1024 KINDS=repeat-copy node "$here/independent.mjs" "$root" bench > "$out/$name-copy.json"
 node "$here/trace.mjs" "$root" > "$out/$name-trace.json"
 (cd "$root"; npm run typecheck > "$out/$name-typecheck.txt"; npm test > "$out/$name-upstream-tests.txt"; npm run verify:paper > "$out/$name-paper-check.txt"; npm run verify:latest > "$out/$name-latest-check.txt")
done
node "$here/upgrade.mjs" "$1" "$2" > "$out/upgrade-v1-final.json"
node "$here/compare.mjs" "$out/baseline" "$out/candidate" > "$out/scoreboard.json"
echo "Wrote $out/scoreboard.json"
