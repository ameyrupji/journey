import { useEffect, useMemo, useState } from 'react';
import { ApiError } from '../api/client';
import type { OverviewPeriod, PerfRelease } from '../api/types';
import { RangePicker } from '../components/RangePicker';
import { ReleaseMarkers } from '../components/ReleaseNotes';
import { useAuth } from '../auth';
import { bucketLabel, bucketTitle, change, isoDay, labelEvery, linePoints, METRICS, pathOf, periodsFor, tone, yScale, type Periods } from '../lib/overview';
import { readRange } from '../lib/range';
import { navigate } from '../lib/route';

const REFRESH_MS = 15_000;
const ARROW = { up: '▲', down: '▼', flat: '▬' } as const;

/** Sessions over time as lines: the period solid blue, the same length before it dotted grey, point for point. */
function SessionsChart({ current, previous, periods, releases }: { current: OverviewPeriod; previous?: OverviewPeriod; periods: Periods; releases: PerfRelease[] }) {
  const unit = current.bucket;
  const now = current.buckets.map((b) => b.sessions);
  const before = previous ? previous.buckets.map((b) => b.sessions) : [];
  const { top, ticks } = yScale(Math.max(0, ...now, ...before));
  const W = 680;
  const H = 240;
  const box = { left: 44, top: 26, width: W - 44 - 16, height: H - 26 - 34 };
  const nowPts = linePoints(now, box, top);
  const prevPts = linePoints(before, box, top);
  const every = labelEvery(current.buckets.length);
  // The last bucket is still filling up when it has not ended yet (today, or this hour). Its point is hollow and the last stretch
  // of line dashed, so a day that has only just begun does not look like a collapse in traffic.
  const last = current.buckets.length - 1;
  const open = last >= 1 && current.buckets[last]!.at + (unit === 'hour' ? 3_600_000 : 86_400_000) > Date.now();
  const per = unit === 'hour' ? 'hour' : 'day';
  return (
    <article className="card-panel">
      <h2>Sessions per {per}</h2>
      <svg className="wk-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Sessions per ${per}: ${periods.labels.now.toLowerCase()} compared with ${periods.labels.before.toLowerCase()}`}>
        {ticks.map((t) => {
          const y = box.top + box.height - (t / top) * box.height;
          return (
            <g key={t}>
              <line className="wk-grid" x1={box.left} x2={box.left + box.width} y1={y} y2={y} />
              <text className="wk-tick" x={box.left - 8} y={y + 4} textAnchor="end">{t}</text>
            </g>
          );
        })}
        {current.buckets.map((b, i) =>
          i % every === 0 ? (
            <text key={b.at} className="wk-tick" x={nowPts[i]!.x} y={H - 10} textAnchor="middle">{bucketLabel(b.at, unit)}</text>
          ) : null,
        )}
        <ReleaseMarkers
          items={releases.map((r) => ({ release: r.release, firstSeen: r.firstSeen, x: box.left + (current.buckets.length < 2 ? box.width / 2 : (box.width * Math.max(0, Math.min(current.buckets.length - 1, (r.firstSeen - current.buckets[0]!.at) / (unit === 'hour' ? 3_600_000 : 86_400_000)))) / (current.buckets.length - 1)) }))}
          top={box.top - 6}
          bottom={box.top + box.height}
          labelY={box.top - 12}
          rightFrom={box.left + box.width * 0.8}
        />
        {previous && prevPts.length > 0 && <path className="wk-line wk-line-prev" d={pathOf(prevPts)} />}
        {previous && prevPts.map((pt, i) => (
          <circle key={`p${i}`} className="wk-point wk-point-prev" cx={pt.x} cy={pt.y} r={3}>
            <title>{`${bucketTitle(previous.buckets[i]!.at, unit)}: ${before[i]} ${before[i] === 1 ? 'session' : 'sessions'} (${periods.labels.before.toLowerCase()})`}</title>
          </circle>
        ))}
        <path className="wk-line wk-line-now" d={pathOf(open ? nowPts.slice(0, -1) : nowPts)} />
        {open && <path className="wk-line wk-line-open" d={pathOf(nowPts.slice(-2))} />}
        {nowPts.map((pt, i) => (
          <circle key={`n${i}`} className={`wk-point wk-point-now${open && i === last ? ' wk-point-open' : ''}`} cx={pt.x} cy={pt.y} r={4}>
            <title>{`${bucketTitle(current.buckets[i]!.at, unit)}: ${now[i]} ${now[i] === 1 ? 'session' : 'sessions'}${open && i === last ? ' so far' : ''}${previous ? ` (${before[i] ?? 0} ${unit === 'hour' ? 'at' : 'on'} ${bucketTitle(previous.buckets[i]?.at ?? 0, unit)})` : ''}`}</title>
          </circle>
        ))}
      </svg>
      <p className="note wk-legend">
        <span className="wk-key wk-key-now" aria-hidden="true" /> {periods.labels.now} ({isoDay(current.from)} to {isoDay(current.to - 1)})
        {previous && (
          <>
            {' '}&nbsp; <span className="wk-key wk-key-prev" aria-hidden="true" /> {periods.labels.before} ({isoDay(previous.from)} to {isoDay(previous.to - 1)})
          </>
        )}
        {releases.length > 0 && <>{' '}&nbsp; <span className="pf-key pf-krel" aria-hidden="true" /> release deployed</>}
        {unit === 'hour' && <span className="muted"> · times are UTC</span>}
        {open && <span className="muted"> · the last point is still filling up</span>}
      </p>
      <table className="sr-only">
        <caption>Sessions per {per}</caption>
        <thead>
          <tr><th scope="col">{unit === 'hour' ? 'Hour' : 'Day'}</th><th scope="col">{periods.labels.now}</th>{previous && <th scope="col">{periods.labels.before}</th>}</tr>
        </thead>
        <tbody>
          {current.buckets.map((b, i) => (
            <tr key={b.at}><th scope="row">{bucketTitle(b.at, unit)}</th><td>{b.sessions}</td>{previous && <td>{previous.buckets[i]?.sessions ?? 0}</td>}</tr>
          ))}
        </tbody>
      </table>
    </article>
  );
}

/**
 * Overview: how the chosen period (the past 24 hours, the past 7 days, or days picked) compares with the period of the same
 * length just before it, for the key numbers and for each hour or day. The comparison is always on.
 */
export function OverviewPage({ params }: { params: URLSearchParams }) {
  const { api } = useAuth();
  const choice = readRange(params);
  const periods = useMemo(() => periodsFor(choice), [choice.range, choice.from, choice.to]); // eslint-disable-line react-hooks/exhaustive-deps
  const [now, setNow] = useState<OverviewPeriod | undefined>();
  const [before, setBefore] = useState<OverviewPeriod | undefined>();
  const [releases, setReleases] = useState<PerfRelease[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);

  const setParam = (patch: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) (v ? next.set(k, v) : next.delete(k));
    const q = next.toString();
    navigate(q ? `/?${q}` : '/');
  };

  useEffect(() => {
    if (periods.error) {
      setNow(undefined);
      setBefore(undefined);
      setLoading(false);
      return;
    }
    const ac = new AbortController();
    if (tick === 0) setLoading(true);
    setError('');
    Promise.all([
      api.getOverview({ ...periods.current, bucket: periods.bucket }, ac.signal),
      api.getOverview({ ...periods.previous, bucket: periods.bucket }, ac.signal),
      // The release lines are a nicety: the page does not fail when they cannot be loaded.
      api.getPerformance({ ...periods.current, bucket: periods.bucket }, ac.signal).then((r) => r.releases, () => [] as PerfRelease[]),
    ])
      .then(([a, b, r]) => {
        setNow(a);
        setBefore(b);
        setReleases(r);
      })
      .catch((e: unknown) => {
        if ((e as Error).name !== 'AbortError') setError(e instanceof ApiError ? e.message : 'Could not load the overview.');
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false);
      });
    return () => ac.abort();
  }, [api, periods, tick]);

  useEffect(() => {
    const id = window.setInterval(() => {
      if (!document.hidden) setTick((n) => n + 1);
    }, REFRESH_MS);
    return () => window.clearInterval(id);
  }, []);

  return (
    <div>
      <div className="catalog-head">
        <div>
          <h1>Overview</h1>
          <p className="muted small">{periods.summary} Times are UTC.</p>
        </div>
        <div className="hm-controls"><RangePicker value={choice} onChange={setParam} /></div>
      </div>
      <div aria-live="polite">
        {periods.error && <p role="alert" className="error">{periods.error}</p>}
        {error && <p role="alert" className="error">{error}</p>}
      </div>
      {loading && !now && !periods.error && <p className="muted">Loading…</p>}

      {now && before && (
        <>
          <section className="kpis" aria-label="Key numbers" aria-live="polite">
            {METRICS.map((m) => {
              const cur = m.value(now.totals);
              const prev = m.value(before.totals);
              const c = change(cur, prev);
              const t = tone(c, m.higherIsBetter);
              return (
                <article className="kpi" key={m.id}>
                  <small>{m.label}</small>
                  <strong>{m.format(cur)}</strong>
                  <em className={`delta delta-${t}`} title={`${periods.labels.before}: ${m.format(prev)}`}>
                    {ARROW[c.direction]} {c.pct === undefined ? (c.diff === 0 ? 'no change' : 'new') : `${Math.abs(c.pct)}%`} <span className="muted">vs {m.format(prev)}</span>
                  </em>
                </article>
              );
            })}
          </section>
          <SessionsChart current={now} previous={before} periods={periods} releases={releases} />
        </>
      )}
    </div>
  );
}
