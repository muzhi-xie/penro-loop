import type { Host } from './pi-common.ts';

const range = String.raw`(?:-\d+|L?\d+(?:(?:-|\.\.)(?:L?\d+)?|\+L?\d+)?)`;
// Only a comma list makes 20:40 a range rather than two separate suffixes.
const chunk = `(?:raw:)?(?:${range}|\\d+:\\d+)(?::raw)?`;
const selector = new RegExp(`:(?:raw|(?:raw:)?${range}(?::raw)?|${chunk}(?:,:?${chunk})+)$`, 'i');

// Only telemetry sees these paths. Replay must not probe today's filesystem for yesterday's literal names.
export function ompArguments<T extends object>(tool: string, args: T, details?: Host) {
  if ((tool !== 'read' && tool !== 'grep') || !args || typeof args !== 'object' ||
      !('path' in args) || typeof args.path !== 'string') return args;
  const raw: string = args.path;
  const grep = tool === 'grep';
  const source = details?.meta?.source;
  const resolved = grep ? details?.searchPath : details?.resolvedPath ?? (source?.type === 'path' && source.value);
  const files = grep && Array.isArray(details?.files) && (raw.includes(';') || raw.startsWith('!'))
    ? new Set(details.files) : undefined;
  const literal = (name: string) => files?.has(name) || name === resolved ||
    (typeof resolved === 'string' && resolved.replaceAll('\\', '/').endsWith('/' + name.replaceAll('\\', '/')));
  function target(name: string) {
    if (/^\s*[a-z][\w+.-]*:\/\//i.test(name)) return name;
    const bare = name.replace(selector, '');
    const exclusion = grep && /^\s*!/.test(name);
    if ((bare !== name || exclusion) && literal(name)) return name;
    return exclusion && !literal(bare) ? '' : bare;
  }
  const path = grep && raw.includes(';')
    ? literal(raw) ? raw : raw.split(';').map(target).filter(Boolean).join(';')
    : target(raw);
  return path === raw ? args : { ...args, path };
}

export function ompTools(pi: Host) {
  let suspended: { session: string; agent: Host; grants: Set<string> } | undefined;
  // OMP adjusts these two tools on model changes independently of user grants.
  const grants = (tools: string[]) => tools.filter(name => name !== 'think' && name !== 'video_read');

  function unavailable(ctx: Host) {
    // Cursor Direct dispatches MCP calls during streaming, before we can verify a solo call.
    if (ctx.model?.api === 'cursor-agent')
      return 'penro_context is unavailable on Cursor Direct. Continue without it or switch models before retrying.';
    if (!pi.getActiveTools().includes('penro_context'))
      return 'penro_context is unavailable because OMP has not enabled it in this session. Continue without retrying.';
  }

  async function reconcile(ctx: Host, event?: string) {
    // A switch can expose the previous model before the target's first agent start.
    if (event === 'session_switch' || event === 'session_branch') {
      suspended = undefined;
      return;
    }
    if (event === 'session_start') suspended = undefined;
    const cursor = ctx.model?.api === 'cursor-agent';
    if (!cursor && !suspended) return;
    const tools: string[] = pi.getActiveTools();
    const session = ctx.sessionManager.getSessionId();
    if (tools.includes('penro_context')) {
      suspended = undefined;
      if (!cursor) return;
      const rest = tools.filter(name => name !== 'penro_context');
      const previous = { session, agent: ctx.agent, grants: new Set(grants(rest)) };
      await pi.setActiveTools(rest);
      suspended = previous;
    } else if (suspended) {
      const previous = suspended;
      const current = grants(tools);
      if (session !== previous.session || ctx.agent !== previous.agent ||
          current.length !== previous.grants.size || current.some(name => !previous.grants.has(name))) {
        suspended = undefined;
      } else if (!cursor && ctx.model) {
        suspended = undefined;
        await pi.setActiveTools([...tools, 'penro_context']);
      }
    }
  }
  return { unavailable, reconcile };
}

export function ompToolArgs(api: string | undefined, args: Host): Host {
  if (api !== 'openai-codex-responses' || (args?.action !== 'find' && args?.action !== 'replace')) return args;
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
