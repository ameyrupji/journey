import { useEffect, useMemo, useState } from 'react';
import { ApiError } from '../api/client';
import type { IssueDetail, IssueOccurrence, IssueState } from '../api/types';
import { AppBadge } from '../components/AppBadge';
import { RangePicker } from '../components/RangePicker';
import { useAuth } from '../auth';
import { formatDateTime } from '../lib/format';
import { ago, ISSUES_DEFAULT, issuesPeriod, readIssuesRange } from '../lib/issues';
import { bucketLabel, bucketTitle, labelEvery, yScale } from '../lib/overview';
import { rangeQuery } from '../lib/range';
import { navigate } from '../lib/route';
import { AiInsights } from '../components/AiInsights';
import { ReleaseLink } from '../components/ReleaseLink';
import { ReleaseMarkers } from '../components/ReleaseNotes';
import { OverlayLegend, ReleaseOverlayPicker, useReleaseOverlay } from '../components/ReleaseOverlay';
import { overlayLift, type OverlayApp } from '../lib/overlay';
import { SourceLabel, StateIcon } from './IssuesPage';

const num = (n: number) => n.toLocaleString('en-US');

/** How often the issue happened, per hour or per day, as bars. */
function Occurrences({ d, overlay, showOwn }: { d: IssueDetail; overlay: OverlayApp[]; showOwn: boolean }) {
  const values = d.buckets.map((b) => b.sessions);
  const { top, ticks } = yScale(Math.max(0, ...values));
  const W = 680;
  const lift = overlayLift(overlay.length); // room above the plot for the version labels of other micro apps
  const H = 200 + lift;
  const box = { left: 40, top: 26 + lift, width: W - 40 - 10, height: 200 - 26 - 28 };
  const slot = box.width / Math.max(1, values.length);
  const every = labelEvery(values.length);
  const xOf = (at: number) => box.left + ((at - (d.buckets[0]?.at ?? 0)) / (d.bucket === 'hour' ? 3_600_000 : 86_400_000)) * slot;
  return (
    <svg className="wk-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Events per ${d.bucket}`}>
      {ticks.map((t) => {
        const y = box.top + box.height - (t / top) * box.height;
        return (
          <g key={t}>
            <line className="wk-grid" x1={box.left} x2={box.left + box.width} y1={y} y2={y} />
            <text className="wk-tick" x={box.left - 6} y={y + 4} textAnchor="end">{t}</text>
          </g>
        );
      })}
      {d.buckets.map((b, i) => {
        const h = (b.sessions / top) * box.height;
        return (
          <g key={b.at}>
            <rect className="iss-bar" x={box.left + i * slot + slot * 0.12} width={slot * 0.76} y={box.top + box.height - h} height={h}>
              <title>{`${bucketTitle(b.at, d.bucket)}: ${b.sessions} ${b.sessions === 1 ? 'event' : 'events'}`}</title>
            </rect>
            {i % every === 0 && <text className="wk-tick" x={box.left + i * slot + slot / 2} y={H - 8} textAnchor="middle">{bucketLabel(b.at, d.bucket)}</text>}
          </g>
        );
      })}
      <ReleaseMarkers
        items={(showOwn ? d.deploys : []).map((r) => ({ release: r.release, firstSeen: r.firstSeen, x: xOf(r.firstSeen) }))}
        extra={overlay.map((o) => ({ app: o.app, tone: o.tone, items: o.releases.map((r) => ({ release: r.release, firstSeen: r.firstSeen, x: xOf(r.firstSeen) })) }))}
        top={box.top - 6}
        bottom={box.top + box.height}
        labelY={box.top - 10}
        rightFrom={box.left + box.width * 0.85}
      />
    </svg>
  );
}

/**
 * One issue, as a GitHub issue page: its number and title, whether it is open or closed (with a button to change that), how
 * often it happened, the latest occurrences with a link to each session, and the releases it happened in.
 */
export function IssueDetailPage({ number, params }: { number: number; params: URLSearchParams }) {
  const { api } = useAuth();
  const choice = readIssuesRange(params);
  const [d, setD] = useState<IssueDetail | undefined>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [events, setEvents] = useState<IssueOccurrence[]>([]);
  const [more, setMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [tick, setTick] = useState(0);
  const period = useMemo(() => issuesPeriod(choice), [choice.range, choice.from, choice.to, tick]); // eslint-disable-line react-hooks/exhaustive-deps
  const keep = new URLSearchParams(rangeQuery(choice, ISSUES_DEFAULT)).toString();
  const overlay = useReleaseOverlay(params, d?.issue.app ?? '', { from: period.from, to: period.to });

  const setParam = (patch: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) (v ? next.set(k, v) : next.delete(k));
    navigate(`/issues/${number}?${next}`);
  };

  useEffect(() => {
    const ac = new AbortController();
    setLoading(true);
    setError('');
    api
      .getIssue(number, period, ac.signal)
      .then((r) => {
        setD(r);
        setEvents(r.recent);
        setMore(r.recentMore);
      })
      .catch((e: unknown) => {
        if ((e as Error).name !== 'AbortError') {
          setD(undefined);
          setError(e instanceof ApiError && e.status === 404 ? 'There is no such issue, or it belongs to an app you do not have detail access to.' : e instanceof ApiError ? e.message : 'Could not load the issue.');
        }
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false);
      });
    return () => ac.abort();
  }, [api, number, period, tick]);

  const change = async (to: IssueState) => {
    if (!d) return;
    setBusy(true);
    setError('');
    try {
      await api.setIssueState(number, to);
      setTick((n) => n + 1);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not change the issue.');
    } finally {
      setBusy(false);
    }
  };

  const loadMore = async () => {
    setLoadingMore(true);
    setError('');
    try {
      const r = await api.getIssueEvents(number, { ...period, offset: events.length });
      setEvents((cur) => [...cur, ...r.events]);
      setMore(r.more);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not load more events.');
    } finally {
      setLoadingMore(false);
    }
  };

  const back = `#/issues${keep ? `?${keep}` : ''}`;
  const i = d?.issue;
  return (
    <div>
      <p className="crumbs"><a href={back}>← All issues</a></p>
      <div aria-live="polite">{error && <p role="alert" className="error">{error}</p>}</div>
      {loading && !d && <p className="muted">Loading…</p>}
      {i && d && (
        <>
          <div className="catalog-head">
            <div>
              <h1 className="iss-h1">{i.title} <span className="muted iss-num">#{i.number}</span></h1>
              <p className="iss-sub">
                <span className={`iss-state iss-state-${i.state}`}><StateIcon state={i.state} regressed={i.regressed} /> {i.state === 'open' ? 'Open' : i.state === 'ignored' ? 'Ignored' : 'Closed'}</span>{' '}
                <SourceLabel source={i.source} /> <AppBadge app={i.app} />
                {i.regressed && <span className="label label-regressed" title="It was closed, and it happened again afterwards">Regressed</span>}
                <span className="muted small"> · first seen {formatDateTime(i.firstSeen)} · last seen <span title={formatDateTime(i.lastSeen)}>{ago(i.lastSeen)}</span>{i.state === 'closed' && i.closedAt ? ` · closed by ${i.closedBy ?? 'someone'} ${ago(i.closedAt)}` : ''}{i.state === 'ignored' && i.ignoredAt ? ` · ignored by ${i.ignoredBy ?? 'someone'} ${ago(i.ignoredAt)}` : ''}</span>
              </p>
            </div>
            <div className="hm-controls">
              {i.state === 'open' ? (
                <>
                  <button type="button" onClick={() => void change('ignored')} disabled={busy} title="Hide it from the open list without fixing it. It stays ignored however often it happens.">{busy ? 'Saving…' : 'Ignore issue'}</button>
                  <button type="button" onClick={() => void change('closed')} disabled={busy}>{busy ? 'Saving…' : 'Close issue'}</button>
                </>
              ) : (
                <button type="button" onClick={() => void change('open')} disabled={busy} className="primary">{busy ? 'Saving…' : 'Reopen issue'}</button>
              )}
              <ReleaseOverlayPicker app={i.app} selected={overlay.selected} showOwn={overlay.showOwn} onChange={setParam} />
              <RangePicker value={choice} onChange={setParam} def={ISSUES_DEFAULT} />
            </div>
          </div>
          <div className="tiles" role="region" aria-label="This issue in the period">
            <div className="tile"><span>Events</span><strong>{num(i.occurrences)}</strong></div>
            <div className="tile"><span>Sessions</span><strong>{num(i.sessions)}</strong></div>
            <div className="tile"><span>First release</span><strong>{d.releases[0]?.release ?? '—'}</strong></div>
            <div className="tile"><span>Latest release</span><strong>{d.releases.at(-1)?.release ?? '—'}</strong></div>
          </div>
          <section className="card-panel">
            <h2>Events per {d.bucket}</h2>
            <Occurrences d={d} overlay={overlay.data} showOwn={overlay.showOwn} />
            {((overlay.showOwn && d.deploys.length > 0) || overlay.data.length > 0) && <p className="note pf-legend">{overlay.showOwn && d.deploys.length > 0 && <span><span className="pf-key pf-krel" aria-hidden="true" /> release first deployed</span>}<OverlayLegend data={overlay.data} /></p>}
          </section>

          <AiInsights d={d} events={events} />

          <section className="panel table-card" aria-labelledby="iss-recent">
            <h2 id="iss-recent">Latest events</h2>
            {events.length === 0 ? (
              <p className="muted pad">None in this period.</p>
            ) : (
              <div className="table-wrap">
                <table className="results">
                  <thead><tr><th scope="col">When</th><th scope="col">Session</th><th scope="col">Page</th><th scope="col">Release</th><th scope="col">Browser</th><th scope="col">Device</th></tr></thead>
                  <tbody>
                    {events.map((o) => (
                      <tr key={`${o.sessionId}-${o.at}`}>
                        <td title={formatDateTime(o.at)}>{ago(o.at)}</td>
                        <td><a className="mono" href={`#/sessions/${encodeURIComponent(o.sessionId)}`}>{o.sessionId}</a></td>
                        <td className="mono">{o.route ?? '—'}</td>
                        <td>{o.release ? <ReleaseLink release={o.release} /> : '—'}</td>
                        <td>{o.browser ?? '—'}</td>
                        <td>{o.device ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {events.length > 0 && (
              <div className="load-more">
                <span className="muted small">Showing {events.length} {events.length === 1 ? 'event' : 'events'}{more ? '' : ': that is all of them in this period'}. </span>
                {more && <button type="button" onClick={() => void loadMore()} disabled={loadingMore}>{loadingMore ? 'Loading…' : 'Load more'}</button>}
              </div>
            )}
          </section>

          <section className="panel table-card" aria-labelledby="iss-rel">
            <h2 id="iss-rel">By release</h2>
            <p className="muted small">Which releases the sessions with this issue were running: an issue that starts with a release was probably brought by it.</p>
            {d.releases.length === 0 ? (
              <p className="muted pad">No release is known for these sessions.</p>
            ) : (
              <table className="results">
                <thead><tr><th scope="col">Release</th><th scope="col">First deployed</th><th scope="col">Events</th><th scope="col">Sessions</th></tr></thead>
                <tbody>
                  {d.releases.map((r) => (
                    <tr key={r.release}>
                      <td><ReleaseLink release={r.release} bold /></td>
                      <td>{r.firstSeen ? formatDateTime(r.firstSeen) : '—'}</td>
                      <td>{num(r.occurrences)}</td>
                      <td>{num(r.sessions)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        </>
      )}
    </div>
  );
}
