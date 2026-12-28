import { useEffect, useMemo, useState } from 'react';
import { ApiError } from '../api/client';
import type { PerfApp, PerfPoint, PerfRelease, PerformanceResponse } from '../api/types';
import { RangePicker } from '../components/RangePicker';
import { ReleaseLink } from '../components/ReleaseLink';
import { ReleaseMarkers } from '../components/ReleaseNotes';
import { OverlayLegend, ReleaseOverlayPicker, useReleaseOverlay } from '../components/ReleaseOverlay';
import { overlayLift, type OverlayApp } from '../lib/overlay';
import { useAuth } from '../auth';
import { formatDateTime } from '../lib/format';
import { ISSUES_DEFAULT, readIssuesRange } from '../lib/issues';
import { bucketLabel, bucketTitle, labelEvery, linePoints, pathOf, yScale } from '../lib/overview';
import { CHARTS, COLUMNS, compare, markerIndex, MIN_SESSIONS, runs, verdict, type ChartDef, type Verdict } from '../lib/performance';
import { performancePeriod } from '../lib/performance';
import { useMicroApp, useMicroAppState } from '../lib/microapp';
import { navigate } from '../lib/route';

const REFRESH_MS = 30_000;
const ARROW = { up: '▲', down: '▼' } as const;
const VERDICT: Record<Verdict, { text: string; tone: string; title: string }> = {
  regression: { text: 'Regression', tone: 'tone-bad', title: 'Most numbers got clearly worse than in the release before' },
  improvement: { text: 'Improvement', tone: 'tone-good', title: 'Most numbers got clearly better than in the release before' },
  steady: { text: 'About the same', tone: 'tone-muted', title: 'No clear change from the release before' },
  few: { text: 'Too few sessions', tone: 'tone-muted', title: 'Fewer than 20 sessions in this release or the one before: not enough to judge' },
};
const axis = (unit: 'ms' | '%', v: number) => (unit === '%' ? `${v}%` : v >= 1000 ? `${v / 1000}s` : `${v}`);
const full = (unit: 'ms' | '%', v: number) => (unit === '%' ? `${v}%` : v >= 1000 ? `${(v / 1000).toFixed(2)} s` : `${Math.round(v)} ms`);

/** One chart of the page: up to two lines over time, with a dashed vertical line and the version at each release deployed in the period. */
function Chart({ def, points, releases, unitMs, bucket, overlay }: { def: ChartDef; points: PerfPoint[]; releases: Array<{ release: string; firstSeen: number }>; unitMs: number; bucket: 'hour' | 'day'; overlay: OverlayApp[] }) {
  const W = 520;
  const lift = overlayLift(overlay.length); // room above the plot for the version labels of the other micro apps added
  const H = 250 + lift;
  const box = { left: 46, top: 30 + lift, width: W - 46 - 14, height: 250 - 30 - 32 };
  const series = def.lines.map((l) => ({ l, values: points.map((p) => l.value(p)) }));
  const { top, ticks } = yScale(Math.max(0, ...series.flatMap((s) => s.values.filter((v): v is number => v !== undefined))));
  const xs = linePoints(points.map(() => 0), box, top).map((p) => p.x);
  const every = labelEvery(points.length, 6);
  const has = series.some((s) => s.values.some((v) => v !== undefined));
  const xOf = (at: number) => box.left + (points.length < 2 ? box.width / 2 : (box.width * markerIndex(at, points, unitMs)) / (points.length - 1));
  return (
    <article className="card-panel pf-chart">
      <h2>{def.title}</h2>
      <p className="muted small">{def.hint}</p>
      {!has ? (
        <p className="muted pad">Nothing measured in this period.</p>
      ) : (
        <svg className="wk-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${def.title} over time, with the releases marked`}>
          {ticks.map((t) => {
            const y = box.top + box.height - (t / top) * box.height;
            return (
              <g key={t}>
                <line className="wk-grid" x1={box.left} x2={box.left + box.width} y1={y} y2={y} />
                <text className="wk-tick" x={box.left - 6} y={y + 4} textAnchor="end">{axis(def.unit, t)}</text>
              </g>
            );
          })}
          {points.map((p, i) => (i % every === 0 ? <text key={p.at} className="wk-tick" x={xs[i]} y={H - 10} textAnchor="middle">{bucketLabel(p.at, bucket)}</text> : null))}
          <ReleaseMarkers
            items={releases.map((r) => ({ release: r.release, firstSeen: r.firstSeen, x: xOf(r.firstSeen) }))}
            extra={overlay.map((o) => ({ app: o.app, tone: o.tone, items: o.releases.map((r) => ({ release: r.release, firstSeen: r.firstSeen, x: xOf(r.firstSeen) })) }))}
            top={box.top - 6}
            bottom={box.top + box.height}
            labelY={box.top - 12}
            rightFrom={box.left + box.width * 0.8}
          />
          {series.map(({ l, values }, k) => {
            const pts = linePoints(values.map((v) => v ?? 0), box, top);
            return (
              <g key={l.id} className={`pf-series pf-s${k}`}>
                {runs(values).map((run) => (run.length > 1 ? <path key={run[0]!.i} className="pf-line" d={pathOf(run.map((r) => pts[r.i]!))} /> : null))}
                {values.map((v, i) =>
                  v === undefined ? null : (
                    <circle key={i} className="pf-point" cx={pts[i]!.x} cy={pts[i]!.y} r={3}>
                      <title>{`${bucketTitle(points[i]!.at, bucket)} · ${l.label}: ${full(def.unit, v)}`}</title>
                    </circle>
                  ),
                )}
              </g>
            );
          })}
        </svg>
      )}
      <p className="note pf-legend">
        {def.lines.map((l, k) => <span key={l.id}><span className={`pf-key pf-k${k}`} aria-hidden="true" /> {l.label}</span>)}
        {releases.length > 0 && <span><span className="pf-key pf-krel" aria-hidden="true" /> release deployed</span>}
        <OverlayLegend data={overlay} />
      </p>
      <table className="sr-only">
        <caption>{def.title}</caption>
        <thead><tr><th scope="col">{bucket === 'hour' ? 'Hour' : 'Day'}</th>{def.lines.map((l) => <th key={l.id} scope="col">{l.label}</th>)}</tr></thead>
        <tbody>
          {points.map((p) => (
            <tr key={p.at}><th scope="row">{bucketTitle(p.at, bucket)}</th>{def.lines.map((l) => { const v = l.value(p); return <td key={l.id}>{v === undefined ? '—' : full(def.unit, v)}</td>; })}</tr>
          ))}
        </tbody>
      </table>
    </article>
  );
}

/** Whether this micro app has the worst value of a column. Only with two or more micro apps of at least 20 sessions, and only when it is clearly worse than the best. */
function worstApp(all: PerfApp[], c: (typeof COLUMNS)[number], a: PerfApp): boolean {
  const rated = all.filter((x) => x.sessions >= MIN_SESSIONS && c.value(x) !== undefined);
  if (rated.length < 2 || !rated.includes(a)) return false;
  const values = rated.map((x) => c.value(x)!);
  const worst = Math.max(...values);
  const best = Math.min(...values);
  return c.value(a)! === worst && worst > best * 1.1;
}

/**
 * Performance: how fast and how reliable the app is over time (page load, paint times, API and backend response times, error
 * rates), with a dashed line on every chart where a release was deployed, and a table that sets each release against the one
 * before it, so a release that made things slower, or fixed something, shows.
 */
export function PerformancePage({ params }: { params: URLSearchParams }) {
  const { api } = useAuth();
  const choice = readIssuesRange(params);
  const app = useMicroApp(params);
  const { setApp } = useMicroAppState();
  const [data, setData] = useState<PerformanceResponse | undefined>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  const period = useMemo(() => performancePeriod(choice), [choice.range, choice.from, choice.to, tick]); // eslint-disable-line react-hooks/exhaustive-deps
  const overlay = useReleaseOverlay(params, app, period.error ? undefined : { from: period.from, to: period.to });

  const setParam = (patch: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) (v ? next.set(k, v) : next.delete(k));
    navigate(`/performance?${next}`);
  };

  useEffect(() => {
    if (period.error) {
      setData(undefined);
      setLoading(false);
      return;
    }
    const ac = new AbortController();
    if (tick === 0) setLoading(true);
    setError('');
    api
      .getPerformance({ from: period.from, to: period.to, bucket: period.bucket, ...(app ? { app } : {}) }, ac.signal)
      .then(setData)
      .catch((e: unknown) => {
        if ((e as Error).name !== 'AbortError') setError(e instanceof ApiError ? e.message : 'Could not load the performance numbers.');
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false);
      });
    return () => ac.abort();
  }, [api, period, app, tick]);

  useEffect(() => {
    const id = window.setInterval(() => {
      if (!document.hidden) setTick((n) => n + 1);
    }, REFRESH_MS);
    return () => window.clearInterval(id);
  }, []);

  const unitMs = (data?.bucket ?? period.bucket) === 'hour' ? 3_600_000 : 86_400_000;
  const t = data?.totals;
  const tiles = t
    ? COLUMNS.map((c) => ({ id: c.id, label: c.label, title: c.title, value: c.value(t) === undefined ? '—' : c.format(c.value(t)!) }))
    : [];
  return (
    <div>
      <div className="catalog-head">
        <div>
          <h1>Performance</h1>
          <p className="muted small">How fast and how reliable the app is, and what each release did to it. {app ? <>Showing <b>{app}</b> only. </> : null}{period.summary}</p>
        </div>
        <div className="hm-controls"><ReleaseOverlayPicker app={app} selected={overlay.selected} showOwn={overlay.showOwn} onChange={setParam} /><RangePicker value={choice} onChange={setParam} def={ISSUES_DEFAULT} /></div>
      </div>
      <div aria-live="polite">{(error || period.error) && <p role="alert" className="error">{error || period.error}</p>}</div>
      {loading && !data && <p className="muted">Loading…</p>}
      {data && t && (
        <>
          <div className="tiles" role="region" aria-label="Key numbers">
            <div className="tile"><span>Sessions</span><strong>{t.sessions.toLocaleString('en-US')}</strong></div>
            {tiles.map((x) => <div key={x.id} className="tile" title={x.title}><span>{x.label}</span><strong>{x.value}</strong></div>)}
          </div>
          <div className="pf-grid">
            {CHARTS.map((c) => <Chart key={c.id} def={c} points={data.series} releases={overlay.own ?? data.releases} unitMs={unitMs} bucket={data.bucket} overlay={overlay.data} />)}
          </div>

          {/* Only when all micro apps are shown: with one picked it would be a comparison with itself and the others, which the menu is for. */}
          {!app && data.byApp.length > 0 && (
            <section className="panel table-card" aria-labelledby="pf-apps">
              <h2 id="pf-apps">By micro app</h2>
              <p className="muted small">
                Every micro app over the whole period, side by side. The slowest or flakiest in each column is marked red.
                A session that used more than one micro app counts in each. Choose a micro app to show only that one.
              </p>
              <div className="table-wrap">
                <table className="results pf-apps" aria-label="Performance by micro app">
                  <thead>
                    <tr>
                      <th scope="col">Micro app</th>
                      <th scope="col">Sessions</th>
                      {COLUMNS.map((c) => <th key={c.id} scope="col" title={c.title}>{c.label}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {data.byApp.map((a) => (
                      <tr key={a.app}>
                        <th scope="row">
                          <button type="button" className="link-btn" title={`Show only ${a.app}`} onClick={() => setApp(a.app)}>{a.app}</button>
                        </th>
                        <td>{a.sessions.toLocaleString('en-US')}</td>
                        {COLUMNS.map((c) => {
                          const v = c.value(a);
                          return (
                            <td key={c.id} className={worstApp(data.byApp, c, a) ? 'pf-bad' : undefined}>
                              {v === undefined ? '—' : c.format(v)}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          <section className="panel table-card" aria-labelledby="pf-rel">
            <h2 id="pf-rel">Releases</h2>
            <p className="muted small">
              Each release against the one before it. Green is better, red is worse (every number here is better when it is lower). A release is judged only when it and the one before have at least 20 sessions.
              Numbers cover only the sessions in the period above.
            </p>
            {data.byRelease.length === 0 ? (
              <p className="muted pad">No release is known for the sessions in this period. Sessions report the release in their session.start event.</p>
            ) : (
              <div className="table-wrap">
                <table className="results pf-table">
                  <thead>
                    <tr>
                      <th scope="col">Release</th>
                      <th scope="col">First deployed</th>
                      <th scope="col">Sessions</th>
                      {COLUMNS.map((c) => <th key={c.id} scope="col" title={c.title}>{c.label}</th>)}
                      <th scope="col">Against the one before</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.byRelease.map((r, i) => {
                      const before = data.byRelease[i - 1];
                      const v = verdict(before, r);
                      return (
                        <tr key={r.release}>
                          <th scope="row"><ReleaseLink release={r.release} /></th>
                          <td>{r.firstSeen ? formatDateTime(r.firstSeen) : '—'}</td>
                          <td>{r.sessions.toLocaleString('en-US')}</td>
                          {COLUMNS.map((c) => {
                            const now = c.value(r);
                            const d = before ? compare(c.value(before), now) : undefined;
                            return (
                              <td key={c.id}>
                                {now === undefined ? '—' : c.format(now)}
                                {d && d.pct !== undefined && d.tone !== 'flat' && (
                                  <span className={`pf-delta pf-${d.tone}`} title={`${d.pct > 0 ? '+' : ''}${d.pct}% against ${before!.release}`}> {ARROW[d.pct > 0 ? 'up' : 'down']} {Math.abs(d.pct)}%</span>
                                )}
                              </td>
                            );
                          })}
                          <td>{v ? <span className={`badge ${VERDICT[v].tone}`} title={VERDICT[v].title}>{VERDICT[v].text}</span> : <span className="muted">First in this period</span>}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
