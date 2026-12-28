# Penro Loop

- **Always** keep the `paper-v1` controller and its offline checks aligned. Use Node.js 22.18+ with native TypeScript execution, TypeScript 5.9, and Python 3.10+.
- **Ask first** before changing the frozen `paper-v1` preset or public SPI host contract.
- **Never** add runtime imports of Pi or TypeBox. Keep session archives out of the package.
- **Never** push directly to `main`. Always cut a new branch and land GitHub changes via PR or merge.

## Open-source engineering contracts & publication boundary

- **Release tracks**: `main` is the maintainer-reviewed stable branch (never push directly); `ai-preview` is the rapid preview branch for testing verified changes before promotion to `main`.
- **Where to send changes**: external contributors open pull requests against `ai-preview`; maintainers promote `ai-preview` to `main` with merge commits (never squash) so contributor commits and authorship are preserved.
- **Engineering standards**:
  - **Root-cause & sibling-class fixes**: identify the underlying root cause behind any bug or PR and address sibling failure classes across hosts (Pi, DSH, SPI) rather than patching single symptoms.
  - **4-layer responsibility split**: keep core economics & archive integrity in `src/`; keep host protocol/settings/UI translation in `integrations/`; leave filesystem sandboxing, auth, and execution isolation to the host harness; resolve third-party provider quirks upstream (or isolate temporary shims in a dedicated removable compatibility module rather than hardcoding into main adapters).
  - **Lean always-on prompts, actionable errors**: keep always-sent tool schemas and system instructions compact (guarded by `tests/scenarios.test.ts`), and put detailed self-healing guidance in on-error messages.
  - **Scrutinize hardcoded numbers**: justify any hardcoded limit, cutoff, or default threshold with measured data or physical bounds and validate across a multi-scale test matrix (`128K`–`1M` windows, varying reserves, short vs. long sessions).
  - **Hot-path performance budget**: avoid full-repository scans, redundant full-history rereads, or super-linear per-turn loops in hot paths (`sync`, `context`, `pre-step`, `tool_result`); keep latency guards green in `tests/scenarios.test.ts`.
  - **Regression coverage**: pair every bug fix with a deterministic offline scenario or regression test.
- **Keep public**: verified code/SPI/adapters, user-facing usage/support/exit guidance (`README.md`), published paper metrics and offline verification, `SECURITY.md`, `CHANGELOG.md`, and high-level `Roadmap` items.
- **Keep out of this public repo**: internal engineering TODOs, internal maintenance/triage workflows, unvalidated architecture drafts, unpublished research tracks or internal codenames, raw private experiment logs, local paths, and internal infrastructure details.
- **Promotion bar**: keep unvalidated behavioral changes out of the default `latest` preset until measured on real trajectories.

Run `npm install` to build the ESM exports. During iteration run `node --test tests/runtime.test.ts` or the affected test file. Before opening or merging a PR, run `npm run verify:all` (covers `build`, `typecheck`, `test` including offline scenarios, `verify:paper`, `verify:latest`, `examples/custom-agent-loop.ts`, and `security_audit.py` with `0 hits`) and verify the diff against the publication boundary above.

## Authoritative record index

| Record | Scope | Update trigger | Closeout |
| --- | --- | --- | --- |
| [Public guide](README.md) and [example](examples/custom-agent-loop.ts) | Installation, harness support & exit matrix, presets, integration and published results | Release or host change | Superseded versions in Git |
| [Security](SECURITY.md) | Trust boundaries and reporting | Storage or reporting change | Superseded versions in Git |
| [Changelog](CHANGELOG.md) | Public release history | Version change | Retain version entries in place |
| [Host contract](src/spi.ts) | Session operations, usage, and archive ownership | Public API change | Superseded versions in Git |
| [Message vocabulary](src/messages.ts) | Group IDs, edits, and visible tool names | Schema or command change | Superseded versions in Git |
| [Presets](src/presets.ts), [policy](src/context-policy.ts) and [estimators](src/policy-estimators.ts) | Expected costs, decisions, and priors | Approved preset revision | Preserve released rules in Git |
| [Replay data](scripts/fixtures/) | Numeric observations for the [offline checks](scripts/verify_paper_v1_invariants.ts) | New independent trace | Preserve original observations in place |

No persistent task record is active. Source modules use descriptive lowercase names and tests use `*.test.ts`. The Pi adapter lives in `integrations/pi.ts`, and the DeepSeek Harness (`dsh >=0.3.0-rc.4`) Cordis bundle adapter lives in `integrations/dsh.ts` with `cordis.patch.yml`.
