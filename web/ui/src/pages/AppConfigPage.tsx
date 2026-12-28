import { useMicroApp } from '../lib/microapp';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ApiError } from '../api/client';
import type { ConfigTarget, ConfigChange, ConfigResponse, ConfigVersion, ConfigVersionDetail, HistoryEntry } from '../api/types';
import { ConfigGrid } from '../components/ConfigGrid';
import { JsonTreeEditor } from '../components/JsonTree';
import { ChannelBar, channelParam, withChannel } from '../components/ChannelBar';
import { CopyDialog } from '../components/CopyDialog';
import { EnvPicker } from '../components/EnvPicker';
import { useAppEnvironment } from '../lib/environments';
import { RowMenu } from '../components/RowMenu';
import { useAuth } from '../auth';
import { configNameProblem, countOf, diffDocs, MAX_NOTE, nameParam, parseDoc, same, stringify, type Json } from '../lib/appconfig';
import { formatDateTime } from '../lib/format';
import { ago } from '../lib/issues';
import { CREATE_PATH, navigate } from '../lib/route';

const STATUS_TEXT = { active: 'Active', draft: 'Draft', inactive: 'Inactive' } as const;
const STATUS_TONE = { active: 'tone-good', draft: 'tone-warn', inactive: 'tone-muted' } as const;
const STATUS_HINT = {
  active: 'The version browsers get now.',
  draft: 'Saved but never made active: ready for a deployment.',
  inactive: 'Was active before and has been replaced.',
} as const;
const show = (v: unknown): string => (v === undefined ? '' : JSON.stringify(v));

/** What changed, element by element: added with its value, changed from one value to another, removed with the value it had. */
function ChangeList({ changes, label }: { changes: ConfigChange[]; label: string }) {
  if (changes.length === 0) return <p className="muted small">No changes.</p>;
  return (
    <ul className="change-list" aria-label={label}>
      {changes.map((c) => (
        <li key={`${c.op}-${c.path}`} className={`change change-${c.op}`}>
          <span className="change-op" aria-hidden="true">{c.op === 'added' ? '+' : c.op === 'removed' ? '−' : '~'}</span>{' '}
          <span className="mono">{c.path}</span>{' '}
          <span className="muted small">{c.op === 'added' ? `added${c.after !== undefined ? ` as ${show(c.after)}` : ` (${c.kind === 'array' ? 'a list' : 'a group'})`}` : c.op === 'removed' ? `removed${c.before !== undefined ? ` (was ${show(c.before)})` : ''}` : `changed from ${show(c.before)} to ${show(c.after)}`}</span>
        </li>
      ))}
    </ul>
  );
}

const countsText = (c: { added: number; changed: number; removed: number }) => `${c.added} added · ${c.changed} changed · ${c.removed} removed`;

/** The page that makes a new version from version `base` (none: the first version). */
const newVersionHref = (app: string, base: number, service = '', channel = 'stable', env = '', name = '') => `#${CREATE_PATH.appconfig}?${withChannel(`app=${encodeURIComponent(app)}${env ? `&env=${encodeURIComponent(env)}` : ''}${service ? `&service=${encodeURIComponent(service)}` : ''}${name ? `&name=${encodeURIComponent(name)}` : ''}${base ? `&base=${base}` : ''}`, channel)}`;

/** The page that adds a new named configuration to an app (in an environment and channel). */
const newConfigHref = (app: string, channel = 'stable', env = '') => `#${CREATE_PATH.configuration}?${withChannel(`app=${encodeURIComponent(app)}${env ? `&env=${encodeURIComponent(env)}` : ''}`, channel)}`;

/** Who reads a configuration: the browsers of a micro app, or one of its backend services. `gets` is the verb that goes with it. */
const readerOf = (service: string) => (service ? { who: service, gets: 'gets' } : { who: 'Browsers', gets: 'get' });

/** The warning above a configuration: where it goes, and that it is never a place for a secret. */
export function ConfigNotice({ service }: { service: string }) {
  return (
    <p className="notice small" role="note">
      <span aria-hidden="true">⚠️</span>{' '}
      {service
        ? `This is the configuration of the backend ${service}: it is never sent to a browser, and only admins can read it here, but it is stored as plain text. Never store passwords, tokens, keys or anything private in it.`
        : 'The active version is sent to every browser that opens the app, so the configuration is never a secret: do not store passwords, tokens or keys here.'}
    </p>
  );
}

/** The state of a document being edited, as the pretty tree or as JSON text: what a new version and a new configuration both edit. */
function useDocEditor(baseDoc: Record<string, unknown>) {
  const [mode, setMode] = useState<'pretty' | 'json'>('pretty');
  const [doc, setDoc] = useState<Record<string, Json>>(JSON.parse(JSON.stringify(baseDoc)) as Record<string, Json>);
  const [text, setText] = useState(stringify(baseDoc));
  const [error, setError] = useState('');
  const parsed = mode === 'json' ? parseDoc(text) : ({ ok: true, doc } as const);
  const current = parsed.ok ? (parsed.doc as Record<string, Json>) : undefined;
  const switchTo = (m: 'pretty' | 'json') => {
    if (m === mode) return;
    if (m === 'json') setText(stringify(doc));
    else {
      const p = parseDoc(text);
      if (!p.ok) {
        setError(`Fix the JSON before switching to the pretty editor. ${p.error}`);
        return;
      }
      setDoc(p.doc as Record<string, Json>);
    }
    setError('');
    setMode(m);
  };
  return { mode, doc, setDoc, text, setText, parsed, current, error, setError, switchTo };
}

/** The switch between the pretty editor and the JSON text, the editor itself, and what is wrong with the document. */
function DocEditor({ ed }: { ed: ReturnType<typeof useDocEditor> }) {
  return (
    <>
      <div className="seg" role="group" aria-label="Editor">
        <button type="button" className={ed.mode === 'pretty' ? 'on' : ''} aria-pressed={ed.mode === 'pretty'} onClick={() => ed.switchTo('pretty')}>Pretty editor</button>
        <button type="button" className={ed.mode === 'json' ? 'on' : ''} aria-pressed={ed.mode === 'json'} onClick={() => ed.switchTo('json')}>JSON editor</button>
      </div>
      {ed.mode === 'pretty' ? (
        <JsonTreeEditor doc={ed.doc} onChange={ed.setDoc} />
      ) : (
        <label className="notes-edit">
          <span className="small">The configuration as JSON</span>
          <textarea className="mono json-text" value={ed.text} onChange={(e) => ed.setText(e.target.value)} rows={18} spellCheck={false} aria-label="Configuration JSON" aria-invalid={!ed.parsed.ok} />
        </label>
      )}
      {!ed.parsed.ok && <p className="error small" role="alert">{ed.parsed.error}</p>}
    </>
  );
}

const JOURNEY_SECTION_HELP = (
  <p className="muted small">One section is read by Journey itself: <code>journey</code>, with <code>requestHeaders</code> (up to 5 headers such as <code>X-Release</code>, added to the app&apos;s backend calls so a gateway can route them to another environment, such as a preview one) and <code>apiBaseUrl</code> (an https address for the app to read). Anything else under <code>journey</code> is refused.</p>
);

/** The editor for a new version: the pretty tree, or the JSON as text, with a note and a summary of what it would change. */
export function VersionEditor({ app, service = '', channel = 'stable', env = '', name = '', base, baseDoc, onSaved, onCancel }: { app: string; service?: string; channel?: string; env?: string; name?: string; base: number; baseDoc: Record<string, unknown>; onSaved: (v: ConfigVersion, activated: boolean) => void; onCancel: () => void }) {
  const { api } = useAuth();
  const ed = useDocEditor(baseDoc);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState('');
  const { parsed, current, error, setError } = ed;
  const changes = useMemo(() => (current ? diffDocs(baseDoc, current) : []), [current, baseDoc]);
  const unchanged = !!current && same(baseDoc, current);

  const save = async (activate: boolean) => {
    if (!current) return;
    setBusy(activate ? 'activate' : 'save');
    setError('');
    try {
      onSaved(await api.saveAppConfigVersion(app, service, { doc: current, note: note.trim() || undefined, base, activate }, undefined, channel, env, name), activate);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not save the version.');
    } finally {
      setBusy('');
    }
  };

  return (
    <section className="panel flag-form" aria-label="New version">
      <h2>New version{service ? ` of ${service}` : name ? ` of ${name}` : ''}{channel !== 'stable' ? ` in the ${channel} channel` : ''}, from version {base || 'nothing'}</h2>
      <ConfigNotice service={service} />
      {!service && JOURNEY_SECTION_HELP}
      <DocEditor ed={ed} />
      <label className="notes-edit">
        <span className="small">What changed? (optional)</span>
        <input value={note} maxLength={MAX_NOTE} onChange={(e) => setNote(e.target.value)} placeholder="Raise the cart limit for the spring sale" aria-label="Version note" />
      </label>
      <div className="change-summary" role="status">
        {parsed.ok ? (unchanged ? <span className="muted small">No changes from version {base}.</span> : <><b className="small">Compared with version {base || 'nothing'}: {countsText(countOf(changes))}</b><ChangeList changes={changes} label="Changes in this version" /></>) : null}
      </div>
      {error && <p className="error small" role="alert">{error}</p>}
      <div className="actions">
        <button type="button" className="primary" disabled={!!busy || !parsed.ok || unchanged} onClick={() => void save(false)} title={`Saved as a draft: ${readerOf(service).who} ${readerOf(service).gets === 'get' ? 'do not get' : 'does not get'} it until it is made active`}>{busy === 'save' ? 'Saving…' : 'Save as new version'}</button>
        <button type="button" disabled={!!busy || !parsed.ok || unchanged} onClick={() => void save(true)} title={`Saved and made active at once: ${readerOf(service).who} ${readerOf(service).gets} it within about a minute`}>{busy === 'activate' ? 'Saving…' : 'Save and make active'}</button>
        <button type="button" className="ghost" onClick={onCancel}>Cancel</button>
      </div>
    </section>
  );
}

/**
 * The form of a new named configuration (`#/app-config/new-config`): a name, and the starter document in the same editor a new version uses. It saves version 1
 * and makes it active (like the first version of any configuration), then the configuration's own page opens. The default configuration is the one every app has.
 */
export function NewConfigurationForm({ app, channel = 'stable', env = '' }: { app: string; channel?: string; env?: string }) {
  const { api } = useAuth();
  const ed = useDocEditor({});
  const [name, setName] = useState('');
  const [note, setNote] = useState('');
  const [names, setNames] = useState<string[] | undefined>();
  const [busy, setBusy] = useState(false);
  const { parsed, current, error, setError } = ed;
  useEffect(() => {
    const ac = new AbortController();
    api.getAppConfigNames(app, ac.signal, channel, env).then(setNames).catch(() => setNames(['default']));
    return () => ac.abort();
  }, [api, app, channel, env]);
  const trimmed = name.trim();
  const problem = configNameProblem(trimmed, names ?? ['default']);
  const missing = !trimmed ? 'Give the configuration a name.' : problem ? '' : !parsed.ok ? 'Fix the document first.' : '';
  const create = async () => {
    if (!current || !trimmed || problem) return;
    setBusy(true);
    setError('');
    try {
      await api.saveAppConfigVersion(app, '', { doc: current, note: note.trim() || 'Created', base: 0, activate: true }, undefined, channel, env, trimmed);
      navigate(`/app-config/view?${withChannel(`app=${encodeURIComponent(app)}${env ? `&env=${encodeURIComponent(env)}` : ''}&name=${encodeURIComponent(trimmed)}&made=${encodeURIComponent(trimmed)}`, channel)}`);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not create the configuration.');
      setBusy(false);
    }
  };
  return (
    <form className="panel flag-form" aria-label="New configuration" onSubmit={(e) => { e.preventDefault(); if (!busy && !problem && !missing) void create(); }}>
      <h2>New configuration for {app}</h2>
      <p className="muted small">A configuration is a JSON document with versions of its own, read by the app&apos;s browsers. The app has one already, <code>default</code>; this adds another, which the app reads by name: <code>journey.config(&apos;cart.maxItems&apos;, 10, &apos;checkout-limits&apos;)</code>.</p>
      <ConfigNotice service="" />
      {JOURNEY_SECTION_HELP}
      <label>Name
        <input className="mono" value={name} maxLength={40} onChange={(e) => setName(e.target.value.toLowerCase())} placeholder="checkout-limits" aria-label="Configuration name" aria-invalid={!!problem} autoComplete="off" />
      </label>
      {problem && <p className="error small" role="alert">{problem}</p>}
      <DocEditor ed={ed} />
      <label className="notes-edit">
        <span className="small">A note about it (optional)</span>
        <input value={note} maxLength={MAX_NOTE} onChange={(e) => setNote(e.target.value)} placeholder="Limits for the checkout page" aria-label="Version note" />
      </label>
      {error && <p className="error small" role="alert">{error}</p>}
      <div className="actions">
        <button type="submit" className="primary" disabled={busy || !!problem || !!missing || !names}>{busy ? 'Creating…' : 'Create configuration'}</button>
        <button type="button" className="ghost" onClick={() => navigate(`/app-config?${withChannel(`app=${encodeURIComponent(app)}${env ? `&env=${encodeURIComponent(env)}` : ''}`, channel)}`)}>Cancel</button>
        {missing && <span className="muted small">{missing}</span>}
        <span className="muted small">Saved as version 1 and made active: browsers get it within about a minute.</span>
      </div>
    </form>
  );
}

/**
 * One configuration of a micro app (its browser document, or one of its backend services): the document as a grid, its versions and its audit log.
 * Every edit is a new version, kept for ever; one version is active, and that is what browsers (or the backend) get. A version can be saved ahead of a
 * deployment and made active during it, and an earlier one made active again to roll back. For every element the page says in which version it was
 * introduced and when it was last changed, and by whom; the JSON can be read as it is, or as a grid with all of that.
 * `basePath` is where the page lives (its own address is kept in the links it makes); `back` shows the way back to the list of the app's configurations.
 */
function ConfigDetail({ params, app, service, name = '', channel, basePath, back }: { params: URLSearchParams; app: string; service: string; name?: string; channel: string; basePath: string; back: boolean }) {
  const { api } = useAuth();
  const { env, others, ready } = useAppEnvironment(app, params, basePath);
  const { who, gets } = readerOf(service);
  const madeNote = params.get('made') ?? '';
  const tab = (['versions', 'audit'] as const).find((t) => t === params.get('tab')) ?? 'config';
  const view = params.get('view') === 'json' ? 'json' : 'pretty';
  const wanted = Number(params.get('v')) || 0;
  const [data, setData] = useState<ConfigResponse | undefined>();
  const [detail, setDetail] = useState<ConfigVersionDetail | undefined>();
  const [audit, setAudit] = useState<HistoryEntry[] | 'loading' | 'error'>('loading');
  const [error, setError] = useState('');
  const savedNo = Number(params.get('saved')) || 0;
  const [note, setNote] = useState(savedNo ? (params.get('active') === '1' ? `Saved as version ${savedNo} and made active. ${who} ${gets} it within about a minute.` : `Saved as version ${savedNo}. It is a draft: ${who} ${gets === 'get' ? 'do not get' : 'does not get'} it until it is made active.`) : '');
  const [tick, setTick] = useState(0);
  const [confirming, setConfirming] = useState(0);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<{ version: number; against?: number; changes: ConfigChange[]; label: string } | undefined>();
  const shownFor = useRef('');
  const [copying, setCopying] = useState(0); // the version being copied to another environment
  const [copied, setCopied] = useState<{ version: number; env: string; saved: number } | undefined>();

  const setParam = (patch: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) (v ? next.set(k, v) : next.delete(k));
    navigate(`${basePath}?${next}`);
  };
  const admin = data?.canEdit ?? false;
  const activeNo = data?.active?.version ?? 0;
  const shownNo = wanted && data?.versions?.some((v) => v.version === wanted) ? wanted : activeNo || data?.latest || 0;

  useEffect(() => {
    if (!ready) return;
    const ac = new AbortController();
    setError('');
    if (shownFor.current !== `${app}/${service}/${name}/${channel}/${env}`) {
      shownFor.current = `${app}/${service}/${name}/${channel}/${env}`; // another app, environment or channel: do not show the old one while the new one loads
      setData(undefined);
      setDetail(undefined);
    }
    api
      .getAppConfig(app, service, ac.signal, channel, env, name)
      .then(setData)
      .catch((e: unknown) => {
        if ((e as Error).name !== 'AbortError') setError(e instanceof ApiError ? e.message : 'Could not load the configuration.');
      });
    return () => ac.abort();
  }, [api, app, service, name, channel, env, ready, tick]);

  // the version being looked at, with where every element came from (admins)
  useEffect(() => {
    if (!data?.canEdit || !shownNo) {
      setDetail(undefined);
      return;
    }
    const ac = new AbortController();
    api.getAppConfigVersion(app, service, shownNo, undefined, ac.signal, channel, env, name).then(setDetail).catch(() => {});
    return () => ac.abort();
  }, [api, app, service, name, channel, env, shownNo, data?.canEdit, tick]);

  useEffect(() => {
    if (tab !== 'audit' || !admin) return;
    setAudit('loading');
    api.getAppConfigAudit(app, service, undefined, channel, env, name).then(setAudit).catch(() => setAudit('error'));
  }, [api, app, service, name, channel, env, tab, admin, tick]);

  const doc = (detail && detail.version.version === shownNo ? detail.doc : undefined) ?? (shownNo === activeNo ? data?.active?.config : undefined);
  const selected = data?.versions?.find((v) => v.version === shownNo);

  const activate = async (n: number) => {
    setBusy(true);
    setError('');
    setNote('');
    try {
      const r = await api.activateAppConfigVersion(app, service, n, undefined, channel, env, name);
      setNote(`Version ${n} is now the active version. ${who} ${gets} it within about a minute, with no deployment.${r.previous ? ` The previous active version was ${r.previous}: make it active again to roll back.` : ''}`);
      setConfirming(0);
      setTick((t) => t + 1);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not make the version active.');
    } finally {
      setBusy(false);
    }
  };
  const showChanges = async (v: ConfigVersion, against?: number) => {
    if (open && open.version === v.version && open.against === against) {
      setOpen(undefined);
      return;
    }
    try {
      const d = await api.getAppConfigVersion(app, service, v.version, against, undefined, channel, env, name);
      setOpen({ version: v.version, against, changes: against ? d.compare?.changes ?? [] : d.changes, label: against ? `Version ${v.version} compared with version ${against}` : `What version ${v.version} changed` });
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not load the changes.');
    }
  };
  return (
    <div>
      {back && <p className="small"><a href={`#/app-config?${withChannel(`app=${encodeURIComponent(app)}&env=${encodeURIComponent(env)}`, channel)}`}>← Application Configuration Management</a></p>}
      <div className="catalog-head">
        <div>
          {/* On the page of one configuration the title says which one it is, and the way back carries the name of the section. */}
          <h1>{!back ? 'Application Configuration Management' : service ? <>Backend <span className="mono">{service}</span> of {app}</> : name ? <span className="mono">{name}</span> : `Browser configuration of ${app}`}{channel !== 'stable' ? <> <span className="badge tone-warn" title="A channel has a configuration of its own">{channel} channel</span></> : null}</h1>
          <p className="muted small env-line">{name && <>A configuration of {app}, read by browsers. </>}In the <b>{env}</b> environment. Store and manage the configuration of an app outside its code, as one JSON document. Every edit is a new version; one version is active, and that is what the app gets. Save a version ahead, then make it active during a deployment, with no rebuild or redeploy.</p>
        </div>
        <div className="hm-controls">
          <EnvPicker />
          {admin && data && !service && <a className="btn" href={newConfigHref(app, channel, env)}>New configuration</a>}
          {admin && data && <a className="btn primary" href={newVersionHref(app, shownNo, service, channel, env, name)}>{shownNo ? 'New version' : 'Create the first version'}</a>}
        </div>
      </div>
      <ChannelBar app={app} channel={channel} env={env} basePath={basePath} params={params} name={name} />
      <div aria-live="polite">{error && <p role="alert" className="error">{error}</p>}{note && <p role="status" className="small">{note}</p>}{params.get('created') && <p role="status" className="small">The {params.get('created')} channel starts as a copy of the stable configuration, saved as a draft. Make it active to give people in the channel their own configuration.</p>}</div>
      {madeNote && <p role="status" className="small">Created {madeNote}.</p>}
      {copied && <p role="status" className="small">Copied version {copied.version} to {copied.env} as version {copied.saved}. <a href={viewHref(app, service, channel, copied.env, name)}>Open the configuration in {copied.env}</a></p>}
      {copying > 0 && (
        <CopyDialog
          name={`version ${copying}${service ? ` of ${service}` : name ? ` of ${name}` : ''}`}
          from={env}
          environments={others}
          exists={async (to) => {
            const r = await api.getAppConfig(app, service, undefined, channel, to, name);
            return (r.latest ?? 0) > 0 || !!r.active;
          }}
          replaceText="{env} already has a configuration: this document is saved there as a new version after its latest. Nothing is replaced, and the active version there stays as it is unless you choose to make this one active."
          newText="{env} has no configuration yet: this document becomes its first version."
          activateLabel="Make it the active version there"
          onCancel={() => setCopying(0)}
          onCopy={async (to, activate) => {
            const d = await api.getAppConfigVersion(app, service, copying, undefined, undefined, channel, env, name);
            const v = await api.saveAppConfigVersion(app, service, { doc: d.doc, note: `Copied from ${env}, version ${copying}`, activate }, undefined, channel, to, name);
            setCopied({ version: copying, env: to, saved: v.version });
            setCopying(0);
          }}
        />
      )}
      <ConfigNotice service={service} />
      {data && !admin && <p className="notice small" role="status"><span aria-hidden="true">🔒</span> Only admins can change the configuration or see its versions and who changed what.</p>}

      {admin && (
        <div className="tabs" role="tablist" aria-label="Configuration views">
          {([['config', 'Configuration'], ['versions', `Versions${data?.versions ? ` (${data.versions.length})` : ''}`], ['audit', 'Audit log']] as const).map(([id, label]) => (
            <button key={id} type="button" role="tab" aria-selected={tab === id} className={tab === id ? 'on' : ''} onClick={() => setParam({ tab: id === 'config' ? '' : id })}>{label}</button>
          ))}
        </div>
      )}

      {!data ? (
        <p className="muted">Loading…</p>
      ) : tab === 'config' ? (
        <section className="panel" aria-label="Configuration">
          {!shownNo ? (
            <p className="muted">{service || name || app} has no configuration{channel !== 'stable' ? ` in the ${channel} channel` : ''} yet.{channel !== 'stable' ? ` People in the channel get the stable configuration until it has an active version.` : ''}{admin ? ' Create the first version.' : ''}</p>
          ) : (
            <>
              <div className="cfg-bar">
                <div>
                  {admin && data.versions ? (
                    <label>Version{' '}
                      <select value={shownNo} onChange={(e) => setParam({ v: e.target.value === String(activeNo) ? '' : e.target.value })} aria-label="Version">
                        {data.versions.map((v) => <option key={v.version} value={v.version}>v{v.version} · {STATUS_TEXT[v.status]}</option>)}
                      </select>
                    </label>
                  ) : (
                    <b>Active version {activeNo}</b>
                  )}
                  {selected && <> <span className={`badge ${STATUS_TONE[selected.status]}`} title={STATUS_HINT[selected.status]}>{STATUS_TEXT[selected.status]}</span></>}
                </div>
                {admin && selected && others.length > 0 && (
                  <RowMenu label="this configuration" items={[{ id: 'copy', label: 'Copy to another environment…', onSelect: () => { setCopied(undefined); setNote(''); setCopying(selected.version); } }]} />
                )}
                <div className="seg" role="group" aria-label="View">
                  <button type="button" className={view === 'json' ? 'on' : ''} aria-pressed={view === 'json'} onClick={() => setParam({ view: 'json' })}>JSON</button>
                  <button type="button" className={view === 'pretty' ? 'on' : ''} aria-pressed={view === 'pretty'} onClick={() => setParam({ view: '' })}>{admin ? 'Grid with audit information' : 'Grid'}</button>
                </div>
              </div>
              {selected && (
                <p className="muted small">
                  Saved by {selected.createdBy} <span title={formatDateTime(selected.createdAt)}>{ago(selected.createdAt)}</span>
                  {selected.base ? ` from version ${selected.base}` : ''} · {countsText(selected.counts)}
                  {selected.activations.length ? ` · made active ${selected.activations.length === 1 ? 'once' : `${selected.activations.length} times`}, last by ${selected.activations.at(-1)!.by} ${ago(selected.activations.at(-1)!.at)}` : ''}
                  {selected.note ? <> · <i>{selected.note}</i></> : ''}
                </p>
              )}
              {!doc ? (
                <p className="muted">Loading…</p>
              ) : view === 'json' ? (
                <pre className="json-code mono" aria-label="Configuration JSON">{stringify(doc)}</pre>
              ) : (
                <ConfigGrid key={`${app}-${shownNo}`} doc={doc} prov={detail?.provenance} audit={admin && !!detail} />
              )}
              {admin && selected && (
                <div className="actions">
                  <a className="btn" href={newVersionHref(app, selected.version, service, channel, env, name)}>Edit as a new version</a>
                  {selected.status !== 'active' && (confirming === selected.version ? (
                    <span role="alertdialog" aria-label={`Make version ${selected.version} active?`}>
                      <span className="small">{who} {gets} version {selected.version} within about a minute. </span>
                      <button type="button" className="danger" disabled={busy} onClick={() => void activate(selected.version)}>Make active</button>{' '}
                      <button type="button" className="ghost" onClick={() => setConfirming(0)}>Cancel</button>
                    </span>
                  ) : (
                    <button type="button" className="primary" onClick={() => setConfirming(selected.version)}>Make this version active</button>
                  ))}
                </div>
              )}
            </>
          )}
        </section>
      ) : tab === 'versions' ? (
        <section className="panel table-card" aria-label="Versions">
          <p className="muted small">Every edit is a version and none is ever changed or deleted. The active version is what browsers get; a draft was saved but never made active, so it is ready for a deployment; to roll back, make an earlier version active.</p>
          <div className="table-wrap">
            <table className="results">
              <thead><tr><th scope="col">Version</th><th scope="col">Status</th><th scope="col">Saved</th><th scope="col">What changed</th><th scope="col">Made active</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
              <tbody>
                {(data.versions ?? []).map((v) => (
                  <tr key={v.version} className={v.status === 'active' ? 'is-active' : undefined}>
                    <th scope="row">v{v.version}</th>
                    <td><span className={`badge ${STATUS_TONE[v.status]}`} title={STATUS_HINT[v.status]}>{STATUS_TEXT[v.status]}</span></td>
                    <td><span title={formatDateTime(v.createdAt)}>{ago(v.createdAt)}</span> by {v.createdBy}{v.note && <div className="small muted">{v.note}</div>}</td>
                    <td className="small">{countsText(v.counts)}</td>
                    <td className="small">{v.activations.length === 0 ? <span className="muted">never</span> : v.activations.map((a) => <div key={a.at} title={formatDateTime(a.at)}>{ago(a.at)} by {a.by}</div>)}</td>
                    <td className="actions-cell">
                      {confirming === v.version ? (
                        <span role="alertdialog" aria-label={`Make version ${v.version} active?`}>
                          <button type="button" className="danger" disabled={busy} onClick={() => void activate(v.version)}>Make active</button>{' '}
                          <button type="button" className="ghost" onClick={() => setConfirming(0)}>Cancel</button>
                        </span>
                      ) : (
                        <RowMenu
                          label={`version ${v.version}`}
                          items={[
                            { id: 'view', label: 'View', onSelect: () => setParam({ tab: '', v: String(v.version) }) },
                            { id: 'changes', label: open?.version === v.version && !open.against ? 'Hide changes' : 'Changes', onSelect: () => void showChanges(v) },
                            ...(v.status !== 'active' && activeNo > 0 ? [{ id: 'compare', label: open?.version === v.version && open.against === activeNo ? 'Hide comparison' : 'Compare with active', onSelect: () => void showChanges(v, activeNo) }] : []),
                            { id: 'edit', label: 'Edit from this', onSelect: () => { window.location.hash = newVersionHref(app, v.version, service, channel, env, name); } },
                            ...(others.length > 0 ? [{ id: 'copy', label: 'Copy to…', onSelect: () => { setCopied(undefined); setNote(''); setCopying(v.version); } }] : []),
                            ...(v.status !== 'active' ? [{ id: 'activate', label: 'Activate', onSelect: () => setConfirming(v.version) }] : []),
                          ]}
                        />
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {open && (
            <div className="history-box" role="region" aria-label={open.label}>
              <b className="small">{open.label}</b>
              <ChangeList changes={open.changes} label={open.label} />
            </div>
          )}
        </section>
      ) : (
        <section className="panel table-card" aria-label="Audit log">
          <p className="muted small">Every version saved and every activation, newest first, from the audit trail: who, when and what.</p>
          {audit === 'loading' ? <p className="muted">Loading…</p> : audit === 'error' ? <p className="error" role="alert">Could not load the audit log.</p> : audit.length === 0 ? <p className="muted">Nothing has been recorded yet.</p> : (
            <ul className="history-list audit-list">
              {audit.map((h, i) => {
                const kv = Object.fromEntries(h.detail.split(' ').map((p) => p.split('=') as [string, string]));
                return (
                  <li key={`${h.at}-${i}`}>
                    <span className="muted small" title={formatDateTime(h.at)}>{formatDateTime(h.at)}</span> · <b>{h.actor}</b>{' '}
                    {h.action === 'config.activate'
                      ? <>made version {kv.version} the active version{kv.previous && kv.previous !== '0' ? <span className="muted"> (it was {kv.previous})</span> : ''}</>
                      : <>saved version {kv.version}{kv.base && kv.base !== '0' ? <span className="muted"> from version {kv.base}</span> : ''}: {kv.added} added, {kv.changed} changed, {kv.removed} removed</>}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}

const viewHref = (app: string, service: string, channel = 'stable', env = '', name = '') => `#/app-config/view?${withChannel(`app=${encodeURIComponent(app)}${service ? `&service=${encodeURIComponent(service)}` : name ? `&name=${encodeURIComponent(name)}` : ''}${env ? `&env=${encodeURIComponent(env)}` : ''}`, channel)}`;
const TARGETS_PAGE = 25;
const SEARCH_FROM = 8; // a search box once there are this many configurations

/**
 * The configurations of a micro app as a grid, one row each: its browser document and one for each of its backend services, with the version that is
 * active, the newest version (a draft is waiting when it is newer) and who saved it and when. A row opens that configuration on a page of its own, so
 * the list stays a list however many backends there are: it has a search box from 8 rows up and shows 25 at a time.
 */
function ConfigTargetsGrid({ app, channel, env, targets, admin }: { app: string; channel: string; env: string; targets: ConfigTarget[]; admin: boolean }) {
  const [find, setFind] = useState('');
  const [shown, setShown] = useState(TARGETS_PAGE);
  const nameOf = (t: ConfigTarget) => (t.name && t.name !== 'default' ? t.name : '');
  const name = (t: ConfigTarget) => t.service || nameOf(t) || 'Browser';
  const rank = (t: ConfigTarget) => (t.service ? 2 : nameOf(t) ? 1 : 0); // the default first, then the named ones, then the backends
  const needle = find.trim().toLowerCase();
  const rows = [...targets].sort((a, b) => rank(a) - rank(b) || name(a).localeCompare(name(b))).filter((t) => !needle || name(t).toLowerCase().includes(needle));
  const visible = rows.slice(0, shown);
  return (
    <section className="panel table-card" aria-labelledby="cfg-targets">
      <h2 id="cfg-targets">Configurations of {app} in {env}{channel !== 'stable' ? `, ${channel} channel` : ''}</h2>
      <p className="muted small">
        The browser document, any other configuration the micro app reads by name, and one for each backend. Each has its own versions, active version and audit log: open one to see it, change it or roll it back.
      </p>
      {targets.length >= SEARCH_FROM && (
        <form className="iss-search" role="search" onSubmit={(e) => e.preventDefault()}>
          <input type="search" value={find} onChange={(e) => { setFind(e.target.value); setShown(TARGETS_PAGE); }} placeholder="Find a configuration" aria-label="Find a configuration" autoComplete="off" />
        </form>
      )}
      {rows.length === 0 ? (
        <p className="muted pad">No configuration matches “{find}”.</p>
      ) : (
        <div className="table-wrap">
          <table className="results cfg-targets" aria-label="Configurations">
            <thead>
              <tr>
                <th scope="col">Configuration</th>
                <th scope="col" title="The version that browsers, or the backend, get now">Active version</th>
                <th scope="col" title="The newest version saved; a draft waits when it is newer than the active one">Newest version</th>
                <th scope="col">Last saved</th>
                <th scope="col"><span className="sr-only">Open</span></th>
              </tr>
            </thead>
            <tbody>
              {visible.map((t) => (
                <tr key={`${t.service}/${nameOf(t)}`}>
                  <th scope="row">
                    <a href={viewHref(app, t.service, channel, env, nameOf(t))} className={t.service || nameOf(t) ? 'mono' : undefined}>{name(t)}</a>
                    <small className="muted"> {t.service ? 'backend' : nameOf(t) ? 'browser configuration' : 'what browsers get'}</small>
                  </th>
                  <td>{t.version ? `v${t.version}` : <span className="badge tone-warn" title="Nothing is active yet: the browser (or backend) gets an empty configuration">None active</span>}</td>
                  <td>
                    {t.latest ? `v${t.latest}` : <span className="muted">—</span>}
                    {t.latest > t.version && t.version > 0 && <> <span className="badge tone-muted" title="Saved, not made active: ready for a deployment">Draft waiting</span></>}
                  </td>
                  <td>{t.savedAt ? <span title={formatDateTime(t.savedAt)}>{ago(t.savedAt)}{t.savedBy ? ` by ${t.savedBy}` : ''}</span> : <span className="muted">No configuration yet</span>}</td>
                  <td className="nowrap"><a href={viewHref(app, t.service, channel, env, nameOf(t))} aria-label={`Open the configuration of ${name(t)}`}>Open</a></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="muted small">
        Showing {Math.min(shown, rows.length)} of {rows.length} {rows.length === 1 ? 'configuration' : 'configurations'}.{' '}
        {rows.length > shown && <button type="button" className="ghost" onClick={() => setShown((n) => n + TARGETS_PAGE)}>Show more</button>}
      </p>
    </section>
  );
}

/** What a micro app has a configuration for. Admins only: for anyone else (or an app with no backends) there is nothing to choose between. */
function useTargets(app: string, channel: string, env: string, ready = true): ConfigTarget[] | undefined {
  const { api } = useAuth();
  const [targets, setTargets] = useState<ConfigTarget[] | undefined>();
  useEffect(() => {
    if (!ready) return;
    const ac = new AbortController();
    setTargets(undefined);
    api
      .getAppConfigTargets(app, ac.signal, channel, env)
      .then((r) => setTargets(r.targets))
      .catch((e: unknown) => {
        if ((e as Error).name !== 'AbortError') setTargets([]);
      });
    return () => ac.abort();
  }, [api, app, channel, env, ready]);
  return targets;
}

/** One configuration of the micro app on a page of its own: `?app=checkout&service=payments-api` (no service: the browser document). */
export function AppConfigViewPage({ params }: { params: URLSearchParams }) {
  const app = useMicroApp(params, true);
  const service = params.get('service') ?? '';
  const name = service ? '' : nameParam(params);
  const channel = channelParam(params);
  const { env, ready } = useAppEnvironment(app, params);
  const targets = useTargets(app, channel, env, ready);
  return <ConfigDetail params={params} app={app} service={service} name={name} channel={channel} basePath="/app-config/view" back={(targets?.length ?? 0) > 1} />;
}

/**
 * Application Configuration Management: the configuration of a micro app kept outside its code. A micro app with backends has several (its browser
 * document and one for each backend), so an admin first sees them as a grid and opens one; a micro app with none, and anyone who is not an admin,
 * goes straight to the one browser document.
 */
export function AppConfigPage({ params }: { params: URLSearchParams }) {
  const app = useMicroApp(params, true);
  const channel = channelParam(params);
  const { env, ready } = useAppEnvironment(app, params, '/app-config');
  const targets = useTargets(app, channel, env, ready);
  const admin = !!useAuth().claims?.journey_admin;
  if (!targets) return <p className="muted">Loading…</p>;
  if (targets.length > 1) {
    return (
      <div>
        <div className="catalog-head">
          <div>
            <h1>Application Configuration Management{channel !== 'stable' ? <> <span className="badge tone-warn" title="A channel has a configuration of its own">{channel} channel</span></> : null}</h1>
            <p className="muted small env-line">In the <b>{env}</b> environment. Store and manage the configuration of an app outside its code, as JSON documents. Every edit is a new version; one version is active, and that is what the app gets, with no rebuild or redeploy.</p>
          </div>
          <div className="hm-controls"><EnvPicker />{admin && <a className="btn primary" href={newConfigHref(app, channel, env)}>New configuration</a>}</div>
        </div>
        <ChannelBar app={app} channel={channel} env={env} basePath="/app-config" params={params} />
        {params.get('created') && <p role="status" className="small">The {params.get('created')} channel starts as a copy of the stable configuration, saved as a draft. Make it active to give people in the channel their own configuration.</p>}
        <ConfigTargetsGrid app={app} channel={channel} env={env} targets={targets} admin={admin} />
      </div>
    );
  }
  return <ConfigDetail params={params} app={app} service="" channel={channel} basePath="/app-config" back={false} />;
}
