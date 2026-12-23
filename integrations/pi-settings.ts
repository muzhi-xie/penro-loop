import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';

const fields = ['preset', 'input', 'peak', 'saved', 'cache', 'compact', 'native', 'offload'] as const;
type Field = typeof fields[number];
export type Preferences = { footer: Field[]; tight: boolean; automatic?: boolean; learning?: 'relearn' | 'remember' };
export const defaults: Preferences = { footer: [...fields], tight: false, automatic: true };

export function loadPreferences(file: string): Preferences {
  if (!existsSync(file)) return defaults;
  const value = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(value.footer) || !value.footer.every((f: Field) => fields.includes(f)) ||
      (value.learning !== undefined && !['relearn', 'remember'].includes(value.learning)) ||
      typeof value.tight !== 'boolean') throw Error('Invalid Penro settings');
  return value;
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
  const api = (globalThis as Record<symbol, any>)[Symbol.for('pi-starline.pill-api.v1')];
  return ctx.mode === 'tui' && api?.version === 1 ? api : undefined;
}
async function select(ctx: Context, page: string, choices: string[], anchor?: unknown) {
  const title = 'Penro · ' + page;
  const api = starline(ctx);
  if (api?.showBubble) {
    let resolve!: (value: string | undefined) => void;
    const promise = new Promise<string | undefined>(done => { resolve = done; });
    const handle = api.showBubble(ctx, () => ({
      title, hint: '↑↓ Enter · Esc to close',
      body: choices.map(text => ({ text, onSelect: () => resolve(text) })),
    }), anchor);
    if (handle) {
      handle.onClose(() => queueMicrotask(() => resolve(undefined)));
      return promise;
    }
  }
  return ctx.ui.select(title, choices) as Promise<string | undefined>;
}

const presets = ['latest', 'paper-v1', 'experimental'] as const;
type Preset = typeof presets[number];
export async function settings(ctx: Context, file: string, core: { readonly preset: Preset; setPreset(p: Preset): void },
  apply: (next: Preferences) => void, anchor?: unknown) {
  if (ctx.hasUI === false || !ctx.ui?.select) return 'Penro settings require an interactive UI.';
  let prefs = loadPreferences(file);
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
      core.setPreset(selected);
      apply(prefs);
      page = 'Settings';
      continue;
    }
    const field = fields[labels.indexOf(choice)];
    if (modes.includes(choice)) {
      prefs = { ...prefs, learning: choice === modes[0] ? 'relearn' : 'remember' };
      page = 'Settings';
    } else if (choice === 'Restore footer defaults') prefs = { ...prefs, ...defaults };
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
