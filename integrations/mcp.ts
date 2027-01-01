import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { tool, parsePenroContextArgs } from '../src/tool.ts';

export interface McpServerOptions {
  proxyUrl: string;
  controlToken: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

class MethodNotFoundError extends Error {}

function failure(text: string) {
  return { isError: true, content: [{ type: 'text', text }] };
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function createMcpDispatcher(options: McpServerOptions) {
  const { proxyUrl, controlToken, fetchImpl = globalThis.fetch, timeoutMs = 15_000 } = options;
  const endpoint = proxyUrl.replace(/\/+$/, '') + '/_penro/tool';
  return async function dispatch(method: string, params?: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'initialize':
        return {
          protocolVersion: '2025-06-18', capabilities: { tools: {} },
          serverInfo: { name: 'penro-loop', version: '1.2.1' },
        };
      case 'ping': return {};
      case 'resources/list': return { resources: [] };
      case 'resources/templates/list': return { resourceTemplates: [] };
      case 'tools/list':
        return { tools: [{ name: 'penro_context', description: tool.description, inputSchema: tool.schema }] };
      case 'tools/call': {
        if (params?.name !== 'penro_context') return failure('Expected penro_context');
        let parsed: ReturnType<typeof parsePenroContextArgs>;
        try {
          parsed = parsePenroContextArgs(params.arguments);
        } catch (error) {
          return failure(error instanceof Error ? error.message : 'Invalid penro_context arguments');
        }
        const meta = object(params._meta) ? params._meta : undefined;
        const callId = meta?.['claudecode/toolUseId'] ?? meta?.toolUseId ?? meta?.callId;
        const sessionId = meta?.sessionId ?? meta?.threadId;
        const payload = parsed.action === 'find' ? { action: 'find', queries: parsed.queries, callId, sessionId }
          : { action: 'replace', changes: parsed.changes, callId, sessionId };
        const controller = new AbortController();
        let timer: NodeJS.Timeout;
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(Error('Proxy request timed out'));
          }, timeoutMs);
        });
        try {
          const response = await Promise.race([deadline, fetchImpl(endpoint, {
            method: 'POST', redirect: 'error', signal: controller.signal,
            headers: { authorization: 'Bearer ' + controlToken, 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          })]);
          const raw = await Promise.race([deadline, response.text()]);
          let data: unknown;
          try {
            data = JSON.parse(raw);
          } catch {
            return failure(raw || 'Invalid proxy response');
          }
          if (object(data) && response.ok && typeof data.text === 'string')
            return { content: [{ type: 'text', text: data.text }] };
          return failure(object(data) && typeof data.error === 'string' ? data.error : 'Proxy error ' + response.status);
        } catch (error) {
          if (controller.signal.aborted) return failure('Proxy request timed out');
          return failure(error instanceof Error ? error.message : 'Proxy unavailable');
        } finally {
          clearTimeout(timer!);
        }
      }
      default: throw new MethodNotFoundError('Method not found');
    }
  };
}

export async function serveStdioMcp(options: Partial<McpServerOptions> = {}) {
  let { proxyUrl, controlToken } = options;
  if (proxyUrl === undefined && controlToken === undefined) {
    proxyUrl = process.env.PENRO_PROXY_URL;
    controlToken = process.env.PENRO_CONTROL_TOKEN;
    const file = process.env.PENRO_RUNTIME_FILE;
    if (proxyUrl === undefined && controlToken === undefined && file) {
      const runtime = JSON.parse(readFileSync(file, 'utf8'));
      proxyUrl = runtime?.url;
      controlToken = runtime?.token;
    }
  }
  if (typeof proxyUrl !== 'string' || !proxyUrl.trim() || typeof controlToken !== 'string' || !controlToken.trim())
    throw Error('Configure PENRO_PROXY_URL and PENRO_CONTROL_TOKEN or PENRO_RUNTIME_FILE');
  const dispatch = createMcpDispatcher({ ...options, proxyUrl, controlToken });
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  function reply(id: unknown, fields: Record<string, unknown>) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...fields }) + '\n');
  }
  for await (const line of lines) {
    if (!line.trim()) continue;
    let request: unknown;
    try {
      request = JSON.parse(line);
    } catch {
      reply(null, { error: { code: -32700, message: 'Parse error' } });
      continue;
    }
    if (!object(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      reply(null, { error: { code: -32600, message: 'Invalid Request' } });
      continue;
    }
    if (request.id == null) continue;
    try {
      const result = await dispatch(request.method, object(request.params) ? request.params : undefined);
      reply(request.id, { result });
    } catch (error) {
      reply(request.id, { error: error instanceof MethodNotFoundError
        ? { code: -32601, message: 'Method not found' }
        : { code: -32603, message: 'Internal error' } });
    }
  }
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

if (isEntrypoint()) await serveStdioMcp();
