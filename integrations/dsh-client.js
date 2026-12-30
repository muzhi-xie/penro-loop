window.__ModuleLoader__.load({
  id: 'penro-loop',
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const React = require('react');
    let createPortal = null;
    try {
      const ReactDOM = require('react-dom');
      if (ReactDOM && typeof ReactDOM.createPortal === 'function') {
        createPortal = ReactDOM.createPortal;
      }
    } catch {
      createPortal = null;
    }

    const h = React.createElement;
    const { useState, useEffect, useCallback, useRef } = React;
    const memo = typeof React.memo === 'function' ? React.memo : (c) => c;

    function fmtTokens(n) {
      if (typeof n !== 'number' || !Number.isFinite(n)) return '0';
      return n < 1000 ? String(Math.round(n)) : Number((n / 1000).toFixed(1)) + 'K';
    }

    const PRESETS = ['latest', 'paper-v1', 'experimental'];

    function LoopIcon() {
      return h(
        'svg',
        {
          width: 14,
          height: 14,
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
          style: { flex: 'none', display: 'block' },
        },
        h('path', {
          d: 'M5.2 11a3 3 0 1 1 0-6c1.6 0 2.5 1.4 2.8 3 .3 1.6 1.2 3 2.8 3a3 3 0 1 0 0-6c-1.6 0-2.5 1.4-2.8 3-.3 1.6-1.2 3-2.8 3Z',
        }),
      );
    }

    const PenroStatusPill = memo(function PenroStatusPill(props) {
      const sessionId = props && props.sessionId;
      const isRunning = Boolean(
        typeof props?.useSession === 'function' ? props.useSession((s) => Boolean(s && s.running)) : false,
      );
      const projectedUsage =
        typeof props?.useProjection === 'function' ? props.useProjection('tokenUsage') : undefined;
      const projectedPressure =
        typeof props?.useProjection === 'function' ? props.useProjection('contextPressure') : undefined;
      // Match DSH TokenUsageProjection fields (uncachedInputTokens, outputTokens, cacheReadTokens, cacheWriteTokens).
      const usageKey =
        (projectedUsage
          ? `${projectedUsage.uncachedInputTokens ?? projectedUsage.inputTokens ?? 0}:${projectedUsage.outputTokens || 0}:${projectedUsage.cacheReadTokens || 0}:${projectedUsage.cacheWriteTokens || 0}`
          : '') +
        '|' +
        (projectedPressure && projectedPressure.projectedTokens !== undefined
          ? String(projectedPressure.projectedTokens)
          : '');

      const [data, setData] = useState(null);
      const [open, setOpen] = useState(false);
      const [hovered, setHovered] = useState(false);
      const [busy, setBusy] = useState(false);
      const [actionError, setActionError] = useState('');
      const [pos, setPos] = useState(null);

      const triggerRef = useRef(null);
      const panelRef = useRef(null);
      const sessionRef = useRef(sessionId);
      const reqGenRef = useRef(0);
      const actionGenRef = useRef(0);
      const pollAbortRef = useRef(null);
      const inFlightPollRef = useRef(false);

      // Reset UI state and cancel in-flight requests whenever sessionId changes.
      useEffect(() => {
        sessionRef.current = sessionId;
        reqGenRef.current += 1;
        actionGenRef.current += 1;
        if (pollAbortRef.current) {
          pollAbortRef.current.abort();
          pollAbortRef.current = null;
        }
        inFlightPollRef.current = false;
        setData(null);
        setOpen(false);
        setBusy(false);
        setActionError('');
      }, [sessionId]);

      const load = useCallback(async () => {
        if (!sessionId) return;
        if (typeof document !== 'undefined' && document.hidden) return;
        if (inFlightPollRef.current) return;

        const targetSession = sessionId;
        const gen = ++reqGenRef.current;
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        pollAbortRef.current = controller;
        inFlightPollRef.current = true;
        try {
          const resp = await fetch(
            '/api/penro-loop/status?sessionId=' + encodeURIComponent(String(targetSession)),
            {
              credentials: 'same-origin',
              ...(controller ? { signal: controller.signal } : {}),
            },
          );
          if (!resp.ok) {
            // Cancel or drain non-OK bodies so unconsumed fetch streams do not pin renderer resources.
            try {
              if (typeof resp.body?.cancel === 'function') await resp.body.cancel();
              else if (typeof resp.text === 'function') await resp.text();
            } catch {
              // An aborted or already-consumed body needs no further cleanup.
            }
            return;
          }
          const json = await resp.json();
          if (sessionRef.current === targetSession && reqGenRef.current === gen) {
            setData(json);
          }
        } catch {
          // Non-fatal: aborted or host restarting.
        } finally {
          if (pollAbortRef.current === controller) {
            pollAbortRef.current = null;
            inFlightPollRef.current = false;
          }
        }
      }, [sessionId]);

      useEffect(() => {
        load();
      }, [load, isRunning, usageKey]);

      useEffect(() => {
        if (!sessionId) return;
        const interval = setInterval(load, isRunning ? 2000 : 8000);
        const onVisibility = () => {
          if (typeof document !== 'undefined' && !document.hidden) load();
        };
        if (typeof document !== 'undefined') {
          document.addEventListener('visibilitychange', onVisibility);
        }
        return () => {
          clearInterval(interval);
          if (typeof document !== 'undefined') {
            document.removeEventListener('visibilitychange', onVisibility);
          }
          if (pollAbortRef.current) {
            pollAbortRef.current.abort();
            pollAbortRef.current = null;
          }
          inFlightPollRef.current = false;
        };
      }, [sessionId, isRunning, load]);

      const updatePosition = useCallback(() => {
        const el = triggerRef.current;
        if (!el || typeof window === 'undefined') return;
        const rect = el.getBoundingClientRect();
        const panelWidth = Math.min(360, window.innerWidth - 24);
        const left = Math.max(
          12,
          Math.min(rect.left + rect.width / 2 - panelWidth / 2, window.innerWidth - panelWidth - 12),
        );
        const spaceAbove = rect.top - 20;
        const bottom = Math.max(12, window.innerHeight - rect.top + 8);
        const maxHeight = Math.max(160, Math.min(spaceAbove, window.innerHeight - 32));
        setPos({ left, bottom, width: panelWidth, maxHeight });
      }, []);

      useEffect(() => {
        if (!open) return;
        updatePosition();
        const onOutside = (ev) => {
          const target = ev.target;
          if (triggerRef.current && triggerRef.current.contains(target)) return;
          if (panelRef.current && panelRef.current.contains(target)) return;
          setOpen(false);
        };
        const onKeyDown = (ev) => {
          if (ev.key === 'Escape') setOpen(false);
        };
        window.addEventListener('pointerdown', onOutside, true);
        window.addEventListener('click', onOutside, true);
        window.addEventListener('keydown', onKeyDown);
        window.addEventListener('resize', updatePosition);
        window.addEventListener('scroll', updatePosition, true);
        let ro = null;
        if (typeof ResizeObserver === 'function' && triggerRef.current) {
          ro = new ResizeObserver(updatePosition);
          ro.observe(triggerRef.current);
        }
        return () => {
          window.removeEventListener('pointerdown', onOutside, true);
          window.removeEventListener('click', onOutside, true);
          window.removeEventListener('keydown', onKeyDown);
          window.removeEventListener('resize', updatePosition);
          window.removeEventListener('scroll', updatePosition, true);
          if (ro) ro.disconnect();
        };
      }, [open, updatePosition]);

      const sendAction = useCallback(
        async (payload) => {
          if (!sessionId || busy) return;
          const targetSession = sessionId;
          // Invalidate and cancel any in-flight GET poll so an older snapshot can never undo this action.
          const gen = ++reqGenRef.current;
          const actionGen = ++actionGenRef.current;
          if (pollAbortRef.current) {
            pollAbortRef.current.abort();
            pollAbortRef.current = null;
            inFlightPollRef.current = false;
          }
          setBusy(true);
          setActionError('');
          try {
            const resp = await fetch('/api/penro-loop/action', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ sessionId: String(targetSession), ...payload }),
            });
            const json = await resp.json().catch(() => null);
            if (sessionRef.current !== targetSession) return;
            if (resp.ok && json) {
              if (reqGenRef.current === gen) setData(json);
            } else if (actionGenRef.current === actionGen) {
              setActionError((json && json.error) || 'Action failed (' + resp.status + ')');
            }
          } catch {
            if (sessionRef.current === targetSession && actionGenRef.current === actionGen) {
              setActionError('Network error while updating Penro Loop');
            }
          } finally {
            if (sessionRef.current === targetSession && actionGenRef.current === actionGen) setBusy(false);
          }
        },
        [sessionId, busy],
      );

      if (!sessionId || !data) return null;

      const stats = data.status;
      const windowSize = data.window || 128000;
      const preset = data.preset || 'latest';
      const frozen = Boolean(data.frozen);
      const compactCount = (stats && stats.local_compaction_count) || 0;
      const nativeCount = (stats && stats.native_compaction_count) || 0;
      const offloadCount = (stats && stats.bash_ingress_offload_count) || 0;
      const savedTokens = (stats && stats.savedTokens) || 0;
      const inputTokens = (stats && stats.input) || 0;

      // Compact whisper-quiet footer label matching DSH's native Activity/Usage pills.
      const pillParts = ['Penro'];
      if (frozen) {
        pillParts.push('frozen');
      } else if (data.noticeKind === 'urgent') {
        pillParts.push('urgent');
      } else if (savedTokens > 0 || compactCount > 0 || offloadCount > 0) {
        if (savedTokens > 0) pillParts.push('-' + fmtTokens(savedTokens));
        if (compactCount > 0) pillParts.push(compactCount + 'c');
        if (offloadCount > 0) pillParts.push(offloadCount + 'off');
      } else if (data.noticeKind) {
        pillParts.push(data.noticeKind);
      } else {
        pillParts.push(preset);
      }
      const pillText = pillParts.join(' · ');

      const anchorStyle = {
        display: 'inline-flex',
        minWidth: 0,
        fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 1px)',
        lineHeight: 'calc(20px + var(--dsh-content-font-delta-secondary, 0px))',
      };

      const isWarning = frozen || data.noticeKind === 'urgent' || nativeCount > 0;
      const pillStyle = {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '5px',
        boxSizing: 'border-box',
        maxWidth: '100%',
        padding: '1px 8px',
        border: 'none',
        borderRadius: 'var(--dsw-radius-sm, 6px)',
        background: open || hovered ? 'var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.12))' : 'transparent',
        color: isWarning
          ? 'var(--dsw-alias-state-warning-primary, #d97706)'
          : open || hovered
            ? 'var(--dsw-alias-label-secondary, inherit)'
            : 'var(--dsw-alias-label-tertiary, rgba(160,160,160,0.85))',
        font: 'inherit',
        fontVariantNumeric: 'tabular-nums',
        lineHeight: 'inherit',
        whiteSpace: 'nowrap',
        cursor: 'pointer',
      };

      const metricRows = [];
      if (stats) {
        const peakPart = stats.peakInput !== undefined ? ' (peak ' + fmtTokens(stats.peakInput) + ')' : '';
        metricRows.push(['Active', fmtTokens(inputTokens) + ' / ' + fmtTokens(windowSize) + peakPart]);
        if (stats.logicalInput !== undefined || savedTokens > 0) {
          metricRows.push([
            'Logical / Saved',
            (stats.logicalInput !== undefined ? '~' + fmtTokens(stats.logicalInput) + ' · ' : '') +
              'saved ' +
              fmtTokens(savedTokens),
          ]);
        }
        if (stats.cacheHitRate !== undefined) {
          metricRows.push(['Cache Hit', Math.round(stats.cacheHitRate * 100) + '%']);
        }
        metricRows.push([
          'Compactions',
          compactCount +
            ' (a' +
            (stats.append_count || 0) +
            ' · f' +
            (stats.fold_count || 0) +
            ' · d' +
            (stats.delete_count || 0) +
            ') · ' +
            (nativeCount > 0 ? '⚠ native ' + nativeCount : 'native 0'),
        ]);
        metricRows.push([
          'Offloads / Nodes',
          (offloadCount > 0
            ? offloadCount + ' (-' + fmtTokens(stats.bash_ingress_saved_tokens || 0) + ')'
            : '0') +
            ' · summaries ' +
            (data.summaries || 0) +
            ' · nodes ' +
            (data.nodes || 0),
        ]);
        metricRows.push([
          'Policy',
          'τ=' +
            (typeof stats.policy_tau === 'number' ? stats.policy_tau.toFixed(1) : '—') +
            ' · q=' +
            (stats.offload_q ?? '—') +
            ' · miss ' +
            (stats.archive_miss_count || 0) +
            ' · reread ' +
            (stats.offload_reread_count || 0) +
            ' · reqs ' +
            (stats.requests || 0),
        ]);
        if (data.lastAction) {
          metricRows.push(['Last Action', data.lastAction]);
        }
      }

      const panelNode =
        open && pos
          ? h(
              'div',
              {
                ref: panelRef,
                role: 'dialog',
                'aria-label': 'Penro Loop',
                'data-penro-loop-popover': 'true',
                style: {
                  position: 'fixed',
                  zIndex: 1100,
                  left: pos.left + 'px',
                  bottom: pos.bottom + 'px',
                  width: pos.width + 'px',
                  maxHeight: pos.maxHeight + 'px',
                  overflowY: 'auto',
                  boxSizing: 'border-box',
                  padding: '14px 16px',
                  borderRadius: 'var(--dsw-radius-lg, 12px)',
                  background: 'var(--dsw-specific-menu, #1e1e22)',
                  backdropFilter: 'var(--dsw-menu-backdrop-filter, blur(12px))',
                  border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.22))',
                  boxShadow: 'var(--dsw-elevation-prominent, 0 8px 28px rgba(0,0,0,0.38))',
                  fontSize: '12px',
                  lineHeight: '18px',
                  color: 'var(--dsw-alias-label-secondary, #d4d4d8)',
                  cursor: 'default',
                },
              },
              h(
                'div',
                {
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '12px',
                    marginBottom: '8px',
                    color: 'var(--dsw-alias-label-primary, #f4f4f5)',
                    fontWeight: 500,
                  },
                },
                h(
                  'span',
                  { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
                  h(LoopIcon, null),
                  'Penro Loop' + (frozen ? ' · frozen' : ''),
                ),
                h(
                  'span',
                  { style: { fontVariantNumeric: 'tabular-nums', opacity: 0.9 } },
                  fmtTokens(inputTokens) + ' / ' + fmtTokens(windowSize),
                ),
              ),
              h('div', {
                'aria-hidden': 'true',
                style: {
                  marginBottom: '10px',
                  borderTop: '0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.22))',
                },
              }),
              metricRows.length
                ? h(
                    'dl',
                    {
                      style: {
                        display: 'grid',
                        gridTemplateColumns: 'auto minmax(0, 1fr)',
                        gap: '5px 14px',
                        margin: 0,
                        color: 'var(--dsw-alias-label-tertiary, #a1a1aa)',
                      },
                    },
                    metricRows.map(([k, v]) => [
                      h('dt', { key: k + '-k', style: { margin: 0, whiteSpace: 'nowrap' } }, k),
                      h(
                        'dd',
                        {
                          key: k + '-v',
                          style: {
                            margin: 0,
                            textAlign: 'right',
                            fontVariantNumeric: 'tabular-nums',
                            color: 'var(--dsw-alias-label-secondary, #e4e4e7)',
                            overflowWrap: 'anywhere',
                          },
                        },
                        v,
                      ),
                    ]),
                  )
                : h(
                    'div',
                    { style: { color: 'var(--dsw-alias-label-tertiary, #a1a1aa)' } },
                    'Waiting for first model request in this session…',
                  ),
              actionError &&
                h(
                  'div',
                  {
                    role: 'alert',
                    style: {
                      marginTop: '8px',
                      color: 'var(--dsw-alias-state-warning-primary, #f59e0b)',
                      fontSize: '11px',
                    },
                  },
                  actionError,
                ),
              h('div', {
                'aria-hidden': 'true',
                style: {
                  margin: '10px 0',
                  borderTop: '0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.22))',
                },
              }),
              h(
                'div',
                {
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '8px',
                    flexWrap: 'wrap',
                  },
                },
                h(
                  'div',
                  { style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } },
                  PRESETS.map((p) =>
                    h(
                      'button',
                      {
                        key: p,
                        type: 'button',
                        disabled: busy || p === preset,
                        onClick: () => sendAction({ action: 'preset', preset: p }),
                        style: {
                          padding: '2px 7px',
                          borderRadius: '6px',
                          border:
                            p === preset
                              ? '1px solid var(--dsw-alias-border-l1, rgba(160,160,160,0.45))'
                              : '1px solid transparent',
                          background:
                            p === preset
                              ? 'var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.18))'
                              : 'transparent',
                          color:
                            p === preset
                              ? 'var(--dsw-alias-label-primary, #f4f4f5)'
                              : 'var(--dsw-alias-label-tertiary, #a1a1aa)',
                          fontSize: '11px',
                          fontFamily: 'inherit',
                          cursor: p === preset ? 'default' : busy ? 'wait' : 'pointer',
                        },
                      },
                      p,
                    ),
                  ),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    disabled: busy,
                    title: frozen
                      ? 'Resume Penro Loop on new turns'
                      : 'Freeze Penro Loop (keep existing summaries, pass new turns through untouched)',
                    onClick: () => sendAction({ action: frozen ? 'unfreeze' : 'freeze' }),
                    style: {
                      padding: '2px 9px',
                      borderRadius: '6px',
                      border: '1px solid var(--dsw-alias-border-l1, rgba(160,160,160,0.32))',
                      background: frozen ? 'rgba(217,119,6,0.14)' : 'transparent',
                      color: frozen
                        ? 'var(--dsw-alias-state-warning-primary, #f59e0b)'
                        : 'var(--dsw-alias-label-secondary, #e4e4e7)',
                      fontSize: '11px',
                      fontFamily: 'inherit',
                      cursor: busy ? 'wait' : 'pointer',
                    },
                  },
                  frozen ? 'Resume' : 'Freeze',
                ),
              ),
            )
          : null;

      return h(
        'span',
        {
          ref: triggerRef,
          style: anchorStyle,
          'data-composer-stat': 'penro-loop',
          'data-penro-loop-status': 'true',
        },
        h(
          'button',
          {
            type: 'button',
            style: pillStyle,
            'aria-haspopup': 'dialog',
            'aria-expanded': open,
            'aria-label': 'Penro Loop: ' + pillText,
            title: 'Penro Loop (' + preset + (frozen ? ', frozen' : '') + ') — click for details & controls',
            onMouseEnter: () => setHovered(true),
            onMouseLeave: () => setHovered(false),
            onClick: () => setOpen((v) => !v),
          },
          h(LoopIcon, null),
          h('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' } }, pillText),
        ),
        panelNode && createPortal && typeof document !== 'undefined' ? createPortal(panelNode, document.body) : panelNode,
      );
    });

    function apply(ctx) {
      ctx.slots.inject('conversation.composer.dock', () =>
        ctx.slots.register(
          { name: 'conversation.composer.dock', id: 'penro-loop-status', order: 2, label: 'Penro Loop' },
          PenroStatusPill,
        ),
      );
    }

    exports.name = 'penro-loop-ui';
    exports.inject = ['slots'];
    exports.apply = apply;
    return module.exports;
  },
});
