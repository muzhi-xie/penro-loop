import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRuntimeFile } from './anthropic-proxy.ts';
import { PENRO_TOOL_RE } from './anthropic-translate.ts';

export type ClaudeHookEvent = 'session-start' | 'pre-tool-use' | 'post-tool-use' | 'pre-compact' | 'post-compact';

export interface ClaudeHookInput {
  session_id?: string;
  tool_name?: string;
  tool_use_id?: string;
  tool_input?: unknown;
  tool_response?: unknown;
  is_error?: boolean;
  trigger?: string;
  custom_instructions?: string;
  compact_summary?: string;
  [key: string]: unknown;
}

export interface HookClientOptions {
  proxyUrl?: string;
  controlToken?: string;
  runtimeFile?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  usableWindow?: number;
  compactBlockRatio?: number;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim();
}

function isTextBlock(block: unknown) {
  return typeof block === 'string' || (isObject(block) && block.type === 'text' && typeof block.text === 'string');
}

function hasNonTextBlock(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasNonTextBlock);
  if (!isObject(value)) return false;
  return ('type' in value && !isTextBlock(value)) || Object.values(value).some(hasNonTextBlock);
}

function isPureTextResponse(response: unknown): boolean {
  if (typeof response === 'string') return true;
  if (Array.isArray(response)) return response.length > 0 && response.every(isTextBlock);
  if (!isObject(response) || response.structuredContent !== undefined) return false;
  if (Array.isArray(response.content)) return isPureTextResponse(response.content);
  return !hasNonTextBlock(response);
}

function visibleText(response: unknown): string {
  if (typeof response === 'string') return response;
  const blocks = isObject(response) ? response.content : response;
  return Array.isArray(blocks)
    ? blocks.map((block) => typeof block === 'string' ? block : block.text).join('\n')
    : JSON.stringify(response);
}

function connection(options: HookClientOptions) {
  // Keep credentials paired with the endpoint that supplied them.
  if (options.proxyUrl && options.controlToken) return { url: options.proxyUrl, token: options.controlToken };
  const { PENRO_PROXY_URL: url, PENRO_CONTROL_TOKEN: token, PENRO_RUNTIME_FILE } = process.env;
  if (url && token) return { url, token };
  const file = options.runtimeFile ?? PENRO_RUNTIME_FILE;
  if (file) return readRuntimeFile(file);
}

export async function handleClaudeHook(
  event: ClaudeHookEvent, input: ClaudeHookInput, options: HookClientOptions = {},
): Promise<Record<string, unknown>> {
  try {
    const runtime = connection(options);
    if (!runtime || !nonempty(runtime.url) || !nonempty(runtime.token)) return {};
    const base = runtime.url.replace(/\/+$/, '') + '/_penro/';
    const bearer = 'Bearer ' + runtime.token;
    const { fetchImpl = globalThis.fetch, timeoutMs = 2000 } = options;
    async function request(route: string, body?: Record<string, unknown>) {
      const headers: Record<string, string> = {};
      if (route !== 'health') headers.authorization = bearer;
      if (body) headers['content-type'] = 'application/json';
      const response = await fetchImpl(base + route, {
        method: body ? 'POST' : 'GET', headers, redirect: 'error',
        body: body ? JSON.stringify(body) : undefined,
        signal: fetchImpl === globalThis.fetch ? AbortSignal.timeout(timeoutMs) : undefined,
      });
      if (!response.ok) return;
      const data: unknown = await response.json();
      if (isObject(data)) return data;
    }
    async function control(route: string, body?: Record<string, unknown>) {
      if (fetchImpl === globalThis.fetch) return request(route, body);
      // Injected transports may ignore abort signals, including while reading JSON.
      let timer: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([request(route, body), new Promise<undefined>((done) => {
          timer = setTimeout(() => done(undefined), timeoutMs);
        })]);
      } finally {
        clearTimeout(timer);
      }
    }

    const { session_id: sessionId, tool_use_id: callId, tool_name: toolName, tool_response: response } = input;
    switch (event) {
      case 'session-start':
        if (await control('health')) {
          return { hookSpecificOutput: {
            hookEventName: 'SessionStart',
            additionalContext: 'Penro Loop is active via penro_context (MCP). Use action="find" to locate completed ' +
              'groups and action="replace" alone to fold obsolete work when worthwhile. Preserve the latest user ' +
              'request, exact facts, and unresolved work. Read originals via <penro_directory> for details.' +
              (nonempty(sessionId) ? ` Session ID: ${sessionId}.` : ''),
          } };
        }
        break;
      case 'pre-tool-use':
        if (typeof toolName === 'string' && PENRO_TOOL_RE.test(toolName) && nonempty(sessionId) && nonempty(callId))
          await control('bind-call', { sessionId, callId });
        break;
      case 'post-tool-use': {
        if (typeof toolName !== 'string' || !toolName.startsWith('mcp__') || PENRO_TOOL_RE.test(toolName)) break;
        if (!isPureTextResponse(response)) break;
        const text = visibleText(response);
        if (!text) break;
        const isError = input.is_error === true || (isObject(response) && response.isError === true);
        const data = await control('offload', { sessionId, callId, toolName, text, isError });
        if (data?.offloaded === true && typeof data.preview === 'string')
          return { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedMCPToolOutput: data.preview } };
        break;
      }
      case 'pre-compact': {
        if (input.trigger !== 'auto' || !nonempty(sessionId)) break;
        const data = await control('status?sessionId=' + encodeURIComponent(sessionId));
        const telemetry = data?.telemetry;
        const usage = isObject(telemetry) ? telemetry.lastUsage : undefined;
        const window = options.usableWindow ?? (
          typeof data?.usableWindow === 'number' && Number.isFinite(data.usableWindow) && data.usableWindow > 0
            ? data.usableWindow : 184_000
        );
        const ratio = options.compactBlockRatio ?? 0.85;
        if (!Number.isFinite(ratio) || ratio <= 0 || ratio >= 1) break;
        if (data?.frozen !== true && data?.conflicted !== true && data?.contextLimitError !== true &&
            data?.projectionActive !== false && data?.usageFresh !== false && isObject(usage) && typeof usage.input === 'number' &&
            usage.input < Math.floor(window * ratio))
          return { decision: 'block', reason: 'Penro Loop projected context is still below the compaction threshold.' };
        break;
      }
      case 'post-compact':
        await control('native-compact', nonempty(sessionId) ? { sessionId } : {});
        break;
    }
  } catch {
    // Hook failures must never interrupt the host.
  }
  return {};
}

export async function runClaudeHookCli(
  argv = process.argv.slice(2), stdin: NodeJS.ReadableStream = process.stdin,
  stdout: NodeJS.WritableStream = process.stdout, options: HookClientOptions = {},
): Promise<number> {
  let output = '{}';
  try {
    const [event, ...args] = argv;
    const config = { ...options };
    for (let i = 0; i < args.length; i += 2) {
      const value = args[i + 1];
      if (args[i] === '--runtime-file' && value) config.runtimeFile = value;
      else if (args[i] === '--usable-window' && Number.isSafeInteger(Number(value)) && Number(value) > 0)
        config.usableWindow = Number(value);
      else throw Error('Invalid hook option');
    }
    let raw = '';
    stdin.setEncoding('utf8');
    for await (const chunk of stdin) raw += chunk;
    const input: unknown = JSON.parse(raw);
    if (isObject(input)) output = JSON.stringify(await handleClaudeHook(event as ClaudeHookEvent, input, config));
  } catch {
    // Empty or malformed input is a no-op, even for SessionStart.
  }
  try {
    stdout.write(output + '\n');
  } catch {
    // The host may already have closed the pipe.
  }
  return 0;
}

function isEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    const invoked = realpathSync(resolve(process.argv[1]));
    const entry = realpathSync(fileURLToPath(import.meta.url));
    return process.platform === 'win32' ? invoked.toLowerCase() === entry.toLowerCase() : invoked === entry;
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  process.stdout.on('error', () => {});
  process.exitCode = await runClaudeHookCli();
}
