#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync, linkSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  createAnthropicProxy, readRuntimeFile, writeRuntimeFile, type RuntimeFile,
} from './anthropic-proxy.ts';
import type { ClaudeHookEvent } from './claude-hooks.ts';

const entry = fileURLToPath(import.meta.url);
const extension = entry.endsWith('.ts') ? '.ts' : '.js';
const manifestPath = '.claude-plugin/plugin.json';
const defaultPlugin = () => join(homedir(), '.claude', 'skills', 'penro-loop');
const defaultState = () => join(homedir(), '.penro-proxy');
const defaultSettings = () => join(homedir(), '.claude', 'settings.json');
const json = (data: unknown) => JSON.stringify(data, null, 2) + '\n';
const quote = (path: string) => "'" + path.replaceAll("'", "'\\''") + "'";

export interface PluginBuildOptions {
  nodePath?: string;
  cliEntryPath?: string;
  mcpEntryPath: string;
  hooksEntryPath: string;
  runtimeFile: string;
  version?: string;
}

export function generatePluginFiles(options: PluginBuildOptions): Record<string, string> {
  const { nodePath = process.execPath, cliEntryPath, mcpEntryPath, hooksEntryPath, runtimeFile, version = '1.2.1' } = options;
  const cli = cliEntryPath ? `${quote(nodePath)} ${quote(cliEntryPath)}` : 'penro-claude';
  const proxy = (action: string) => `${cli} proxy ${action} --runtime-file ${quote(runtimeFile)}`;
  const selected = (action: string) => proxy(action) + ' --session-id <session-id>';
  const selection = 'Replace <session-id> with the Session ID from SessionStart. ' +
    'If missing, list sessions with `' + proxy('status') + '` first.';
  function hook(event: ClaudeHookEvent, matcher?: string) {
    const command = [quote(nodePath), quote(hooksEntryPath), event, '--runtime-file', quote(runtimeFile)].join(' ');
    return [{ matcher, hooks: [{ type: 'command', command, timeout: 5 }] }];
  }
  return {
    [manifestPath]: json({
      name: 'penro-loop', version,
      description: 'Cache-economic context self-management for Claude Code via local chaining proxy and MCP.',
      author: { name: 'Penro Loop' }, repository: 'https://github.com/muzhi-xie/penro-loop',
      license: 'Apache-2.0', keywords: ['context-management', 'kv-cache', 'mcp', 'claude-code'],
      mcpServers: './.mcp.json',
    }),
    '.mcp.json': json({
      penro: { command: nodePath, args: [mcpEntryPath], env: { PENRO_RUNTIME_FILE: runtimeFile } },
    }),
    'hooks/hooks.json': json({ hooks: {
      SessionStart: hook('session-start'),
      PreToolUse: hook('pre-tool-use', 'mcp__.*__penro_context'),
      PostToolUse: hook('post-tool-use', 'mcp__.*'),
      PreCompact: hook('pre-compact', ''),
      PostCompact: hook('post-compact', ''),
    } }),
    'commands/penro.md': `---
description: Inspect or control the Penro Loop proxy for this session
---

For /penro, use status by default. Run only the requested command from this list
and report the result. ${selection}

- \`${selected('status')}\`
- \`${selected('freeze')}\`
- \`${selected('unfreeze')}\`
- \`${selected('preset latest')}\` (replace latest with paper-v1 or experimental if requested)
- \`${proxy('doctor')}\`

Request: $ARGUMENTS
`,
    'skills/penro-loop/SKILL.md': `---
name: penro-loop
description: Manage long Claude Code sessions and recover archived work with Penro Loop.
---

Use \`penro_context\` with \`action="find"\` and queries to locate completed groups.
When folding obsolete work is worthwhile, call \`action="replace"\` with changes alone
after all other tools finish. Preserve exact facts, the latest request and open tasks.
Read originals via \`<penro_directory>\` whenever a detail needs verification.
${selection}
Use \`${selected('status')}\` to inspect this session.
Use \`${selected('freeze')}\` to pause edits and offloading before exit.
Resume with \`${selected('unfreeze')}\`. Change presets with \`${selected('preset latest')}\`.
`,
    'README.md': `# Penro Loop for Claude Code

Run \`penro-claude install\` to generate the plugin. Use \`penro-claude run\` for a
single session, or start a persistent proxy with \`penro-claude proxy start\`.
For persistent routing, pass a fixed \`--port\` to \`proxy start\` so the URL stays
the same across restarts. Then run
\`penro-claude install --write-settings\`. Launch each session with
\`claude --plugin-dir ~/.claude/skills/penro-loop\` (use your chosen plugin directory)
to load the MCP tools and hooks. Alternatively, \`penro-claude run\` supplies
\`--plugin-dir\` automatically and reuses the running proxy.

Check \`penro-claude proxy status\`. Pause with \`penro-claude proxy freeze\` and
resume with \`penro-claude proxy unfreeze\`. Run \`penro-claude uninstall\` to stop
the proxy, remove the plugin and restore the previous base URL if it still points to the proxy.
`,
  };
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function readSettings(path: string): { env?: Record<string, unknown> } {
  if (!existsSync(path)) return {};
  const settings: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!object(settings) || (settings.env !== undefined && !object(settings.env)))
    throw Error('Expected a settings object with an optional env object');
  return settings;
}

function settingsUrl(path: string) {
  try {
    const value = readSettings(path).env?.ANTHROPIC_BASE_URL;
    if (typeof value === 'string') return value;
  } catch {
    // An unreadable settings file does not override the environment.
  }
}

function originOf(value: string): string {
  const url = URL.parse(value);
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:'))
    throw Error('Expected an HTTP or HTTPS URL');
  return url.origin;
}

function endpoint(value: string) {
  return originOf(value) + new URL(value).pathname.replace(/\/+$/, '');
}

function sanitizeDisplayUrl(value: string): string {
  const url = new URL(value);
  url.username = url.password = url.search = url.hash = '';
  return url.pathname === '/' && !value.split(/[?#]/, 1)[0].endsWith('/') ? url.origin : url.href;
}

function sameEndpoint(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  try {
    return endpoint(a) === endpoint(b);
  } catch {
    return false;
  }
}

function canonicalUpstream(value: string): string {
  const url = URL.parse(value);
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:'))
    throw Error('Expected an HTTP or HTTPS URL');
  return [url.origin, url.pathname.replace(/\/+$/, ''), url.search, url.username, url.password, url.hash].join('\0');
}

function hashUpstream(value: string): string {
  return createHash('sha256').update(canonicalUpstream(value)).digest('hex');
}

function sameConfiguredUrl(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  try {
    return canonicalUpstream(a) === canonicalUpstream(b);
  } catch {
    return false;
  }
}

function settingsMatchProxy(configuredUrl: string | undefined, runtime: RuntimeFile | undefined) {
  if (!runtime || !configuredUrl) return null;
  return sameEndpoint(configuredUrl, runtime.url);
}

export function resolveUpstreamUrl(options: {
  upstreamUrl?: string; settingsPath?: string; env?: NodeJS.ProcessEnv; currentProxyUrl?: string;
} = {}): string {
  const { upstreamUrl, settingsPath = defaultSettings(), env = process.env, currentProxyUrl } = options;
  const currentOrigin = currentProxyUrl && originOf(currentProxyUrl);
  const candidates = [upstreamUrl, env.PENRO_UPSTREAM_URL, settingsUrl(settingsPath),
    env.ANTHROPIC_BASE_URL, 'https://api.anthropic.com'];
  for (const [index, candidate] of candidates.entries()) {
    if (candidate === undefined) continue;
    if (originOf(candidate) !== currentOrigin) return candidate;
    if (index === 0) throw Error('The upstream URL cannot point to the current proxy');
  }
  throw Error('No upstream URL distinct from the proxy');
}

export interface InstallOptions {
  pluginDir?: string;
  stateDir?: string;
  settingsPath?: string;
  nodePath?: string;
  cliEntryPath?: string;
  mcpEntryPath?: string;
  hooksEntryPath?: string;
  runtimeFile?: string;
  writeSettings?: boolean;
  proxyUrl?: string;
}

interface InstallState {
  pluginDir: string;
  runtimeFile: string;
  settingsModified: boolean;
  settingsPath?: string;
  previousBaseUrl?: unknown;
  hadBaseUrl?: boolean;
  installedBaseUrl?: string;
}

function installState(dir: string): InstallState | undefined {
  const path = join(dir, 'install-state.json');
  if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8'));
}

function atomicWrite(path: string, contents: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = path + '.' + randomBytes(12).toString('hex');
  try {
    writeFileSync(temp, contents, { mode: 0o600, flag: 'wx' });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

function isPlugin(dir: string) {
  try {
    return JSON.parse(readFileSync(join(dir, manifestPath), 'utf8')).name === 'penro-loop';
  } catch {
    return false;
  }
}

function requirePlugin(dir: string) {
  if (!isPlugin(dir)) throw Error('Refusing to modify a directory without a penro-loop plugin manifest');
}

function pluginFiles(runtimeFile: string, options: InstallOptions = {}) {
  return generatePluginFiles({
    nodePath: options.nodePath, cliEntryPath: options.cliEntryPath ?? entry, runtimeFile,
    mcpEntryPath: options.mcpEntryPath ?? join(dirname(entry), 'mcp' + extension),
    hooksEntryPath: options.hooksEntryPath ?? join(dirname(entry), 'claude-hooks' + extension),
  });
}

export function installClaudePlugin(options: InstallOptions = {}) {
  const stateDir = resolve(options.stateDir ?? defaultState());
  const prior = installState(stateDir);
  const pluginDir = resolve(options.pluginDir ?? defaultPlugin());
  const runtimeFile = resolve(options.runtimeFile ?? join(stateDir, 'runtime.json'));
  const settingsPath = resolve(options.settingsPath ?? prior?.settingsPath ?? defaultSettings());
  const files = pluginFiles(runtimeFile, options);
  if (existsSync(pluginDir) && readdirSync(pluginDir).length) requirePlugin(pluginDir);
  let state: InstallState = { ...prior, pluginDir, runtimeFile, settingsModified: prior?.settingsModified ?? false };
  let updated: string | undefined;
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  if (options.writeSettings) {
    if (prior?.settingsModified && prior.settingsPath !== settingsPath)
      throw Error('Uninstall before modifying a different settings file');
    const proxyUrl = options.proxyUrl ?? (existsSync(runtimeFile) ? readRuntimeFile(runtimeFile).url : undefined);
    if (!proxyUrl) throw Error('Start the proxy or provide --proxy-url before writing settings');
    endpoint(proxyUrl);
    const settings = readSettings(settingsPath);
    const backup = join(stateDir, 'settings.backup.json');
    if (!prior?.settingsModified) {
      if (existsSync(settingsPath)) atomicWrite(backup, readFileSync(settingsPath, 'utf8'));
      else rmSync(backup, { force: true });
    }
    const original = settings.env;
    state = {
      ...state, settingsModified: true, settingsPath, installedBaseUrl: proxyUrl,
      hadBaseUrl: prior?.hadBaseUrl ?? Object.hasOwn(original ?? {}, 'ANTHROPIC_BASE_URL'),
      previousBaseUrl: prior?.settingsModified ? prior.previousBaseUrl : original?.ANTHROPIC_BASE_URL,
    };
    settings.env ??= {};
    settings.env.ANTHROPIC_BASE_URL = proxyUrl;
    updated = json(settings);
  }
  for (const [name, contents] of Object.entries(files)) atomicWrite(join(pluginDir, name), contents);
  // Record the undo information before publishing the settings change.
  atomicWrite(join(stateDir, 'install-state.json'), json(state));
  if (updated !== undefined) atomicWrite(settingsPath, updated);
  return { pluginDir, runtimeFile, files: Object.keys(files), settingsModified: state.settingsModified };
}

export interface UninstallOptions {
  pluginDir?: string;
  stateDir?: string;
  settingsPath?: string;
  stopProxy?: boolean;
  runtimeFile?: string;
  fetchImpl?: typeof fetch;
  shutdownTimeoutMs?: number;
}

async function stopRuntime(path: string, fetchImpl: typeof fetch, timeoutMs = 2000): Promise<boolean> {
  const runtime = await withLock(path + '.lock', () => {
    if (!existsSync(path)) return;
    const current = runtimeAt(path);
    if (!current) throw Error('Invalid proxy runtime');
    return current;
  });
  if (!runtime) return false;
  const address = URL.parse(runtime.url);
  if (runtime.pid < 1 || !runtime.token.trim() || !address ||
      !['http:', 'https:'].includes(address.protocol) || address.username || address.password || address.search || address.hash)
    throw Error('Invalid proxy runtime');
  const deadline = Date.now() + timeoutMs;
  const signal = AbortSignal.timeout(timeoutMs);
  const timeout = Error('Proxy did not shut down within timeout');
  const base = runtime.url.replace(/\/+$/, '') + '/_penro/';
  async function request(route: string, init?: RequestInit) {
    let timer: NodeJS.Timeout | undefined;
    try {
      const response = fetchImpl(base + route, { ...init, redirect: 'manual', signal });
      if (fetchImpl === globalThis.fetch) return await response;
      // Custom transports can ignore cancellation. Share the original deadline across probes.
      return await Promise.race([response, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(timeout), Math.max(0, deadline - Date.now()));
      })]);
    } catch (error) {
      if (error === timeout || signal.aborted || Date.now() >= deadline) throw timeout;
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }
  const response = await request('shutdown', {
    method: 'POST', headers: { authorization: 'Bearer ' + runtime.token },
  });
  if (!response) {
    await removeOwnedRuntime(path, runtime);
    return false;
  }
  if (!response.ok) throw Error('Failed to stop proxy: HTTP ' + response.status);
  // Any HTTP reply still means the port is reachable, even a failing health check.
  while (Date.now() < deadline) {
    if (!await request('health')) {
      await removeOwnedRuntime(path, runtime);
      return true;
    }
    await delay(Math.min(25, Math.max(0, deadline - Date.now())));
  }
  throw timeout;
}

export async function uninstallClaudePlugin(options: UninstallOptions = {}) {
  const stateDir = resolve(options.stateDir ?? defaultState());
  const state = installState(stateDir);
  const pluginDir = resolve(options.pluginDir ?? state?.pluginDir ?? defaultPlugin());
  const settingsPath = resolve(options.settingsPath ?? state?.settingsPath ?? defaultSettings());
  const removedPlugin = existsSync(pluginDir);
  if (removedPlugin) requirePlugin(pluginDir);
  const runtimeFile = options.runtimeFile ?? state?.runtimeFile ?? join(stateDir, 'runtime.json');
  const stoppedProxy = options.stopProxy !== false &&
    await stopRuntime(runtimeFile, options.fetchImpl ?? globalThis.fetch, options.shutdownTimeoutMs);
  const backup = join(stateDir, 'settings.backup.json');
  let restoredSettings = false;
  if (state?.settingsModified && state.settingsPath === settingsPath && existsSync(settingsPath)) {
    const settings = readSettings(settingsPath);
    const current = settings.env?.ANTHROPIC_BASE_URL;
    if (settings.env && sameConfiguredUrl(typeof current === 'string' ? current : undefined, state.installedBaseUrl)) {
      if (state.hadBaseUrl) settings.env.ANTHROPIC_BASE_URL = state.previousBaseUrl;
      else {
        delete settings.env.ANTHROPIC_BASE_URL;
        if (!Object.keys(settings.env).length && !readSettings(backup).env) delete settings.env;
      }
      atomicWrite(settingsPath, json(settings));
      restoredSettings = true;
    }
  }
  if (removedPlugin) rmSync(pluginDir, { recursive: true, force: true });
  if (!state?.settingsModified || state.settingsPath === settingsPath) {
    rmSync(join(stateDir, 'install-state.json'), { force: true });
    if (state?.settingsModified) rmSync(backup, { force: true });
  }
  return { removedPlugin, restoredSettings, stoppedProxy };
}

const usage = `Usage: penro-claude <command>
  install [--plugin-dir DIR] [--state-dir DIR] [--write-settings] [--proxy-url URL]
  uninstall [--plugin-dir DIR] [--state-dir DIR]
  run [--upstream URL] [--plugin-dir DIR] [--state-dir DIR] [-- <claude args...>]
  proxy serve|start [--port N] [--upstream URL] [--storage-dir DIR] [--runtime-file FILE]
                    [--context-window N] [--reserve-tokens N] [--workspace DIR]
  proxy stop [--runtime-file FILE]
  proxy status|freeze|unfreeze [--session-key K | --session-id ID] [--runtime-file FILE]
  proxy preset <paper-v1|latest|experimental> [--session-key K | --session-id ID] [--runtime-file FILE]
  proxy doctor [--plugin-dir DIR] [--runtime-file FILE] [--settings FILE]

For install --write-settings, use a fixed --port with proxy start so the URL stays the same across restarts.
Launch with claude --plugin-dir <pluginDir> to load MCP tools and hooks, or use penro-claude run
to load the plugin automatically and reuse the running proxy.
`;

interface CliDependencies {
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  fetchImpl?: typeof fetch;
  shutdownTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  stateDir?: string;
  pluginDir?: string;
  settingsPath?: string;
}

function parseOptions(args: string[]) {
  const string = { type: 'string' } as const;
  return parseArgs({
    args, allowPositionals: true, options: {
      'plugin-dir': string, 'state-dir': string, settings: string, 'runtime-file': string,
      'write-settings': { type: 'boolean' }, 'proxy-url': string, port: string, upstream: string,
      'storage-dir': string, 'context-window': string, 'reserve-tokens': string, workspace: string,
      'session-id': string, 'session-key': string, help: { type: 'boolean', short: 'h' },
    },
  });
}

type Flags = ReturnType<typeof parseOptions>['values'];

function integer(value: string | undefined, name: string) {
  if (value === undefined) return;
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number)) throw Error('Invalid --' + name);
  return number;
}

function runtimeAt(path: string) {
  try {
    const runtime = readRuntimeFile(path);
    if (typeof runtime.url === 'string' && typeof runtime.token === 'string' && runtime.token &&
        Number.isSafeInteger(runtime.pid) &&
        (runtime.upstreamHash === undefined || typeof runtime.upstreamHash === 'string')) return runtime;
  } catch {
    // A missing or stale runtime can be replaced by start.
  }
}

async function healthy(runtime: RuntimeFile | undefined, fetchImpl: typeof fetch, timeout = 2000) {
  if (!runtime) return false;
  try {
    const response = await fetchImpl(runtime.url + '/_penro/health', {
      redirect: 'error', signal: AbortSignal.timeout(timeout),
    });
    return response.status === 200;
  } catch {
    return false;
  }
}

function isVanished(error: unknown) {
  const err = error as NodeJS.ErrnoException | undefined;
  return err?.code === 'ENOENT' || err?.code === 'ESTALE' || err?.errno === -116;
}

function statOrMissing(path: string) {
  try {
    return statSync(path, { bigint: true, throwIfNoEntry: false });
  } catch (error) {
    if (!isVanished(error)) throw error;
  }
}

function unlinkQuiet(path: string) {
  try {
    rmSync(path, { force: true, maxRetries: 5, retryDelay: 10 });
  } catch (error) {
    if (!isVanished(error)) throw error;
  }
}

function lockContents(path: string) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!isVanished(error) && !(process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY'))) throw error;
  }
}

function lockHolder(raw: string) {
  try {
    const holder = JSON.parse(raw);
    if (Number.isSafeInteger(holder?.pid) && holder.pid > 0 && typeof holder.id === 'string' &&
        holder.id && Number.isFinite(holder.at)) return holder as { pid: number; id: string; at: number };
  } catch {
    // Allow a grace period for incomplete locks from older clients.
  }
}

function staleLock(path: string, raw: string) {
  const holder = lockHolder(raw);
  if (!holder) {
    const stat = statOrMissing(path);
    return stat && Date.now() - Number(stat.mtimeMs) > 1000;
  }
  if (Date.now() - holder.at > 30_000) return true;
  try {
    process.kill(holder.pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

function reapLock(lockPath: string, raw: string) {
  const reapPath = lockPath + '.reap.' + randomBytes(8).toString('hex');
  try {
    renameSync(lockPath, reapPath);
  } catch (error) {
    if (isVanished(error)) return true;
    throw error;
  }
  try {
    if (lockContents(reapPath) === raw) return true;
    // A contender replaced the stale lock. Restore its inode without overwriting another owner.
    try {
      linkSync(reapPath, lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    return false;
  } finally {
    unlinkQuiet(reapPath);
  }
}

async function withLock<T>(lockPath: string, fn: () => T | Promise<T>, timeoutMs = 5000): Promise<T> {
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const lockId = randomBytes(16).toString('hex');
  const temp = lockPath + '.tmp.' + lockId;
  const deadline = Date.now() + timeoutMs;
  let myIno: bigint;
  for (;;) {
    try {
      writeFileSync(temp, JSON.stringify({ pid: process.pid, id: lockId, at: Date.now() }) + '\n',
        { flag: 'wx', mode: 0o600 });
      myIno = statSync(temp, { bigint: true }).ino;
      try {
        linkSync(temp, lockPath);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    } finally {
      unlinkQuiet(temp);
    }
    if (Date.now() >= deadline) throw Error('Timed out waiting for proxy runtime lock');
    const raw = lockContents(lockPath);
    if (raw === undefined || (staleLock(lockPath, raw) && reapLock(lockPath, raw))) continue;
    await delay(25);
  }
  try {
    return await fn();
  } finally {
    if (statOrMissing(lockPath)?.ino === myIno &&
        lockHolder(lockContents(lockPath) ?? '')?.id === lockId) unlinkQuiet(lockPath);
  }
}

async function removeOwnedRuntime(path: string, owner: Pick<RuntimeFile, 'pid' | 'token'>) {
  await withLock(path + '.lock', () => {
    const current = runtimeAt(path);
    if (current?.pid === owner.pid && current.token === owner.token) unlinkQuiet(path);
  });
}

class ProxyAlreadyRunningError extends Error {}

async function launchProxy(
  flags: Flags, stateDir: string, runtimeFile: string, upstreamUrl: string, fetchImpl = globalThis.fetch,
) {
  const contextWindow = integer(flags['context-window'], 'context-window') ?? 200000;
  const reserveTokens = integer(flags['reserve-tokens'], 'reserve-tokens') ?? 16000;
  if (reserveTokens >= contextWindow) throw Error('Reserve tokens must be less than the context window');
  const proxy = createAnthropicProxy({
    upstreamUrl, port: integer(flags.port, 'port'), storageDir: flags['storage-dir'] ?? stateDir,
    workspace: flags.workspace, contextWindow, reserveTokens, onShutdown: () => stop(),
  });
  const pid = process.pid;
  let stopping: Promise<void> | undefined;
  function stop(): Promise<void> {
    return stopping ??= (async () => {
      await proxy.stop();
      await removeOwnedRuntime(runtimeFile, { pid, token: proxy.controlToken });
    })();
  }
  return withLock(runtimeFile + '.lock', async () => {
    const existing = runtimeAt(runtimeFile);
    if (existing && await healthy(existing, fetchImpl))
      throw new ProxyAlreadyRunningError('Proxy is already running for this runtime file');
    const { url } = await proxy.start();
    try {
      if (originOf(url) === originOf(upstreamUrl)) throw Error('The upstream URL cannot point to this proxy');
      writeRuntimeFile(runtimeFile, { url, pid, token: proxy.controlToken, upstreamHash: hashUpstream(upstreamUrl) });
      const published = runtimeAt(runtimeFile);
      if (published?.pid !== pid || published.token !== proxy.controlToken)
        throw new ProxyAlreadyRunningError('Proxy is already running for this runtime file');
    } catch (error) {
      await proxy.stop();
      throw error;
    }
    return { url, pid, stop, server: proxy.server };
  });
}

async function startDetached(
  flags: Flags, runtimeFile: string, stateDir: string, settingsPath: string, env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
) {
  // The child acquires the publication lock while the parent waits here.
  return withLock(runtimeFile + '.start.lock', async () => {
    const runtime = runtimeAt(runtimeFile);
    if (runtime && await healthy(runtime, fetchImpl))
      return { alreadyRunning: true, url: runtime.url, pid: runtime.pid, runtimeFile };
    return spawnDetached(flags, runtimeFile, stateDir, settingsPath, env, fetchImpl);
  });
}

async function spawnDetached(
  flags: Flags, runtimeFile: string, stateDir: string, settingsPath: string, env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
) {
  const args: string[] = [];
  for (const name of ['port', 'upstream', 'storage-dir', 'context-window', 'reserve-tokens', 'workspace'] as const) {
    const value = flags[name];
    if (value !== undefined) args.push('--' + name, value);
  }
  const child = spawn(process.execPath, [
    entry, 'proxy', 'serve', ...args, '--runtime-file', runtimeFile, '--state-dir', stateDir, '--settings', settingsPath,
  ], { detached: true, stdio: 'ignore', env, windowsHide: true });
  await once(child, 'spawn');
  child.unref();
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
    const runtime = runtimeAt(runtimeFile);
    if (runtime && runtime.pid === child.pid &&
        await healthy(runtime, fetchImpl, Math.max(1, deadline - Date.now())))
      return { url: runtime.url, pid: runtime.pid, runtimeFile };
    await delay(50);
  }
  child.kill('SIGTERM');
  const failed = runtimeAt(runtimeFile);
  if (failed && failed.pid === child.pid) await removeOwnedRuntime(runtimeFile, failed);
  throw Error('Proxy failed to start. Run penro-claude proxy serve to inspect the error.');
}

function quoteWindowsArg(arg: string): string {
  // Double backslashes before a literal quote or the closing quote.
  return '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&') + '"';
}

function spawnClaude(args: string[], env: NodeJS.ProcessEnv) {
  const options = { stdio: 'inherit' as const, env };
  if (process.platform === 'win32') {
    const extensions = (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';');
    for (const directory of (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean)) {
      for (const extension of extensions) {
        const type = extension.toLowerCase();
        if (!['.com', '.exe', '.bat', '.cmd'].includes(type)) continue;
        const found = resolve(directory.replace(/^"(.*)"$/, '$1'), 'claude' + extension);
        if (!statSync(found, { throwIfNoEntry: false })?.isFile()) continue;
        if (type === '.exe' || type === '.com') return spawn(found, args, options);
        const command = '"' + [found, ...args].map(quoteWindowsArg).join(' ') + '"';
        return spawn(env.COMSPEC || process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', command],
          { ...options, windowsVerbatimArguments: true });
      }
    }
  }
  return spawn('claude', args, options);
}

async function runClaude(pluginDir: string, url: string, forwarded: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const settings = JSON.stringify({ env: { ANTHROPIC_BASE_URL: url } });
  const child = spawnClaude(['--plugin-dir', pluginDir, '--settings', settings, ...forwarded], env);
  // Keep the wrapper alive through child exit so temporary runtime cleanup still runs.
  const interrupt = () => child.kill('SIGINT');
  const terminate = () => child.kill('SIGTERM');
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', terminate);
  try {
    const [code, signal] = await once(child, 'exit');
    return code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1);
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}

async function control(
  command: string, preset: string | undefined, flags: Flags, runtime: RuntimeFile, fetchImpl: typeof fetch,
) {
  if (flags['session-id'] !== undefined && flags['session-key'] !== undefined)
    throw Error('Select either --session-id or --session-key');
  const selector: Record<string, string> = {};
  for (const [name, value] of Object.entries({ sessionId: flags['session-id'], sessionKey: flags['session-key'] })) {
    if (value === undefined) continue;
    if (!value.trim()) throw Error('Empty session selector');
    selector[name] = value;
  }
  if (command === 'preset' && (!preset || !['paper-v1', 'latest', 'experimental'].includes(preset)))
    throw Error('Choose paper-v1, latest or experimental');
  const get = command === 'status';
  const query = get && Object.keys(selector).length ? '?' + new URLSearchParams(selector) : '';
  const response = await fetchImpl(runtime.url + '/_penro/' + command + query, {
    method: get ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { authorization: 'Bearer ' + runtime.token, 'content-type': 'application/json' },
    body: get ? undefined : JSON.stringify({ ...selector, preset }),
  });
  const result: unknown = await response.json();
  if (!response.ok) throw Error(object(result) && typeof result.error === 'string'
    ? result.error : 'Proxy control request failed');
  return result;
}

export async function runClaudeCli(argv = process.argv.slice(2), deps: CliDependencies = {}): Promise<number> {
  const { stdout = process.stdout, stderr = process.stderr, env = process.env, fetchImpl = globalThis.fetch } = deps;
  let secret: string | undefined;
  const redact = (text: string) => secret ? text.replaceAll(secret, '[redacted]') : text;
  function print(value: unknown) {
    stdout.write(redact(JSON.stringify(value)) + '\n');
    return 0;
  }
  try {
    const separator = argv.indexOf('--');
    const forwarded = separator < 0 ? [] : argv.slice(separator + 1);
    const { values: flags, positionals } = parseOptions(separator < 0 ? argv : argv.slice(0, separator));
    const [command, action, preset] = positionals;
    if (!command || command === 'help' || flags.help) {
      stdout.write(usage);
      return 0;
    }
    if (positionals.length > (command === 'proxy' ? (action === 'preset' ? 3 : 2) : 1) ||
        (separator >= 0 && command !== 'run')) throw Error('Unexpected argument. See penro-claude help.');
    const stateDir = resolve(flags['state-dir'] ?? deps.stateDir ?? defaultState());
    const state = installState(stateDir);
    const pluginDir = resolve(flags['plugin-dir'] ?? deps.pluginDir ?? state?.pluginDir ?? defaultPlugin());
    const settingsPath = resolve(flags.settings ?? deps.settingsPath ?? state?.settingsPath ?? defaultSettings());
    const runtimeFile = resolve(flags['runtime-file'] ?? env.PENRO_RUNTIME_FILE ??
      state?.runtimeFile ?? join(stateDir, 'runtime.json'));
    const runtime = runtimeAt(runtimeFile);
    secret = runtime?.token;
    const paths = { stateDir, pluginDir, settingsPath, runtimeFile };
    if (command === 'install')
      return print(installClaudePlugin({ ...paths, writeSettings: flags['write-settings'], proxyUrl: flags['proxy-url'] }));
    if (command === 'uninstall')
      return print(await uninstallClaudePlugin({ ...paths, fetchImpl, shutdownTimeoutMs: deps.shutdownTimeoutMs }));
    if (command !== 'proxy' && command !== 'run') throw Error('Unknown command. See penro-claude help.');

    function upstream(current = runtime) {
      // After stop, Claude settings may still point to the last installed proxy.
      const installed = state?.installedBaseUrl;
      const currentProxyUrl = current?.url ?? installed;
      const usePrevious = sameEndpoint(settingsUrl(settingsPath), installed);
      return resolveUpstreamUrl({
        upstreamUrl: flags.upstream, currentProxyUrl, env,
        settingsPath: usePrevious ? join(stateDir, 'settings.backup.json') : settingsPath,
      });
    }

    if (command === 'run') {
      // Serialize the shared plugin refresh so another run cannot observe a partial manifest.
      await withLock(join(stateDir, 'plugin.lock'), () => {
        const stale = Object.entries(pluginFiles(runtimeFile)).some(([name, expected]) => {
          const path = join(pluginDir, name);
          return !existsSync(path) || readFileSync(path, 'utf8') !== expected;
        });
        if (stale) installClaudePlugin(paths);
      });
      const running = runtime && await healthy(runtime, fetchImpl) ? runtime : runtimeAt(runtimeFile);
      const explicitUpstream = flags.upstream !== undefined || env.PENRO_UPSTREAM_URL !== undefined ||
        (env.ANTHROPIC_BASE_URL !== undefined && !sameEndpoint(env.ANTHROPIC_BASE_URL, running?.url));
      let requested: string | undefined;
      if (running && (running === runtime || await healthy(running, fetchImpl))) {
        if (explicitUpstream) requested = upstream(running);
        if (requested === undefined || running.upstreamHash === hashUpstream(requested))
          return await runClaude(pluginDir, running.url, forwarded, { ...env, PENRO_RUNTIME_FILE: runtimeFile });
      }

      const runDir = join(stateDir, 'runs', 'run-' + process.pid + '-' + randomBytes(6).toString('hex'));
      const tempRuntimeFile = join(runDir, 'runtime.json');
      const tempPluginDir = join(runDir, 'plugin');
      mkdirSync(runDir, { recursive: true, mode: 0o700 });
      try {
        for (const [name, contents] of Object.entries(pluginFiles(tempRuntimeFile)))
          atomicWrite(join(tempPluginDir, name), contents);
        const temporary = await launchProxy(flags, stateDir, tempRuntimeFile, requested ?? upstream(), fetchImpl);
        try {
          return await runClaude(tempPluginDir, temporary.url, forwarded, { ...env, PENRO_RUNTIME_FILE: tempRuntimeFile });
        } finally {
          await temporary.stop();
        }
      } finally {
        rmSync(runDir, { recursive: true, force: true });
      }
    }

    switch (action) {
      case 'doctor': {
        const configuredUrl = settingsUrl(settingsPath);
        const running = await healthy(runtime, fetchImpl);
        let upstreamUrl: string | null = null;
        try {
          upstreamUrl = sanitizeDisplayUrl(upstream());
        } catch {
          // A malformed URL must not hide the rest of the diagnostics.
        }
        return print({
          pluginInstalled: isPlugin(pluginDir), runtimeExists: existsSync(runtimeFile),
          healthy: running, upstreamUrl, settingsOverride: configuredUrl !== undefined,
          settingsMatchesProxy: settingsMatchProxy(configuredUrl, running ? runtime : undefined),
        });
      }
      case 'serve': {
        const upstreamUrl = upstream();
        const proxy = await launchProxy(flags, stateDir, runtimeFile, upstreamUrl, fetchImpl);
        function shutdown() {
          void proxy.stop();
        }
        proxy.server.once('close', () => {
          process.off('SIGINT', shutdown);
          process.off('SIGTERM', shutdown);
        });
        process.once('SIGINT', shutdown);
        process.once('SIGTERM', shutdown);
        return print({ url: proxy.url, pid: proxy.pid, runtimeFile, upstreamUrl: sanitizeDisplayUrl(upstreamUrl) });
      }
      case 'start':
        return print(await startDetached(flags, runtimeFile, stateDir, settingsPath, env, fetchImpl));
      case 'stop': {
        return print({ stopped: await stopRuntime(runtimeFile, fetchImpl, deps.shutdownTimeoutMs) });
      }
      case 'status':
      case 'freeze':
      case 'unfreeze':
      case 'preset':
        if (!runtime) throw Error('No proxy runtime. Run penro-claude proxy start first.');
        return print(await control(action, preset, flags, runtime, fetchImpl));
      default:
        throw Error('Unknown proxy command. See penro-claude help.');
    }
  } catch (error) {
    stderr.write(redact(error instanceof Error ? error.message : 'Claude Code integration failed') + '\n');
    return 1;
  }
}

function isEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    const invoked = realpathSync(resolve(process.argv[1]));
    const target = realpathSync(entry);
    return process.platform === 'win32' ? invoked.toLowerCase() === target.toLowerCase() : invoked === target;
  } catch {
    return false;
  }
}

if (isEntrypoint()) process.exitCode = await runClaudeCli();
