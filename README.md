# Penro Loop

[![arXiv](https://img.shields.io/badge/arXiv-2612.27532-b31b1b.svg)](https://arxiv.org/abs/2612.27532)
[![License Apache 2.0](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](LICENSE)

**English** · [简体中文](README.zh-CN.md)

Penro Loop keeps long agent sessions within a finite context window. It estimates when summarizing old work will pay off, keeps the current request visible, and stores original messages and large tool outputs on disk for later recovery. Your host keeps its ordered message list and controls model calls.

The controller accounts for providers’ tiered KV-cache pricing and prefix-invalidation economics. Reusing a cached prefix can cost less than processing fresh input. Rewriting an early message can invalidate the cached suffix, so Penro Loop weighs that cost against the savings from carrying fewer tokens on future requests.

> **From clean research benchmarks to real-world harnesses — community help welcome:** Penro Loop grew out of controlled academic experiments with clean, linear agent trajectories. Real-world coding sessions are far messier—tree branching and rewinds, interrupted tool calls, host-side rewrites, Windows filesystems, and evolving provider quirks all surface edge cases that benchmarks never see. While the core compaction economics are validated, hardening the engineering foundation and host adapters for everyday production is an ongoing effort on `ai-preview`. Bug reports with real reproductions, cross-platform testing, and small focused PRs are warmly welcomed!

![Penro Loop unified context architecture](docs/assets/penro-loop-architecture.svg)

## Harness support & exit matrix

Penro Loop requires two host capabilities to deliver its verified economics and task quality: **(1) projecting or rewriting historical `messages[]` before each model request** (natively or via a user-configured local API endpoint), and **(2) reading per-response `usage` counts**. We intentionally do **not** ship a degraded Skill-only fallback that cannot fold prior turns.

| Tier, host class & representative hosts | Status | How to use | Requirements & trade-offs | How to exit |
| --- | --- | --- | --- | --- |
| **Tier 1 · Native extension (Pi)**<br>Open-hook coding harness (`pi-coding-agent`) | **Available** | `pi install git:github.com/muzhi-xie/penro-loop` and run `/reload`. | Private local archive per session; zero proxy overhead, full KV-cache alignment, and exact provider `usage`. | Disable or uninstall at any time—Pi keeps its append-only log and disk archives remain plain readable files. Mid-session **freeze mode** (keep existing summaries, pass new turns through untouched) is **in progress**. |
| **Tier 1 · Native extension (Oh My Pi)** | **Preview** | Run `omp plugin link .` from a checkout with dependencies installed. | Private local archives, same-history resume and live whole-session forks. OMP owns tool permissions and native compaction. | `omp plugin uninstall penro-loop` and restart. The OMP transcript and local archives remain on disk. |
| **Tier 1 · Native extension (DeepSeek Harness)**<br>Open-hook Cordis harness (`@deepseek-ai/dsh` `>=0.3.0-rc.4`) | **Available (beta)** | `dsh plugin add penro-loop` (or add `https://github.com/muzhi-xie/penro-loop` in DSH Web UI **Plugins → Discover**). | Native Cordis bundle (`penro-loop`) using DSH’s own `surfaceOp` replacement log, `agent/pre-step`, `tools/post-execute`, `/penro` commands, and live Web UI footer status bar; zero proxy overhead and zero runtime host dependencies. | **Native freeze & uninstall**: run `/penro freeze` (or click **Freeze** in the Web UI bar) to keep existing summaries active while passing new turns through untouched, or `dsh plugin remove penro-loop` at any time—existing DSH surface summaries stay valid and raw logs remain append-only. |
| **Tier 1 · Native extension (other open-hook hosts)**<br>Hosts with native pre-request message & usage hooks (e.g. OpenCode) | **In progress** | Native adapters built on `penro-loop/spi` (no proxy needed). | Uses each host’s native lifecycle hooks with zero protocol translation overhead. | Native disable/uninstall returns to host append-only logs; mid-session **freeze mode** planned alongside each adapter. |
| **Tier 1 · Custom agent / SPI**<br>Any custom agent loop or SDK via `penro-loop/spi` | **Available** | Call `sync()` / `renderMessages()` before each provider request and `recordUsage()` after each response. | Host maintains stable message IDs, ordered history, and per-response `usage` reporting. | **Native freeze supported**: stop emitting notices and `replace` calls while keeping existing rendered summaries; remove SPI calls to return to raw history. |
| **Tier 2 · Local API proxy + MCP**<br>External-API hosts accepting a custom `base_url` and MCP tools (e.g. Claude Code, Codex API / custom provider) | **In progress** | Point the host’s custom API `base_url` to the local Penro proxy paired with its MCP server. | Requires API key / BYOK / custom `base_url` (never intercepts closed OAuth subscription routes or mutates host databases); disable or raise host auto-compaction to avoid double compaction; Responses API runs in stateless `input[]` mode. | **Freeze pass-through (`freeze`, planned)**: keep existing fold mappings active (preventing full-history bounce-back) while passing all new turns through untouched; restore default `base_url` once the session finishes. |
| **Tier 3 · Append-only Skill / Plugin hosts**<br>Closed subscription routes whose Skill / MCP / Hook APIs cannot rewrite prior `messages[]` (e.g. Codex ChatGPT OAuth, Antigravity default quota) | **Not supported** | — | Host extension APIs are **append-only** and default subscription routes do not expose a user-controlled API endpoint. Full support awaits a host-level pre-request projection hook. | N/A |

## Use with Oh My Pi (OMP)

From this checkout run `npm ci`, `omp plugin link .`, then restart OMP. The host must expose the active session's scoped settings; the extension will not guess a global archive directory. Use `/penro status`, `/penro settings`, `/penro panel on|off` and `/penro preset latest|paper-v1|experimental` as on Pi. The preset follows the saved session. Switching into or out of experimental refreshes the model's tool definitions and can invalidate the prompt cache. Footer preferences live in `penro-loop.json` in the active OMP agent directory. Do not combine extensions that rewrite the same history.

OMP exposes two tools. `penro_find` takes `queries` (1–8 literal phrases) and only looks up completed groups. Call `penro_replace` alone with `changes`. Each change requires `start_id`, `end_id` (repeat `start_id` for one group) and `text` (a summary, or `null` to delete). Only the experimental preset also requires `mode`: `replace` for ordinary edits, `correction` to append a fact to one summary, or `override` for a non-shrinking rewrite. Follow the summary's `history.txt` ranges to recover originals.

If you restrict tools, replace `penro_context` in the allowlist with `penro_find,penro_replace`. Existing summaries and receipts remain readable; retry a failed old-style call by asking the model to use the new tools. Cursor Direct and sessions without `penro_replace` can replay summaries but cannot make new edits.

Penro leaves the current approved plan and its OMP recovery references intact, even after follow-up requests. They still count toward the input budget. Approving another plan makes the previous one eligible for compression.

OMP decides which messages the current model can read. Switching to a model that cannot replay a remote compaction can bring the original messages back into context. If OMP keeps only part of a Penro summary's sources, Penro shows the retained messages instead of that summary. A verified `/shake` can trim messages without removing unrelated Penro edits.

Resuming restores Penro edits and receipts only when the saved history can be verified, including originals hidden by OMP native compaction. When you rewind or edit a prompt, Penro restores the most recent verified edit still on that path in a separate archive. Messages after that edit stay as OMP retained them. If no checkpoint matches, Penro uses the retained history without its edits. Clearing the session starts fresh. Old archives stay on disk. Use a fresh context map or `penro_find` before replacing again.

If the restored request exceeds the input budget, Penro stops it before sending anything to the model and keeps the last saved checkpoint. Shorten the request or rewind further before retrying. Penro does not trigger native compaction. If OMP compacts before the budget check, Penro uses the resulting view but does not count that compaction or link its summary to the original messages.

A whole-session `/fork` copies the current Penro snapshot into an independent archive only when the saved parent is live and idle in the same OMP process, both sessions use the same archive root, and the complete history matches the last published snapshot with no pending changes. After a resume or rewind, a fork starts fresh until the restored request passes the input budget check. Forks from a specific entry, partial histories and forks opened without a live parent also start fresh. After a fork, use a fresh context map or run `penro_find` before replacing.

F5 can retry a failed solo Penro call only if the history through that call still matches. While a resume or rewind awaits the input budget check, Penro refuses the replay. Ask the model to make a fresh call once the check passes.

`/aside`, `/btw`, exports and compaction previews can show current edits for matching history without saving temporary turns or authorizing edits. These read-only views are not redacted. OMP retains its native summary and provider replay data. Keep the original archive for existing file references; attachments are not migrated.

Treat `.penro/` under the OMP agent directory as sensitive. Old archives and offloaded files survive reset and uninstall. `--no-session` still writes an isolated archive, but it is not resumed.

## Use with Pi

```sh
pi install git:github.com/muzhi-xie/penro-loop
```

Restart Pi or run `/reload`. In Pi TUI and Pi Web, the live footer shows the preset, active input against the model window (`peak`), reclaimed tokens (`saved`), cache hit rate (`cache %`), Penro compactions (`compact`), host native compactions (`native`), and inbound offloads (`offload`). Use `/penro panel on` for a three-line dashboard with logical context and online policy details, and `/penro panel off` to hide it. `/penro widget on|off` is an alias.

Use `/penro status` to inspect the active preset, usage and compactions. When a notice appears, the agent can find completed groups and replace them with a summary using `penro_context`. Follow a summary’s directory to check original evidence.

**Context window & reserve alignment:** The Pi adapter automatically reads Pi’s `compaction.reserveTokens` (including per-model `compaction.modelOverrides`, defaulting to Pi’s `16,384` reserve) so Penro Loop’s usable budget stays aligned ahead of host native compaction. While the paper benchmarks evaluated `128K`, `272K`, and `1M` windows, real-world sessions can tune `contextWindow` to match the model and project size—larger coding workspaces often find **`400K`–`500K`** a practical sweet spot.

**Prefix-bound reasoning models (GPT-6.2+):** OpenAI GPT-6.2+ Responses models verify encrypted reasoning items against the exact preceding prompt prefix. On Pi when using GPT-6.2+ over OpenAI Responses APIs (`openai-responses`, `openai-codex-responses`, `azure-openai-responses`), Penro Loop routes an instruction-safe one-turn compaction notice (fixed wording plus group IDs, roles, and sizes only—keeping historical message and tool excerpts strictly in their original conversation roles) into top-level `instructions` via `before_provider_request` instead of adding and removing a transient `user` message in `input[]`, avoiding spurious `prefix_mismatch` reasoning drops while preserving prefix cache eligibility across turns (older Pi builds fall back automatically; `paper-v1` keeps notices in `messages[]`; non-OpenAI providers and pre-6.2 models are unaffected; WebSocket continuation may still resend full input when `instructions` changes). On `latest` and `experimental`, GPT-6.2+ models also default `activeWorkHysteresis` to `3.0` (instead of `2.0`) to defer mid-task compactions while keeping turn-boundary compaction and urgent window protection unchanged (`paper-v1` remains frozen at `2.0`; pass explicit `activeWorkHysteresis` to override).

| Behavior | `latest` (default) | `paper-v1` (frozen) | `experimental` (opt-in) |
| --- | --- | --- | --- |
| Archive and offload access | Recognized reads and searches, excluding reported failures and non-read commands | Original path-substring heuristic | Same as `latest` |
| Summary folds | Separate pure and mixed predictions, including retained directory tokens and growth | One bounded retention ratio | Same as `latest` |
| Broad searches | First 20 matches and narrowing hint | Error above 20 matches | Same as `latest` |
| First active-work trigger & tuning | Configurable (`activeWorkHysteresis` default `2.0×`, or `3.0×` on GPT-6.2+; `lambda` default `1`, or `2` on DeepSeek Flash; optional `rentCost` / `lightModel`) | Fixed at `2.0×`, `lambda = 1` | Same as `latest` |
| Archive feedback | Mainline cumulative rate with capped denominator | Mainline cumulative rate with capped denominator | Decays over time, once per user turn, quiet-turn `tau` recovery |
| Tool output expiry & carry | Mainline reuse horizon (`tau`) and turn-based expiry | Mainline reuse horizon (`tau`) and turn-based expiry | Compaction-interval carry and live-session 256-entry window |
| Summary corrections | Mainline in-place replacement | Mainline in-place replacement | Tail append (`correction: true`) or explicit non-shrinking `override: true` |

Switch with `/penro preset paper-v1`, `/penro preset latest`, or `/penro preset experimental`. Switching resets learned policy estimates and retains the active history and usage totals. For startup, an explicit `preset` takes precedence over `PENRO_PRESET`. Both accept `latest`, `vnext` (alias of `latest`), `paper-v1`, or `experimental`. To install the frozen paper release directly, use `pi install git:github.com/muzhi-xie/penro-loop@v1.0-paper`.

Use `/penro settings` or click Penro in Starline. **Preset** switches the active policy just like
`/penro preset`. Under **Footer**, **Show preset** only controls whether its name appears.
Choose individual fields and separator spacing. Missing peak and cache data show as — in custom layouts.
Footer changes apply immediately and persist in `penro-loop.json` in the Pi agent directory.
Penro and active notices stay visible. The detailed panel is independent. **Restore footer defaults**
returns to the original layout. The menu uses Starline when available or Pi's native selector.

### Pi request pricing

On `experimental`, Penro reads Pi's `model.cost.tiers` (including `models.json` overrides).
The last measured request input, including cache reads and writes, estimates the next request's tier.
The highest strictly exceeded `inputTokensAbove` applies to the whole request. A fresh session starts
at base rates. The controller weighs both a return to cheaper input and a delay before the next
increase. It counts each price only for the interval it covers, including temporary discounts
and surcharges, up to the usable window. Equal cache-read prices (including zero) do not create
a cliff. When several price increases help pay for one compaction, each gets a reminder cooldown.
Changing the model ID or repricing an affected boundary resets its cooldown; switching providers
at identical prices does not. This does not change Pi billing.

Custom Pi entry points can pass `useModelCostTiers: true` to `createPiExtension` on `latest`, or
`false` to opt out. Explicit `priceRates` bypass tier selection. Explicit `pricingCliffTokens` and
`cacheWriteMultiplier` take precedence. A manual cliff uses the nearest tier's cache-read price
jump (lower threshold on ties) without changing the rates selected for the request. The frozen
`paper-v1` preset ignores tiers.

**Session learning** in `/penro settings` controls what happens on resume or `/reload`:

- **relearn** (default): start with fresh estimates. Useful after a model or workload change,
  when earlier reuse and compression patterns may no longer predict future work.
- **remember**: warm-start the same session and preset from local estimates of reuse,
  offload rereads, growth, compaction costs and ratios. Useful when resuming a long-running task.
  Enabling it saves current estimates. Disabling it clears this session's snapshot, not live estimates.

The choice persists across Pi sessions. Switching presets still resets learning; `paper-v1` always
starts cold. A warm start does not restore in-flight work, pending reads, usage or controller latches.

## Use with DeepSeek Harness (`dsh`)

Penro Loop ships a native [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`@deepseek-ai/dsh >=0.3.0-rc.4`) Cordis bundle (`cordis.patch.yml` + `penro-loop` + `penro-loop/client`) with zero host runtime dependencies:

```sh
dsh plugin add penro-loop
# Or directly from GitHub / a built local checkout:
dsh plugin add git+https://github.com/muzhi-xie/penro-loop.git
dsh plugin add ./penro-loop
```

In DSH Web UI (**Plugins → Discover** with *Custom plugin indexes* enabled), you can also click **Add index source** and paste `https://github.com/muzhi-xie/penro-loop` (which reads the Format-1 [index.json](index.json) at the repository root) for one-click visual install and updates.

Verify the bundle layer with `dsh --dump-config`. The adapter writes summaries directly onto DSH’s append-only session surface via `surfaceOp` replacements (preserving the full human transcript), tracks disjoint `TokenUsage` (`inputTokens + cacheReadTokens + cacheWriteTokens`, normalizing omitted cache reads to `0` to match DSH’s cumulative cache meter), offloads oversized tool output via `tools/post-execute` (skipping output already spilled by `dsh-spill-policy` or truncated by `dsh-tool-bash`), and exposes `/penro status`, `/penro preset latest|paper-v1|experimental`, `/penro freeze`, and `/penro unfreeze`. In DSH Web UI, `penro-loop/client` adds a compact native footer pill alongside DSH’s own bottom stats (`conversation.composer.dock`) that opens a floating telemetry popover on click (`active/peak`, `logical/saved`, `cache %`, `compactions`, `offloads`, policy metrics, preset switcher, and one-click **Freeze / Resume**). Removing the bundle leaves committed surface summaries intact and returns new turns to DSH natively.

**Pi vs. DSH differences (current `dsh 0.3.0-rc.4` host boundaries)**:
- **Compaction notices**: Pi attaches notices transiently to the outgoing request only; DSH `0.3.0-rc.4` deep-freezes `llm/stream` requests and persists `agent/pre-step` messages onto the surface, so notices remain on the surface until absorbed by a compaction replacement (core rent-reset cooldown still governs frequency).
- **Explicit deletions**: DSH’s `surfaceOp: replace` replaces `N` events with `1` event, so explicit deletions leave a tiny `<penro_deleted/>` marker until absorbed by a surrounding compaction.

## Integrate a custom agent

Use Node.js 22.18+ and run `npm install` in a checkout to build the package. Run `node examples/custom-agent-loop.ts` for a [standalone loop](examples/custom-agent-loop.ts) with simulated provider responses and no API key.

```ts
import { PenroLoop, renderMessages } from 'penro-loop/spi';

const loop = new PenroLoop({ session, directory, workspace, usableWindow: 112000 });
const nodes = loop.sync(history);
const outgoing = renderMessages(nodes, new Map(history.map(m => [m.id, m])),
  n => ({ id: n.id, role: 'user', content: 'Prior summary: ' + n.text }));
const notice = loop.buildTransientNotice(true); // true only after new user input
if (notice) outgoing.push({ id: 'notice', role: 'user', content: notice });
const reply = await provider(outgoing);
loop.recordUsage(reply.usage);
```

Keep one writer per private session directory. Supply stable IDs and the full ordered history on every request. Report total input including cached tokens and output once per response, before executing tools. Use `find`, `replace` and `recover` for inspection, edits and retrieval. See the [host interface](src/spi.ts) and [security boundaries](SECURITY.md).

### Reporting reads on latest and experimental

For each tool call, put the tool name, a space and its JSON arguments in `callContents`, keyed by call ID. For example, `{ a: 'read {"path":".penro/history.txt"}' }` identifies a history read. On the result message, set `resultFor: 'a'` and `isError: true` if it failed. For batched results, supply `resultErrors` keyed like `resultContents`. Pi reports failures automatically. Hosts that omit these flags retain the assumption that completed calls succeeded.

The tracker recognizes literal archive paths in custom tool arguments, shell commands, inline scripts and heredocs. It skips known non-read tools and commands, search patterns and shell output destinations. For example, `echo ok && head -n 20 tool-out/t01.txt` counts as a reread, while printing, listing, deleting or editing the path does not. Shell tracking uses the whole call’s reported outcome. It cannot verify individual exit codes, expand variables or tell whether a script actually opened a mentioned file. On `latest`, offload expiry and archive-miss feedback remain on the proven mainline schedule; `experimental` enables the rolling 256-entry late-reread window (`offload_q <= 0.85`) and per-turn decaying archive feedback.

### Optional tuning for latest and experimental

- Set `activeWorkHysteresis` to a positive finite number (default `2.0`; `3.0` by default for GPT-6.2+ models on `latest`/`experimental` to reduce mid-task prefix-bound reasoning drops). This multiplies the estimated compaction cost that accumulated savings must cover before the first active-work trigger. Try `1.5` for earlier notices or `3.0`–`4.0` to wait longer. Urgent window protection is unchanged. The frozen preset ignores this option.

- Spread `lightModel` from `penro-loop/spi` into the constructor for `lambda: 2` and a five-line fidelity contract. The default multiplier is `1` (`2` by default for DeepSeek Flash models on `latest`/`experimental`; frozen at `1` on `paper-v1`). Higher `conservatism` (alias `lambda`) raises economic action costs while keeping urgent window protection. Enable the instructions alone with `fidelityContract: true`. Pi includes them automatically when configured. Other hosts can append `loop.fidelityContract` to system instructions when defined.
- For local inference, pass a `rentCost` callback. Return finite, nonnegative savings per step in cached-token equivalents. For example, `rentCost: ({ inputTokens, savedTokens }) => savedTokens + ttftSavings(inputTokens, savedTokens) + kvSavings(savedTokens)`. Supply your own measured time-to-first-token and key/value cache memory costs converted to those units. This changes compaction economics, leaving reported billing untouched.
- On `experimental`, you can correct a summary without rewriting a long cached prefix via `loop.replace([{ start_id, text, correction: true }])`, or pass `override: true` when an in-place non-shrinking rewrite is necessary. Both modes retain the original history.

## Headline results

The [paper (arXiv:2612.27532)](https://arxiv.org/abs/2612.27532) compares the **frozen policy** (`v1.0-paper`, preset `paper-v1`) under unified commercial API billing. These results predate the changes in `latest`.

![Penro Loop Pareto cost-performance frontier](docs/assets/penro-loop-pareto.svg)

| Benchmark and scale | Native (passive) | Billion Context | Penro-Base | Penro Loop |
| --- | ---: | ---: | ---: | ---: |
| 128K LongDS-48 (1,554 questions) | 69.0% · 100% (35 native summaries) | 68.5% · 114% | 68.7% · 84% | **70.3% · 81% (−19%, 0 native summaries)** |
| 272K Multi-step SWE-6 (38 stages) | 0.773 · 100% | 0.805 · 73% | 0.787 · 57% | **0.893 · 59% (−41%, 0 native summaries)** |
| 1M primary-model total (4 runs) | 100% | 39% | 11% | **10% (−90% vs. Native, beats Native on all 4 runs)** |
| 1M LongDS-145Q (`GPT-6 Astra` / `GPT-6.1 Sol`, correct of 145) | 88 / 90 | 91 / 88 | 91 / 101 | **104 (−93% cost) / 105 (−86% cost)** |
| 272K LongDS-145Q sweetspot (`GPT-6.1 Sol` / `DeepSeek-V4.1-Flash (1017)`) | 96 (16.9 h) / 56 (3.5 h) | 77 / 55 | 89 / 45 | **107 (3.8 h, 4.5× faster, 22% cost) / 60 (1.9 h, 1.8× faster, 37% cost)** |

Across five matched 145Q cross-window pairs (including model calls, tool execution, and in-run waits while excluding restart gaps after interruptions), Penro Loop finishes faster in four of five pairs—**3.1×–4.7× faster** on primary models (`GPT-6 Astra` and `GPT-6.1 Sol`) and **1.8× faster** on `DeepSeek-V4.1-Flash (1017)` at 272K—while peaking in data-analysis accuracy at `272K` on both models evaluated across all three windows.

![Penro Loop cross-window sweetspot and wall-clock speedup](docs/assets/penro-loop-sweetspot-speedup.svg)

## Release tracks (`main` vs. `ai-preview`)

- **`main` (Stable)**: Maintainer-reviewed releases (`v1.x.y` tags and npm `latest`). Use `main` for production and reproducible benchmarks.
- **`ai-preview` (Rapid preview)**: Early preview builds verified by the offline test suite (`npm run verify:all`) before maintainer review and promotion to `main`. Community contributions land here first, soak under real usage, and are promoted to `main` periodically after review.
  - Try `ai-preview` on Pi: `pi install npm:penro-loop@ai-preview` (or `pi install git:github.com/muzhi-xie/penro-loop@ai-preview`)
  - Try `ai-preview` on DSH: `dsh plugin add penro-loop@ai-preview` (or `dsh plugin add git+https://github.com/muzhi-xie/penro-loop.git#ai-preview`)

## Contributing

Contributions are welcome, including bug reports from real host sessions (Pi, DSH, custom SPI hosts, Windows, provider quirks).

- **Open pull requests against `ai-preview`, not `main`.** Branch from the latest `ai-preview`. After a change has soaked there, maintainers promote `ai-preview` to `main` with a regular merge commit.
- **Keep pull requests small and focused**: one fix, one behavior change, or one host adapter per PR. Large multi-file PRs are hard to review safely and may be asked to split.
- **Run `npm run verify:all` before opening** (build, typecheck, tests, paper invariants, replay checks, and the publication audit with `0` hits). Add a deterministic offline regression test with every bug fix.
- **Your commits are preserved.** Maintainers merge with merge commits and never squash or rewrite your commits, so your authorship is credited in the history and release notes. Review feedback that maintainers apply is added as a separate commit on top; nothing is pushed to your fork.
- **Keep the frozen contracts frozen.** Ask first before changing the `paper-v1` preset, the public host interface in `src/spi.ts`, or the archive format, and do not add runtime imports of Pi or TypeBox. See [AGENTS.md](AGENTS.md) for the engineering contracts.
- **Never commit secrets, local paths, or internal planning files.**

## Offline verification

After installation, run from the repository root with Python 3.10+ available.

```sh
npm run verify:all
```

This runs the complete offline verification pipeline: TypeScript build & typecheck, unit and offline mock host scenario suites (`npm test`, including prompt/tool surface token-budget checks), frozen paper invariants (`npm run verify:paper`), Tier 1 real-trace replays (`npm run verify:latest` across conversation, coding, and mixed traces plus six stress scenarios), the standalone custom-agent loop example, and the publication security audit (`python3 scripts/security_audit.py`). Neither check runs paid LLM calls.

## Roadmap (deferred pending live validation)

**Current engineering focus**: stabilizing existing hosts (Pi and DSH), fixing correctness bugs, and expanding native/proxy harness adapters on `ai-preview` for real-world preview testing before periodic promotion to `main`. Behavioral or policy-level changes remain deferred out of the default `latest` preset until measured on controlled real trajectories:

- **Promoting `experimental` behaviors to `latest`**: tail summary corrections (`correction`/`override`), decaying archive-miss feedback with quiet-turn `tau` recovery, and compaction-interval offload carry with 256-entry live-session tracking are available opt-in under `preset: "experimental"` pending paired live evaluation.
- **Fractional confidence weighting for inferred script reads**: deferred until labeled real-session shell/script traces quantify actual recall vs. noise.
- **Paired live `latest` vs. `experimental` vs. `paper-v1` benchmark report**: planned on representative long-horizon coding and data-analysis sessions (including `lightModel` presets).
- **Additional harness adapters, Tier 2 proxy & freeze exit**: mid-session freeze mode on Pi, migrating DSH notices to an ephemeral request-context hook once upstream `dsh` provides one, native Tier 1 adapters for additional open-hook harnesses (such as OpenCode), and a Tier 2 local API proxy + MCP integration with freeze pass-through exit for custom-`base_url` hosts, each promoted only after end-to-end validation against the target harness.

## Citation

If you use Penro Loop in your research or engineering work, please cite:

- Xiangjin Xie. *Penro Loop: The Endless Ascent Inside a Finite Context Window*. [arXiv:2612.27532](https://arxiv.org/abs/2612.27532), 2026.

```bibtex
@article{xie2026penroloop,
  title   = {Penro Loop: The Endless Ascent Inside a Finite Context Window},
  author  = {Xiangjin Xie},
  journal = {arXiv preprint arXiv:2612.27532},
  year    = {2026},
  url     = {https://arxiv.org/abs/2612.27532}
}
```
