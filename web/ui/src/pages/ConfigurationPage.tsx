import { useEffect, useState } from 'react';
import { ApiError } from '../api/client';
import type { CaptureSetting, ErrorCaptureSetting, IssueSource, IssueSourceSetting } from '../api/types';
import { useAuth } from '../auth';
import { formatDateTime } from '../lib/format';
import { loadGithub, REPO_RE, saveGithub } from '../lib/githubdemo';
import { EnvironmentsConfig } from '../components/EnvironmentsConfig';
import { RecorderSection } from '../components/RecorderSection';
import { SOURCE_HINT, SOURCE_LABEL } from '../lib/issues';

/** "all" when every app has it on, "none" when none, otherwise "mixed" (apps were set one by one, for example through the API). */
function stateOf(flags: boolean[]): 'all' | 'none' | 'mixed' {
  if (flags.length === 0) return 'none';
  return flags.every(Boolean) ? 'all' : flags.some(Boolean) ? 'mixed' : 'none';
}

/**
 * The error switches of the Capture section: which kinds of error Journey captures at all, for every app. Unlike the Issues setting below, a kind
 * that is off is not collected: ingest drops those events at the edge, so they are in no session, no issue and no count. What was captured before
 * is kept. Sessions keep being captured. Admins change it, everyone signed in can see it. `sessionsOn` is false while capture as a whole is off.
 */
function ErrorCapture({ sessionsOn }: { sessionsOn: boolean }) {
  const { api } = useAuth();
  const [suites, setSuites] = useState<ErrorCaptureSetting[] | undefined>();
  const [canEdit, setCanEdit] = useState(false);
  const [busy, setBusy] = useState('');
  const [confirming, setConfirming] = useState<IssueSource | ''>('');
  const [message, setMessage] = useState<{ text: string; ok: boolean } | undefined>();

  useEffect(() => {
    const ac = new AbortController();
    api
      .getErrorCapture(ac.signal)
      .then((r) => {
        setSuites(r.suites);
        setCanEdit(r.canEdit);
      })
      .catch((e: unknown) => {
        if ((e as Error).name !== 'AbortError') setMessage({ text: e instanceof ApiError ? e.message : 'Could not load the error capture settings.', ok: false });
      });
    return () => ac.abort();
  }, [api]);

  const change = async (kind: IssueSource, on: boolean) => {
    if (!suites) return;
    setBusy(kind);
    setConfirming('');
    setMessage(undefined);
    try {
      const saved = await Promise.all(suites.filter((s) => s[kind] !== on).map((s) => api.setErrorCapture(s.suite, { [kind]: on })));
      setSuites((cur) => cur?.map((s) => saved.find((x) => x.suite === s.suite) ?? s));
      setMessage({
        text: on
          ? `${SOURCE_LABEL[kind]} errors are captured again for all apps, within about 15 seconds.`
          : `${SOURCE_LABEL[kind]} errors are no longer captured for any app. Collection stops within about 15 seconds. Errors already captured are kept.`,
        ok: true,
      });
    } catch (e) {
      setMessage({ text: e instanceof ApiError ? e.message : 'Could not save the change.', ok: false });
      api.getErrorCapture().then((r) => setSuites(r.suites)).catch(() => {}); // show what is really saved
    } finally {
      setBusy('');
    }
  };

  return (
    <>
      <h3 id="cfg-errors" className="cfg-sub">Errors</h3>
      <p className="muted small">
        Stop capturing a kind of error. A kind that is off is not collected at all: it is in no session, no issue and no count, and nothing can bring it back. Sessions and everything else keep being captured.
        {!sessionsOn && ' While session capture is off, no error is captured either.'} To keep collecting errors but hide them from the Issues page, use Issues below instead.
      </p>
      {!suites ? (
        <p className="muted pad">{message ? '' : 'Loading…'}</p>
      ) : suites.length === 0 ? (
        <p className="muted pad">No apps are set up for Journey yet.</p>
      ) : (
        <ul className="cfg-list">
          {(['javascript', 'api', 'backend'] as const).map((kind) => {
            const st = stateOf(suites.map((s) => s[kind]));
            return (
              <li key={kind} className="cfg-row">
                <div className="cfg-main">
                  <div>
                    <b>{SOURCE_LABEL[kind]} errors</b>{' '}
                    <span className={`badge ${st === 'all' ? 'tone-good' : st === 'none' ? 'tone-bad' : 'tone-warn'}`}>
                      {st === 'all' ? 'Captured' : st === 'none' ? 'Not captured' : 'Captured for some apps'}
                    </span>
                    <p className="muted small">{SOURCE_HINT[kind]}</p>
                  </div>
                  <label className="switch">
                    <input
                      type="checkbox"
                      role="switch"
                      checked={st === 'all'}
                      disabled={!canEdit || busy === kind}
                      aria-label={`Capture ${SOURCE_LABEL[kind]} errors for all apps`}
                      onChange={(e) => (e.target.checked ? void change(kind, true) : setConfirming(kind))}
                    />
                    <span className="switch-ui" aria-hidden="true" />
                    {busy === kind ? 'Saving…' : st === 'all' ? 'On' : st === 'mixed' ? 'Some' : 'Off'}
                  </label>
                </div>
                {confirming === kind && (
                  <div className="cfg-confirm" role="alertdialog" aria-label={`Stop capturing ${SOURCE_LABEL[kind]} errors for all apps?`}>
                    <p>
                      <b>Stop capturing {SOURCE_LABEL[kind]} errors for all apps?</b> New errors of this kind will not be collected, so they will not show in sessions, in issues or in any count. Errors already captured are kept.
                    </p>
                    <div className="actions">
                      <button type="button" className="danger" onClick={() => void change(kind, false)}>Stop capturing</button>
                      <button type="button" className="ghost" onClick={() => setConfirming('')}>Cancel</button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {suites && !canEdit && <p className="notice small" role="status"><span aria-hidden="true">🔒</span> Only admins can change these settings.</p>}
      {message && <p role={message.ok ? 'status' : 'alert'} className={message.ok ? 'small' : 'error small'}>{message.text}</p>}
    </>
  );
}

/**
 * Which kinds of error become issues on the Issues page, for every app on the platform. The events are always captured and still show in
 * each session; this only decides what the Issues page lists. Admins change it, everyone signed in can see it.
 */
function IssueSources() {
  const { api } = useAuth();
  const [suites, setSuites] = useState<IssueSourceSetting[] | undefined>();
  const [canEdit, setCanEdit] = useState(false);
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState<{ text: string; ok: boolean } | undefined>();

  useEffect(() => {
    const ac = new AbortController();
    api
      .getIssueSettings(ac.signal)
      .then((r) => {
        setSuites(r.suites);
        setCanEdit(r.canEdit);
      })
      .catch((e: unknown) => {
        if ((e as Error).name !== 'AbortError') setMessage({ text: e instanceof ApiError ? e.message : 'Could not load the issue settings.', ok: false });
      });
    return () => ac.abort();
  }, [api]);

  const change = async (kind: IssueSource, on: boolean) => {
    if (!suites) return;
    setBusy(kind);
    setMessage(undefined);
    try {
      const saved = await Promise.all(suites.filter((s) => s[kind] !== on).map((s) => api.setIssueSettings(s.suite, { [kind]: on })));
      setSuites((cur) => cur?.map((s) => saved.find((x) => x.suite === s.suite) ?? s));
      setMessage({ text: `${SOURCE_LABEL[kind]} errors ${on ? 'now become' : 'no longer become'} issues for all apps. Events already captured are kept.`, ok: true });
    } catch (e) {
      setMessage({ text: e instanceof ApiError ? e.message : 'Could not save the change.', ok: false });
    } finally {
      setBusy('');
    }
  };

  return (
    <section className="panel table-card" aria-labelledby="cfg-issues">
      <h2 id="cfg-issues">Issues</h2>
      <p className="muted small">Choose which errors become issues on the Issues page, for every app. Turning a kind off hides its issues; the errors are still captured and still show in each session.</p>
      {!suites ? (
        <p className="muted pad">{message ? '' : 'Loading…'}</p>
      ) : suites.length === 0 ? (
        <p className="muted pad">No apps are set up for Journey yet.</p>
      ) : (
        <ul className="cfg-list">
          {(['javascript', 'api', 'backend'] as const).map((kind) => {
            const st = stateOf(suites.map((s) => s[kind]));
            return (
              <li key={kind} className="cfg-row">
                <div className="cfg-main">
                  <div>
                    <b>{SOURCE_LABEL[kind]} errors</b>
                    {st === 'mixed' && <> <span className="badge tone-warn">Mixed: on for some apps</span></>}
                    <p className="muted small">{SOURCE_HINT[kind]}</p>
                  </div>
                  <label className="switch">
                    <input type="checkbox" role="switch" checked={st === 'all'} disabled={!canEdit || busy === kind} aria-label={`${SOURCE_LABEL[kind]} errors become issues for all apps`} onChange={(e) => void change(kind, e.target.checked)} />
                    <span className="switch-ui" aria-hidden="true" />
                    {busy === kind ? 'Saving…' : st === 'all' ? 'On' : st === 'mixed' ? 'Some' : 'Off'}
                  </label>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {suites && !canEdit && <p className="notice small" role="status"><span aria-hidden="true">🔒</span> Only admins can change these settings.</p>}
      {message && <p role={message.ok ? 'status' : 'alert'} className={message.ok ? 'small' : 'error small'}>{message.text}</p>}
    </section>
  );
}

/**
 * The GitHub repository the release notes would be pulled from. A PREVIEW: nothing is connected, the settings stay in this browser, and the
 * Pull from GitHub button on a release page shows sample data. The real integration would keep a connection per platform here.
 */
function GithubPreview({ canEdit }: { canEdit: boolean }) {
  const saved = loadGithub();
  const [repo, setRepo] = useState(saved?.repo ?? '');
  const [message, setMessage] = useState('');
  const repoOk = REPO_RE.test(repo.trim());
  return (
    <section className="panel table-card" aria-labelledby="cfg-github">
      <h2 id="cfg-github">GitHub <span className="badge tone-muted">Preview</span></h2>
      <p className="muted small">The repository that release notes are pulled from. On a release page, admins get a Pull from GitHub button that lists the pull requests merged for that release and offers them as the release notes.</p>
      <p className="notice small" role="note"><span aria-hidden="true">ℹ️</span> A preview of a planned integration: nothing is connected, this setting is only kept in this browser, and the button shows sample data.</p>
      {!canEdit && <p className="notice small" role="status"><span aria-hidden="true">🔒</span> Only admins can change these settings.</p>}
      <form className="form-grid" onSubmit={(e) => { e.preventDefault(); if (repoOk) { saveGithub({ repo: repo.trim() }); setMessage('Saved in this browser.'); } }}>
        <label>Repository
          <input className="mono" value={repo} onChange={(e) => { setRepo(e.target.value); setMessage(''); }} placeholder="owner/repo" disabled={!canEdit} aria-label="GitHub repository" aria-invalid={repo !== '' && !repoOk} />
        </label>
        <div className="actions">
          <button type="submit" className="primary" disabled={!canEdit || !repoOk}>Save</button>
          <button type="button" className="ghost" disabled={!canEdit || !saved} onClick={() => { saveGithub(undefined); setRepo(''); setMessage('Repository removed.'); }}>Remove</button>
        </div>
      </form>
      {repo !== '' && !repoOk && <p className="error small" role="alert">The repository is written owner/repo, such as maple-market/storefront.</p>}
      {message && <p role="status" className="small">{message}</p>}
    </section>
  );
}

/**
 * Journey configuration: the settings an admin controls for the whole platform, that is for every app running on Journey. For now two:
 * whether Journey captures **sessions** (with their replays, events and backend traces), which kinds of error it captures at all, and which
 * kinds become issues.
 * Turning capture off stops collection at the edge within about 15 seconds; what was already captured is kept. Anyone signed in
 * can see the state, only admins can change it.
 */
export function ConfigurationPage() {
  const { api } = useAuth();
  const [list, setList] = useState<CaptureSetting[]>([]);
  const [canEdit, setCanEdit] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [saved, setSaved] = useState<{ message: string; tone: 'ok' | 'warn' } | undefined>();

  const load = (signal?: AbortSignal) =>
    api
      .getCaptureSettings(signal)
      .then((r) => {
        setList(r.suites);
        setCanEdit(r.canEdit);
        setError('');
      })
      .catch((e: unknown) => {
        if ((e as Error).name !== 'AbortError') setError(e instanceof ApiError ? e.message : 'Could not load the settings.');
      })
      .finally(() => setLoading(false));

  useEffect(() => {
    const ac = new AbortController();
    void load(ac.signal);
    return () => ac.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);

  const st = stateOf(list.map((s) => s.enabled));
  const on = list.filter((s) => s.enabled).length;
  const changed = list.reduce((m, s) => (s.updatedAt && s.updatedAt > (m?.updatedAt ?? 0) ? s : m), undefined as CaptureSetting | undefined);

  const change = async (enabled: boolean) => {
    setBusy(true);
    setConfirming(false);
    setSaved(undefined);
    try {
      const done = await Promise.all(list.filter((s) => s.enabled !== enabled).map((s) => api.setCapture(s.suite, enabled)));
      setList((cur) => cur.map((x) => done.find((d) => d.suite === x.suite) ?? x));
      setSaved({
        tone: 'ok',
        message: enabled
          ? 'Session capture is on for all apps. New sessions are recorded again within about 15 seconds.'
          : 'Session capture is off for all apps. Collection stops within about 15 seconds (browsers within a minute). Sessions already captured are kept.',
      });
    } catch (e) {
      setSaved({ tone: 'warn', message: e instanceof ApiError ? e.message : 'Could not save the change.' });
      void load(); // show what is really saved
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <div className="catalog-head">
        <div>
          <h1>Journey Configuration</h1>
          <p className="muted small">
            What Journey does for <b>every app on the platform</b>. Changes apply to new activity: nothing already captured is deleted.
          </p>
        </div>
      </div>
      <div aria-live="polite">{error && <p role="alert" className="error">{error}</p>}</div>
      {loading && <p className="muted">Loading…</p>}

      <section className="panel table-card" aria-labelledby="cfg-capture">
        <h2 id="cfg-capture">Capture</h2>
        <p className="muted small">
          Choose what Journey collects, for all apps. Turn something off to stop collecting it; what was already captured is kept. Turn session capture off to pause Journey, for example while a privacy question is looked into.
        </p>
        {!canEdit && !loading && <p className="notice small" role="status"><span aria-hidden="true">🔒</span> Only admins can change these settings.</p>}
        {list.length === 0 ? (
          !loading && <p className="muted pad">No apps are set up for Journey yet.</p>
        ) : (
          <ul className="cfg-list">
            <li className="cfg-row">
              <div className="cfg-main">
                <div>
                  <b>Session</b>{' '}
                  <span className={`badge ${st === 'all' ? 'tone-good' : st === 'none' ? 'tone-bad' : 'tone-warn'}`}>
                    {st === 'all' ? 'Capturing' : st === 'none' ? 'Capture off' : `Capturing for ${on} of ${list.length} apps`}
                  </span>
                  <p className="muted small">Sessions, replays, events and backend traces, for all apps.</p>
                  {changed ? <p className="muted small">Last changed by {changed.updatedBy ?? 'someone'} on {formatDateTime(changed.updatedAt!)}.</p> : <p className="muted small">Never changed: capturing by default.</p>}
                </div>
                <label className="switch">
                  <input
                    type="checkbox"
                    role="switch"
                    checked={st === 'all'}
                    disabled={!canEdit || busy}
                    aria-label="Session capture for all apps"
                    onChange={(e) => (e.target.checked ? void change(true) : setConfirming(true))}
                  />
                  <span className="switch-ui" aria-hidden="true" />
                  {busy ? 'Saving…' : st === 'all' ? 'On' : st === 'mixed' ? 'Some' : 'Off'}
                </label>
              </div>
              {confirming && (
                <div className="cfg-confirm" role="alertdialog" aria-label="Turn off session capture for all apps?">
                  <p>
                    <b>Stop capturing sessions for all apps?</b> New sessions, replays and traces will no longer be collected, and people using any app will not be recorded. What was already captured stays. You can turn it back on at any time.
                  </p>
                  <div className="actions">
                    <button type="button" className="danger" onClick={() => void change(false)}>Stop capturing</button>
                    <button type="button" className="ghost" onClick={() => setConfirming(false)}>Cancel</button>
                  </div>
                </div>
              )}
              {saved && (
                <p role={saved.tone === 'ok' ? 'status' : 'alert'} className={saved.tone === 'ok' ? 'small' : 'error small'}>
                  {saved.message}
                </p>
              )}
            </li>
          </ul>
        )}
        {list.length > 0 && <ErrorCapture sessionsOn={st !== 'none'} />}
      </section>
      {list.length > 0 && <IssueSources />}
      <RecorderSection />
      <EnvironmentsConfig />
      <GithubPreview canEdit={canEdit} />
    </div>
  );
}
