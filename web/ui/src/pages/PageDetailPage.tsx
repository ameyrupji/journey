import { EnvPicker } from '../components/EnvPicker';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ApiError } from '../api/client';
import type { Dist, PageDetail, PageDim, PageElement, PageSession } from '../api/types';
import { AppBadge } from '../components/AppBadge';
import { useAuth } from '../auth';
import { rate } from '../lib/activity';
import { SLOW_API_MS } from '../lib/analytics';
import { formatDateTime, formatDuration } from '../lib/format';
import { apiFailPct, shareOf, slowestGroup } from '../lib/pagedetail';
import { rangeParams, rangeQuery, readRange } from '../lib/range';
import { apiFailRate, bounceRate, errorRate, lcpRating, MIN_SAMPLES } from '../lib/pages';

const SESSIONS_PER_LOAD = 10;
const num = (n: number) => n.toLocaleString('en-US');
const percent = (v: number | undefined) => (v === undefined ? '—' : `${v}%`);
const RATING_TEXT = { good: 'Good', needs: 'Needs work', poor: 'Poor' } as const;

function Tile({ label, value, hint, tone }: { label: string; value: ReactNode; hint?: string; tone?: 'bad' }) {
  return (
    <article className="kpi">
      <small>{label}</small>
      <strong className={tone ? `tone-text-${tone}` : ''}>{value}</strong>
      {hint && <em>{hint}</em>}
    </article>
  );
}

const ms = (d: Dist, at: 'p50' | 'p75' | 'p95' | 'p99') => (d.n > 0 ? formatDuration(d[at]) : '—');

/** The load phases in the order they happen, with Google's rating where there is one. A bar shows how long each takes at p75. */
function Phases({ d }: { d: PageDetail }) {
  const p = d.page;
  const rows: Array<{ key: string; label: string; hint: string; dist: Dist; rating?: 'ttfb' | 'fcp' | 'lcp' }> = [
    { key: 'ttfb', label: 'Server responds', hint: 'Time to first byte', dist: p.ttfb, rating: 'ttfb' },
    { key: 'fcp', label: 'First paint', hint: 'First contentful paint', dist: p.fcp, rating: 'fcp' },
    { key: 'lcp', label: 'Main content shown', hint: 'Largest contentful paint', dist: p.lcp, rating: 'lcp' },
    { key: 'load', label: 'Fully loaded', hint: 'Page load, or a client-side page change until its view is ready and its calls are done', dist: p.load },
  ];
  const max = Math.max(1, ...rows.map((r) => r.dist.p75));
  return (
    <table className="results phases" aria-label="Load phases">
      <thead>
        <tr><th scope="col">Phase</th><th scope="col">p50</th><th scope="col">p75</th><th scope="col">p95</th><th scope="col">p99</th><th scope="col" aria-label="p75 as a bar" /></tr>
      </thead>
      <tbody>
        {rows.map((r) => {
          const rating = r.rating && r.dist.n > 0 ? rate(r.rating, r.dist.p75) : undefined;
          return (
            <tr key={r.key}>
              <th scope="row" title={r.hint}>{r.label}</th>
              <td>{ms(r.dist, 'p50')}</td>
              <td className={rating ? `rate rate-${rating}` : undefined} title={rating ? `${RATING_TEXT[rating]} · ${num(r.dist.n)} samples` : `${num(r.dist.n)} samples`}>{ms(r.dist, 'p75')}</td>
              <td>{ms(r.dist, 'p95')}</td>
              <td>{ms(r.dist, 'p99')}</td>
              <td className="bar-cell" aria-hidden="true">{r.dist.n > 0 && <i className="hbar" style={{ width: `${(100 * r.dist.p75) / max}%` }} />}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/** Which element held the page back: the one the browser painted last (LCP), and the ones that moved. */
function Elements({ d }: { d: PageDetail }) {
  const els = d.elements ?? [];
  const shifts = d.shifts ?? [];
  const top: PageElement | undefined = els[0];
  return (
    <section className="panel table-card">
      <h2>What is slow to render</h2>
      <p className="muted small">
        The largest paint is the element the browser draws last: the page does not look loaded until it appears. Elements are named by tag, id and class, never by their text.
      </p>
      {els.length === 0 ? (
        <p className="muted pad">No element was recorded for this page. It needs the Journey SDK with element capture and a browser that reports the largest paint (Chrome, Edge).</p>
      ) : (
        <>
          {top && top.slow > 0 && (
            <p className="insight" role="status">
              <b className="mono">{top.element}</b> is the slowest-rendering element: it was the largest paint {top.count === 1 ? 'once' : `${num(top.count)} times`}, and {top.slow === top.count ? 'every time' : `${num(top.slow)} of those`} took longer than 2.5 s (p75 {formatDuration(top.p75Ms)}).
            </p>
          )}
          <div className="table-wrap">
            <table className="results pages-table" aria-label="Slowest elements to render">
              <thead>
                <tr>
                  <th scope="col">Element</th>
                  <th scope="col" title="Times it was the largest paint">Largest paint</th>
                  <th scope="col" title="Of those, how many took longer than 2.5 s">Slower than 2.5 s</th>
                  <th scope="col">p50</th>
                  <th scope="col">p75</th>
                  <th scope="col">p95</th>
                  <th scope="col">Image</th>
                </tr>
              </thead>
              <tbody>
                {els.map((e) => {
                  const rating = rate('lcp', e.p75Ms);
                  return (
                    <tr key={e.element}>
                      <th scope="row"><code className="mono el-path">{e.element}</code> <span className="muted small">{e.tag}</span></th>
                      <td>{num(e.count)}</td>
                      <td className={e.slow ? 'error-text' : undefined}>{num(e.slow)}</td>
                      <td>{formatDuration(e.p50Ms)}</td>
                      <td className={`rate rate-${rating}`} title={RATING_TEXT[rating]}>{formatDuration(e.p75Ms)}</td>
                      <td>{formatDuration(e.p95Ms)}</td>
                      <td className="mono small">{e.url ? <span title={e.url}>{e.url.replace(/^https?:\/\/[^/]+/, '').slice(-40)}</span> : '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
      {shifts.length > 0 && (
        <>
          <h3 className="sub-h">Elements that moved (layout shift)</h3>
          <div className="table-wrap">
            <table className="results pages-table" aria-label="Elements that moved">
              <thead>
                <tr><th scope="col">Element</th><th scope="col">Times</th><th scope="col" title="Shift score at the 75th percentile (good is under 0.1)">Typical shift (p75)</th><th scope="col">Worst shift</th></tr>
              </thead>
              <tbody>
                {shifts.map((s) => (
                  <tr key={s.element}>
                    <th scope="row"><code className="mono el-path">{s.element}</code></th>
                    <td>{num(s.count)}</td>
                    <td className={`rate rate-${rate('cls', s.p75)}`}>{s.p75}</td>
                    <td>{s.worst}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}

function DimTable({ title, rows, noun }: { title: string; rows: PageDim[]; noun: string }) {
  const insight = slowestGroup(rows, noun);
  return (
    <section className="panel table-card">
      <h2>{title}</h2>
      {rows.length === 0 ? (
        <p className="muted pad">No data.</p>
      ) : (
        <div className="table-wrap">
          <table className="results pages-table" aria-label={title}>
            <thead>
              <tr>
                <th scope="col">{noun[0]!.toUpperCase() + noun.slice(1)}</th>
                <th scope="col">Sessions</th>
                <th scope="col" title="Share of the sessions on this page">Share</th>
                <th scope="col">Views</th>
                <th scope="col">Load p50</th>
                <th scope="col">Load p95</th>
                <th scope="col">LCP p75</th>
                <th scope="col">Sessions with errors</th>
                <th scope="col">API calls failed</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((x) => {
                const lcp = x.lcp.n > 0 ? rate('lcp', x.lcp.p75) : undefined;
                const few = x.load.n > 0 && x.load.n < MIN_SAMPLES;
                return (
                  <tr key={x.name}>
                    <th scope="row">{x.name}</th>
                    <td>{num(x.sessions)}</td>
                    <td className="bar-cell">
                      <span className="share"><span className="share-track" aria-hidden="true"><i style={{ width: `${shareOf(x, rows) ?? 0}%` }} /></span> {percent(shareOf(x, rows))}</span>
                    </td>
                    <td>{num(x.views)}</td>
                    <td className={few ? 'muted' : undefined} title={x.load.n ? `${num(x.load.n)} loads${few ? ' (too few for a reliable number)' : ''}` : undefined}>{ms(x.load, 'p50')}</td>
                    <td className={few ? 'muted' : undefined}>{ms(x.load, 'p95')}</td>
                    <td className={lcp ? `rate rate-${lcp}` : undefined}>{ms(x.lcp, 'p75')}</td>
                    <td className={x.errorSessions ? 'error-text' : undefined}>{percent(x.sessions ? Math.round((x.errorSessions / x.sessions) * 1000) / 10 : undefined)}</td>
                    <td className={x.apiErrors ? 'error-text' : undefined} title={`${num(x.apiErrors)} of ${num(x.apiCalls)} calls`}>{percent(apiFailPct(x))}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {insight && <p className="muted small insight">{insight}</p>}
    </section>
  );
}

/**
 * One page in depth: its numbers, where its time goes (load phases, slow API calls, long tasks), how it does on each browser,
 * device type and operating system, and the sessions that viewed it, each one a click from its replay.
 */
export function PageDetailPage({ params }: { params: URLSearchParams }) {
  const { api } = useAuth();
  const app = params.get('app') ?? '';
  const route = params.get('route') ?? '';
  const choice = readRange(params);
  const [data, setData] = useState<PageDetail | undefined>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  // The sessions list grows ten at a time, so a page with a lot of errors still opens quickly.
  const [list, setList] = useState<PageSession[]>([]);
  const [counts, setCounts] = useState({ total: 0, withErrors: 0 });
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [more, setMore] = useState<'idle' | 'loading' | 'failed'>('idle');
  const range = useMemo(() => rangeParams(choice.range, choice.from, choice.to), [choice.range, choice.from, choice.to]);

  useEffect(() => {
    setList(data?.sessions ?? []);
    setCounts({ total: data?.sessionsTotal ?? 0, withErrors: data?.sessionsWithErrors ?? 0 });
    setErrorsOnly(false);
    setMore('idle');
  }, [data]);

  /** Fetch ten sessions: more of the current list, or (with `replace`) a fresh first ten, for example after the errors-only switch. */
  const fetchSessions = (opts: { errors: boolean; replace: boolean }) => {
    setMore('loading');
    api
      .getPageSessions({ app, route, ...range, limit: SESSIONS_PER_LOAD, offset: opts.replace ? 0 : list.length, errorsOnly: opts.errors })
      .then((res) => {
        setList((cur) => (opts.replace ? res.sessions : [...cur, ...res.sessions.filter((s) => !cur.some((c) => c.sessionId === s.sessionId))]));
        setCounts({ total: res.total, withErrors: res.withErrors });
        setMore('idle');
      })
      .catch(() => setMore('failed'));
  };
  const toggleErrors = (on: boolean) => {
    setErrorsOnly(on);
    fetchSessions({ errors: on, replace: true });
  };
  const shownTotal = errorsOnly ? counts.withErrors : counts.total;

  useEffect(() => {
    if (!app || !route) return;
    const ac = new AbortController();
    setLoading(true);
    setError('');
    setData(undefined);
    api
      .getPageDetail({ app, route, ...range }, ac.signal)
      .then(setData)
      .catch((e: unknown) => {
        if ((e as Error).name !== 'AbortError') setError(e instanceof ApiError ? (e.status === 404 ? 'This page had no views in these dates.' : e.message) : 'Could not load the page.');
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false);
      });
    return () => ac.abort();
  }, [api, app, route, range]);

  const back = `#/pages?${new URLSearchParams(rangeQuery(choice))}`;
  const apiTotal = useMemo(() => (data?.apis ?? []).reduce((n, a) => n + a.totalMs, 0), [data]);
  const p = data?.page;
  const lt = data?.longTasks;

  return (
    <div>
      <a href={back} className="back-link">← Pages</a>
      <div className="catalog-head">
        <div>
          <h1>
            <span className="mono">{route || 'Page'}</span> {app && <AppBadge app={app} />}
          </h1>
          <p className="muted small">How this page loads, who it loads slowly for, and the sessions that viewed it.{choice.range === '7d' ? ' Covers the past 7 days.' : choice.range === '24h' ? ' Covers the past 24 hours.' : ''}</p>
        </div>
        <div className="hm-controls"><EnvPicker /></div>
      </div>
      {!app || !route ? <p role="alert" className="error">Pick a page from the Pages table.</p> : null}
      <div aria-live="polite">{error && <p role="alert" className="error">{error}</p>}</div>
      {loading && !data && !error && app && route && <p className="muted">Loading…</p>}

      {data && p && (
        <>
          <section className="kpis" aria-label="Page totals">
            <Tile label="Views" value={num(p.views)} hint={`${num(p.sessions)} ${p.sessions === 1 ? 'session' : 'sessions'}`} />
            <Tile label="Load time p95" value={ms(p.load, 'p95')} hint={p.load.n ? `p50 ${ms(p.load, 'p50')} · p99 ${ms(p.load, 'p99')}` : 'no loads recorded'} />
            <Tile
              label="LCP p75"
              value={p.lcp.n ? <span className={`rate rate-${lcpRating(p)}`}>{formatDuration(p.lcp.p75)}</span> : '—'}
              hint={p.lcp.n ? RATING_TEXT[lcpRating(p)!] : 'Core Web Vital'}
            />
            <Tile label="Bounce rate" value={percent(bounceRate(p))} hint="sessions that saw one page" />
            <Tile label="Sessions with errors" value={percent(errorRate(p))} tone={p.errorSessions ? 'bad' : undefined} hint={`${num(p.jsErrors)} JavaScript ${p.jsErrors === 1 ? 'error' : 'errors'}`} />
            <Tile label="API calls failed" value={percent(apiFailRate(p))} hint={`${num(p.apiCalls)} calls from this page`} />
          </section>

          <section className="panel table-card">
            <h2>Where the time goes</h2>
            <Phases d={data} />
            {lt && (
              <p className="small insight">
                {lt.count === 0 ? (
                  <span className="muted">No long tasks (work that froze the page for 50 ms or more) were recorded.</span>
                ) : (
                  <>
                    <b>{num(lt.count)}</b> long {lt.count === 1 ? 'task' : 'tasks'} in {num(lt.sessions)} {lt.sessions === 1 ? 'session' : 'sessions'} froze the page for <b>{formatDuration(lt.totalMs)}</b> in total (p95 {formatDuration(lt.p95Ms)}).
                  </>
                )}
              </p>
            )}
          </section>

          {!data.detail ? (
            <p className="notice small" role="status">
              <span aria-hidden="true">🔒</span> The slow API calls and the browser, device and operating system breakdowns need access to the {app} app.
            </p>
          ) : (
            <>
              <Elements d={data} />
              <section className="panel table-card">
                <h2>Slowest API calls from this page</h2>
                {(data.apis ?? []).length === 0 ? (
                  <p className="muted pad">No API calls were recorded from this page.</p>
                ) : (
                  <div className="table-wrap">
                    <table className="results pages-table" aria-label="API calls from this page">
                      <thead>
                        <tr><th scope="col">Call</th><th scope="col">Calls</th><th scope="col">p50</th><th scope="col">p95</th><th scope="col">Failed</th><th scope="col" title="Share of all the time this page spends waiting for API calls">Share of wait</th></tr>
                      </thead>
                      <tbody>
                        {data.apis!.map((a) => (
                          <tr key={`${a.method} ${a.path}`}>
                            <th scope="row"><span className="method-pill mono">{a.method || 'GET'}</span> <span className="mono">{a.path || '(unknown)'}</span></th>
                            <td>{num(a.calls)}</td>
                            <td>{formatDuration(a.p50Ms)}</td>
                            <td className={a.p95Ms > SLOW_API_MS ? 'rate rate-poor' : undefined} title={a.p95Ms > SLOW_API_MS ? `Slower than ${SLOW_API_MS} ms` : undefined}>{formatDuration(a.p95Ms)}</td>
                            <td className={a.errors ? 'error-text' : undefined}>{percent(a.calls ? Math.round((a.errors / a.calls) * 1000) / 10 : undefined)}</td>
                            <td>{percent(apiTotal > 0 ? Math.round((a.totalMs / apiTotal) * 1000) / 10 : undefined)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
              <DimTable title="Devices" rows={data.devices ?? []} noun="device" />
              <DimTable title="Browsers" rows={data.browsers ?? []} noun="browser" />
              <DimTable title="Operating systems" rows={data.oses ?? []} noun="operating system" />
            </>
          )}

          <section className="panel table-card">
            <h2>
              Sessions that viewed this page <small className="muted">· showing {list.length} of {shownTotal}</small>
            </h2>
            {counts.total > 0 && (
              <div className="sessions-bar">
                <label className="switch">
                  <input type="checkbox" checked={errorsOnly} disabled={more === 'loading' || counts.withErrors === 0} onChange={(e) => toggleErrors(e.target.checked)} />
                  <span className="switch-ui" aria-hidden="true" />
                  Only sessions with errors ({num(counts.withErrors)})
                </label>
                {counts.withErrors > 0 && !errorsOnly && <span className="muted small">Sessions with errors are listed first.</span>}
              </div>
            )}
            {list.length === 0 ? (
              <p className="muted pad">{more === 'loading' ? 'Loading…' : 'No sessions.'}</p>
            ) : (
              <div className="table-wrap">
                <table className="results" aria-label="Sessions that viewed this page">
                  <thead>
                    <tr>
                      <th scope="col">Session</th>
                      <th scope="col">Viewed</th>
                      <th scope="col">Load time</th>
                      <th scope="col">JS errors</th>
                      <th scope="col">API failed</th>
                      {data.detail && <th scope="col">Browser</th>}
                      {data.detail && <th scope="col">Device</th>}
                      <th scope="col">Playback</th>
                    </tr>
                  </thead>
                  <tbody>
                    {list.map((s) => (
                      <tr key={s.sessionId}>
                        <th scope="row"><a href={`#/sessions/${encodeURIComponent(s.sessionId)}`}>{s.sessionId}</a></th>
                        <td>{formatDateTime(s.viewedAt)}</td>
                        <td>{s.loadN > 0 ? formatDuration(s.loadMs) : '—'}</td>
                        <td className={s.jsErrors ? 'error-text' : undefined}>{s.jsErrors}</td>
                        <td className={s.apiFailed ? 'error-text' : undefined}>{s.apiFailed}</td>
                        {data.detail && <td>{s.browser || '—'}</td>}
                        {data.detail && <td>{s.device || '—'}</td>}
                        <td><a href={`#/sessions/${encodeURIComponent(s.sessionId)}`} aria-label={`Play session ${s.sessionId}`}>▶ Play</a></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {more === 'failed' && <p role="alert" className="error small">Could not load sessions. Try again.</p>}
            {list.length < shownTotal && (
              <p className="load-more">
                <button type="button" onClick={() => fetchSessions({ errors: errorsOnly, replace: false })} disabled={more === 'loading'}>
                  {more === 'loading' ? 'Loading…' : `Load ${Math.min(SESSIONS_PER_LOAD, shownTotal - list.length)} more`}
                </button>
              </p>
            )}
          </section>
        </>
      )}
    </div>
  );
}
