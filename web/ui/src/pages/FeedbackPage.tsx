import { useMicroApp } from '../lib/microapp';
import { useEffect, useMemo, useState } from 'react';
import { ApiError } from '../api/client';
import type { FeedbackCommentsResponse, FeedbackResponse, FeedbackSurveysResponse } from '../api/types';
import { ReleaseLink } from '../components/ReleaseLink';
import { Axis, geo, label, Markers, title, W } from '../components/FeedbackParts';
import { useAuth } from '../auth';
import { PeriodPicker } from '../components/RangePicker';
import { OverlayLegend, ReleaseOverlayPicker, useReleaseOverlay } from '../components/ReleaseOverlay';
import { overlayLift, type OverlayApp } from '../lib/overlay';
import { CesPanel, CsatPanel, TasksPanel } from '../components/FeedbackSurveys';
import { readTab, SURVEY_TABS } from '../lib/surveys';
import { feedbackPeriod, fbVerdict, npsValue, PERIODS, share, signed, type FbVerdict } from '../lib/feedback';
import { formatDateTime } from '../lib/format';
import { ago } from '../lib/issues';
import { labelEvery, linePoints, pathOf, yScale } from '../lib/overview';
import { navigate } from '../lib/route';

const REFRESH_MS = 60_000;
const PAGE = 10; // comments per page
const VERDICT: Record<FbVerdict, { text: string; tone: string; title: string }> = {
  better: { text: 'Better', tone: 'tone-good', title: 'NPS is at least 5 points higher than in the release before' },
  worse: { text: 'Worse', tone: 'tone-bad', title: 'NPS is at least 5 points lower than in the release before' },
  steady: { text: 'About the same', tone: 'tone-muted', title: 'NPS moved by less than 5 points' },
  few: { text: 'Too few answers', tone: 'tone-muted', title: 'Fewer than 30 answers in this release or the one before: not enough to judge' },
};
/** NPS over time, from -100 to 100, with a line at 0 and a dashed line at every release deployed in the period. */
function NpsChart({ data, overlay, marks }: { data: FeedbackResponse; overlay: OverlayApp[]; marks: Array<{ release: string; firstSeen: number }> }) {
  const lift = overlayLift(overlay.length);
  const { box, H } = geo(lift);
  const values = data.series.map((p) => npsValue(p));
  const y = (v: number) => box.top + box.height - ((v + 100) / 200) * box.height;
  const pts = linePoints(values.map((v) => v ?? 0), box, 1).map((p, i) => ({ x: p.x, y: values[i] === undefined ? 0 : y(values[i]!) }));
  const lines: number[][] = [];
  let cur: number[] = [];
  values.forEach((v, i) => {
    if (v === undefined) {
      if (cur.length) lines.push(cur);
      cur = [];
    } else cur.push(i);
  });
  if (cur.length) lines.push(cur);
  const has = values.some((v) => v !== undefined);
  return (
    <article className="card-panel fb-chart">
      <h2>NPS over time</h2>
      <p className="muted small">Percent promoters (9-10) minus percent detractors (0-6) for each {data.bucket}. Above 0 is more promoters than detractors.</p>
      {!has ? (
        <p className="muted pad">Nobody answered in this period.</p>
      ) : (
        <svg className="wk-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`NPS over time by ${data.bucket}, with the releases marked`}>
          {[-100, -50, 0, 50, 100].map((t) => (
            <g key={t}>
              <line className={t === 0 ? 'wk-grid fb-zero' : 'wk-grid'} x1={box.left} x2={box.left + box.width} y1={y(t)} y2={y(t)} />
              <text className="wk-tick" x={box.left - 6} y={y(t) + 4} textAnchor="end">{t}</text>
            </g>
          ))}
          <Axis points={data.series} bucket={data.bucket} lift={lift} />
          <Markers series={data.series} overlay={overlay} marks={marks} />
          <g className="pf-series pf-s0">
            {lines.map((run) => (run.length > 1 ? <path key={run[0]} className="pf-line" d={pathOf(run.map((i) => pts[i]!))} /> : null))}
            {values.map((v, i) =>
              v === undefined ? null : (
                <g key={i} className="fb-dot">
                  <circle className="fb-hit" cx={pts[i]!.x} cy={pts[i]!.y} r={10} />
                  <circle className="pf-point" cx={pts[i]!.x} cy={pts[i]!.y} r={3} />
                  <g className="fb-tip" pointerEvents="none">
                    <rect x={Math.min(Math.max(pts[i]!.x - 70, 2), W - 142)} y={Math.max(pts[i]!.y - 46, 2)} width={140} height={34} rx={5} />
                    <text x={Math.min(Math.max(pts[i]!.x, 72), W - 72)} y={Math.max(pts[i]!.y - 46, 2) + 14} textAnchor="middle" className="fb-tip-nps">NPS {signed(v)}</text>
                    <text x={Math.min(Math.max(pts[i]!.x, 72), W - 72)} y={Math.max(pts[i]!.y - 46, 2) + 28} textAnchor="middle" className="fb-tip-sub">{title(data.series[i]!.at, data.bucket)} · {data.series[i]!.responses} answers</text>
                  </g>
                  <title>{`${title(data.series[i]!.at, data.bucket)} · NPS ${signed(v)} from ${data.series[i]!.responses} answers`}</title>
                </g>
              ),
            )}
          </g>
        </svg>
      )}
      <p className="note pf-legend">
        <span><span className="pf-key pf-k0" aria-hidden="true" /> NPS</span>
        {marks.length > 0 && <span><span className="pf-key pf-krel" aria-hidden="true" /> release deployed</span>}
        <OverlayLegend data={overlay} />
      </p>
      <table className="sr-only">
        <caption>NPS over time</caption>
        <thead><tr><th scope="col">{data.bucket === 'month' ? 'Month' : 'Day'}</th><th scope="col">NPS</th><th scope="col">Answers</th></tr></thead>
        <tbody>{data.series.map((p) => <tr key={p.at}><th scope="row">{title(p.at, data.bucket)}</th><td>{p.responses ? signed(p.nps) : '—'}</td><td>{p.responses}</td></tr>)}</tbody>
      </table>
    </article>
  );
}

/** How many answered, split into promoters, passives and detractors, for each day or month. */
function MixChart({ data, overlay, marks }: { data: FeedbackResponse; overlay: OverlayApp[]; marks: Array<{ release: string; firstSeen: number }> }) {
  const { box, H } = geo(overlayLift(overlay.length));
  const max = Math.max(0, ...data.series.map((p) => p.responses));
  const { top, ticks } = yScale(max);
  const n = data.series.length;
  const slot = box.width / Math.max(1, n);
  const bar = Math.max(2, Math.min(28, slot * 0.7));
  const cx = (i: number) => box.left + slot * (i + 0.5);
  const h = (v: number) => (top > 0 ? (v / top) * box.height : 0);
  return (
    <article className="card-panel fb-chart">
      <h2>Answers over time</h2>
      <p className="muted small">How many people answered each {data.bucket}, split into promoters, passives and detractors.</p>
      {max === 0 ? (
        <p className="muted pad">Nobody answered in this period.</p>
      ) : (
        <svg className="wk-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Answers over time by ${data.bucket}, with the releases marked`}>
          {ticks.map((t) => (
            <g key={t}>
              <line className="wk-grid" x1={box.left} x2={box.left + box.width} y1={box.top + box.height - h(t)} y2={box.top + box.height - h(t)} />
              <text className="wk-tick" x={box.left - 6} y={box.top + box.height - h(t) + 4} textAnchor="end">{t}</text>
            </g>
          ))}
          {data.series.map((p, i) => {
            const base = box.top + box.height;
            const d = h(p.detractors);
            const s = h(p.passives);
            const r = h(p.promoters);
            return (
              <g key={p.at}>
                <rect className="fb-det" x={cx(i) - bar / 2} width={bar} y={base - d} height={d} />
                <rect className="fb-pas" x={cx(i) - bar / 2} width={bar} y={base - d - s} height={s} />
                <rect className="fb-pro" x={cx(i) - bar / 2} width={bar} y={base - d - s - r} height={r} />
                <title>{`${title(p.at, data.bucket)} · ${p.promoters} promoters, ${p.passives} passives, ${p.detractors} detractors`}</title>
              </g>
            );
          })}
          <g>{data.series.map((p, i) => (i % labelEvery(n, data.bucket === 'month' ? 8 : 7) === 0 ? <text key={p.at} className="wk-tick" x={cx(i)} y={H - 10} textAnchor="middle">{label(p.at, data.bucket)}</text> : null))}</g>
          <Markers series={data.series} overlay={overlay} marks={marks} />
        </svg>
      )}
      <p className="note pf-legend">
        <span><span className="fb-key fb-pro" aria-hidden="true" /> Promoters (9-10)</span>
        <span><span className="fb-key fb-pas" aria-hidden="true" /> Passives (7-8)</span>
        <span><span className="fb-key fb-det" aria-hidden="true" /> Detractors (0-6)</span>
        {marks.length > 0 && <span><span className="pf-key pf-krel" aria-hidden="true" /> release deployed</span>}
        <OverlayLegend data={overlay} />
      </p>
    </article>
  );
}

/** How many gave each score from 0 to 10. */
function Scores({ scores }: { scores: number[] }) {
  const max = Math.max(1, ...scores);
  return (
    <article className="card-panel fb-chart">
      <h2>Scores</h2>
      <p className="muted small">How many people gave each score.</p>
      <div className="fb-scores" role="img" aria-label={`Answers by score: ${scores.map((n, i) => `${i}: ${n}`).join(', ')}`}>
        {scores.map((n, i) => (
          <div key={i} className="fb-score" title={`${n} gave ${i}`}>
            <span className="small">{n}</span>
            <span className={`fb-bar ${i >= 9 ? 'fb-pro' : i >= 7 ? 'fb-pas' : 'fb-det'}`} style={{ height: `${Math.max(2, (n / max) * 100)}px` }} />
            <span className="small muted">{i}</span>
          </div>
        ))}
      </div>
    </article>
  );
}

/**
 * Feedback: Net Promoter Score, from the answers to "how likely are you to recommend us?" (0 to 10), by day or month, with a dashed line
 * where each release was deployed, and a table that sets each release against the one before. Comments are free text and may hold
 * health information, so they are shown only for apps the signed-in user has detail access to.
 */
export function FeedbackPage({ params }: { params: URLSearchParams }) {
  const { api } = useAuth();
  const app = useMicroApp(params);
  const [data, setData] = useState<FeedbackResponse | undefined>();
  const [comments, setComments] = useState<FeedbackCommentsResponse | undefined>();
  const [moreBusy, setMoreBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [surveys, setSurveys] = useState<FeedbackSurveysResponse | undefined>();
  const [surveysError, setSurveysError] = useState('');
  const [tick, setTick] = useState(0);
  const tab = readTab(params);
  const period = useMemo(() => feedbackPeriod(params), [params, tick]); // eslint-disable-line react-hooks/exhaustive-deps
  const overlay = useReleaseOverlay(params, app, { from: period.from, to: period.to });

  const setParam = (patch: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) (v ? next.set(k, v) : next.delete(k));
    navigate(`/feedback?${next}`);
  };

  // another period starts again from the first page
  const paramsKey = params.toString();
  useEffect(() => setComments(undefined), [paramsKey, app]);

  useEffect(() => {
    const ac = new AbortController();
    if (tick === 0) setLoading(true);
    setError('');
    api
      .getFeedback({ from: period.from, to: period.to, bucket: period.bucket, ...(app ? { app } : {}) }, ac.signal)
      .then(setData)
      .catch((e: unknown) => {
        if ((e as Error).name !== 'AbortError') setError(e instanceof ApiError ? e.message : 'Could not load the feedback.');
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false);
      });
    // the first page of comments only; a refresh keeps the pages already loaded
    api.getFeedbackComments({ from: period.from, to: period.to, limit: PAGE, ...(app ? { app } : {}) }, ac.signal).then((r) => setComments((cur) => (tick > 0 && cur && cur.responses.length > PAGE ? cur : r))).catch(() => {});
    return () => ac.abort();
  }, [api, period, app, tick]);

  // CSAT, CES and task completion: asked for only when their tab is open
  useEffect(() => {
    if (tab === 'nps') return;
    const ac = new AbortController();
    if (tick === 0) setSurveys(undefined);
    setSurveysError('');
    api
      .getFeedbackSurveys({ from: period.from, to: period.to, bucket: period.bucket, ...(app ? { app } : {}) }, ac.signal)
      .then(setSurveys)
      .catch((e: unknown) => {
        if ((e as Error).name !== 'AbortError') setSurveysError(`Could not load these numbers. ${e instanceof ApiError ? e.message : ''} Try again in a moment, or pick another time range.`);
      });
    return () => ac.abort();
  }, [api, period, app, tick, tab]);

  useEffect(() => {
    const id = window.setInterval(() => {
      if (!document.hidden) setTick((n) => n + 1);
    }, REFRESH_MS);
    return () => window.clearInterval(id);
  }, []);

  const loadMore = async () => {
    if (!comments?.nextCursor) return;
    setMoreBusy(true);
    try {
      const r = await api.getFeedbackComments({ from: period.from, to: period.to, limit: PAGE, cursor: comments.nextCursor, ...(app ? { app } : {}) });
      setComments((cur) => (cur ? { ...r, responses: [...cur.responses, ...r.responses] } : r));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not load more comments.');
    } finally {
      setMoreBusy(false);
    }
  };
  const t = data?.totals;
  const marks = overlay.own ?? data?.releases ?? [];
  const INTRO: Record<string, string> = {
    nps: 'What users say when asked how likely they are to recommend the app (Net Promoter Score), and what each release did to it.',
    csat: 'How satisfied users say they are (CSAT: the share of 4 and 5 out of 5), and what each release did to it.',
    ces: 'How easy users found it to get something done (Customer Effort Score, 1 to 7: higher is easier), and what each release did to it.',
    tasks: 'Whether users could do what they came to do (task completion), by task, and what each release did to it.',
  };
  const canMonth = period.id === '30d' || period.id === '90d';
  return (
    <div>
      <div className="catalog-head">
        <div>
          <h1>Feedback</h1>
          <p className="muted small">{INTRO[tab]} {app ? <>Showing <b>{app}</b> only. </> : null}{period.summary}</p>
        </div>
        <div className="hm-controls">
          <ReleaseOverlayPicker app={app} selected={overlay.selected} showOwn={overlay.showOwn} onChange={setParam} />
          <PeriodPicker value={period.id} options={PERIODS.map((p) => [p.id, p.label])} onPick={(id) => setParam({ period: id === '30d' ? '' : id, by: '' })} />
        </div>
      </div>
      <div className="fb-toolbar">
        <div className="tabs" role="tablist" aria-label="Feedback question">
          {SURVEY_TABS.map((x) => (
            <button key={x.id} type="button" role="tab" aria-selected={tab === x.id} className={tab === x.id ? 'on' : ''} onClick={() => setParam({ tab: x.id === 'nps' ? '' : x.id })}>
              {x.label}
            </button>
          ))}
        </div>
        <div className="seg" role="group" aria-label="Group the charts by">
          <button type="button" className={period.bucket === 'day' ? 'on' : ''} aria-pressed={period.bucket === 'day'} disabled={!canMonth} onClick={() => setParam({ by: '' })}>By day</button>
          <button type="button" className={period.bucket === 'month' ? 'on' : ''} aria-pressed={period.bucket === 'month'} onClick={() => setParam({ by: 'month' })}>By month</button>
        </div>
      </div>
      <div aria-live="polite">{error && <p role="alert" className="error">{error}</p>}{tab !== 'nps' && surveysError && <p role="alert" className="error">{surveysError}</p>}</div>
      {tab === 'nps' && loading && !data && <p className="muted">Loading…</p>}
      {tab !== 'nps' && !surveys && !surveysError && <p className="muted">Loading…</p>}
      {tab === 'csat' && surveys && <CsatPanel block={surveys.csat} bucket={surveys.bucket} overlay={overlay.data} marks={marks} />}
      {tab === 'ces' && surveys && <CesPanel block={surveys.ces} bucket={surveys.bucket} overlay={overlay.data} marks={marks} />}
      {tab === 'tasks' && surveys && <TasksPanel block={surveys.tasks} bucket={surveys.bucket} overlay={overlay.data} marks={marks} />}
      {tab === 'nps' && data && t && (
        <>
          <div className="tiles" role="region" aria-label="Key numbers">
            <div className="tile" title="Percent promoters minus percent detractors"><span>NPS</span><strong className={t.responses === 0 ? '' : t.nps >= 0 ? 'fb-good' : 'fb-bad'}>{t.responses ? signed(t.nps) : '—'}</strong></div>
            <div className="tile"><span>Answers</span><strong>{t.responses.toLocaleString('en-US')}</strong></div>
            <div className="tile"><span>Promoters</span><strong>{t.responses ? `${share(t.promoters, t.responses)}%` : '—'}</strong></div>
            <div className="tile"><span>Passives</span><strong>{t.responses ? `${share(t.passives, t.responses)}%` : '—'}</strong></div>
            <div className="tile"><span>Detractors</span><strong>{t.responses ? `${share(t.detractors, t.responses)}%` : '—'}</strong></div>
            <div className="tile" title="The mean score from 0 to 10"><span>Average score</span><strong>{t.responses ? t.average : '—'}</strong></div>
          </div>
          <div className="pf-grid">
            <NpsChart data={data} overlay={overlay.data} marks={overlay.own ?? data.releases} />
            <MixChart data={data} overlay={overlay.data} marks={overlay.own ?? data.releases} />
            <Scores scores={data.scores} />
          </div>

          <section className="panel table-card" aria-labelledby="fb-rel">
            <h2 id="fb-rel">Releases</h2>
            <p className="muted small">Each release against the one before it. Green is better and red is worse (a higher NPS is better). A release is judged only when it and the one before have at least 30 answers. Numbers cover only the answers in the period above.</p>
            {data.byRelease.length === 0 ? (
              <p className="muted pad">No answer in this period came from a session with a known release.</p>
            ) : (
              <div className="table-wrap">
                <table className="results pf-table">
                  <thead>
                    <tr><th scope="col">Release</th><th scope="col">First deployed</th><th scope="col">Answers</th><th scope="col">NPS</th><th scope="col">Promoters</th><th scope="col">Detractors</th><th scope="col">Average score</th><th scope="col">Against the one before</th></tr>
                  </thead>
                  <tbody>
                    {data.byRelease.map((r, i) => {
                      const v = fbVerdict(data.byRelease[i - 1], r);
                      return (
                        <tr key={r.release}>
                          <th scope="row"><ReleaseLink release={r.release} /></th>
                          <td>{r.firstSeen ? formatDateTime(r.firstSeen) : '—'}</td>
                          <td>{r.responses.toLocaleString('en-US')}</td>
                          <td>{signed(r.nps)}{v && v.verdict !== 'few' && v.verdict !== 'steady' && <span className={`pf-delta pf-${v.verdict === 'better' ? 'good' : 'bad'}`} title={`${signed(v.delta)} points against ${data.byRelease[i - 1]!.release}`}> {v.verdict === 'better' ? '▲' : '▼'} {Math.abs(v.delta)}</span>}</td>
                          <td>{share(r.promoters, r.responses)}%</td>
                          <td>{share(r.detractors, r.responses)}%</td>
                          <td>{r.average}</td>
                          <td>{v ? <span className={`badge ${VERDICT[v.verdict].tone}`} title={VERDICT[v.verdict].title}>{VERDICT[v.verdict].text}</span> : <span className="muted">First in this period</span>}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="panel table-card" aria-labelledby="fb-com">
            <h2 id="fb-com">Latest comments</h2>
            {!comments ? (
              <p className="muted pad">Loading…</p>
            ) : !comments.canSeeComments ? (
              <p className="notice small" role="status"><span aria-hidden="true">🔒</span> Comments are free text and may hold health information, so they are shown only to people with detail access to an app. The scores above are open to everyone.</p>
            ) : comments.responses.length === 0 ? (
              <p className="muted pad">No comments in this period.</p>
            ) : (
              <div className="table-wrap">
                <table className="results fb-grid" aria-label="Latest comments">
                  <thead>
                    <tr>
                      <th scope="col" title="How likely they were to recommend the app, 0 to 10">Score</th>
                      <th scope="col">Comment</th>
                      {!app && <th scope="col">Micro app</th>}
                      <th scope="col">Release</th>
                      <th scope="col">When</th>
                      <th scope="col"><span className="sr-only">Session</span></th>
                    </tr>
                  </thead>
                  <tbody>
                    {comments.responses.map((c) => (
                      <tr key={`${c.sessionId}-${c.at}`}>
                        <td>
                          <span className={`badge ${c.score >= 9 ? 'tone-good' : c.score >= 7 ? 'tone-muted' : 'tone-bad'}`} title={c.score >= 9 ? 'Promoter' : c.score >= 7 ? 'Passive' : 'Detractor'}>{c.score}</span>
                        </td>
                        <td className="fb-text">{c.comment}</td>
                        {!app && <td>{c.app}</td>}
                        <td>{c.release ? <ReleaseLink release={c.release} /> : <span className="muted">—</span>}</td>
                        <td className="nowrap" title={formatDateTime(c.at)}>{ago(c.at)}</td>
                        <td className="nowrap"><a href={`#/sessions/${encodeURIComponent(c.sessionId)}`} aria-label={`Open the session ${c.sessionId}`}>Open</a></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {comments?.canSeeComments && comments.nextCursor && (
              <div className="pad"><button type="button" className="ghost" disabled={moreBusy} onClick={() => void loadMore()}>{moreBusy ? 'Loading…' : 'Load more comments'}</button> <span className="muted small">{comments.responses.length} shown</span></div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
