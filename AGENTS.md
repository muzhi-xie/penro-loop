# Penro Loop

- **Always** keep the `paper-v1` controller and its offline checks aligned. Use Node.js 22.18+ with native TypeScript execution, TypeScript 5.9, and Python 3.10+.
- **Ask first** before changing the frozen `paper-v1` preset or public SPI host contract.
- **Never** add runtime imports of Pi or TypeBox. Keep session archives out of the package.
- **Never** push directly to `main`. Always cut a new branch and land GitHub changes via PR or merge.

## Open-source maintenance & publication boundary

- **Keep public**: verified code/SPI/adapters, user-facing usage/support/exit guidance (`README.md`), published paper metrics and offline verification, `SECURITY.md`, `CHANGELOG.md`, and high-level `Roadmap` items.
- **Keep out of this public repo**: internal engineering TODOs, unvalidated architecture drafts, unpublished research tracks or internal codenames, raw private experiment logs, local paths, and internal infrastructure details.
- **Promotion bar**: keep unvalidated behavioral changes out of the default `latest` preset until measured on real trajectories.

Run `npm install` to build the ESM exports. During iteration run `node --test tests/runtime.test.ts` or the affected test file. Before merging or publishing, run `npm run build`, `npm run typecheck`, `npm test`, `npm run verify:paper`, `npm run verify:latest`, `node examples/custom-agent-loop.ts`, and `python3 scripts/security_audit.py` (must report `0 hits`), and manually review the diff against the public boundary above.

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
