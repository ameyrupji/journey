import { useMicroApp } from '../lib/microapp';
import { Fragment, useEffect, useRef, useState } from 'react';
import { ApiError } from '../api/client';
import type { Flag, FlagRow, FlagsResponse, HistoryEntry } from '../api/types';
import { AppBadge } from '../components/AppBadge';
import { useAuth } from '../auth';
import { describeFlagChange, flagProblem, KEY_RE, percent, ROLLOUT_STEPS, shares, slugify, STATUS_TEXT, STATUS_TONE } from '../lib/experiments';
import { ago } from '../lib/issues';
import { formatDateTime } from '../lib/format';
import { CREATE_PATH, navigate } from '../lib/route';
import { RowMenu } from '../components/RowMenu';
import { EnvPicker } from '../components/EnvPicker';
import { CopyDialog } from '../components/CopyDialog';
import { useAppEnvironment } from '../lib/environments';

export const BLANK = (app: string): Flag => ({ app, key: '', name: '', description: '', enabled: false, rollout: 100, default: 'control', variants: [{ key: 'control', weight: 50 }, { key: 'variant-b', weight: 50 }] });

/** The form that creates or changes a flag. The key of an existing flag cannot change. */
export function FlagForm({ initial, creating, env, onSaved, onCancel }: { initial: Flag; creating: boolean; env?: string; onSaved: (f: Flag) => void; onCancel: () => void }) {
  const { api } = useAuth();
  const [f, setF] = useState<Flag>(initial);
  const [keyTouched, setKeyTouched] = useState(!creating);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const problem = flagProblem(f, creating);
  const set = (patch: Partial<Flag>) => setF((cur) => ({ ...cur, ...patch }));
  const setVariant = (i: number, patch: Partial<Flag['variants'][number]>) =>
    setF((cur) => {
      const variants = cur.variants.map((v, k) => (k === i ? { ...v, ...patch } : v));
      return { ...cur, variants, default: patch.key !== undefined && cur.default === cur.variants[i]!.key ? patch.key : cur.default };
    });
  const total = f.variants.reduce((s, v) => s + (v.weight || 0), 0);

  const save = async () => {
    setBusy(true);
    setError('');
    try {
      onSaved(await api.putFlag({ ...f, name: f.name.trim(), description: f.description?.trim() }, undefined, env));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not save the flag.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="panel flag-form" aria-label={creating ? 'New flag' : `Edit ${initial.key}`} onSubmit={(e) => { e.preventDefault(); if (!problem) void save(); }}>
      <h2>{creating ? 'New flag' : `Edit ${initial.name}`}</h2>
      <div className="form-grid">
        <label>Name
          <input value={f.name} onChange={(e) => { set({ name: e.target.value, ...(creating && !keyTouched ? { key: slugify(e.target.value) } : {}) }); }} maxLength={80} placeholder="Place order button" />
        </label>
        <label>Key
          <input className="mono" value={f.key} disabled={!creating} onChange={(e) => { setKeyTouched(true); set({ key: e.target.value }); }} placeholder="place-order-button" aria-invalid={creating && f.key !== '' && !KEY_RE.test(f.key)} />
          <span className="muted small">What the app asks for: <code>journey.flag(&apos;{f.key || 'key'}&apos;)</code></span>
        </label>
        <label className="wide">Description
          <input value={f.description ?? ''} onChange={(e) => set({ description: e.target.value })} maxLength={400} placeholder="What it changes" />
        </label>
      </div>
      <fieldset className="variants">
        <legend>Variants</legend>
        {f.variants.map((v, i) => (
          <div key={i} className="variant-row">
            <input className="mono" value={v.key} onChange={(e) => setVariant(i, { key: e.target.value })} aria-label={`Variant ${i + 1} key`} />
            <input type="number" min={0} max={1000} value={v.weight} onChange={(e) => setVariant(i, { weight: Number(e.target.value) })} aria-label={`Variant ${i + 1} weight`} />
            <span className="muted small">{total > 0 ? percent((v.weight || 0) / total, 0) : '0%'}</span>
            <label className="inline"><input type="radio" name="default" checked={f.default === v.key} onChange={() => set({ default: v.key })} aria-label={`Variant ${i + 1} is the default`} /> default</label>
            <button type="button" className="ghost" disabled={f.variants.length <= 2} onClick={() => set({ variants: f.variants.filter((_, k) => k !== i), default: f.default === v.key ? f.variants.find((_, k) => k !== i)!.key : f.default })} aria-label={`Remove variant ${i + 1}`}>Remove</button>
          </div>
        ))}
        {f.variants.length < 6 && <button type="button" className="ghost" onClick={() => set({ variants: [...f.variants, { key: `variant-${String.fromCharCode(97 + f.variants.length)}`, weight: 50 }] })}>Add variant</button>}
        <p className="muted small">Weights are relative: 50 and 50, or 1 and 1, split sessions evenly. The default is what everybody gets while the flag is off, and what sessions outside the rollout get.</p>
      </fieldset>
      <div className="form-grid">
        <label className="inline switch-line"><input type="checkbox" role="switch" checked={f.enabled} onChange={(e) => set({ enabled: e.target.checked })} /> Flag is on</label>
        <label>Rollout (% of sessions that get the variants)
          <input type="number" min={0} max={100} value={f.rollout} onChange={(e) => set({ rollout: Number(e.target.value) })} />
        </label>
      </div>
      {(problem && (f.key !== '' || !creating)) && <p className="error small" role="alert">{problem}</p>}
      {error && <p className="error small" role="alert">{error}</p>}
      <div className="actions">
        <button type="submit" className="primary" disabled={busy || !!problem}>{busy ? 'Saving…' : 'Save flag'}</button>
        <button type="button" className="ghost" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

/**
 * The page that changes one flag (`#/flags/edit?app=&key=`), like the page that creates one: a back link, the form, and back to the list with a
 * note. The key cannot change: it is what apps ask for.
 */
export function FlagEditPage({ params }: { params: URLSearchParams }) {
  const { api, claims } = useAuth();
  const app = useMicroApp(params, true);
  const { env, ready } = useAppEnvironment(app, params);
  const key = params.get('key') ?? '';
  const admin = !!claims?.journey_admin;
  const [flag, setFlag] = useState<Flag | null | undefined>(); // undefined while it loads, null when there is no such flag
  const [error, setError] = useState('');
  useEffect(() => {
    if (!ready) return;
    const ac = new AbortController();
    setError('');
    setFlag(undefined);
    api
      .getFlags({ app, environment: env }, ac.signal)
      .then((r) => {
        const f = r.flags.find((x) => x.key === key);
        if (!f) return setFlag(null);
        const { exposures: _e, experiment: _x, ...plain } = f;
        void _e;
        void _x;
        setFlag(plain);
      })
      .catch((e: unknown) => {
        if ((e as Error).name !== 'AbortError') setError(e instanceof ApiError ? e.message : 'Could not load the flag.');
      });
    return () => ac.abort();
  }, [api, app, env, ready, key]);
  const list = `/flags?app=${encodeURIComponent(app)}&env=${encodeURIComponent(env)}`;
  return (
    <div className="new-page">
      <p className="small"><a href={`#${list}`}>← Feature Flags</a></p>
      <div className="catalog-head">
        <div>
          <h1>Edit Flag</h1>
          <p className="muted small env-line">In the micro app <b>{app}</b>, in the <b>{env}</b> environment: how the flag is set. Apps running in {env} pick a change up within about a minute, with no deployment.</p>
        </div>
      </div>
      {error && <p role="alert" className="error">{error}</p>}
      {!admin ? (
        <p className="notice small" role="status"><span aria-hidden="true">🔒</span> Only admins can create or change flags.</p>
      ) : flag === undefined && !error ? (
        <p className="muted">Loading…</p>
      ) : flag === null ? (
        <p className="muted">There is no flag “{key}” in {app}, in {env}. <a href={`#${list}`}>Back to the flags</a>.</p>
      ) : flag ? (
        <FlagForm key={flag.key} initial={flag} creating={false} env={env} onCancel={() => navigate(list)} onSaved={(f) => navigate(`${list}&edited=${encodeURIComponent(f.name)}`)} />
      ) : null}
    </div>
  );
}

/**
 * Flags: the feature flags of one micro app, with how they are set (on or off, the rollout, the variants and their shares). Admins create and change them; the SDK reads them and decides each session's variant itself.
 */
export function FlagsPage({ params }: { params: URLSearchParams }) {
  const { api } = useAuth();
  const app = useMicroApp(params, true);
  const { env, others, ready } = useAppEnvironment(app, params, '/flags');
  const [data, setData] = useState<FlagsResponse | undefined>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [confirming, setConfirming] = useState('');
  const [tick, setTick] = useState(0);
  const saved = params.get('saved') ?? params.get('edited'); // after creating a flag, or after changing one on its own page
  const [note, setNote] = useState(saved ? `Saved ${saved}. The SDK picks it up within about a minute.` : '');
  const [turningOff, setTurningOff] = useState('');
  const [historyOf, setHistoryOf] = useState('');
  const [history, setHistory] = useState<HistoryEntry[] | 'loading' | 'error'>('loading');
  const shownFor = useRef('');
  const [copying, setCopying] = useState<FlagRow | undefined>(); // the flag being copied to another environment
  const [copied, setCopied] = useState<{ name: string; env: string } | undefined>();

  useEffect(() => {
    if (!ready) return;
    const ac = new AbortController();
    setLoading(true);
    setError('');
    if (shownFor.current !== `${app}/${env}`) {
      shownFor.current = `${app}/${env}`; // another app or environment: do not show the old list while the new one loads (a refresh keeps it)
      setData(undefined);
    }
    api
      .getFlags({ app, environment: env }, ac.signal)
      .then(setData)
      .catch((e: unknown) => {
        if ((e as Error).name !== 'AbortError') setError(e instanceof ApiError ? e.message : 'Could not load the flags.');
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false);
      });
    return () => ac.abort();
  }, [api, app, env, ready, tick]);

  const remove = async (f: FlagRow) => {
    setConfirming('');
    setError('');
    try {
      await api.deleteFlag(f.app, f.key, undefined, env);
      setNote(`Deleted ${f.name}.`);
      setTick((n) => n + 1);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not delete the flag.');
    }
  };
  const roll = async (f: FlagRow, rollout: number) => {
    setError('');
    setNote('');
    try {
      const { exposures: _e, experiment: _x, ...flag } = f;
      void _e;
      void _x;
      await api.putFlag({ ...flag, rollout }, undefined, env);
      setNote(`${f.name} is rolled out to ${rollout}% of sessions. Apps pick it up within about a minute, with no deployment.`);
      setTick((n) => n + 1);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not change the rollout.');
    }
  };
  const showHistory = (f: FlagRow) => {
    if (historyOf === f.key) {
      setHistoryOf('');
      return;
    }
    setHistoryOf(f.key);
    setHistory('loading');
    api.getFlagHistory(f.app, f.key, undefined, env).then(setHistory).catch(() => setHistory('error'));
  };
  const toggle = async (f: FlagRow) => {
    setTurningOff('');
    setError('');
    try {
      const { exposures: _e, experiment: _x, ...flag } = f;
      void _e;
      void _x;
      await api.putFlag({ ...flag, enabled: !f.enabled }, undefined, env);
      setTick((n) => n + 1);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not change the flag.');
    }
  };

  const canEdit = data?.canEdit ?? false;
  return (
    <div>
      <div className="catalog-head">
        <div>
          <h1>Feature Flag Management</h1>
          <p className="muted small env-line">Flags of <b>{app}</b> in the <b>{env}</b> environment. Switch a feature on or off, or roll it out in steps, with no deployment. Apps running in {env} pick up a change within about a minute. To test one, start an <a href="#/experiments">experiment</a>.</p>
        </div>
        <div className="hm-controls">
          <EnvPicker />
          {canEdit && <a className="btn primary" href={`#${CREATE_PATH.flag}?app=${encodeURIComponent(app)}&env=${encodeURIComponent(env)}`}>New flag</a>}
        </div>
      </div>
      <div aria-live="polite">{error && <p role="alert" className="error">{error}</p>}{note && <p role="status" className="small">{note}</p>}{copied && <p role="status" className="small">Copied {copied.name} to {copied.env}. <a href={`#/flags?app=${encodeURIComponent(app)}&env=${encodeURIComponent(copied.env)}`}>Open the flags in {copied.env}</a></p>}</div>
      {copying && (
        <CopyDialog
          name={copying.name}
          from={env}
          environments={others}
          exists={async (to) => (await api.getFlags({ app, environment: to })).flags.some((x) => x.key === copying.key)}
          replaceText={`A flag with the key ${copying.key} is already in {env}: copying replaces it there, with its state, rollout and variants as set here.`}
          newText="It is not in {env} yet: it is created there with the state, rollout and variants it has here."
          onCancel={() => setCopying(undefined)}
          onCopy={async (to) => {
            const { exposures: _e, experiment: _x, ...flag } = copying;
            void _e;
            void _x;
            await api.putFlag(flag, undefined, to);
            setCopied({ name: copying.name, env: to });
            setCopying(undefined);
          }}
        />
      )}
      {data && !canEdit && <p className="notice small" role="status"><span aria-hidden="true">🔒</span> Only admins can create or change flags.</p>}

      {loading && !data ? (
        <p className="muted">Loading…</p>
      ) : data && data.flags.length === 0 ? (
        <p className="muted pad">Nothing in {env} yet.{canEdit ? ' Create one with New flag' : ''}{canEdit && others.length > 0 ? ', or copy from another environment (⋯ menu of a flag there, Copy to…).' : canEdit ? '.' : ''}</p>
      ) : (
        <section className="panel table-card" aria-label="Flags">
          <div className="table-wrap">
            <table className="results flags-table">
              <thead>
                <tr><th scope="col">Flag</th><th scope="col">State</th><th scope="col">Rollout</th><th scope="col">Variants</th><th scope="col">Experiment</th>{canEdit && <th scope="col"><span className="sr-only">Actions</span></th>}</tr>
              </thead>
              <tbody>
                {data?.flags.map((f) => {
                  return (
                    <Fragment key={f.key}>
                    <tr data-flag={f.key} className={params.get('flag') === f.key ? 'is-active' : undefined} ref={params.get('flag') === f.key ? (el) => el?.scrollIntoView?.({ block: 'center' }) : undefined}>
                      <th scope="row">
                        <b>{f.name}</b> {f.app !== app && <AppBadge app={f.app} />}
                        <div className="mono small muted">{f.key}</div>
                        {f.description && <div className="small muted">{f.description}</div>}
                      </th>
                      <td>
                        {canEdit ? (
                          <>
                            <label className="switch"><input type="checkbox" role="switch" checked={f.enabled} aria-label={`${f.name} is on`} onChange={() => (f.enabled ? setTurningOff(f.key) : void toggle(f))} /><span className="switch-ui" aria-hidden="true" />{f.enabled ? 'On' : 'Off'}</label>
                            {turningOff === f.key && (
                              <div className="cfg-confirm" role="alertdialog" aria-label={`Turn off ${f.name}?`}>
                                <p className="small"><b>Turn off {f.name} for everyone?</b> Every session gets <span className="mono">{f.default}</span> within about a minute. You can turn it back on at any time.</p>
                                <div className="actions"><button type="button" className="danger" onClick={() => void toggle(f)}>Turn off</button> <button type="button" className="ghost" onClick={() => setTurningOff('')}>Keep on</button></div>
                              </div>
                            )}
                          </>
                        ) : (
                          <span className={`badge ${f.enabled ? 'tone-good' : 'tone-muted'}`}>{f.enabled ? 'On' : 'Off'}</span>
                        )}
                      </td>
                      <td>
                        {f.enabled ? (
                          <>
                            <div className="rollout" role="img" aria-label={`Rolled out to ${f.rollout}% of sessions`}><span className="rollout-bar" style={{ width: `${f.rollout}%` }} /></div>
                            <b>{f.rollout}%</b>
                            {canEdit && (
                              <div className="rollout-steps" role="group" aria-label={`Roll out ${f.name}`}>
                                {ROLLOUT_STEPS.map((n) => (
                                  <button key={n} type="button" className={f.rollout === n ? 'on' : ''} aria-pressed={f.rollout === n} aria-label={`Roll out ${f.name} to ${n}%`} onClick={() => f.rollout !== n && void roll(f, n)}>{n}%</button>
                                ))}
                              </div>
                            )}
                          </>
                        ) : <span className="muted">—</span>}
                      </td>
                      <td>
                        {shares(f).map((s) => (
                          <span key={s.key} className={`chip${s.key === f.default ? ' chip-default' : ''}`} title={s.key === f.default ? 'The default' : undefined}>{s.key} {percent(s.share, 0)}</span>
                        ))}
                      </td>
                      <td>
                        {f.experiment ? (
                          <a href={`#/experiments/${f.experiment.id}`}>{f.experiment.name} <span className={`badge ${STATUS_TONE[f.experiment.status]}`}>{STATUS_TEXT[f.experiment.status]}</span></a>
                        ) : <span className="muted">—</span>}
                      </td>
                      {canEdit && (
                        <td className="actions-cell">
                          {confirming === f.key ? (
                            <span role="alertdialog" aria-label={`Delete ${f.name}?`}>
                              <button type="button" className="danger" onClick={() => void remove(f)}>Delete it</button>{' '}
                              <button type="button" className="ghost" onClick={() => setConfirming('')}>Keep</button>
                            </span>
                          ) : (
                            <RowMenu
                              label={f.name}
                              items={[
                                { id: 'edit', label: 'Edit', onSelect: () => navigate(`/flags/edit?app=${encodeURIComponent(f.app)}&env=${encodeURIComponent(env)}&key=${encodeURIComponent(f.key)}`) },
                                { id: 'history', label: historyOf === f.key ? 'Hide history' : 'History', onSelect: () => showHistory(f) },
                                ...(others.length > 0 ? [{ id: 'copy', label: 'Copy to…', onSelect: () => { setCopied(undefined); setNote(''); setCopying(f); } }] : []),
                                { id: 'delete', label: 'Delete', danger: true, onSelect: () => setConfirming(f.key) },
                              ]}
                            />
                          )}
                        </td>
                      )}
                    </tr>
                    {canEdit && historyOf === f.key && (
                      <tr className="history-row">
                        <td colSpan={7}>
                          <div aria-label={`History of ${f.name}`} role="region">
                            <b className="small">Change history</b>
                            {history === 'loading' ? <p className="muted small">Loading…</p> : history === 'error' ? <p className="error small" role="alert">Could not load the history.</p> : history.length === 0 ? <p className="muted small">No changes recorded.</p> : (
                              <ul className="history-list">
                                {history.map((h) => <li key={`${h.at}-${h.action}`}><span className="muted small" title={formatDateTime(h.at)}>{ago(h.at)}</span> · {describeFlagChange(h.action, h.detail)} <span className="muted small">by {h.actor}</span></li>)}
                              </ul>
                            )}
                          </div>
                        </td>
                      </tr>
                    )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
