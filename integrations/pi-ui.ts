import type { PenroLoop } from '../src/spi.ts';
import { footer, type Preferences } from './pi-settings.ts';

type Host = Record<string, any>;
export type PiDisplay = {
  prefs: Preferences;
  panel: boolean;
  noticeKind: '' | 'notice' | 'urgent';
  action: string;
};

export function tokens(n: number) {
  return n < 1000 ? String(n) : Number((n / 1000).toFixed(1)) + 'K';
}

export function refresh(ctx: Host, core: PenroLoop, display: PiDisplay, window = ctx.model?.contextWindow ?? 128000) {
  const ui = ctx.ui;
  if (!ui?.setStatus && !(display.panel && ui?.setWidget)) return;
  const stats = core.status();
  const title = `Penro[${core.preset}]`;
  const input = `${tokens(stats.input ?? 0)}/${tokens(window)}`;
  const peak = stats.peakInput !== undefined ? `(peak ${tokens(stats.peakInput)})` : '';
  const cachePct = stats.cacheHitRate !== undefined ? `cache ${Math.round(stats.cacheHitRate * 100)}%` : '';
  const offload = stats.bash_ingress_offload_count
    ? `offload ${stats.bash_ingress_offload_count} (-${tokens(stats.bash_ingress_saved_tokens)})`
    : 'offload 0';
  const nativeLabel = stats.native_compaction_count > 0
    ? `⚠ native ${stats.native_compaction_count}`
    : 'native 0';
  const tau = stats.policy_tau.toFixed(1);
  const ready = stats.input === undefined && !stats.compaction_count && !stats.bash_ingress_offload_count;
  ui.setStatus?.('penro-loop', footer(display.prefs, {
    preset: '[' + core.preset + ']', input, peak, saved: 'saved ' + tokens(stats.savedTokens),
    cache: cachePct, compact: 'compact ' + stats.local_compaction_count,
    native: nativeLabel, offload: 'offload ' + stats.bash_ingress_offload_count,
  }, ready, display.noticeKind));
  if (!display.panel || !ui.setWidget) return;
  const nodes = core.view();
  const summaries = nodes.filter((node) => node.text !== undefined).length;
  const logical =
    stats.logicalInput !== undefined
      ? ` · logical ~${tokens(stats.logicalInput)} (saved ${tokens(stats.savedTokens)})`
      : ` · saved ${tokens(stats.savedTokens)}`;
  const peakPart = stats.peakInput !== undefined ? ` · peak ${tokens(stats.peakInput)}` : '';
  ui.setWidget('penro-loop', [
    `${title} · active ${input}${peakPart}${logical}${cachePct ? ' · ' + cachePct : ''}`,
    `compact ${stats.local_compaction_count} (append ${stats.append_count} · fold ${stats.fold_count} · del ${stats.delete_count}) · ${nativeLabel} · summaries ${summaries} · nodes ${nodes.length} · ${offload}`,
    `τ=${tau} · offload_q=${stats.offload_q} · miss=${stats.archive_miss_count} · reread=${stats.offload_reread_count} · reqs ${stats.requests}` +
      (display.action ? ' · ' + display.action : ''),
  ]);
}

export function runCommand(cmd: string, ctx: Host, core: PenroLoop, display: PiDisplay, usage: string) {
  let message = usage;
  const value = cmd.split(/\s+/)[1];
  if (!cmd || cmd === 'status') message = 'Penro Loop ' + JSON.stringify(core.status());
  else if (/^(panel|widget)\s+(on|off)$/.test(cmd)) {
    display.panel = value === 'on';
    if (!display.panel) ctx.ui?.setWidget?.('penro-loop', undefined);
    refresh(ctx, core, display);
    message = 'Penro Loop panel ' + value;
  } else if (/^preset\s+\S+$/.test(cmd) &&
    (value === 'latest' || value === 'paper-v1' || value === 'vnext' || value === 'experimental')) {
    core.setPreset(value);
    refresh(ctx, core, display);
    message = 'Penro Loop preset ' + core.preset + ' active';
  }
  ctx.ui?.notify?.(message, 'info');
  return message;
}
