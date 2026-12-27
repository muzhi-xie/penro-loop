import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from 'node:child_process';
import { pathToFileURL } from 'node:url';

type PythonCmd = { readonly command: string; readonly prefix: readonly string[] };

let cached: PythonCmd | undefined;

function candidates(): PythonCmd[] {
  const override = process.env.PENRO_PYTHON?.trim();
  if (override) return [{ command: override, prefix: [] }];
  return process.platform === 'win32'
    ? [
        { command: 'python', prefix: [] },
        { command: 'py', prefix: ['-3'] },
        { command: 'python3', prefix: [] },
      ]
    : [
        { command: 'python3', prefix: [] },
        { command: 'python', prefix: [] },
      ];
}

export function resolvePython(): PythonCmd {
  if (cached && !process.env.PENRO_PYTHON) return cached;
  for (const candidate of candidates()) {
    const check = spawnSync(
      candidate.command,
      [...candidate.prefix, '-c', 'import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)'],
      { stdio: 'ignore' },
    );
    if (!check.error && check.status === 0) {
      if (!process.env.PENRO_PYTHON) cached = candidate;
      return candidate;
    }
  }
  throw new Error('Python 3 is required (set PENRO_PYTHON to specify an interpreter).');
}

export function runPython(args: readonly string[], options?: Omit<SpawnSyncOptionsWithStringEncoding, 'encoding'>) {
  const py = resolvePython();
  return spawnSync(py.command, [...py.prefix, ...args], { ...options, encoding: 'utf8' });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const py = resolvePython();
  const res = spawnSync(py.command, [...py.prefix, ...process.argv.slice(2)], { stdio: 'inherit' });
  if (res.error) throw res.error;
  process.exit(res.status ?? 1);
}
