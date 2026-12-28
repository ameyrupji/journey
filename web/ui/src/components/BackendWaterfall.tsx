import { useMemo, useState } from 'react';
import type { TimelineEvent } from '../api/types';
import { catalogBadge, serviceOf, type CatalogIndex } from '../lib/catalog';
import { formatDuration } from '../lib/format';
import { callInfo, isFailed, isServerSpan, relSeconds, SLOW_MS, stepName, type TimeRange } from '../lib/lanes';
import { nestSpans } from '../lib/spans';
import { defaultMode, waterfallWindow } from '../lib/waterfall';
import { AppPill } from './AppPill';
import { dotTone } from './ApiWaterfall';
import { SpanIcon } from './SpanIcon';

const clamp = (n: number, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, n));

export interface BackendWaterfallProps {
  /** Backend events in time order; only spans (traces with a duration) get a row, logs do not. */
  events: TimelineEvent[];
  range: TimeRange;
  selected?: TimelineEvent;
  activeTs?: number;
  /** Navigation events of the whole session, drawn as lines with the page name. */
  navs?: TimelineEvent[];
  /** Nest child spans under their parent (only possible for viewers who may see the parent ids). */
  nest: boolean;
  collapsed: ReadonlySet<string>;
  onToggle: (e: TimelineEvent) => void;
  catalog?: CatalogIndex;
  onSelect: (e: TimelineEvent) => void;
}

/**
 * The backend as a waterfall, like the one on the Network tab: one row per span with a bar on a shared time axis, a request and the
 * database calls and services it made under it, each at the time it ran. Failed spans are red, slow ones amber. Rows are picked like in the list.
 */
export function BackendWaterfall({ events, range, selected, activeTs, navs = [], nest, collapsed, onToggle, catalog, onSelect }: BackendWaterfallProps) {
  const spans = useMemo(() => events.filter((e) => e.type === 'trace'), [events]);
  const rows = useMemo(
    () => (nest ? nestSpans(spans, collapsed) : [...spans].sort((a, b) => a.ts - b.ts).map((event) => ({ event, depth: 0, children: 0, collapsed: false }))),
    [spans, nest, collapsed],
  );
  const times = useMemo(() => spans.map((e) => ({ start: e.ts, end: e.ts + (e.durationMs ?? 0) })), [spans]);
  const [picked, setMode] = useState<'fit' | 'zoom' | undefined>();
  const mode = picked ?? defaultMode(times, range, 3000); // backend spans are short: open on the selection sooner than the Network tab does
  const { w0, w1, centre } = waterfallWindow(times, range, selected?.ts, mode);
  const span = Math.max(1, w1 - w0);
  const x = (ts: number) => ((ts - w0) / span) * 100;
  const inside = (ts: number) => ts >= w0 && ts <= w1;
  const visible = rows.filter((r) => r.event.ts + (r.event.durationMs ?? 0) >= w0 && r.event.ts <= w1);
  const ticks = Array.from({ length: 5 }, (_, i) => w0 + (span * i) / 4);
  const failed = spans.filter((e) => isFailed(e, callInfo(e).status)).length;

  if (spans.length === 0) return <p className="muted">No backend spans were captured in this session.</p>;
  return (
    <section aria-labelledby="bwf-h" className="wf-embedded">
      <div className="panel-head">
        <h2 id="bwf-h" className="eyebrow">
          Backend waterfall{' '}
          <span className="eyebrow-note">
            {spans.length} spans · {failed} failed
            {mode === 'zoom' ? ` · showing ${visible.length} near ${relSeconds(centre - range.start)}` : ''}
          </span>
        </h2>
        <div className="wf-tools">
          <div className="seg" role="group" aria-label="Waterfall range">
            <button type="button" className={mode === 'fit' ? 'on' : ''} aria-pressed={mode === 'fit'} onClick={() => setMode('fit')}>Whole session</button>
            <button type="button" className={mode === 'zoom' ? 'on' : ''} aria-pressed={mode === 'zoom'} onClick={() => setMode('zoom')}>Follow selection</button>
          </div>
          <ul className="legend" aria-label="Legend">
            <li><i className="sw sw-server" /> Request</li>
            <li><i className="sw sw-client" /> Call inside it</li>
            <li><i className="sw sw-failed" /> Failed</li>
            <li><i className="sw sw-slow" /> Slow</li>
          </ul>
        </div>
      </div>
      <div className="wf wf-backend" role="table" aria-label="Backend spans">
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
            {visible.length === 0 && <p className="muted pad">No backend spans in this window.</p>}
            {visible.map(({ event: e, depth, children, collapsed: isCollapsed }) => {
              const dur = e.durationMs ?? 0;
              const left = clamp(x(e.ts));
              const width = Math.max(0.4, clamp(x(e.ts + dur)) - left);
              const info = callInfo(e);
              const bad = isFailed(e, info.status);
              const slow = dur >= SLOW_MS;
              const root = isServerSpan(e);
              const badge = catalogBadge(e, catalog);
              const cls = ['wf-row', bad ? 'is-failed' : '', slow ? 'is-slow' : '', e === selected ? 'is-selected' : ''].join(' ');
              return (
                <button key={`${e.spanId ?? e.ts}-${e.name}-${e.ts}`} type="button" role="row" className={cls} onClick={() => onSelect(e)}
                  title={[e.name, `${root ? 'Request' : 'Call'} · ${formatDuration(dur)}${slow ? ' (slow)' : ''}${bad ? ' (failed)' : ''}`, info.status !== undefined ? `Status ${info.status}` : '', `Service ${serviceOf(e)}`, badge ? `App ${badge.appName ?? badge.appId ?? badge.service}` : '', `Starts ${relSeconds(e.ts - range.start)} into the session`].filter(Boolean).join('\n')}
                  aria-label={`${e.name} ${serviceOf(e)} ${formatDuration(dur)}${bad ? ', failed' : ''}`}>
                  <span className="wf-label" style={{ paddingLeft: 16 + depth * 16 }}>
                    {nest && children > 0 && (
                      <span
                        role="button"
                        tabIndex={0}
                        className="wf-twisty"
                        aria-label={`${isCollapsed ? 'Expand' : 'Collapse'} ${e.name}`}
                        aria-expanded={!isCollapsed}
                        onClick={(ev) => { ev.stopPropagation(); onToggle(e); }}
                        onKeyDown={(ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); ev.stopPropagation(); onToggle(e); } }}
                      >{isCollapsed ? '▸' : '▾'}</span>
                    )}
                    <i className={`st-dot ${dotTone(bad, info.status)}`} aria-hidden="true" />
                    <SpanIcon event={e} />
                    <span className="mono" title={e.name}>{e.name}</span>
                    {badge && <AppPill entry={badge} compact />}
                    {bad && info.status !== undefined && <span className="status bad">{info.status}</span>}
                  </span>
                  <span className="wf-chart">
                    <i className={`bar ${root ? 'bar-server' : 'bar-client'} wf-spanbar`} style={{ left: `${left}%`, width: `${width}%` }} />
                  </span>
                  <span className="wf-nums">
                    <strong className={bad ? 'bad' : slow ? 'slow' : undefined}>{formatDuration(dur)}</strong>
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
    </section>
  );
}
