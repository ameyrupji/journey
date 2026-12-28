import { useMemo, useState } from 'react';
import type { TimelineEvent } from '../api/types';
import { formatDuration } from '../lib/format';
import { AppPill } from './AppPill';
import { catalogBadge, type CatalogIndex } from '../lib/catalog';
import { defaultMode, waterfallWindow } from '../lib/waterfall';
import { callInfo, isClientCall, isFailed, isServerSpan, relSeconds, SLOW_MS, stepName, type TimeRange } from '../lib/lanes';

export interface WaterfallRow {
  key: string;
  /** What the inspector shows when the row is picked (the server span when there is one). */
  event: TimelineEvent;
  client?: TimelineEvent;
  server?: TimelineEvent;
  /** A browser error: an instant, not an interval. */
  error?: TimelineEvent;
  label: string;
  status?: number;
  failed: boolean;
  slow: boolean;
  start: number;
  end: number;
  /** Browser-measured duration, or the server's when there is no client call. */
  total: number;
}

/** Join browser calls to server spans through the trace id; unmatched server spans and JS errors get their own rows. */
export function buildRows(events: TimelineEvent[]): WaterfallRow[] {
  const servers = new Map<string, TimelineEvent>();
  for (const e of events) if (isServerSpan(e) && e.traceId) servers.set(e.traceId, e);
  const used = new Set<TimelineEvent>();
  const rows: WaterfallRow[] = [];
  for (const c of events.filter(isClientCall)) {
    const s = c.traceId ? servers.get(c.traceId) : undefined;
    if (s) used.add(s);
    const ci = callInfo(c);
    const si = s ? callInfo(s) : {};
    const status = ci.status ?? si.status;
    const total = c.durationMs ?? s?.durationMs ?? 0;
    rows.push({
      key: `c-${c.ts}-${c.spanId ?? rows.length}`,
      event: s ?? c,
      client: c,
      server: s,
      label: `${ci.method ?? si.method ?? 'GET'} ${ci.path ?? si.path ?? c.name}`,
      status,
      failed: isFailed(c, status) || (s ? isFailed(s, si.status) : false),
      slow: total >= SLOW_MS,
      start: c.ts,
      end: c.ts + total,
      total,
    });
  }
  for (const s of servers.values()) {
    if (used.has(s)) continue;
    const si = callInfo(s);
    rows.push({
      key: `s-${s.ts}-${s.spanId}`,
      event: s,
      server: s,
      label: `${si.method ?? 'GET'} ${si.path ?? s.name}`,
      status: si.status,
      failed: isFailed(s, si.status),
      slow: (s.durationMs ?? 0) >= SLOW_MS,
      start: s.ts,
      end: s.ts + (s.durationMs ?? 0),
      total: s.durationMs ?? 0,
    });
  }
  events.filter((e) => e.type === 'error').forEach((e, i) =>
    rows.push({ key: `e-${e.ts}-${i}`, event: e, error: e, label: typeof e.attrs?.message === 'string' ? e.attrs.message : e.name, failed: true, slow: false, start: e.ts, end: e.ts, total: 0 }),
  );
  return rows.sort((a, b) => a.start - b.start);
}

/** Colour of the status dot: red for a failure, amber for a client error, green otherwise. */
export const dotTone = (failed: boolean, status?: number) => (failed || (status ?? 0) >= 500 ? 'bad' : (status ?? 0) >= 400 ? 'warn' : 'ok');

/** What the row no longer spells out: status, times, the server's share, the network overhead and the app. Shown on hover. */
function rowTip(r: WaterfallRow, overhead: number | undefined, app?: { appName?: string; appId?: string; service: string }): string {
  if (r.error) return `JavaScript error: ${r.label}`;
  return [
    r.label,
    `Status ${r.status ?? 'none'}${r.failed ? ' (failed)' : ''} · ${formatDuration(r.total)}${r.slow ? ' (slow)' : ''}`,
    r.server?.durationMs !== undefined ? `Server ${formatDuration(r.server.durationMs)}${r.client && overhead !== undefined ? ` · network and browser +${Math.max(0, overhead)} ms` : ''}` : 'No server span',
    app ? `App ${app.appName ?? app.appId ?? app.service} · ${app.service}` : '',
  ].filter(Boolean).join('\n');
}

const clamp = (n: number, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, n));

export interface ApiWaterfallProps {
  events: TimelineEvent[];
  range: TimeRange;
  selected?: TimelineEvent;
  activeTs?: number;
  onSelect: (e: TimelineEvent) => void;
  /** Show only failed or slow calls. Default all. */
  filter?: 'all' | 'failed' | 'slow';
  /** Drop the card frame and heading when it sits inside another panel. */
  embedded?: boolean;
  /** The API catalog: rows with a server side show the app that owns the service. */
  catalog?: CatalogIndex;
}

export function ApiWaterfall({ events, range, selected, activeTs, onSelect, filter = 'all', embedded = false, catalog }: ApiWaterfallProps) {
  const rows = useMemo(() => buildRows(events), [events]);
  const navs = useMemo(() => events.filter((e) => e.type === 'nav'), [events]);
  const [pickedMode, setMode] = useState<'fit' | 'zoom' | undefined>();
  const callRows = rows.filter((r) => !r.error);
  const failed = callRows.filter((r) => r.failed).length;
  const jsErrors = rows.length - callRows.length;

  const mode = pickedMode ?? defaultMode(rows, range);
  const { w0, w1, centre } = waterfallWindow(rows, range, selected?.ts, mode);
  const span = Math.max(1, w1 - w0);
  const x = (ts: number) => ((ts - w0) / span) * 100;
  const visible = rows.filter((r) => r.end >= w0 && r.start <= w1 && (filter === 'all' || (filter === 'failed' ? r.failed : r.slow)));
  const ticks = Array.from({ length: 5 }, (_, i) => w0 + (span * i) / 4);
  const inside = (ts: number) => ts >= w0 && ts <= w1;

  return (
    <section aria-labelledby="wf-h" className={embedded ? 'wf-embedded' : 'panel'}>
      <div className="panel-head">
        <h2 id="wf-h" className="eyebrow">
          API waterfall{' '}
          <span className="eyebrow-note">
            {callRows.length} calls · {failed} failed · {jsErrors} JS errors
            {mode === 'zoom' ? ` · showing ${visible.length} near ${relSeconds(centre - range.start)}` : ''}
          </span>
        </h2>
        <div className="wf-tools">
          <div className="seg" role="group" aria-label="Waterfall range">
            <button type="button" className={mode === 'fit' ? 'on' : ''} aria-pressed={mode === 'fit'} onClick={() => setMode('fit')}>Whole session</button>
            <button type="button" className={mode === 'zoom' ? 'on' : ''} aria-pressed={mode === 'zoom'} onClick={() => setMode('zoom')}>Follow selection</button>
          </div>
          <ul className="legend" aria-label="Legend">
            <li><i className="sw sw-client" /> Browser</li>
            <li><i className="sw sw-server" /> Server</li>
            <li><i className="sw sw-failed" /> Failed</li>
            <li><i className="sw sw-error" /> JS error</li>
            <li><i className="sw sw-slow" /> Slow</li>
          </ul>
        </div>
      </div>
      {rows.length === 0 ? (
        <p className="muted">No API calls were captured in this session.</p>
      ) : (
        <div className="wf" role="table" aria-label="API calls">
          <div className="wf-head" role="row" aria-hidden="true">
            <span className="wf-label" />
            <span className="wf-chart">
              {ticks.map((t, i) => (
                <span key={i} className="tick" style={{ left: `${(i / 4) * 100}%`, transform: i === 0 ? 'none' : i === 4 ? 'translateX(-100%)' : undefined }}>
                  {relSeconds(t - range.start)}
                </span>
              ))}
            </span>
            <span className="wf-nums" />
          </div>
          <div className="wf-body">
            <div className="wf-inner">
              {visible.length === 0 && <p className="muted pad">No API calls in this window.</p>}
              {visible.map((r) => {
                const left = clamp(x(r.start));
                const width = Math.max(0.4, clamp(x(r.end)) - left);
                const sLeft = r.server ? clamp(x(r.server.ts)) : left;
                const sWidth = r.server ? Math.max(0.4, clamp(x(r.server.ts + (r.server.durationMs ?? 0))) - sLeft) : 0;
                const overhead = r.client && r.server?.durationMs !== undefined ? Math.round((r.client.durationMs ?? 0) - r.server.durationMs) : undefined;
                const isSel = r.event === selected || r.client === selected || r.server === selected;
                const cls = ['wf-row', r.failed ? 'is-failed' : '', r.slow ? 'is-slow' : '', r.error ? 'is-js' : '', isSel ? 'is-selected' : ''].join(' ');
                return (
                  <button key={r.key} type="button" role="row" className={cls} onClick={() => onSelect(r.event)} title={rowTip(r, overhead, catalogBadge(r.server ?? r.event, catalog))}
                    aria-label={r.error ? `JavaScript error ${r.label}` : `${r.label} ${r.status ?? 'no status'} ${formatDuration(r.total)}${r.failed ? ', failed' : ''}`}>
                    <span className="wf-label">
                      <i className={`st-dot ${dotTone(r.failed, r.status)}`} aria-hidden="true" />
                      <span className="mono" title={r.label}>{r.label}</span>
                      {r.server && catalogBadge(r.server, catalog) && <AppPill entry={catalogBadge(r.server, catalog)!} compact />}
                      {r.error ? <span className="status bad">JS</span> : (r.failed || (r.status ?? 0) >= 400) && <span className="status bad">{r.status ?? '—'}</span>}
                    </span>
                    <span className="wf-chart">
                      {r.error ? (
                        <i className="mark" style={{ left: `${clamp(x(r.start))}%` }} />
                      ) : (
                        <>
                          {r.client && <i className="bar bar-client" style={{ left: `${left}%`, width: `${width}%` }} />}
                          {r.server && <i className="bar bar-server" style={{ left: `${sLeft}%`, width: `${sWidth}%` }} />}
                        </>
                      )}
                    </span>
                    <span className="wf-nums">
                      {r.error ? <strong>{relSeconds(r.start - range.start)}</strong> : <strong className={r.failed ? 'bad' : r.slow ? 'slow' : undefined}>{formatDuration(r.total)}</strong>}
                    </span>
                  </button>
                );
              })}
              <div className="wf-overlay" aria-hidden="true">
                {navs.filter((n) => inside(n.ts)).map((n, i) => (
                  <span key={i}>
                    <i className="wf-nav" style={{ left: `${x(n.ts)}%` }} />
                    <span className="wf-lab" style={{ left: `${x(n.ts)}%` }}>{stepName(n)}</span>
                  </span>
                ))}
                {activeTs !== undefined && inside(activeTs) && <i className="wf-play" style={{ left: `${x(activeTs)}%` }} />}
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
