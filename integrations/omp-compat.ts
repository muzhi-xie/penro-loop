const range = String.raw`(?:-\d+|L?\d+(?:(?:-|\.\.)(?:L?\d+)?|\+L?\d+)?)`;
// Only a comma list makes 20:40 a range rather than two separate suffixes.
const chunk = `(?:raw:)?(?:${range}|\\d+:\\d+)(?::raw)?`;
const selector = new RegExp(`:(?:raw|(?:raw:)?${range}(?::raw)?|${chunk}(?:,:?${chunk})+)$`, 'i');

function stripSelector(path: string) {
  return /^\s*[a-z][\w+.-]*:\/\//i.test(path) ? path : path.replace(selector, '');
}

export function ompArguments(tool: string, args: any) {
  if ((tool !== 'read' && tool !== 'grep') || typeof args?.path !== 'string') return args;
  const path = tool === 'grep' ? args.path.replace(/[^;]+/g, stripSelector) : stripSelector(args.path);
  return path === args.path ? args : { ...args, path };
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
