import { useEffect, useMemo, useRef, useState } from 'react';
import { ApiError } from '../api/client';
import type { HistoryEntry, Release, RolloutRecord, RolloutResponse, RolloutRules, RolloutVersion } from '../api/types';
import { EnvPicker } from '../components/EnvPicker';
import { RowMenu } from '../components/RowMenu';
import { useAuth } from '../auth';
import { useEnvironments } from '../lib/environments';
import { formatDateTime } from '../lib/format';
import { ago } from '../lib/issues';
import { APPS, DEFAULT_APP } from '../lib/apps';
import { useMicroApp } from '../lib/microapp';
import { CREATE_PATH, navigate } from '../lib/route';
import { MAX_NOTE, activeVersion, approvalsOf, channelOf, describeChange, historyText, narrows, nameProblem, parseNames, releaseProblem, releaseText, rulesSummary, sameRules, versionsIn, versionsOf, viaText } from '../lib/rollout';

const ENV_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const USERS_PAGE = 25;
/**
 * The "share of everyone else" (a percentage of the people who are not named, chosen by a hash of the username) is hidden for now: the API and the
 * rules still support it, and one that is already in force is still shown and kept, but this page does not offer to set it. Show it again by setting this.
 */
const SHARE_IN_EDITOR = false;

/**
 * The recorder (rrweb) has releases too, per app, and they are managed under Journey Configuration (`#/configuration/recorder`): the same rules, approval and
 * history as a micro app's Version Rollout, stored under the rollout app name `rrweb-<app>` (the app is the Maple Market kind of app, not a micro app), and with
 * the share of everyone else switched on. Which pages and paths a rollout page uses depends on that.
 */
export const recorderApp = (suite: string) => `rrweb-${suite}`;
const RECORDER_BASE = '/configuration/recorder';

/** The subject of a rollout page: a micro app (Version Rollout) or the recorder of an app (Journey Configuration). */
function useSubject(params: URLSearchParams, recorder: boolean) {
  const picked = useMicroApp(params, true);
  const { selected } = useEnvironments();
  const suite = recorder ? (APPS.find((a) => a.available && a.id === params.get('app'))?.id ?? DEFAULT_APP) : '';
  const app = recorder ? recorderApp(suite) : picked;
  const asked = params.get('env') ?? '';
  const env = recorder ? (ENV_RE.test(asked) ? asked : 'production') : ENV_RE.test(asked) ? asked : ENV_RE.test(selected(picked)) ? selected(picked) : 'production';
  const base = recorder ? RECORDER_BASE : '/rollouts';
  /** The list page of the subject (with its environment when it is the recorder, whose environment is not a left-menu pick). */
  const listPath = recorder ? `${RECORDER_BASE}?app=${encodeURIComponent(suite)}&env=${encodeURIComponent(env)}` : `/rollouts?app=${encodeURIComponent(picked)}`;
  const what = recorder ? 'rrweb' : app;
  return { app, suite, env, base, listPath, what, share: recorder || SHARE_IN_EDITOR };
}

const people = (n: number) => (n === 1 ? '1 person' : `${n} people`);

/** A version and a channel, picked together: the version is free text (with the versions already in use as suggestions), the channel one of the app's channels. */
function ReleaseFields({ label, value, onChange, channels, listId }: { label: string; value: Release; onChange: (r: Release) => void; channels: string[]; listId: string }) {
  const withChannel = channels.length > 0; // the recorder has no channels
  const options = channels.includes(channelOf(value)) ? channels : [...channels, channelOf(value)];
  return (
    <span className="ro-release">
      <label>{label} version
        <input className="mono" list={listId} value={value.version ?? ''} onChange={(e) => onChange({ ...value, version: e.target.value.trim() })} placeholder="newest" maxLength={40} autoComplete="off" />
      </label>
      {withChannel && (
        <label>{label} channel
          <select value={channelOf(value)} onChange={(e) => onChange({ ...value, channel: e.target.value })}>
            {options.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </label>
      )}
    </span>
  );
}


const STATUS_TONE = { active: 'tone-good', earlier: 'tone-muted' } as const;

/** What the page says after a proposal: in force now, or waiting for approval (and how many people it needs). */
function proposedNote(activated: boolean, required: number): string {
  const n = Math.max(1, required);
  return activated
    ? 'These rules are in force now.'
    : `Proposed. It waits for approval: ${people(n)} ${n === 1 ? 'is' : 'are'} needed${n === 1 ? ' (you may approve your own change while one is enough)' : ', you included'}.`;
}

/** The note the list shows when it is opened from the page that proposes a change (`?saved=now` or `?saved=waits`). */
function savedNote(saved: string | null, required: number): string {
  return saved === 'now' || saved === 'waits' ? proposedNote(saved === 'now', required) : '';
}

/**
 * The page that proposes a change to the rules (`#/rollouts/new`): like the other "New …" pages it has a page of its own, and after it saves it goes back
 * to the list with a note. It starts from the rules in force, so the person only says what is different: who everyone else gets, and which named users to add.
 * A change that gives more people a new release waits for approval; one that only narrows takes effect at once (the button says which).
 */
export function RolloutEditor({ app, env, recorder = false, suite = '' }: { app: string; env: string; recorder?: boolean; suite?: string }) {
  const { api } = useAuth();
  const [res, setRes] = useState<RolloutResponse | undefined>();
  const [forbidden, setForbidden] = useState(false);
  const [channels, setChannels] = useState<string[]>(['stable']);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const [def, setDef] = useState<Release>({ channel: 'stable' });
  const [pct, setPct] = useState(0);
  const [pctRel, setPctRel] = useState<Release>({ channel: 'stable' });
  const [namesText, setNamesText] = useState('');
  const [namesRel, setNamesRel] = useState<Release>({ channel: 'stable' });
  const [why, setWhy] = useState('');

  const rec: RolloutRecord | undefined = res?.record;

  useEffect(() => {
    const ac = new AbortController();
    setError('');
    setForbidden(false);
    api
      .getRollout(app, env, ac.signal)
      .then((r) => {
        setRes(r);
        setDef({ version: r.record.active.default.version ?? '', channel: channelOf(r.record.active.default) });
        setPct(r.record.active.percent?.value ?? 0);
        setPctRel({ version: r.record.active.percent?.version ?? '', channel: channelOf(r.record.active.percent) });
      })
      .catch((e: unknown) => {
        if ((e as Error).name === 'AbortError') return;
        if (e instanceof ApiError && e.status === 403) setForbidden(true);
        else setError(e instanceof ApiError ? e.message : 'Could not load the rules.');
      });
    return () => ac.abort();
  }, [api, app, env]);

  useEffect(() => {
    const ac = new AbortController();
    api.getAppConfigChannels(app, ac.signal).then(setChannels).catch(() => {});
    return () => ac.abort();
  }, [api, app]);

  const names = useMemo(() => parseNames(namesText), [namesText]);
  const next: RolloutRules | undefined = useMemo(() => {
    if (!rec) return undefined;
    const users = { ...(rec.active.users ?? {}) };
    for (const n of names) users[n] = { version: namesRel.version || undefined, channel: namesRel.channel };
    return {
      default: { version: def.version || undefined, channel: def.channel },
      ...(Object.keys(users).length ? { users } : {}),
      ...(pct > 0 ? { percent: { value: pct, version: pctRel.version || undefined, channel: pctRel.channel } } : {}),
    };
  }, [rec, names, namesRel, def, pct, pctRel]);
  const problems = [
    names.map(nameProblem).find(Boolean),
    releaseProblem(def, 'Everyone else'),
    pct > 0 ? releaseProblem(pctRel, 'The percentage') : '',
    names.length ? releaseProblem(namesRel, 'The named users') : '',
    !Number.isInteger(pct) || pct < 0 || pct > 100 ? 'The percentage is a whole number from 0 to 100' : '',
    why.length > MAX_NOTE ? `The note is at most ${MAX_NOTE} characters` : '',
  ].filter((p): p is string => !!p);
  const changed = !!rec && !!next && !sameRules(rec.active, next);
  const atOnce = changed && !!rec && !!next && narrows(rec.active, next);
  const need = Math.max(1, rec?.required ?? 1);
  const listId = `ro-versions-${app}`;
  const versions = rec ? versionsIn(rec.active, rec.pending?.rules) : [];
  const listPath = recorder ? `${RECORDER_BASE}?app=${encodeURIComponent(suite)}&env=${encodeURIComponent(env)}` : `/rollouts?app=${encodeURIComponent(app)}`;
  const share = recorder || SHARE_IN_EDITOR;
  const chans = recorder ? [] : channels;

  const propose = async () => {
    if (!next || !changed || problems.length > 0) return;
    setBusy(true);
    setError('');
    try {
      const r = await api.proposeRollout(app, env, { rules: next, note: why.trim() || undefined });
      navigate(`${listPath}&saved=${r.activated ? 'now' : 'waits'}`);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not make the change.');
      setBusy(false);
    }
  };

  if (forbidden) return <p className="notice small" role="status"><span aria-hidden="true">🔒</span> Only admins can see or change who gets which version.</p>;
  if (!rec) return error ? <p role="alert" className="error">{error}</p> : <p className="muted">Loading…</p>;
  return (
    <form className="panel flag-form" aria-label="Propose a change" onSubmit={(e) => { e.preventDefault(); void propose(); }}>
      <h2>Propose a change</h2>
      <datalist id={listId}>{versions.map((v) => <option key={v} value={v} />)}</datalist>
      <fieldset className="ro-group">
        <legend>Everyone else</legend>
        <p className="muted small ro-help">The release everyone who is signed in gets, unless they are named below. Choose a version {recorder ? '(leave it empty for the rrweb that comes with the SDK).' : <>(leave it empty for the app&apos;s newest) and a channel (stable, or a test environment such as preview).</>}</p>
        <ReleaseFields label="Default" value={def} onChange={setDef} channels={chans} listId={listId} />
      </fieldset>
      {share && (
      <fieldset className="ro-group">
        <legend>A share of everyone else</legend>
        <label>Share (%)
          <input type="number" min={0} max={100} value={pct} onChange={(e) => setPct(Number(e.target.value))} aria-label="Share of everyone else, in percent" />
        </label>
        <ReleaseFields label="Share" value={pctRel} onChange={setPctRel} channels={chans} listId={listId} />
        <span className="muted small">Chosen by a hash of the username, so the same person is always on the same side, and raising the share only adds people.</span>
      </fieldset>
      )}
      <fieldset className="ro-group">
        <legend>Named users</legend>
        <p className="muted small ro-help">People who always get the release you choose here, whatever the default is: for example testers who try a new version first. Add their usernames, then choose what they get.</p>
        <label>Usernames to add <span className="muted small">(one per line, or separated by commas; not case sensitive)</span>
          <textarea rows={3} value={namesText} onChange={(e) => setNamesText(e.target.value)} placeholder="jane.doe, raj.new" aria-label="Usernames to add" />
        </label>
        <ReleaseFields label="They get" value={namesRel} onChange={setNamesRel} channels={chans} listId={listId} />
      </fieldset>
      <label className="notes-edit">
        <span className="small">Why? (optional)</span>
        <input value={why} maxLength={MAX_NOTE} onChange={(e) => setWhy(e.target.value)} placeholder="Try the new catalog with the support team" aria-label="Note" />
      </label>
      <div className="change-summary" role="status">
        {changed && next ? (
          <>
            <b className="small">{atOnce ? 'This only narrows what people get, so it takes effect at once.' : `This gives more people a new release, so it waits for ${people(need)} to approve it${need === 1 ? '' : ', you included'}.`}</b>
            <ul className="change-list" aria-label="What this change does">{describeChange(rec.active, next).map((l) => <li key={l} className="change change-changed">{l}</li>)}</ul>
          </>
        ) : (
          <span className="muted small">Nothing to change yet.</span>
        )}
        {problems.map((p) => <p key={p} className="error small" role="alert">{p}</p>)}
        {error && <p role="alert" className="error small">{error}</p>}
      </div>
      <div className="actions">
        <button type="submit" className="primary" disabled={busy || !changed || problems.length > 0}>{busy ? 'Proposing…' : atOnce ? 'Narrow now' : 'Propose change'}</button>
        <button type="button" className="ghost" onClick={() => navigate(listPath)}>Cancel</button>
        {rec.pending && <span className="muted small">A new proposal replaces the one waiting.</span>}
      </div>
    </form>
  );
}

/**
 * Changing one existing rule on a page of its own (`#/rollouts/edit?app=…&env=…`, with `user=<name>` for a named user, without it for "everyone else"),
 * like the other Edit pages. It starts from the rules in force and sends the whole set back as a proposal, so approval works as it does for
 * "Propose a change": a change that only narrows what people get takes effect at once, one that gives more people a new release waits.
 */
export function RolloutEditPage({ params, recorder = false }: { params: URLSearchParams; recorder?: boolean }) {
  const { api } = useAuth();
  const { app, env, listPath } = useSubject(params, recorder);
  const user = (params.get('user') ?? '').trim().toLowerCase();
  const isShare = !user && params.get('rule') === 'share'; // the share of everyone else (only where it is offered)
  const [res, setRes] = useState<RolloutResponse | undefined>();
  const [forbidden, setForbidden] = useState(false);
  const [channels, setChannels] = useState<string[]>(['stable']);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [rel, setRel] = useState<Release | undefined>();
  const [pct, setPct] = useState(0);
  const [why, setWhy] = useState('');
  const rec = res?.record;
  const current: Release | undefined = rec ? (user ? rec.active.users?.[user] : isShare ? rec.active.percent : rec.active.default) : undefined;
  const missing = !!rec && !current; // a named user who is not in the rules (any more)

  useEffect(() => {
    const ac = new AbortController();
    setError('');
    setForbidden(false);
    api
      .getRollout(app, env, ac.signal)
      .then((r) => {
        setRes(r);
        const c = user ? r.record.active.users?.[user] : isShare ? (r.record.active.percent ?? { channel: 'stable' }) : r.record.active.default;
        if (c) setRel({ version: c.version ?? '', channel: channelOf(c) });
        if (isShare) setPct(r.record.active.percent?.value ?? 0);
      })
      .catch((e: unknown) => {
        if ((e as Error).name === 'AbortError') return;
        if (e instanceof ApiError && e.status === 403) setForbidden(true);
        else setError(e instanceof ApiError ? e.message : 'Could not load the rules.');
      });
    return () => ac.abort();
  }, [api, app, env, user, isShare]);
  useEffect(() => {
    const ac = new AbortController();
    api.getAppConfigChannels(app, ac.signal).then(setChannels).catch(() => {});
    return () => ac.abort();
  }, [api, app]);

  const next: RolloutRules | undefined = useMemo(() => {
    if (!rec || !rel || !current) return undefined;
    const made: Release = { version: rel.version || undefined, channel: rel.channel };
    if (isShare) {
      const { percent: _old, ...rest } = rec.active;
      return pct > 0 ? { ...rest, percent: { value: pct, ...made } } : rest;
    }
    return user ? { ...rec.active, users: { ...(rec.active.users ?? {}), [user]: made } } : { ...rec.active, default: made };
  }, [rec, rel, current, user, isShare, pct]);
  const label = user ? `${user} gets` : isShare ? 'Share' : 'Default';
  const problem = rel ? (isShare && (!Number.isInteger(pct) || pct < 0 || pct > 100) ? 'The percentage is a whole number from 0 to 100' : releaseProblem(rel, user ? `The release for ${user}` : isShare ? 'The share' : 'Everyone else')) : '';
  const noteProblem = why.length > MAX_NOTE ? `The note is at most ${MAX_NOTE} characters` : '';
  const changed = !!rec && !!next && !sameRules(rec.active, next);
  const chans = recorder ? [] : channels;
  const atOnce = changed && !!rec && !!next && narrows(rec.active, next);
  const need = Math.max(1, rec?.required ?? 1);
  const listId = `ro-versions-${app}`;
  const versions = rec ? versionsIn(rec.active, rec.pending?.rules) : [];

  const save = async () => {
    if (!next || !changed || problem || noteProblem) return;
    setBusy(true);
    setError('');
    try {
      const r = await api.proposeRollout(app, env, { rules: next, note: why.trim() || undefined });
      navigate(`${listPath}&saved=${r.activated ? 'now' : 'waits'}`);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not make the change.');
      setBusy(false);
    }
  };

  return (
    <div className="new-page">
      <p className="small"><a href={`#${listPath}`}>← {recorder ? 'Recorder Rollout' : 'Version Rollout'}</a></p>
      <div className="catalog-head">
        <div>
          <h1>{isShare ? 'Edit Share' : 'Edit Rule'}</h1>
          <p className="muted small">{recorder ? <>The rrweb that records sessions of <b>{params.get('app') || DEFAULT_APP}</b></> : <>In the micro app <b>{app}</b></>}, in the <b>{env}</b> environment: {user ? <>the release that <b className="mono">{user}</b> always gets.</> : isShare ? <>the share of everyone else who get a different release.</> : <>the release everyone gets who is signed in and not named.</>} It starts from the rules in force.</p>
        </div>
      </div>
      {forbidden ? (
        <p className="notice small" role="status"><span aria-hidden="true">🔒</span> Only admins can see or change who gets which version.</p>
      ) : !rec || (!rel && !missing) ? (
        error ? <p role="alert" className="error">{error}</p> : <p className="muted">Loading…</p>
      ) : missing ? (
        <p className="muted" role="status">{user} is not named in the rules of {env} (they may have been removed). <a href={`#${listPath}`}>Back to the rules</a></p>
      ) : (
        <form className="panel flag-form" aria-label="Edit rule" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <datalist id={listId}>{versions.map((v) => <option key={v} value={v} />)}</datalist>
          <fieldset className="ro-group">
            <legend>{user ? 'Named user' : isShare ? 'A share of everyone else' : 'Everyone else'}</legend>
            {user && <p className="small">Username <b className="mono">{user}</b></p>}
            {isShare && (
              <label>Share (%)
                <input type="number" min={0} max={100} value={pct} onChange={(e) => setPct(Number(e.target.value))} aria-label="Share of everyone else, in percent" />
              </label>
            )}
            <p className="muted small ro-help">{isShare ? 'This share of the people who are not named get the release below; set 0 to end the share. People are picked by a hash of the username, so the same person is always on the same side, and raising the share only adds people. ' : ''}Choose a version {recorder ? '(leave it empty for the rrweb that comes with the SDK).' : <>(leave it empty for the app&apos;s newest) and a channel (stable, or a test environment such as preview).</>}</p>
            <ReleaseFields label={label} value={rel!} onChange={setRel} channels={chans} listId={listId} />
          </fieldset>
          <label className="notes-edit">
            <span className="small">Why? (optional)</span>
            <input value={why} maxLength={MAX_NOTE} onChange={(e) => setWhy(e.target.value)} placeholder="Move the support team to the new catalog" aria-label="Note" />
          </label>
          <div className="change-summary" role="status">
            {changed && next && rec ? (
              <>
                <b className="small">{atOnce ? 'This only narrows what people get, so it takes effect at once.' : `This gives more people a new release, so it waits for ${people(need)} to approve it${need === 1 ? '' : ', you included'}.`}</b>
                <ul className="change-list" aria-label="What this change does">{describeChange(rec.active, next).map((l) => <li key={l} className="change change-changed">{l}</li>)}</ul>
              </>
            ) : (
              <span className="muted small">Nothing to change yet.</span>
            )}
            {[problem, noteProblem].filter(Boolean).map((p) => <p key={p} className="error small" role="alert">{p}</p>)}
            {error && <p role="alert" className="error small">{error}</p>}
          </div>
          <div className="actions">
            <button type="submit" className="primary" disabled={busy || !changed || !!problem || !!noteProblem}>{busy ? 'Saving…' : atOnce ? 'Narrow now' : 'Propose change'}</button>
            <button type="button" className="ghost" onClick={() => navigate(listPath)}>Cancel</button>
            {rec.pending && <span className="muted small">A new proposal replaces the one waiting.</span>}
          </div>
        </form>
      )}
    </div>
  );
}

/** Proposing a change to the recorder rules (`#/configuration/recorder/new?app=&env=`): a page of its own, like Propose a change for a micro app. */
export function RecorderNewPage({ params }: { params: URLSearchParams }) {
  const { app, suite, env, listPath } = useSubject(params, true);
  return (
    <div className="new-page">
      <p className="small"><a href={`#${listPath}`}>← Recorder Rollout</a></p>
      <div className="catalog-head">
        <div>
          <h1>Propose a Change</h1>
          <p className="muted small">Which rrweb records sessions of <b>{suite}</b>, in the <b>{env}</b> environment: everyone, named people and a share of everyone else. It starts from the rules in force.</p>
        </div>
      </div>
      <RolloutEditor app={app} env={env} recorder suite={suite} />
    </div>
  );
}

/** The named users of a set of rules, as a small table (the first ones, when there are many). */
function UsersTable({ rules, label }: { rules: RolloutRules; label: string }) {
  const rows = Object.entries(rules.users ?? {}).sort(([a], [b]) => a.localeCompare(b));
  if (rows.length === 0) return <p className="muted small">Nobody is named: everyone follows the default.</p>;
  return (
    <div className="table-wrap">
      <table className="results" aria-label={label}>
        <thead><tr><th scope="col">Username</th><th scope="col">Gets</th></tr></thead>
        <tbody>
          {rows.slice(0, 50).map(([name, rel]) => <tr key={name}><th scope="row" className="mono">{name}</th><td>{releaseText(rel)}</td></tr>)}
        </tbody>
      </table>
      {rows.length > 50 && <p className="muted small">and {rows.length - 50} more</p>}
    </div>
  );
}

/**
 * Version rollout (App Management): which release of a micro app each signed-in person gets, in an environment. A release is a version of the app and a
 * channel (stable, preview, canary …) whose application configuration goes with it, so sending people to a new version and to a new backend is one decision.
 * The rules are a default and named users (and a share of everyone else, which the API supports and the editor does not offer: see SHARE_IN_EDITOR).
 * A change that gives more people a new release waits for approval (one person now, more later: set here); one that only narrows, and a rollback, take
 * effect at once. Like Application Configuration it has tabs: the rules in force, every set of rules that has been in force (to look at, compare and put
 * back), and the audit log. A change is proposed on a page of its own (`#/rollouts/new`, see RolloutEditor). The rules name people, so all of it is for admins.
 */
export function RolloutPage({ params, recorder = false }: { params: URLSearchParams; recorder?: boolean }) {
  const { api } = useAuth();
  const { app, env, base, suite, share } = useSubject(params, recorder);
  const { apps: envApps } = useEnvironments();
  const envChoices = [...new Set(['production', ...envApps.flatMap((a) => a.environments)])];
  const tab = (['versions', 'audit'] as const).find((t) => t === params.get('tab')) ?? 'rules';
  const [res, setRes] = useState<RolloutResponse | undefined>();
  const [forbidden, setForbidden] = useState(false);
  const [hist, setHist] = useState<HistoryEntry[] | 'loading' | 'error'>('loading');
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [tick, setTick] = useState(0);
  const [busy, setBusy] = useState('');
  const [confirmRollback, setConfirmRollback] = useState(false);
  const [confirmUser, setConfirmUser] = useState('');
  const [again, setAgain] = useState(0);
  const [open, setOpen] = useState<{ version: number; kind: 'view' | 'compare' } | undefined>();
  const [shown, setShown] = useState(USERS_PAGE);
  const saved = params.get('saved');

  const rec: RolloutRecord | undefined = res?.record;
  const setParam = (patch: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) (v ? next.set(k, v) : next.delete(k));
    next.delete('saved');
    navigate(`${base}?${next}`);
  };

  useEffect(() => {
    const ac = new AbortController();
    setError('');
    setForbidden(false);
    api
      .getRollout(app, env, ac.signal)
      .then(setRes)
      .catch((e: unknown) => {
        if ((e as Error).name === 'AbortError') return;
        if (e instanceof ApiError && e.status === 403) setForbidden(true);
        else setError(e instanceof ApiError ? e.message : 'Could not load the rules.');
      });
    return () => ac.abort();
  }, [api, app, env, tick]);

  // the note of the page that proposed a change, once, when the rules are read (the number of people it needs comes with them)
  const noted = useRef(false);
  useEffect(() => {
    if (!rec || noted.current || !saved) return;
    noted.current = true;
    setNote(savedNote(saved, rec.required));
  }, [rec, saved]);

  useEffect(() => {
    if (forbidden || tab !== 'audit') return;
    const ac = new AbortController();
    setHist('loading');
    api.getRolloutHistory(app, env, ac.signal).then(setHist).catch(() => !ac.signal.aborted && setHist('error'));
    return () => ac.abort();
  }, [api, app, env, tick, forbidden, tab]);

  const need = Math.max(1, rec?.required ?? 1);

  const run = async (what: string, fn: () => Promise<{ record: RolloutRecord; activated: boolean }>, done: (r: { record: RolloutRecord; activated: boolean }) => string) => {
    setBusy(what);
    setError('');
    setNote('');
    try {
      const r = await fn();
      setNote(done(r));
      setTick((t) => t + 1);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not make the change.');
    } finally {
      setBusy('');
      setConfirmRollback(false);
      setConfirmUser('');
      setAgain(0);
    }
  };

  const removeUser = (name: string) => {
    if (!rec) return;
    const users = { ...(rec.active.users ?? {}) };
    delete users[name];
    void run('remove', () => api.proposeRollout(app, env, { rules: { ...rec.active, users } }), (r) => proposedNote(r.activated, r.record.required));
  };

  const list = rec ? Object.entries(rec.active.users ?? {}).sort(([a], [b]) => a.localeCompare(b)) : [];
  const vs: RolloutVersion[] = rec ? versionsOf(rec) : [];
  const activeNo = activeVersion(vs);
  const pending = rec?.pending;
  const you = res?.you ?? '';
  const prog = rec && pending ? approvalsOf(rec, pending) : undefined;
  const youApproved = !!pending && pending.approvals.some((a) => a.by === you);
  const youProposed = !!pending && pending.by === you;
  const waitForOther = !!pending && need > 1 && youProposed;
  const empty = !!rec && rec.rev === 0;
  const text = (r?: Release) => (recorder ? r?.version || 'the rrweb that comes with the SDK' : releaseText(r));
  const appParam = recorder ? suite : app;
  const proposeHref = `#${recorder ? `${base}/new` : CREATE_PATH.rollout}?app=${encodeURIComponent(appParam)}&env=${encodeURIComponent(env)}`;
  const editHref = (name = '', rule = '') => `${base}/edit?app=${encodeURIComponent(appParam)}&env=${encodeURIComponent(env)}${name ? `&user=${encodeURIComponent(name)}` : ''}${rule ? `&rule=${rule}` : ''}`;
  const target = again ? vs.find((v) => v.version === again) : undefined;
  const shownVersion = open ? vs.find((v) => v.version === open.version) : undefined;

  return (
    <div>
      <div className="catalog-head">
        <div>
          <h1>{recorder ? 'Recorder Rollout' : 'Version Rollout Management'}</h1>
          {recorder ? (
            <p className="muted small">Which version of <b>rrweb</b>, the recorder behind session replay, records each person&apos;s sessions in <b>{suite}</b>. Try a new version on a few named people, or on a share of everyone, before it goes to all. A change that gives more people a new version waits for approval.</p>
          ) : (
            <p className="muted small">Who gets which version of <b>{app}</b>, and which channel (stable, preview, canary …) its configuration comes from. A change that gives more people a new release waits for approval.</p>
          )}
        </div>
        <div className="hm-controls">
          {recorder ? (
            <select aria-label="Environment" className="env-select" value={env} onChange={(e) => setParam({ env: e.target.value })}>{envChoices.map((x) => <option key={x} value={x}>{x}</option>)}</select>
          ) : <EnvPicker />}
          {rec && !forbidden && <a className={pending ? 'btn' : 'btn primary'} href={proposeHref}>Propose a change</a>}
        </div>
      </div>
      <div aria-live="polite">{error && <p role="alert" className="error">{error}</p>}{note && <p role="status" className="small">{note}</p>}</div>
      {forbidden ? (
        <p className="notice small" role="status"><span aria-hidden="true">🔒</span> Only admins can see or change who gets which version.</p>
      ) : !rec ? (
        <p className="muted">Loading…</p>
      ) : (
        <>
          {pending && prog && (
            <section className="panel ro-pending" aria-label="Waiting for approval">
              <h2>Waiting for approval</h2>
              <p className="small">Proposed by <b>{pending.by}</b> <span title={formatDateTime(pending.at)}>{ago(pending.at)}</span>{pending.note ? <>: <i>{pending.note}</i></> : ''}{pending.again ? <span className="muted"> (puts back v{pending.again})</span> : ''}</p>
              <ul className="change-list" aria-label="What this change does">
                {describeChange(rec.active, pending.rules).map((l) => <li key={l} className="change change-changed">{l}</li>)}
              </ul>
              <p className="small" role="status">
                <b>{prog.have} of {prog.need}</b> {prog.need === 1 ? 'approval' : 'approvals'} so far. It needs {need === 1 ? '1 person (you may approve your own change while one is enough)' : `${need} people, the proposer included`}.
                {pending.approvals.length > 0 && <span className="muted"> Approved by {pending.approvals.map((a) => a.by).join(', ')}.</span>}
              </p>
              <div className="actions">
                <button type="button" className="primary" disabled={!!busy || youApproved || waitForOther} onClick={() => void run('approve', () => api.approveRollout(app, env), (r) => (r.activated ? 'Approved: the change is in force now.' : 'Approved. It needs more people before it takes effect.'))}>
                  {busy === 'approve' ? 'Approving…' : 'Approve'}
                </button>
                <button type="button" className="ghost" disabled={!!busy} onClick={() => void run('reject', () => api.rejectRollout(app, env), () => 'Rejected. The rules in force are unchanged.')}>Reject</button>
                {(youApproved || waitForOther) && <span className="muted small">{youApproved ? 'You have approved this already.' : 'Someone else has to approve a change you proposed.'}</span>}
              </div>
            </section>
          )}

          <div className="tabs" role="tablist" aria-label="Rollout views">
            {([['rules', 'Rules'], ['versions', `Versions${vs.length ? ` (${vs.length})` : ''}`], ['audit', 'Audit log']] as const).map(([id, label]) => (
              <button key={id} type="button" role="tab" aria-selected={tab === id} className={tab === id ? 'on' : ''} onClick={() => setParam({ tab: id === 'rules' ? '' : id })}>{label}</button>
            ))}
          </div>

          {tab === 'rules' ? (
            <>
              <section className="panel" aria-labelledby="ro-force">
                <div className="ro-head">
                  <h2 id="ro-force">In force in {env}</h2>
                  {!empty && <RowMenu label="these rules" items={[{ id: 'edit', label: 'Edit everyone else', onSelect: () => navigate(editHref()) }, ...(share ? [{ id: 'share', label: rec.active.percent && rec.active.percent.value > 0 ? 'Edit the share' : 'Add a share', onSelect: () => navigate(editHref('', 'share')) }] : []), ...(rec.previous ? [{ id: 'rollback', label: 'Roll back to the earlier rules', danger: true, onSelect: () => setConfirmRollback(true) }] : [])]} />}
                </div>
                {confirmRollback && rec.previous && (
                  <div className="cfg-confirm" role="alertdialog" aria-label="Roll back?">
                    <span className="small">Put back the rules from before the last change{`: ${describeChange({ default: { channel: 'stable' } }, rec.previous).join('; ') || 'nobody named'}`}? It takes effect at once{rec.pending ? ' and drops the change waiting for approval' : ''}.</span>{' '}
                    <button type="button" className="danger" disabled={!!busy} onClick={() => void run('rollback', () => api.rollbackRollout(app, env), () => 'Rolled back to the earlier rules.')}>Roll back</button>{' '}
                    <button type="button" className="ghost" onClick={() => setConfirmRollback(false)}>Keep</button>
                  </div>
                )}
                {empty ? (
                  <p className="muted">{recorder ? 'No rules yet: everyone is recorded with the rrweb that comes with the SDK. Use Propose a change to try another version on some people.' : <>No rules yet: everyone gets the app&apos;s newest version on stable. Use Propose a change to send some people to another version or channel.</>}</p>
                ) : (
                  <>
                    <p className="muted small">{activeNo ? <>Version <b>v{activeNo}</b>, in force since </> : 'In force since '}<span title={formatDateTime(rec.activeAt)}>{ago(rec.activeAt)}</span>, put there by {rec.activeBy}.</p>
                    <dl className="ro-rules">
                      <dt title="Everyone who is signed in and not named below">Everyone else</dt>
                      <dd>{rec.active.percent && rec.active.percent.value > 0 ? <>{100 - rec.active.percent.value}% get <b>{text(rec.active.default)}</b>, {rec.active.percent.value}% get <b>{text(rec.active.percent)}</b></> : <b>{text(rec.active.default)}</b>}</dd>
                    </dl>
                    <p className="muted small ro-help">Everyone else is everyone signed in who is not named below. {list.length > 0 && 'Named users always get the release shown for them, whatever the default is.'}</p>
                    {!share && rec.active.percent && rec.active.percent.value > 0 && (
                      <p className="muted small">A share of everyone else is in force (set through the API); this page shows it but does not change it.</p>
                    )}
                    {list.length === 0 ? (
                      <p className="muted small">Nobody is named: everyone follows the default.</p>
                    ) : (
                      <div className="table-wrap">
                        <table className="results" aria-label="Named users">
                          <thead><tr><th scope="col">Username</th><th scope="col">Gets</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
                          <tbody>
                            {list.slice(0, shown).map(([name, rel]) => (
                              <tr key={name}>
                                <th scope="row" className="mono">{name}</th>
                                <td>{text(rel)}</td>
                                <td className="actions-cell">
                                  {confirmUser === name ? (
                                    <span role="alertdialog" aria-label={`Remove ${name}?`}>
                                      <span className="small">They follow the default again, at once. </span>
                                      <button type="button" className="danger" disabled={!!busy} onClick={() => removeUser(name)}>Remove</button>{' '}
                                      <button type="button" className="ghost" onClick={() => setConfirmUser('')}>Keep</button>
                                    </span>
                                  ) : (
                                    <RowMenu label={name} items={[{ id: 'edit', label: 'Edit', onSelect: () => navigate(editHref(name)) }, { id: 'remove', label: 'Remove from the list', danger: true, onSelect: () => setConfirmUser(name) }]} />
                                  )}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                    {list.length > shown && <p className="muted small">Showing {shown} of {list.length}. <button type="button" className="ghost" onClick={() => setShown((n) => n + USERS_PAGE)}>Show more</button></p>}
                  </>
                )}
              </section>

              <section className="panel" aria-labelledby="ro-policy">
                <h2 id="ro-policy">Approvals needed</h2>
                <label>People needed to approve a change{' '}
                  <select value={need} disabled={!!busy} aria-label="People needed to approve a change" onChange={(e) => { const n = Number(e.target.value); void run('policy', () => api.setRolloutPolicy(app, env, n), () => `A change now needs ${people(n)}.`); }}>
                    {[1, 2, 3].map((n) => <option key={n} value={n}>{n}</option>)}
                  </select>
                </label>
                <p className="muted small">With 1, whoever proposes a change may approve it themselves: for testing. With 2, the person who proposed it and one other have to agree (the two-person rule). Narrowing what people get, and rolling back, never wait for approval.</p>
              </section>
            </>
          ) : tab === 'versions' ? (
            <section className="panel table-card" aria-label="Versions">
              <p className="muted small">Every set of rules that has been in force, newest first. None is ever changed or deleted. To go back to one, use its rules again: that is a proposal like any other, so it takes effect at once only if it narrows what people get, and otherwise waits for approval.</p>
              {vs.length === 0 ? (
                <p className="muted">No rules have been in force yet. Use Propose a change to make the first.</p>
              ) : (
                <div className="table-wrap">
                  <table className="results" aria-label="Versions of the rules">
                    <thead><tr><th scope="col">Version</th><th scope="col">Status</th><th scope="col">Put in force</th><th scope="col">Rules</th><th scope="col">How</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
                    <tbody>
                      {vs.map((v) => {
                        const status = v.version === activeNo ? 'active' : 'earlier';
                        return (
                          <tr key={v.version} className={status === 'active' ? 'is-active' : undefined}>
                            <th scope="row">v{v.version}</th>
                            <td><span className={`badge ${STATUS_TONE[status]}`} title={status === 'active' ? 'These are the rules in force now' : 'These rules were in force before'}>{status === 'active' ? 'Active' : 'Earlier'}</span></td>
                            <td>{v.at ? <><span title={formatDateTime(v.at)}>{ago(v.at)}</span> by {v.by}</> : <span className="muted">earlier</span>}{v.note && <div className="small muted">{v.note}</div>}</td>
                            <td className="small">{rulesSummary(v.rules)}</td>
                            <td className="small">{v.by || v.proposedBy ? viaText(v) : <span className="muted">not recorded</span>}</td>
                            <td className="actions-cell">
                              <RowMenu
                                label={`version ${v.version}`}
                                items={[
                                  { id: 'view', label: open?.version === v.version && open.kind === 'view' ? 'Hide' : 'View', onSelect: () => setOpen(open?.version === v.version && open.kind === 'view' ? undefined : { version: v.version, kind: 'view' }) },
                                  ...(status !== 'active' ? [
                                    { id: 'compare', label: open?.version === v.version && open.kind === 'compare' ? 'Hide comparison' : 'Compare with active', onSelect: () => setOpen(open?.version === v.version && open.kind === 'compare' ? undefined : { version: v.version, kind: 'compare' }) },
                                    { id: 'again', label: 'Use these rules again', onSelect: () => setAgain(v.version) },
                                  ] : []),
                                ]}
                              />
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
              {target && (
                <div className="cfg-confirm" role="alertdialog" aria-label={`Use the rules of v${target.version} again?`}>
                  <span className="small">
                    Use the rules of v{target.version} again ({rulesSummary(target.rules)})?{' '}
                    {narrows(rec.active, target.rules) ? 'It only narrows what people get, so it takes effect at once.' : `It gives more people a new release, so it waits for ${people(need)} to approve it${need === 1 ? '' : ', you included'}.`}
                    {pending ? ' It replaces the change waiting for approval.' : ''}
                  </span>{' '}
                  <button type="button" disabled={!!busy} onClick={() => void run('again', () => api.useRolloutVersion(app, env, target.version), (r) => (r.activated ? `The rules of v${target.version} are in force again.` : `Proposed putting back v${target.version}. ${proposedNote(false, r.record.required)}`))}>{busy === 'again' ? 'Working…' : 'Use these rules'}</button>{' '}
                  <button type="button" className="ghost" onClick={() => setAgain(0)}>Keep the rules in force</button>
                </div>
              )}
              {shownVersion && open?.kind === 'view' && (
                <div className="history-box" role="region" aria-label={`Version ${shownVersion.version}`}>
                  <b className="small">v{shownVersion.version}: {rulesSummary(shownVersion.rules)}</b>
                  <p className="small">Everyone else gets <b>{text(shownVersion.rules.default)}</b>.</p>
                  <UsersTable rules={shownVersion.rules} label={`Named users in v${shownVersion.version}`} />
                </div>
              )}
              {shownVersion && open?.kind === 'compare' && (
                <div className="history-box" role="region" aria-label={`Compare v${shownVersion.version} with the rules in force`}>
                  <b className="small">If v{shownVersion.version} were used again instead of v{activeNo}:</b>
                  {describeChange(rec.active, shownVersion.rules).length === 0 ? (
                    <p className="small muted">Nothing would change: these are the rules in force.</p>
                  ) : (
                    <ul className="change-list" aria-label="What would change">{describeChange(rec.active, shownVersion.rules).map((l) => <li key={l} className="change change-changed">{l}</li>)}</ul>
                  )}
                </div>
              )}
            </section>
          ) : (
            <section className="panel table-card" aria-labelledby="ro-history">
              <h2 id="ro-history">Audit log</h2>
              <p className="muted small">Every proposal, approval, rejection, rollback and change of the approvals needed, newest first: who, when and what.</p>
              {hist === 'loading' ? <p className="muted">Loading…</p> : hist === 'error' ? <p className="error" role="alert">Could not load the audit log.</p> : hist.length === 0 ? <p className="muted">Nothing has been recorded yet.</p> : (
                <ul className="history-list audit-list">
                  {hist.map((h, i) => (
                    <li key={`${h.at}-${i}`}>
                      <span className="muted small" title={formatDateTime(h.at)}>{formatDateTime(h.at)}</span> · <b>{h.actor}</b> {historyText(h.action, h.detail)}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
        </>
      )}
    </div>
  );
}
