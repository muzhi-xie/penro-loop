import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { estimateTextTokens as tokens } from './measure.ts';
import { POLICY_PRIORS, measuredPreviewFloorBase } from './context-policy.ts';
import { buildToolIngressPreviewDetails, classifyToolOutput } from './tool-ingress.ts';
import type { UnifiedExpectedValueEngine } from './engine.ts';

export interface ToolOutput {
  toolName: string;
  text: string;
  path?: string;
  command?: string;
  isError?: boolean;
}
export function offload(
  engine: UnifiedExpectedValueEngine,
  root: string,
  prefix: string,
  workspace: string,
  event: ToolOutput,
) {
  const { toolName, text, path = '', command = '' } = event;
  if (['penro_context', 'edit', 'write'].includes(toolName)) return;
  const read = toolName === 'read';
  if (read && path) {
    const target = resolve(workspace, path.replace(/^@/, ''));
    if (
      target.startsWith(root + sep) ||
      (existsSync(target) && realpathSync(target).startsWith(realpathSync(root) + sep))
    )
      return;
  }
  const rawCmd = typeof command === 'string' ? command : '';
  const cmdForMatch = engine.preset === 'paper-v1' ? rawCmd : rawCmd.replaceAll('\\', '/');
  const rootPosix = root.replaceAll('\\', '/').replace(/\/$/, '');
  const archive =
    toolName === 'bash' &&
    (/(?:^|[\s"'=:/])(?:\.penro\/(?:[^/\s]+\/)?(?:history\.txt|catalog\/)|tool-out\/)/.test(cmdForMatch) ||
      (engine.preset !== 'paper-v1' && cmdForMatch.includes(rootPosix + '/')) ||
      rawCmd.includes(root + sep));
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
