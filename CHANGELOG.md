# Changelog

## [1.2.2] - 2027-01-01

- Aligned `penro_context` tool schema and argument validation across Pi, DSH, and SPI with strict-schema nullable placeholders (`queries`, `changes`, `end_id`, `correction`, `override`), split invalid-change diagnostics without mutating caller inputs, and snapshotted replacement inputs once (#40, #41, fixes #36, #37).
- Extracted reusable Pi display/command (`integrations/pi-ui.ts`) and tool-result (`integrations/pi-tools.ts`) helpers out of `integrations/pi.ts` with sparse-array/single-read parity and dedicated session/UI unit tests (#31, #51).
- Shared notice header classification (`classifyNoticeKind`), incomplete-tail lookup `self_id` resolution (`findOpenCallNode` / `formatLookupText`), and `activeContextInstructions` across core, Pi, and DSH to eliminate cross-host drift (#54).
- Made archive and audit tests portable on Windows without symlink privileges, added native Windows CI (`verify-windows`) and a cross-platform Python runner (`scripts/python.ts`), and hardened Windows/POSIX archive-path and foreign-session exclusion consistency in `src/read-targets.ts` and `src/offload.ts` while keeping `paper-v1` strictly frozen (#33, #52).
- Added full Simplified Chinese documentation (`README.zh-CN.md`), contributor guidance targeting `ai-preview` with non-squash authorship preservation, PR template, and research-to-production community note (#43, #53).
- Upgraded npm Trusted Publishing (`.github/workflows/publish.yml`) with parallel Linux + Windows verification, Node 24 artifact actions, isolated `ai-preview` vs. `latest` concurrency queues, and independent release-boundary guards inside the privileged publish job.

## [1.2.1] - 2026-12-25

- Aligned Pi `usableWindow` with `compaction.reserveTokens` and deep-merged per-model `compaction.modelOverrides` via `pi.getSettings()?.compaction` (with global/project `settings.json` fallback), and documented practical `400K`–`500K` daily window tuning in `README.md` (#19, fixes #8).
- Persisted session-local Pi telemetry counters (saved tokens, local/native compactions, and offload totals) across resume and reload via bounded best-effort `penro-counters.json` caching with a 64 KiB regular-file guard (#15, #24).
- Added the `/penro settings` interactive menu and customizable Pi footer layout (with optional zero-dependency Starline status pill hook isolated against third-party errors and corrupt-settings recovery) (#14).
- Added the DSH plugin market index (`index.json`) backed by npm releases and fixed the DSH Web UI `busy` button state staying stuck across session switches (#12, #19).
- Unified adapter-side `penro_context` argument validation across Pi and DSH (`src/tool.ts`) with explicit errors for mutually exclusive `queries`/`changes` and bounded, escaped unexpected-field diagnostics.
- Added unified offline verification (`npm run verify:all` with multi-scale `128K`–`1M` window/reserve and repeated-fold scaling guards) and hardened 2-job npm Trusted Publishing (OIDC) with `main` ancestry, SemVer prerelease formatting, and fail-closed downgrade checks (#13, #24).

## [1.2.0] - 2026-12-23

- Added native DeepSeek Harness (`@deepseek-ai/dsh >=0.3.0-rc.4`) Cordis bundle adapter (`cordis.patch.yml`, `penro-loop`, `penro-loop/dsh`) with `surfaceOp` replacement commits, surface-order parallel tool-call protection, protected host bootstrap/system/developer anchors, `compact-checkpoint` native compaction sync, `/penro` commands, and persisted per-session `freeze`/`preset` state (#5, #10).
- Added a zero-dependency DSH Web UI footer pill and floating telemetry popover (`penro-loop/client`) docked alongside DSH's native bottom stats (`conversation.composer.dock`), backed by authenticated owner-only `/api/penro-loop/status` and `/api/penro-loop/action` routes with zero-copy cached node counts (#10).
- Added the unified Tier 1/2/3 Harness support & exit matrix to `README.md`, documented Pi vs. DSH host behavior differences (ephemeral vs. surface-persisted notices until DSH exposes a non-persistent request-context hook), and normalized omitted DSH `cacheReadTokens` to `0` so mixed-provider sessions match DSH's cumulative cache meter (#4, #10).
- Defaulted DeepSeek Flash models (any model matching `deepseek` + `flash`, including dated and `[1m]` suffixes) to `lambda = 2` on `latest`/`experimental` (still overridable via explicit `lambda`/`conservatism`; `paper-v1` remains strictly frozen at `1`) (#10).
- Fixed Windows archive and offload reread detection in shell commands across drive-letter, relative, rooted, and UNC backslash paths while preserving POSIX escapes (#7, fixes #9).
- Improved the `Run replace alone` error message with explicit retry guidance and removed the redundant bundled Pi skill (`skills/penro-loop/SKILL.md`) now that live controls and telemetry live in the extension panels and README (#10).

## [1.1.0]

- Split presets into three tiers: `paper-v1` (strictly frozen paper baseline), `latest` (conservative default with verified bug/accounting/UX fixes and neutral opt-in knobs; alias `vnext`), and `experimental` (opt-in preset for unvalidated behavioral changes: tail `correction`/`override` rewrite guard, decaying archive-miss feedback with quiet-turn `tau` recovery, and compaction-interval offload carry with 256-entry live-session tracking).
- On `latest` and `experimental`, added separate pure and mixed fold estimates (including retained directory tokens), broad-search truncation to 20 matches with a narrowing hint, read-target filtering (skipping failed calls, non-read commands such as `tee`/`rm`/`ls`, and other sessions' offload paths), and optional tuning (`activeWorkHysteresis`, `conservatism`/`lambda`, `lightModel`, `fidelityContract`, `rentCost`).
- Added live Pi and Pi Web session telemetry in the footer status bar (with optional `/penro panel on|off` dashboard and host native compaction counter/notice), stable tool schema across preset switches, fork privacy isolation, private `0700`/`0600` archive permissions, and prose receipt protection.
- Added `npm run verify:latest` for three-preset offline replay and stress comparisons, updated the Pi skill, and added a runnable custom host example, README figures, public benchmark table, and security guidance.

## [1.0.0]

- Froze the paper controller as `v1.0-paper` with offline invariant checks and replay fixtures.
- Introduced the host interface, Pi adapter, versioned context edits, archive retrieval and tool-output offloading.
