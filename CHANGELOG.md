# Changelog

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
