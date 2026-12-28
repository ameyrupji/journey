import { useMicroApp, useMicroAppState } from '../lib/microapp';
import { useEffect, useState } from 'react';
import { ApiError } from '../api/client';
import type { Experiment, ExperimentRow, ExperimentStatus, Flag, LayerRow } from '../api/types';
import { AppBadge } from '../components/AppBadge';
import { useAuth } from '../auth';
import { formatDateTime } from '../lib/format';
import { goalLabel, GOAL_PRESETS, KEY_RE, slugify, STATUS_TEXT, STATUS_TONE } from '../lib/experiments';
import { MICRO_APPS } from '../lib/issues';
import { CREATE_PATH, navigate } from '../lib/route';

const num = (n: number) => n.toLocaleString('en-US');
const STATUSES: Array<ExperimentStatus | ''> = ['', 'running', 'draft', 'ended'];

/** The form that creates an experiment as a draft, or changes a draft. Once started only the name and hypothesis can change, on the experiment's own page. */
export function ExperimentForm({ initial, onSaved, onCancel }: { initial?: Experiment; onSaved: (e: Experiment) => void; onCancel: () => void }) {
  const { api } = useAuth();
  const creating = !initial;
  const picked = useMicroAppState().app;
  const [app, setApp] = useState(initial?.app ?? (picked || MICRO_APPS[0]!));
  const [name, setName] = useState(initial?.name ?? '');
  const [id, setId] = useState(initial?.id ?? '');
  const [idTouched, setIdTouched] = useState(!creating);
  const [hypothesis, setHypothesis] = useState(initial?.hypothesis ?? '');
  const [flag, setFlag] = useState(initial?.flag ?? '');
  const [preset, setPreset] = useState(initial && !GOAL_PRESETS.some((g) => g.event === initial.goal.event) ? 'custom' : initial?.goal.event ?? 'conversion');
  const [custom, setCustom] = useState(initial && preset === 'custom' ? initial.goal.event : '');
  const [direction, setDirection] = useState<'up' | 'down'>(initial?.goal.direction ?? 'up');
  const [layer, setLayer] = useState(initial?.layer ?? '');
  const [traffic, setTraffic] = useState(initial?.traffic ?? 50);
  const [flags, setFlags] = useState<Flag[]>([]);
  const [layers, setLayers] = useState<LayerRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const ac = new AbortController();
    void api.getFlags({ app }, ac.signal).then((r) => {
      setFlags(r.flags);
      setFlag((cur) => (r.flags.some((f) => f.key === cur) ? cur : r.flags[0]?.key ?? ''));
    }).catch(() => {});
    void api.getLayers(app, ac.signal).then((r) => {
      setLayers(r.layers);
      setLayer((cur) => (r.layers.some((l) => l.id === cur) ? cur : ''));
    }).catch(() => {});
    return () => ac.abort();
  }, [api, app]);

  const event = preset === 'custom' ? custom.trim() : preset;
  const problem = !name.trim() ? 'Give the experiment a name.' : !KEY_RE.test(id) ? 'The id is lower case letters, digits, - and _.' : !flag ? 'Choose the flag to test (create one on the Flags page first).' : !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(event) ? 'The goal is an event name such as conversion or cart.add.' : !(traffic > 0 && traffic <= 100) ? 'The traffic is a percentage above 0 and up to 100.' : '';

  const save = async () => {
    setBusy(true);
    setError('');
    try {
      onSaved(await api.putExperiment({ id, app, name: name.trim(), hypothesis: hypothesis.trim(), flag, goal: { event, direction }, layer, traffic }));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not save the experiment.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="panel flag-form" aria-label={creating ? 'New experiment' : 'Edit experiment'} onSubmit={(e) => { e.preventDefault(); if (!problem) void save(); }}>
      <h2>{creating ? 'New experiment' : `Edit ${initial.name}`}</h2>
      <div className="form-grid">
        <label>Name
          <input value={name} maxLength={80} placeholder="Order button wording" onChange={(e) => { setName(e.target.value); if (creating && !idTouched) setId(slugify(e.target.value)); }} />
        </label>
        <label>Id
          <input className="mono" value={id} disabled={!creating} onChange={(e) => { setIdTouched(true); setId(e.target.value); }} />
        </label>
        <label>Micro app
          <select value={app} disabled={!creating} onChange={(e) => setApp(e.target.value)}>{MICRO_APPS.map((a) => <option key={a} value={a}>{a}</option>)}</select>
        </label>
        <label>Flag to test
          <select value={flag} onChange={(e) => setFlag(e.target.value)} aria-label="Flag to test">
            {flags.length === 0 && <option value="">No flags in {app}</option>}
            {flags.map((f) => <option key={f.key} value={f.key}>{f.name} ({f.key})</option>)}
          </select>
        </label>
        <label className="wide">Hypothesis
          <input value={hypothesis} maxLength={400} placeholder="What you expect to happen, and why" onChange={(e) => setHypothesis(e.target.value)} />
        </label>
        <label>Goal: a session reaches
          <select value={preset} onChange={(e) => { setPreset(e.target.value); const g = GOAL_PRESETS.find((x) => x.event === e.target.value); if (g) setDirection(g.direction); }} aria-label="Goal">
            {GOAL_PRESETS.map((g) => <option key={g.event} value={g.event}>{g.label}</option>)}
            <option value="custom">Another event…</option>
          </select>
        </label>
        {preset === 'custom' && <label>Event name<input className="mono" value={custom} onChange={(e) => setCustom(e.target.value)} placeholder="cart.add" aria-label="Goal event name" /></label>}
        <label>Better when
          <select value={direction} onChange={(e) => setDirection(e.target.value as 'up' | 'down')} aria-label="Better when">
            <option value="up">more sessions reach it</option>
            <option value="down">fewer sessions reach it</option>
          </select>
        </label>
        <label>Layer (experiments in a layer never overlap)
          <select value={layer} onChange={(e) => setLayer(e.target.value)} aria-label="Layer">
            <option value="">No layer: its own share of all sessions</option>
            {layers.map((l) => <option key={l.id} value={l.id}>{l.name} ({100 - l.used}% free)</option>)}
          </select>
        </label>
        <label>Traffic: % of {layer ? 'the layer' : 'all sessions'}
          <input type="number" min={1} max={100} value={traffic} onChange={(e) => setTraffic(Number(e.target.value))} aria-label="Traffic" />
        </label>
      </div>
      {problem && (name !== '' || id !== '') && <p className="error small" role="alert">{problem}</p>}
      {error && <p className="error small" role="alert">{error}</p>}
      <div className="actions">
        <button type="submit" className="primary" disabled={busy || !!problem}>{busy ? 'Saving…' : 'Save as draft'}</button>
        <button type="button" className="ghost" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

/** Experiment: every A/B test, with the flag it measures, its goal, its layer, whether it is running, and how many sessions it has. */
export function ExperimentsPage({ params }: { params: URLSearchParams }) {
  const { api } = useAuth();
  const app = useMicroApp(params);
  const status = (['running', 'draft', 'ended'] as const).find((s) => s === params.get('status')) ?? '';
  const [rows, setRows] = useState<ExperimentRow[] | undefined>();
  const [canEdit, setCanEdit] = useState(false);
  const [error, setError] = useState('');

  const setParam = (patch: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) (v ? next.set(k, v) : next.delete(k));
    navigate(`/experiments?${next}`);
  };

  useEffect(() => {
    const ac = new AbortController();
    setError('');
    api
      .getExperiments(app || undefined, ac.signal)
      .then((r) => {
        setRows(r.experiments);
        setCanEdit(r.canEdit);
      })
      .catch((e: unknown) => {
        if ((e as Error).name !== 'AbortError') setError(e instanceof ApiError ? e.message : 'Could not load the experiments.');
      });
    return () => ac.abort();
  }, [api, app]);

  const shown = rows?.filter((r) => !status || r.status === status);
  const count = (s: ExperimentStatus | '') => rows?.filter((r) => !s || r.status === s).length ?? 0;
  return (
    <div>
      <div className="catalog-head">
        <div>
          <h1>Experiment</h1>
          <p className="muted small">A/B tests. Each one measures a feature flag against a goal and says, with probabilities, which variant is better.</p>
        </div>
        <div className="hm-controls">
          {canEdit && <a className="btn primary" href={`#${CREATE_PATH.experiment}`}>New experiment</a>}
        </div>
      </div>
      <div aria-live="polite">{error && <p role="alert" className="error">{error}</p>}</div>
      {rows && !canEdit && <p className="notice small" role="status"><span aria-hidden="true">🔒</span> Only admins can create or change experiments.</p>}

      <section className="iss-box" aria-label="Experiments">
        <header className="iss-tabs">
          {STATUSES.map((s) => (
            <button key={s || 'all'} type="button" className={status === s ? 'on' : ''} aria-pressed={status === s} onClick={() => setParam({ status: s })}>
              {s ? STATUS_TEXT[s] : 'All'} <span className="count">{rows ? count(s) : '…'}</span>
            </button>
          ))}
        </header>
        {!rows ? (
          <p className="muted pad">Loading…</p>
        ) : shown!.length === 0 ? (
          <p className="muted pad iss-empty">{rows.length === 0 ? 'No experiments yet.' : 'No experiments with this status.'}{canEdit && rows.length === 0 ? ' Create a flag, then start an experiment on it.' : ''}</p>
        ) : (
          <ul className="iss-list">
            {shown!.map((e) => (
              <li key={e.id} className="iss-row">
                <div className="iss-main">
                  <a className="iss-title" href={`#/experiments/${e.id}`}>{e.name}</a>
                  <span className={`badge ${STATUS_TONE[e.status]}`}>{STATUS_TEXT[e.status]}</span> {e.app !== app && <AppBadge app={e.app} />}
                  <div className="iss-meta muted small">
                    flag <a className="mono" href={`#/flags?app=${e.app}&flag=${e.flag}`} aria-label={`Flag ${e.flag} of ${e.name}`}>{e.flag}</a> · goal: {goalLabel(e.goal)}{e.goal.direction === 'down' ? ' (fewer is better)' : ''} · {e.traffic}% of {e.layer ? <>layer <span className="mono">{e.layer}</span></> : 'all sessions'}
                    {e.startedAt ? ` · started ${formatDateTime(e.startedAt)}` : ''}{e.endedAt ? ` · ended ${formatDateTime(e.endedAt)}` : ''}
                  </div>
                </div>
                <div className="iss-counts"><span><b>{num(e.sessions)}</b> {e.sessions === 1 ? 'session' : 'sessions'}</span></div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
