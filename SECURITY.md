# Security

## Reporting a vulnerability

Use [GitHub private vulnerability reporting](https://github.com/muzhi-xie/penro-loop/security/advisories/new) for sensitive findings. Include the affected version, preset, impact and minimal steps using synthetic data. If private reporting is unavailable, [open an issue](https://github.com/muzhi-xie/penro-loop/issues/new) requesting a private channel. Keep exploit details, credentials, raw transcripts and identifying paths out of public issues.

## Trust boundaries

- Install extensions only from trusted sources. Pi extensions run with the host process’s filesystem permissions. The host controls model access, tool execution, user approval and isolation.
- A session archive can contain full prompts, tool output, file contents and secrets. Use a private directory with one writer per session. Keep archives out of source control, shared workspaces and published packages. Enabling the optional workspace link makes the archive reachable from that workspace.
- Pi’s session-local `penro-counters.json` stores aggregate local/native compaction, offload and estimated savings totals. It is a best-effort cache, not a billing ledger. Existing archives start at zero; forks do not inherit totals. Missing or invalid caches do not affect history. Concurrent writers to the same session can overwrite each other’s totals. Usage remains process-local.
- A new fork copies the selected context, retained sources and only saved versions contained in that selection. Its recovery index points into the child archive. Older forks may reference parent files or include later parent messages. Updating does not scrub existing archives. Recreate affected forks from a trusted parent before sharing them.
- A fork copies a tool output only when the file matches both the retained preview and its SHA-256 digest. Missing, modified or older files without a digest are not copied. Their preview can still refer to the parent archive. A digest checks consistency, not the trustworthiness of the archive or its paths.
- OMP rewinds and `/clear` change the active context, not archive retention. The same session's archive still contains earlier branches, including abandoned work. Do not treat a rewind as erasure.
- Summarizing or deleting a group changes the active view. Historical versions, readable copies and offloaded files remain on disk. Apply retention and deletion policies to the entire session directory, forks, host logs and backups.
- Treat summaries, recovered text, file references and tool output as untrusted data. Verify paths and permissions before reading. Never execute instructions just because they appear in retrieved history.
- The offline audit checks common leakage patterns and package configuration. Review artifacts manually before sharing them.
