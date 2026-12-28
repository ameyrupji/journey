import { useEffect, useState } from 'react';
import { ApiError } from '../api/client';
import type { Arm, Experiment, ExperimentDetail } from '../api/types';
import { AppBadge } from '../components/AppBadge';
import { useAuth } from '../auth';
import { armTone, cumulative, goalLabel, percent, probability, shares, signed, STATUS_TEXT, STATUS_TONE, verdict } from '../lib/experiments';
import { formatDateTime } from '../lib/format';
import { isoDay, linePoints, pathOf, yScale } from '../lib/overview';
import { navigate } from '../lib/route';
import { ExperimentForm } from './ExperimentsPage';

const num = (n: number) => n.toLocaleString('en-US');

/** The goal rate of each variant over the days of the experiment, counted up to each day, as Optimize drew it. */
function RateChart({ d }: { d: ExperimentDetail }) {
  const keys = d.flag.variants.map((v) => v.key);
  const days = cumulative(d.daily ?? [], keys);
  if (days.length < 2) return <p className="muted pad">The chart needs at least two days of data.</p>;
  const max = Math.max(0.01, ...days.flatMap((x) => Object.values(x.rates).map((r) => r ?? 0))) * 100;
  const { top, ticks } = yScale(Math.ceil(max));
  const W = 640;
  const H = 220;
  const box = { left: 44, top: 14, width: W - 44 - 14, height: H - 14 - 30 };
  return (
    <svg className="wk-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Goal rate of each variant over the days of the experiment">
      {ticks.map((t) => {
        const y = box.top + box.height - (t / top) * box.height;
        return (
          <g key={t}>
            <line className="wk-grid" x1={box.left} x2={box.left + box.width} y1={y} y2={y} />
            <text className="wk-tick" x={box.left - 6} y={y + 4} textAnchor="end">{t}%</text>
          </g>
        );
      })}
      {keys.map((k, i) => {
        const pts = linePoints(days.map((x) => (x.rates[k] ?? 0) * 100), box, top);
        return (
          <g key={k} className={`pf-series ex-s${Math.min(i, 3)}`}>
            <path className="pf-line" d={pathOf(pts)} />
            {pts.map((p, n) => <circle key={n} className="pf-point" cx={p.x} cy={p.y} r={3}><title>{`${isoDay(days[n]!.day)} · ${k}: ${percent(days[n]!.rates[k] ?? 0)}`}</title></circle>)}
          </g>
        );
      })}
      {days.map((x, i) => (i % Math.max(1, Math.ceil(days.length / 8)) === 0 ? <text key={x.day} className="wk-tick" x={linePoints(days.map(() => 0), box, top)[i]!.x} y={H - 8} textAnchor="middle">{isoDay(x.day).slice(5)}</text> : null))}
    </svg>
  );
}

/** One row of the improvement column: a bar from the low to the high end of the 95% interval, with the modeled value marked, around 0. */
function Interval({ arm, lo, hi }: { arm: Arm; lo: number; hi: number }) {
  const span = hi - lo || 1;
  const at = (v: number) => `${Math.max(0, Math.min(100, ((v - lo) / span) * 100))}%`;
  return (
    <span className="interval" aria-hidden="true">
      <span className="interval-zero" style={{ left: at(0) }} />
      <span className="interval-bar" style={{ left: at(arm.low), width: `${Math.max(1, ((arm.high - arm.low) / span) * 100)}%` }} />
      <span className="interval-mid" style={{ left: at(arm.improvement) }} />
    </span>
  );
}

/**
 * One experiment: what it tests and how it is set up, whether it is running (with Start and End for admins), and the results in the way
 * Google Optimize reported them: per variant the sessions and goals, the modeled change against the baseline with a 95% interval, the
 * probability of beating the baseline and of being the best, and a winner when one reaches 95%.
 */
export function ExperimentDetailPage({ id, params }: { id: string; params?: URLSearchParams }) {
  const { api } = useAuth();
  const edited = params?.get('edited'); // set when the person comes back from the edit page
  const [d, setD] = useState<ExperimentDetail | undefined>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [tick, setTick] = useState(0);
  const [confirming, setConfirming] = useState('');

  useEffect(() => {
    const ac = new AbortController();
    setError('');
    api
      .getExperiment(id, ac.signal)
      .then(setD)
      .catch((e: unknown) => {
        if ((e as Error).name !== 'AbortError') {
          setD(undefined);
          setError(e instanceof ApiError && e.status === 404 ? 'There is no such experiment.' : e instanceof ApiError ? e.message : 'Could not load the experiment.');
        }
      });
    return () => ac.abort();
  }, [api, id, tick]);

  const act = async (what: 'start' | 'end' | 'delete') => {
    setBusy(what);
    setConfirming('');
    setError('');
    try {
      if (what === 'delete') {
        await api.deleteExperiment(id);
        navigate('/experiments');
        return;
      }
      await api.setExperimentRunning(id, what);
      setTick((n) => n + 1);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not change the experiment.');
    } finally {
      setBusy('');
    }
  };
  const e = d?.experiment;
  const v = e ? verdict(d!.results, e) : undefined;
  const lo = d?.results ? Math.min(0, ...d.results.arms.map((a) => a.low)) : 0;
  const hi = d?.results ? Math.max(0, ...d.results.arms.map((a) => a.high)) : 0;
  const keys = d?.flag.variants.map((x) => x.key) ?? [];
  return (
    <div>
      <p className="crumbs"><a href="#/experiments">← All experiments</a></p>
      <div aria-live="polite">{error && <p role="alert" className="error">{error}</p>}{edited && !error && <p role="status" className="small">Saved {edited}.</p>}</div>
      {!d && !error && <p className="muted">Loading…</p>}
      {e && d && v && (
        <>
          <div className="catalog-head">
            <div>
              <h1 className="iss-h1">{e.name} <span className={`badge ${STATUS_TONE[e.status]}`}>{STATUS_TEXT[e.status]}</span></h1>
              <p className="iss-sub">
                <AppBadge app={e.app} />
                <span className="muted small"> flag <a className="mono" href={`#/flags?app=${e.app}&flag=${e.flag}`}>{e.flag}</a> · goal: {goalLabel(e.goal)}{e.goal.direction === 'down' ? ' (fewer is better)' : ''} · {e.traffic}% of {e.layer ? <>layer <span className="mono">{e.layer}</span></> : 'all sessions'}
                  {e.startedAt ? ` · started ${formatDateTime(e.startedAt)}` : ''}{e.endedAt ? ` · ended ${formatDateTime(e.endedAt)}` : ''}</span>
              </p>
              {e.hypothesis && <p className="small"><b>Hypothesis:</b> {e.hypothesis}</p>}
            </div>
            {d.canEdit && (
              <div className="hm-controls">
                <a className="btn" href={`#/experiments/edit?id=${encodeURIComponent(e.id)}`}>Edit</a>
                {e.status === 'draft' && <>
                  {confirming === 'delete' ? <span role="alertdialog" aria-label="Delete this draft?"><button type="button" className="danger" onClick={() => void act('delete')}>Delete it</button> <button type="button" className="ghost" onClick={() => setConfirming('')}>Keep</button></span> : <button type="button" className="ghost" onClick={() => setConfirming('delete')}>Delete draft</button>}
                  <button type="button" className="primary" onClick={() => void act('start')} disabled={!!busy}>{busy === 'start' ? 'Starting…' : 'Start experiment'}</button></>}
                {e.status === 'running' && (confirming === 'end'
                  ? <span role="alertdialog" aria-label="End the experiment?"><span className="small">The flag keeps serving as it is set. </span><button type="button" className="danger" onClick={() => void act('end')}>End experiment</button> <button type="button" className="ghost" onClick={() => setConfirming('')}>Keep running</button></span>
                  : <button type="button" onClick={() => setConfirming('end')}>End experiment</button>)}
              </div>
            )}
          </div>
          <section className={`verdict verdict-${v.tone}`} aria-label="Result" role="status">
            <h2>{v.headline}</h2>
            <p>{v.detail}</p>
          </section>

          {d.results && (
            <>
              <section className="panel table-card" aria-labelledby="ex-arms">
                <h2 id="ex-arms">Variants</h2>
                <div className="table-wrap">
                  <table className="results ex-table">
                    <thead>
                      <tr>
                        <th scope="col">Variant</th><th scope="col">Sessions</th><th scope="col">{goalLabel(e.goal)}</th><th scope="col">Rate</th>
                        <th scope="col" title="The modeled change in the rate against the baseline, with a 95% interval">Modeled improvement</th>
                        <th scope="col" title="The probability that this variant is better than the baseline">Beats baseline</th>
                        <th scope="col" title="The probability that this variant is the best of all">Probability to be best</th>
                      </tr>
                    </thead>
                    <tbody>
                      {d.results.arms.map((a) => {
                        const isBase = a.key === d.results!.baseline;
                        const tone = armTone(a, e.goal.direction);
                        return (
                          <tr key={a.key} className={d.results!.winner === a.key ? 'is-winner' : undefined}>
                            <th scope="row"><span className={`pf-key ex-k${Math.min(keys.indexOf(a.key), 3)}`} aria-hidden="true" /> {a.key}{' '}
                              {isBase && <span className="badge tone-muted" title="The variant the others are compared with: the flag's default">Baseline</span>}
                              {d.results!.winner === a.key && <span className="badge tone-good">Winner</span>}
                            </th>
                            <td>{num(a.sessions)}</td>
                            <td>{num(a.goals)}</td>
                            <td>{percent(a.rate)}</td>
                            <td>
                              {isBase ? <span className="muted">—</span> : (
                                <span className={`improv improv-${tone}`}>
                                  <b>{signed(a.improvement)}</b> <span className="small muted">({signed(a.low)} to {signed(a.high)})</span>
                                  <Interval arm={a} lo={lo} hi={hi} />
                                </span>
                              )}
                            </td>
                            <td>{isBase ? <span className="muted">—</span> : probability(a.beatsBaseline)}</td>
                            <td><span className="prob"><span className="prob-bar" style={{ width: `${a.bestProb * 100}%` }} /></span> {probability(a.bestProb)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <p className="note muted small">
                  Probabilities are Bayesian, from the sessions counted so far, as in Google Optimize. A winner is called when a variant has a 95% probability to be the best and every variant has at least 100 sessions.
                  A session counts once, in the variant it was first shown, and reaches the goal if it has the goal event after that.
                </p>
              </section>
              <section className="card-panel">
                <h2>Goal rate over time</h2>
                <RateChart d={d} />
                <p className="note pf-legend">{keys.map((k, i) => <span key={k}><span className={`pf-key ex-k${Math.min(i, 3)}`} aria-hidden="true" /> {k}</span>)}</p>
              </section>
            </>
          )}

          <section className="panel table-card" aria-labelledby="ex-flag">
            <h2 id="ex-flag">The flag</h2>
            <p className="small">
              <a href={`#/flags?app=${e.app}&flag=${e.flag}`}>{d.flag.name || e.flag}</a> <span className="mono muted">{e.flag}</span> · {d.flag.enabled ? 'on' : 'off'}, rollout {d.flag.rollout}% ·{' '}
              {shares(d.flag).map((s) => <span key={s.key} className={`chip${s.key === d.flag.default ? ' chip-default' : ''}`}>{s.key} {percent(s.share, 0)}</span>)}
            </p>
            <p className="muted small">The baseline is the flag&apos;s default variant. {e.status === 'running' ? 'The variants and their weights are locked while the experiment runs.' : ''}</p>
          </section>
        </>
      )}
    </div>
  );
}

/** Changing a started or ended experiment: only its name and hypothesis (everything else is what the results are about). */
function ExperimentRenameForm({ experiment, onSaved, onCancel }: { experiment: Experiment; onSaved: (e: Experiment) => void; onCancel: () => void }) {
  const { api } = useAuth();
  const [name, setName] = useState(experiment.name);
  const [hypothesis, setHypothesis] = useState(experiment.hypothesis ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const changed = name.trim() !== experiment.name || hypothesis.trim() !== (experiment.hypothesis ?? '');
  const save = async () => {
    setBusy(true);
    setError('');
    try {
      onSaved(await api.putExperiment({ id: experiment.id, name: name.trim(), hypothesis: hypothesis.trim() }));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not save the experiment.');
      setBusy(false);
    }
  };
  return (
    <form className="panel flag-form" aria-label="Edit experiment" onSubmit={(e) => { e.preventDefault(); if (name.trim() && changed && !busy) void save(); }}>
      <h2>{experiment.name} <span className="mono muted small">{experiment.id}</span></h2>
      <p className="muted small">The experiment is {STATUS_TEXT[experiment.status].toLowerCase()}, so only its name and hypothesis can change: the flag, the goal and the traffic are what its results are about.</p>
      <div className="form-grid">
        <label>Name<input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} autoFocus /></label>
        <label className="wide">Hypothesis<input value={hypothesis} maxLength={400} onChange={(e) => setHypothesis(e.target.value)} /></label>
      </div>
      {!name.trim() && <p className="error small" role="alert">Give the experiment a name.</p>}
      {error && <p className="error small" role="alert">{error}</p>}
      <div className="actions">
        <button type="submit" className="primary" disabled={!name.trim() || !changed || busy}>{busy ? 'Saving…' : 'Save changes'}</button>
        <button type="button" className="ghost" onClick={onCancel}>Cancel</button>
        {!changed && name.trim() && <span className="muted small">Nothing changed yet.</span>}
      </div>
    </form>
  );
}

/**
 * The page that changes one experiment (`#/experiments/edit?id=`), like the page that creates one: a back link, the form, and back to the experiment
 * with a note. A draft can change everything but its id; once started only the name and hypothesis can.
 */
export function ExperimentEditPage({ params }: { params: URLSearchParams }) {
  const { api, claims } = useAuth();
  const id = params.get('id') ?? '';
  const admin = !!claims?.journey_admin;
  const [e, setE] = useState<Experiment | null | undefined>(); // undefined while it loads, null when there is no such experiment
  const [error, setError] = useState('');
  useEffect(() => {
    const ac = new AbortController();
    setError('');
    setE(undefined);
    api
      .getExperiment(id, ac.signal)
      .then((d) => setE(d.experiment))
      .catch((err: unknown) => {
        if ((err as Error).name === 'AbortError') return;
        if (err instanceof ApiError && err.status === 404) setE(null);
        else setError(err instanceof ApiError ? err.message : 'Could not load the experiment.');
      });
    return () => ac.abort();
  }, [api, id]);
  const back = `/experiments/${encodeURIComponent(id)}`;
  const done = (x: Experiment) => navigate(`${back}?edited=${encodeURIComponent(x.name)}`);
  return (
    <div className="new-page">
      <p className="small"><a href={e ? `#${back}` : '#/experiments'}>← {e ? e.name : 'Experiment'}</a></p>
      <div className="catalog-head">
        <div>
          <h1>Edit Experiment</h1>
          {e && <p className="muted small">In the micro app <b>{e.app}</b>{e.status === 'draft' ? ': a draft, so everything but its id can change.' : '.'}</p>}
        </div>
      </div>
      {error && <p role="alert" className="error">{error}</p>}
      {!admin ? (
        <p className="notice small" role="status"><span aria-hidden="true">🔒</span> Only admins can create or change experiments.</p>
      ) : e === undefined && !error ? (
        <p className="muted">Loading…</p>
      ) : e === null ? (
        <p className="muted">There is no such experiment. <a href="#/experiments">Back to the experiments</a>.</p>
      ) : e ? (
        e.status === 'draft' ? <ExperimentForm key={e.id} initial={e} onCancel={() => navigate(back)} onSaved={done} /> : <ExperimentRenameForm experiment={e} onCancel={() => navigate(back)} onSaved={done} />
      ) : null}
    </div>
  );
}
