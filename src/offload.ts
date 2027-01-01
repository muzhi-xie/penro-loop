import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { estimateTextTokens as tokens } from './measure.ts';
import { POLICY_PRIORS, measuredPreviewFloorBase } from './context-policy.ts';
import { isDirectRead, isShellTool, readTargets } from './read-targets.ts';
import { buildToolIngressPreviewDetails, classifyToolOutput } from './tool-ingress.ts';
import type { UnifiedExpectedValueEngine } from './engine.ts';

export interface ToolOutput {
  toolName: string;
  text: string;
  path?: string;
  command?: string;
  isError?: boolean;
}

const offloadSkippedTools = new Set([
  'penro_context',
  'penro_find',
  'penro_replace',
  'edit',
  'edit_file',
  'write',
  'write_file',
  'replace_file',
]);

function isWithinRoot(candidate: string, base: string): boolean {
  const norm = (p: string) => {
    const s = process.platform === 'win32' ? p.toLowerCase() : p;
    return s.length > sep.length && s.endsWith(sep) ? s.slice(0, -sep.length) : s;
  };
  const a = norm(candidate);
  const b = norm(base);
  return a === b || a.startsWith(b.endsWith(sep) ? b : b + sep);
}

// @signpost offload-tool-classification
// Reuse the shared read/shell tool classifiers on non-frozen presets so custom SPI, MCP, and
// cross-host file readers (such as read_file or view_file) keep the direct-read cap and archive
// reread bypass instead of being truncated at the lower shell-output ingress threshold.
export function offload(
  engine: UnifiedExpectedValueEngine,
  root: string,
  prefix: string,
  workspace: string,
  event: ToolOutput,
) {
  const { toolName, text, path = '', command = '' } = event;
  const paper = engine.preset === 'paper-v1';
  const rawCmd = typeof command === 'string' ? command : '';
  let read = false;
  let archive = false;
  if (paper) {
    if (['penro_context', 'edit', 'write'].includes(toolName)) return;
    read = toolName === 'read';
    if (read && path) {
      const target = resolve(workspace, path.replace(/^@/, ''));
      if (
        target.startsWith(root + sep) ||
        (existsSync(target) && realpathSync(target).startsWith(realpathSync(root) + sep))
      )
        return;
    }
    archive =
      toolName === 'bash' &&
      (/(?:^|[\s"'=:/])(?:\.penro\/(?:[^/\s]+\/)?(?:history\.txt|catalog\/)|tool-out\/)/.test(rawCmd) ||
        rawCmd.includes(root + sep));
  } else {
    const normalized = typeof toolName === 'string' ? toolName.trim().toLowerCase() : '';
    if (offloadSkippedTools.has(normalized)) return;
    read = isDirectRead(normalized);
    const rawPath = typeof path === 'string' ? path : '';
    if (read && rawPath) {
      const target = resolve(workspace, rawPath.replace(/^@/, ''));
      if (isWithinRoot(target, root)) return;
      if (existsSync(target) && existsSync(root)) {
        try {
          if (isWithinRoot(realpathSync(target), realpathSync(root))) return;
        } catch {
          // Ignore broken symlink races and fall back to normal ingress handling.
        }
      }
    }
    archive =
      isShellTool(normalized) &&
      rawCmd.length > 0 &&
      readTargets(normalized, JSON.stringify({ command: rawCmd }), root).length > 0;
  }
  const base = read || archive ? POLICY_PRIORS.DEFAULT_READ_HARD_CAP : engine.getBashIngressThresholdTokens();
  const threshold = event.isError ? Math.max(POLICY_PRIORS.ERROR_INGRESS_FLOOR_TOKENS, base) : base;
  const total = tokens(text),
    large = text.length > 200000;
  if (!large && total <= threshold) return;
  const output = classifyToolOutput(text, path);
  for (let i = 1; ; i++) {
    const name = join('tool-out', 't' + String(i).padStart(2, '0') + '.' + output.format);
    const file = join(root, name),
      ref = join(prefix, name);
    if (existsSync(file)) continue;
    const { preview, contentPreview } = buildToolIngressPreviewDetails(text, ref, total, output);
    const size = tokens(preview),
      body = tokens(contentPreview);
    if (size >= total) return;
    if (
      !large &&
      !read &&
      !archive &&
      (total < 2 * measuredPreviewFloorBase(size, body) ||
        !engine.shouldOffloadBashIngress(total, size, body))
    )
      return;
    try {
      writeFileSync(file, text, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
    engine.recordBashIngressOffload(total - size, ref);
    return { preview, file, savedTokens: total - size };
  }
}
