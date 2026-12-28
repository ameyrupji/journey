import { useMicroApp } from '../lib/microapp';
import { useEffect, useMemo, useState } from 'react';
import { ApiError } from '../api/client';
import type { ReleasesResponse } from '../api/types';
import { AppBadge } from '../components/AppBadge';
import { RangePicker } from '../components/RangePicker';
import { ReleaseLink } from '../components/ReleaseLink';
import { ReleaseMarkers } from '../components/ReleaseNotes';
import { useAuth } from '../auth';
import { formatDateTime } from '../lib/format';
import { ago, ISSUES_DEFAULT, readIssuesRange } from '../lib/issues';
import { bucketLabel, bucketTitle, labelEvery, yScale } from '../lib/overview';
import { performancePeriod } from '../lib/performance';
import { activeNow, adoptionOf, KIND_HINT, KIND_LABEL, oldestFirst, releaseClass, shortUser, spanText } from '../lib/releases';
import { navigate } from '../lib/route';

const REFRESH_MS = 30_000;
const STRAGGLER_PAGE = 10;
const num = (n: number) => n.toLocaleString('en-US');

/** Sessions with an event in each hour or day, stacked by the release they run (oldest at the bottom), with a line where each release went out. */
function Adoption({ d }: { d: ReleasesResponse }) {
  const order = oldestFirst(d.releases);
  const totals = d.adoption.map((p) => Object.values(p.byRelease).reduce((n, v) => n + v, 0));
  const { top, ticks } = yScale(Math.max(0, ...totals));
  const W = 900;
  const H = 260;
  const box = { left: 44, top: 28, width: W - 44 - 14, height: H - 28 - 30 };
  const slot = box.width / Math.max(1, d.adoption.length);
  const every = labelEvery(d.adoption.length, 12);
  const unitMs = d.bucket === 'hour' ? 3_600_000 : 86_400_000;
  const first = d.adoption[0]?.at ?? 0;
  return (
    <article className="card-panel">
      <h2>Who is on which release</h2>
      <p className="muted small">Sessions that sent an event in each {d.bucket}, stacked by the release they run. A dashed line marks each deploy. After one, the older releases should shrink; a band that stays is people who have not reloaded.</p>
      <svg className="wk-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Active sessions per ${d.bucket} by release`}>
        {ticks.map((t) => {
          const y = box.top + box.height - (t / top) * box.height;
          return (
            <g key={t}>
              <line className="wk-grid" x1={box.left} x2={box.left + box.width} y1={y} y2={y} />
              <text className="wk-tick" x={box.left - 6} y={y + 4} textAnchor="end">{t}</text>
            </g>
          );
        })}
        {d.adoption.map((p, i) => {
          let y = box.top + box.height;
          return (
            <g key={p.at}>
              {order.map((r) => {
                const n = p.byRelease[r.release] ?? 0;
                if (!n) return null;
                const h = (n / top) * box.height;
                y -= h;
                return (
                  <rect key={r.release} className={`rel-bar ${releaseClass(r.release, d.releases)}`} x={box.left + i * slot + slot * 0.1} width={slot * 0.8} y={y} height={h}>
                    <title>{`${bucketTitle(p.at, d.bucket)} · ${r.release}: ${n} ${n === 1 ? 'session' : 'sessions'}`}</title>
                  </rect>
                );
              })}
              {i % every === 0 && <text className="wk-tick" x={box.left + i * slot + slot / 2} y={H - 8} textAnchor="middle">{bucketLabel(p.at, d.bucket)}</text>}
            </g>
          );
        })}
        <ReleaseMarkers
          items={order.slice(1).filter((r) => r.firstSeen >= first && r.firstSeen < first + unitMs * d.adoption.length).map((r) => ({ release: r.release, firstSeen: r.firstSeen, x: box.left + ((r.firstSeen - first) / unitMs) * slot }))}
          top={box.top - 6}
          bottom={box.top + box.height}
          labelY={box.top - 12}
          rightFrom={box.left + box.width * 0.85}
        />
      </svg>
      <p className="note pf-legend">
        {order.map((r) => <span key={r.release}><span className={`rel-key ${releaseClass(r.release, d.releases)}`} aria-hidden="true" /> {r.release}{r.release === d.latest ? ' (latest)' : ''}</span>)}
      </p>
      <table className="sr-only">
        <caption>Active sessions per {d.bucket} by release</caption>
        <thead><tr><th scope="col">{d.bucket === 'hour' ? 'Hour' : 'Day'}</th>{order.map((r) => <th key={r.release} scope="col">{r.release}</th>)}</tr></thead>
        <tbody>
          {d.adoption.map((p) => (
            <tr key={p.at}><th scope="row">{bucketTitle(p.at, d.bucket)}</th>{order.map((r) => <td key={r.release}>{p.byRelease[r.release] ?? 0}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </article>
  );
}

/**
 * Releases: which versions of the app are out there, how quickly people moved to the newest, and who is still on an older one. A
 * single-page app keeps running the version it loaded until the page is reloaded, so after a release the older versions do not
 * go quiet at once: this page shows that tail, and lists the sessions in it.
 */
export function ReleasesPage({ params }: { params: URLSearchParams }) {
  const { api } = useAuth();
  const choice = readIssuesRange(params);
  const app = useMicroApp(params);
  const [data, setData] = useState<ReleasesResponse | undefined>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  const [visible, setVisible] = useState(STRAGGLER_PAGE); // how many of the sessions still on an older release are listed
  const period = useMemo(() => performancePeriod(choice), [choice.range, choice.from, choice.to, tick]); // eslint-disable-line react-hooks/exhaustive-deps

  const setParam = (patch: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) (v ? next.set(k, v) : next.delete(k));
    navigate(`/releases?${next}`);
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
      .getReleases({ from: period.from, to: period.to, bucket: period.bucket, ...(app ? { app } : {}) }, ac.signal)
      .then(setData)
      .catch((e: unknown) => {
        if ((e as Error).name !== 'AbortError') setError(e instanceof ApiError ? e.message : 'Could not load the releases.');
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

  const now = data ? activeNow(data) : undefined;
  const last = data?.adoption.filter((p) => Object.keys(p.byRelease).length > 0).at(-1);
  const share = data && last ? adoptionOf(last.byRelease, data.latest).share : undefined;
  const st = data?.stragglers;
  return (
    <div>
      <div className="catalog-head">
        <div>
          <h1>Releases</h1>
          <p className="muted small">Which versions are out there, how fast people moved to the newest, and who is still on an older one. {app ? <>Showing <b>{app}</b> only. </> : null}{period.summary}</p>
        </div>
        <div className="hm-controls"><RangePicker value={choice} onChange={setParam} def={ISSUES_DEFAULT} /></div>
      </div>
      <div aria-live="polite">{(error || period.error) && <p role="alert" className="error">{error || period.error}</p>}</div>
      {loading && !data && <p className="muted">Loading…</p>}
      {data && data.releases.length === 0 && <p className="muted pad">No release is known for the sessions in this period. Sessions report the release in their session.start event.</p>}
      {data && data.releases.length > 0 && st && now && (
        <>
          <div className="tiles" role="region" aria-label="Key numbers">
            <div className="tile"><span>Latest release</span><strong>{data.latest}</strong><small className="muted">deployed {ago(data.deployedAt)}</small></div>
            <div className="tile" title="Sessions with an event in the last 30 minutes"><span>Active now on the latest</span><strong>{num(now.latest)}</strong></div>
            <div className="tile" title="Sessions with an event in the last 30 minutes"><span>Active now on older</span><strong>{num(now.older)}</strong></div>
            <div className="tile" title="In the most recent hour or day with activity"><span>On the latest release</span><strong>{share === undefined ? '—' : `${share}%`}</strong></div>
            <div className="tile" title="Sessions that sent an event after the latest release went out while running an older one"><span>Still on older since deploy</span><strong>{num(st.sessions)}{st.capped ? '+' : ''}</strong><small className="muted">{num(st.users)} {st.users === 1 ? 'user' : 'users'}</small></div>
          </div>

          <Adoption d={data} />

          <section className="panel table-card" aria-labelledby="rel-table">
            <h2 id="rel-table">Releases</h2>
            <table className="results rel-table">
              <thead>
                <tr><th scope="col">Release</th><th scope="col">Status</th><th scope="col">First deployed</th><th scope="col">Sessions started</th><th scope="col">Active now</th><th scope="col">Last event</th></tr>
              </thead>
              <tbody>
                {data.releases.map((r) => (
                  <tr key={r.release}>
                    <th scope="row"><span className={`rel-key ${releaseClass(r.release, data.releases)}`} aria-hidden="true" /> <ReleaseLink release={r.release} /></th>
                    <td><span className={`badge ${r.status === 'latest' ? 'tone-good' : 'tone-warn'}`}>{r.status === 'latest' ? 'Latest' : 'Outdated'}</span></td>
                    <td>{r.firstSeen ? formatDateTime(r.firstSeen) : '—'}</td>
                    <td>{num(r.sessions)}</td>
                    <td>{num(r.active)}</td>
                    <td title={formatDateTime(r.lastSeen)}>{ago(r.lastSeen)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="note muted small">Numbers cover the period above. How each release changed speed and errors is on the <a href="#/performance">Performance</a> page.</p>
          </section>

          <section className="panel table-card" aria-labelledby="rel-old">
            <h2 id="rel-old">Still on an older release</h2>
            <p className="muted small">
              Sessions that sent events after <b>{data.latest}</b> went out ({formatDateTime(data.deployedAt)}) while running an older release. A single-page app keeps the code it loaded until
              the page is reloaded, so a person who left a tab open stays on the old version. <b>{KIND_LABEL.carried}</b>: the session began before the release. <b>{KIND_LABEL.served}</b>: it began after the
              release and still got the old build, which points at a cache or service worker rather than at an open tab.
            </p>
            {st.list.length === 0 ? (
              <p className="muted pad">Nobody ran an older release after {data.latest} went out.</p>
            ) : (
              <div className="table-wrap">
                <table className="results">
                  <thead>
                    <tr><th scope="col">Session</th><th scope="col">User</th><th scope="col">Release</th><th scope="col">How</th><th scope="col">Started</th><th scope="col">Last seen</th><th scope="col">Events since</th><th scope="col">Browser</th><th scope="col">Device</th></tr>
                  </thead>
                  <tbody>
                    {st.list.slice(0, visible).map((s) => (
                      <tr key={s.sessionId}>
                        <td><a className="mono" href={`#/sessions/${encodeURIComponent(s.sessionId)}`}>{s.sessionId}</a>{s.app && s.app !== app && <> <AppBadge app={s.app} /></>}</td>
                        <td className="mono" title="A pseudonym: the same person has the same value in every session">{shortUser(s.userHash)}</td>
                        <td><span className={`rel-key ${releaseClass(s.release, data.releases)}`} aria-hidden="true" /> <ReleaseLink release={s.release} /></td>
                        <td><span className={`badge ${s.kind === 'served' ? 'tone-bad' : 'tone-warn'}`} title={KIND_HINT[s.kind]}>{KIND_LABEL[s.kind]}</span></td>
                        <td title={formatDateTime(s.startedAt)}>{ago(s.startedAt)}</td>
                        <td title={`${spanText(s.lastSeen - data.deployedAt)} after the release went out`}>{ago(s.lastSeen)}</td>
                        <td>{num(s.events)}</td>
                        <td>{s.browser ?? <span className="muted" title="Detail data: needs access to this app">—</span>}</td>
                        <td>{s.device ?? <span className="muted" title="Detail data: needs access to this app">—</span>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {st.list.length > 0 && (
              <div className="load-more">
                <span className="muted small">Showing {Math.min(visible, st.list.length)} of {num(st.sessions)}{st.capped ? '+' : ''} {st.sessions === 1 ? 'session' : 'sessions'}, the most recently active first. </span>
                {visible < st.list.length && <button type="button" onClick={() => setVisible((v) => v + STRAGGLER_PAGE)}>Show {Math.min(STRAGGLER_PAGE, st.list.length - visible)} more</button>}
              </div>
            )}
            <p className="note muted small">The user is a pseudonym, the same for one person in every session, as in the session list. Browser and device are detail data and only show for apps you have detail access to.</p>
          </section>
        </>
      )}
    </div>
  );
}
