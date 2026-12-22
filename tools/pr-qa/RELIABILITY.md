# Reproducing the fault tests

The test cases are the ones in the candidate checkout. `tools/pr-qa/reliability.mjs` is a **new convenience launcher**; it does not replace their assertions, install dependencies, or add instrumentation to the library. The checkout (including its tests) must be trusted.

From the patched repository root, using npm and Node ≥22.18 with TypeScript stripping and `node:sqlite`. Linux with Node 24.24.0 is the verified combination. For Windows use a Linux checkout in WSL: the original catalog fixture matches POSIX path separators. Use a local filesystem.

```sh
npm ci --ignore-scripts --no-audit --no-fund
node tools/pr-qa/reliability.mjs .
# Narrow a failure to one area:
node tools/pr-qa/reliability.mjs . journal
node tools/pr-qa/reliability.mjs . host
node tools/pr-qa/reliability.mjs . projection
```

Only npm installation may need network access. The launcher uses public Node APIs and the checkout's npm dependencies; no login, running host, API key or model service is needed. Each invocation copies the source, selected tests and two installed runtime dependency directories to its own temporary workspace. The child gets private HOME and TMPDIR directories; tests create synthetic sessions. The launcher removes its own directory after success or an ordinary test failure. A force-killed launcher can leave a `penro-pr-faults-*` directory in the system temp directory. This is workspace isolation, **not** a sandbox for untrusted code.

| Group / original files | How the fault is introduced | What a passing run means |
| --- | --- | --- |
| `journal` — `tests/journal-io.test.ts`, `tests/storage-delta.test.ts` (12 cases) | A real child takes a SQLite write lock, writes a broken tail, and exits; separate fixtures truncate each incomplete prefix of one ASCII batch, split a multibyte UTF-8 record across input blocks, write complete invalid records or missing references, contend for the writer lock, and make the derived manifest path a directory. | Reopening restores whole committed records, but rejects complete corruption without rewriting it. Stale writers cannot append or rewind the projection. A derived-file failure after commit does not undo the adoption. |
| `host` — `tests/dsh.test.ts` (7) | A fake Cordis/DSH host implements the event boundary. A local host append **takes effect and then throws**. The test restarts the plugin, replays the same host call ID and exercises a transient history-read rejection with two concurrent retry waiters. Another fixture damages the freeze marker. | Recovery emits one summary and one receipt, one local commit survives, and concurrent waiters share the successful second history read. Freeze defaults conservatively on invalid state. There is no real host daemon or socket here. |
| `projection` — `tests/catalog-interruption.test.ts`, `tests/optimization-readable.test.ts`, `tests/red-integration.test.ts` (7) | Two **real Node child processes** exit at deterministic boundaries: code 71 after a partial page write; code 72 after page publication but before the journal transaction. Other fixtures truncate a readable derivative, force a real filesystem rename failure, and fork/refold/reopen an archive. | The parent sees the expected child exit codes, retries without serving a partial or unrelated catalog, preserves earlier row positions, and recovers committed evidence in the correct workspace. |

Old-format/no-final-LF and corruption cases are not equivalent: a complete last JSON record without LF can be preserved; a torn trailing record may be removed; a complete malformed record is an error. In these tests the errors, and child exits 71/72, are expected **inside** the harness. A passing invocation of the launcher itself exits **0**; a missing test/dependency, unexpected child exit, failed assertion or cleanup error makes the invocation fail. Reference run on `ebea307`: 26 passed, 0 skipped, 0 failed.

These tests exercise process exit and real local file I/O, not a machine losing power, a physical disk losing acknowledged writes, multi-host/NFS writer coordination, or provider-side exactly-once billing. The separate black-box correctness harness in this review also kills its own writer with SIGKILL *after* a successful commit; that is different from the two mid-publication exit points above. Some fault fixtures intentionally instrument Penro implementation points to hit precise windows, so these are not all public-SPI black-box tests.
