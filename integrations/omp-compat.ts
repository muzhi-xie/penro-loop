import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const range = String.raw`(?:-\d+|L?\d+(?:(?:-|\.\.)(?:L?\d+)?|\+L?\d+)?)`;
// Only a comma list makes 20:40 a range rather than two separate suffixes.
const chunk = `(?:raw:)?(?:${range}|\\d+:\\d+)(?::raw)?`;
const selector = new RegExp(`:(?:raw|(?:raw:)?${range}(?::raw)?|${chunk}(?:,:?${chunk})+)$`, 'i');

// Only telemetry sees these paths. Prefer real filenames over ambiguous OMP syntax.
export function ompArguments<T extends object>(tool: string, args: T, cwd?: string) {
  if ((tool !== 'read' && tool !== 'grep') || !args || typeof args !== 'object' ||
      !('path' in args) || typeof args.path !== 'string') return args;
  const raw: string = args.path;
  const grep = tool === 'grep';
  const exists = (name: string) => existsSync(cwd ? resolve(cwd, name) : name);
  function target(name: string) {
    if (/^\s*[a-z][\w+.-]*:\/\//i.test(name)) return name;
    const bare = name.replace(selector, '');
    const exclusion = grep && /^\s*!/.test(name);
    if ((bare !== name || exclusion) && exists(name)) return name;
    return exclusion && (bare === name || !exists(bare)) ? '' : bare;
  }
  const path = grep && raw.includes(';')
    ? exists(raw) ? raw : raw.split(';').map(target).filter(Boolean).join(';')
    : target(raw);
  return path === raw ? args : { ...args, path };
}

export function ompToolArgs(args: Record<string, any>): Record<string, any> {
  if (args?.action !== 'find' && args?.action !== 'replace') return args;
  const inactive = args.action === 'find' ? 'changes' : 'queries';
  let result = args;
  if (Array.isArray(args[inactive])) {
    result = { ...args };
    delete result[inactive];
  }
  if (args.action === 'replace' && Array.isArray(args.changes)) {
    for (const [index, change] of args.changes.entries()) {
      if (change?.correction !== false && change?.override !== false) continue;
      if (result === args) result = { ...args };
      if (result.changes === args.changes) result.changes = args.changes.slice();
      const copy = { ...change };
      if (copy.correction === false) delete copy.correction;
      if (copy.override === false) delete copy.override;
      result.changes[index] = copy;
    }
  }
  return result;
}
