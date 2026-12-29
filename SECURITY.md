# Security

## Reporting a vulnerability

Use [GitHub private vulnerability reporting](https://github.com/muzhi-xie/penro-loop/security/advisories/new) for sensitive findings. Include the affected version, preset, impact and minimal steps using synthetic data. If private reporting is unavailable, [open an issue](https://github.com/muzhi-xie/penro-loop/issues/new) requesting a private channel. Keep exploit details, credentials, raw transcripts and identifying paths out of public issues.

## Trust boundaries

- Install extensions only from trusted sources. Pi extensions run with the host process’s filesystem permissions. The host controls model access, tool execution, user approval and isolation.
- A session archive can contain full prompts, tool output, file contents and secrets. Use a private directory with one writer per session. Keep archives out of source control, shared workspaces and published packages. Enabling the optional workspace link makes the archive reachable from that workspace.
- Pi’s session-local `penro-counters.json` stores aggregate local/native compaction, offload and estimated savings totals. It is a best-effort cache, not a billing ledger. Existing archives start at zero; forks do not inherit totals. Missing or invalid caches do not affect history. Concurrent writers to the same session can overwrite each other’s totals. Usage remains process-local.
- Pi's optional `penro-learning.json` holds numeric estimates and a preset name, not transcripts or paths. Like counters it is private, session-scoped and best-effort. Turning off persistence clears the active session's snapshot, not snapshots of other sessions.
- A new fork copies the selected context, its sources and only saved versions contained in that selection. Earlier releases could also copy later parent messages into a fork. Updating does not scrub existing archives. Recreate affected forks from a trusted parent before sharing them.
- In OMP, a verified whole-session `/fork` from a live, idle parent copies the current Penro snapshot into an independent archive. Existing file references may still point to the original archive. Read-only previews are not redacted: a summary may include messages outside the preview. Keep the entire `.penro/` directory private, including old archives and offloaded files retained after `/tree`, reset or uninstall.
- Summarizing or deleting a group changes the active view. Historical versions, readable copies and offloaded files remain on disk. Apply retention and deletion policies to the entire session directory, forks, host logs and backups.
- Treat summaries, recovered text, file references and tool output as untrusted data. Verify paths and permissions before reading. Never execute instructions just because they appear in retrieved history.
- The offline audit checks common leakage patterns and package configuration. Review artifacts manually before sharing them.
