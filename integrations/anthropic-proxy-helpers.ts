import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { resolvePreset, type Preset } from '../src/presets.ts';

export interface RuntimeFile {
  url: string;
  token: string;
  pid: number;
  upstreamHash: string;
}

export interface PersistedProxyState {
  frozen: boolean;
  preset?: Preset;
  committedRecordIds: string[];
  lastUserHash?: string;
  receipts: Record<string, string>;
  editWatermark?: number;
}

const STATE_FILE = 'proxy-state.json';
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
]);

export function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

export function tokensEqual(provided: string | undefined, expected: string): boolean {
  if (!provided) return false;
  return timingSafeEqual(sha256(provided), sha256(expected));
}

export function upstreamFingerprint(rawUrl: string): { base: URL; hash: string; basicAuth?: string } {
  const base = new URL(rawUrl);
  let basicAuth: string | undefined;
  if (base.username || base.password) {
    basicAuth =
      'Basic ' +
      Buffer.from(`${decodeURIComponent(base.username)}:${decodeURIComponent(base.password)}`).toString('base64');
    base.username = '';
    base.password = '';
  }
  const normalized = `${base.origin}${base.pathname.replace(/\/+$/, '')}`;
  return { base, hash: sha256(normalized).toString('hex').slice(0, 16), basicAuth };
}

export function writeRuntimeFile(filePath: string, data: RuntimeFile): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, JSON.stringify(data) + '\n', { mode: 0o600 });
  renameSync(tmp, filePath);
}

export function readRuntimeFile(filePath: string): RuntimeFile {
  const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
  if (
    typeof parsed?.url !== 'string' ||
    typeof parsed?.token !== 'string' ||
    typeof parsed?.pid !== 'number' ||
    typeof parsed?.upstreamHash !== 'string'
  ) {
    throw Error('Invalid Penro proxy runtime file');
  }
  return { url: parsed.url, token: parsed.token, pid: parsed.pid, upstreamHash: parsed.upstreamHash };
}

export function readPersistedState(directory: string): PersistedProxyState {
  const file = join(directory, STATE_FILE);
  if (!existsSync(file)) return { frozen: false, committedRecordIds: [], receipts: {} };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    let preset: Preset | undefined;
    if (typeof parsed?.preset === 'string') {
      try {
        preset = resolvePreset(parsed.preset);
      } catch {
        preset = undefined;
      }
    }
    const committedRecordIds = Array.isArray(parsed?.committedRecordIds)
      ? parsed.committedRecordIds.filter((x): x is string => typeof x === 'string')
      : [];
    const receipts: Record<string, string> = {};
    if (parsed?.receipts && typeof parsed.receipts === 'object' && !Array.isArray(parsed.receipts)) {
      for (const [key, value] of Object.entries(parsed.receipts as Record<string, unknown>)) {
        if (typeof value === 'string') receipts[key] = value;
      }
    }
    return {
      frozen: Boolean(parsed?.frozen),
      preset,
      committedRecordIds,
      lastUserHash: typeof parsed?.lastUserHash === 'string' ? parsed.lastUserHash : undefined,
      receipts,
      editWatermark:
        typeof parsed?.editWatermark === 'number' && Number.isSafeInteger(parsed.editWatermark) && parsed.editWatermark >= 0
          ? parsed.editWatermark
          : undefined,
    };
  } catch {
    return { frozen: false, committedRecordIds: [], receipts: {} };
  }
}

export function writePersistedState(directory: string, data: PersistedProxyState): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const target = join(directory, STATE_FILE);
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, JSON.stringify(data) + '\n', { mode: 0o600 });
  renameSync(tmp, target);
}

export function isPrefixMatch(committed: readonly string[], incoming: readonly string[]): boolean {
  if (!committed.length) return true;
  if (incoming.length < committed.length) return false;
  for (let i = 0; i < committed.length; i++) {
    if (incoming[i] !== committed[i]) return false;
  }
  return true;
}

export async function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    total += buf.length;
    if (total > maxBytes) {
      throw Object.assign(Error('Request payload too large'), { statusCode: 413 });
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export function copyRequestHeaders(req: IncomingMessage, modifiedBody: boolean, basicAuth?: string): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower)) continue;
    if (modifiedBody && (lower === 'content-length' || lower === 'content-encoding')) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  if (basicAuth && !headers.has('authorization')) headers.set('authorization', basicAuth);
  return headers;
}

export function copyResponseHeaders(upstream: Headers, streaming: boolean): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [key, value] of upstream.entries()) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower) || lower === 'content-encoding') continue;
    if (streaming && lower === 'content-length') continue;
    if (lower === 'set-cookie') {
      const existing = out[lower];
      out[lower] = Array.isArray(existing) ? [...existing, value] : existing ? [existing, value] : [value];
    } else {
      out[lower] = value;
    }
  }
  return out;
}

export function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(body.length) });
  res.end(body);
}

export function joinUpstreamPath(base: URL, pathname: string, search: string): string {
  const prefix = base.pathname.replace(/\/+$/, '');
  return `${base.origin}${prefix}${pathname}${search}`;
}
