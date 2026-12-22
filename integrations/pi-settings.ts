import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';

const fields = ['preset', 'input', 'peak', 'saved', 'cache', 'compact', 'native', 'offload'] as const;
type Field = typeof fields[number];
export type Preferences = { footer: Field[]; tight: boolean; automatic?: boolean; learning?: 'relearn' | 'remember' };
export const defaults: Preferences = { footer: [...fields], tight: false, automatic: true };

const MAX_SETTINGS_BYTES = 65536;

export function loadPreferences(file: string): Preferences {
  let stat;
  try {
    stat = lstatSync(file);
  } catch (err: any) {
    if (err?.code === 'ENOENT') return defaults;
    throw err;
  }
  if (!stat.isFile() || stat.size > MAX_SETTINGS_BYTES) {
    throw Error('Invalid Penro settings');
  }
  let raw = '';
  const fd = openSync(file, 'r');
  try {
    const fstat = fstatSync(fd);
    if (!fstat.isFile() || fstat.size > MAX_SETTINGS_BYTES) throw Error('Invalid Penro settings');
    const buf = Buffer.alloc(MAX_SETTINGS_BYTES + 1);
    let total = 0;
    while (total < buf.length) {
      const n = readSync(fd, buf, total, buf.length - total, null);
      if (n <= 0) break;
      total += n;
    }
    if (total > MAX_SETTINGS_BYTES) throw Error('Invalid Penro settings');
    raw = buf.subarray(0, total).toString('utf8');
  } finally {
    closeSync(fd);
  }
  const value = JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      !Array.isArray(value.footer) || !value.footer.every((f: Field) => fields.includes(f)) ||
      typeof value.tight !== 'boolean' ||
      (value.automatic !== undefined && typeof value.automatic !== 'boolean') ||
      (value.learning !== undefined && !['relearn', 'remember'].includes(value.learning))) {
    throw Error('Invalid Penro settings');
  }
  const unique = [...new Set<Field>(value.footer)];
  return {
    footer: unique,
    tight: value.tight,
    ...(value.automatic !== undefined ? { automatic: value.automatic } : {}),
    ...(value.learning !== undefined ? { learning: value.learning } : {}),
  };
}

export function footer(prefs: Preferences, values: Record<Field, string>, ready: boolean, notice: string) {
  const show = (f: Field) => {
    if (!prefs.footer.includes(f)) return '';
    if (values[f] || prefs.automatic) return values[f];
    return f === 'peak' ? '(peak —)' : f === 'cache' ? 'cache —' : '';
  };
  const title = 'Penro' + show('preset');
  const standard = prefs.automatic && fields.every(f => prefs.footer.includes(f));
  const parts = ready && standard ? ['ready', values.input] : [
    [show('input'), show('peak')].filter(Boolean).join(' '), show('saved'), show('cache'),
    show('compact'), show('native'), show('offload'),
  ];
  return [title, ...parts, notice].filter(Boolean).join(prefs.tight ? '·' : ' · ');
}

type Context = Record<string, any>;
// Optional Starline menu; plain Pi supplies the same choices via ui.select.
export function starline(ctx: Context) {
  try {
    const api = (globalThis as Record<symbol, any>)[Symbol.for('pi-starline.pill-api.v1')];
    return ctx.mode === 'tui' && api?.version === 1 ? api : undefined;
  } catch {
    return undefined;
  }
}
async function select(ctx: Context, page: string, choices: string[], anchor?: unknown) {
  const title = 'Penro · ' + page;
  try {
    const api = starline(ctx);
    if (api?.showBubble) {
      let resolve!: (value: string | undefined) => void;
      const promise = new Promise<string | undefined>(done => { resolve = done; });
      const handle = api.showBubble(ctx, () => ({
        title, hint: '↑↓ Enter · Esc to close',
        body: choices.map(text => ({ text, onSelect: () => resolve(text) })),
      }), anchor);
      if (handle?.onClose) {
        handle.onClose(() => queueMicrotask(() => resolve(undefined)));
        return promise;
      }
    }
  } catch {
    // Optional Starline UI failed: fall back cleanly to Pi's native selector.
  }
  return ctx.ui.select(title, choices) as Promise<string | undefined>;
}

const presets = ['latest', 'paper-v1', 'experimental'] as const;
type Preset = typeof presets[number];
export async function settings(ctx: Context, file: string, core: { readonly preset: Preset; setPreset(p: Preset): void },
  apply: (next: Preferences) => void, anchor?: unknown) {
  if (ctx.hasUI === false || !ctx.ui?.select) return 'Penro settings require an interactive UI.';
  let prefs = defaults;
  try {
    prefs = loadPreferences(file);
  } catch {
    // Allow opening settings (including Restore footer defaults) even when penro-loop.json is damaged.
    ctx.ui?.notify?.('Penro settings file is unreadable; showing defaults until saved.', 'warning');
  }
  let page = 'Settings';
  for (;;) {
    const labels = fields.map(f => (f === 'preset' ? 'Show preset' : f) + ': ' + (prefs.footer.includes(f) ? 'on' : 'off'));
    const spacing = 'Separator: ' + (prefs.tight ? 'tight' : 'spaced');
    const learning = 'Session learning: ' + (prefs.learning ?? 'relearn');
    const modes = ['Relearn — start fresh', 'Remember — reuse session estimates'];
    const preset = 'Preset: ' + core.preset;
    const choices = page === 'Session learning' ? [...modes, 'Back']
      : page === 'Footer' ? [...labels, spacing, 'Restore footer defaults', 'Back']
      : page === 'Preset' ? [...presets, 'Back']
      : [preset, 'Footer', learning, 'Done'];
    const choice = await select(ctx, page, choices, anchor);
    if (!choice || choice === 'Done') return;
    if (choice === learning) { page = 'Session learning'; continue; }
    if (choice === 'Back') { page = 'Settings'; continue; }
    if (choice === preset) { page = 'Preset'; continue; }
    if (choice === 'Footer') { page = 'Footer'; continue; }
    const selected = presets.find(p => p === choice);
    if (selected) {
      try {
        core.setPreset(selected);
        apply(prefs);
      } catch (err) {
        ctx.ui?.notify?.(err instanceof Error ? err.message : String(err), 'error');
      }
      page = 'Settings';
      continue;
    }
    const field = fields[labels.indexOf(choice)];
    if (modes.includes(choice)) {
      prefs = { ...prefs, learning: choice === modes[0] ? 'relearn' : 'remember' };
      page = 'Settings';
    } else if (choice === 'Restore footer defaults') prefs = { ...prefs, footer: [...defaults.footer], tight: defaults.tight, automatic: defaults.automatic };
    else if (choice === spacing) prefs = { ...prefs, tight: !prefs.tight, automatic: false };
    else if (field) prefs = { ...prefs, automatic: false, footer: prefs.footer.includes(field)
      ? prefs.footer.filter(f => f !== field) : [...prefs.footer, field] };
    else return;
    const tmp = file + '.' + randomUUID();
    mkdirSync(dirname(file), { recursive: true });
    try {
      writeFileSync(tmp, JSON.stringify(prefs, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      renameSync(tmp, file);
    } finally {
      rmSync(tmp, { force: true });
    }
    apply(prefs);
  }
}
