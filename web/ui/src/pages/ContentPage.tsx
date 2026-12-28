import { useMicroApp } from '../lib/microapp';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ApiError } from '../api/client';
import type { ContentItem, ContentRow, ContentType, HistoryEntry } from '../api/types';
import { AppBadge } from '../components/AppBadge';
import { useAuth } from '../auth';
import { contentId, contentProblem, describeContentChange, fromLocalInput, hasLook, MAX_VALUE, scheduleText, SEVERITIES, STATUS_TEXT, STATUS_TONE, toLocalInput, TYPE_HINT, TYPE_LABEL, TYPES } from '../lib/content';
import { formatDateTime } from '../lib/format';
import { ago } from '../lib/issues';
import { CREATE_PATH, navigate } from '../lib/route';
import { RowMenu } from '../components/RowMenu';
import { CopyDialog } from '../components/CopyDialog';
import { EnvPicker } from '../components/EnvPicker';
import { useAppEnvironment } from '../lib/environments';

/** How an item will look in the app: a banner or notification in its colour, other content as plain text. The text is shown as text, never as HTML. */
function Preview({ item }: { item: Pick<ContentItem, 'type' | 'value' | 'severity'> }) {
  if (!item.value.trim()) return <span className="muted small">Nothing to show yet.</span>;
  return hasLook(item.type) ? (
    <div className={`content-preview sev-${item.severity ?? 'info'} ${item.type}`} role="note">{item.value}</div>
  ) : (
    <div className="content-plain">{item.value}</div>
  );
}

export const BLANK = (app: string): ContentItem => ({ app, key: '', type: 'banner', value: '', severity: 'info', enabled: true });

/** The form that creates or changes a content item. Its key and language cannot change: they are what apps ask for. */
export function ContentForm({ initial, creating, env, onSaved, onCancel }: { initial: ContentItem; creating: boolean; env?: string; onSaved: (i: ContentItem) => void; onCancel: () => void }) {
  const { api } = useAuth();
  const [i, setI] = useState<ContentItem>(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = (patch: Partial<ContentItem>) => setI((cur) => ({ ...cur, ...patch }));
  const problem = contentProblem(i);

  const save = async () => {
    setBusy(true);
    setError('');
    try {
      const body: ContentItem = { ...i, value: i.value.trim(), locale: i.locale?.trim() || undefined, severity: hasLook(i.type) ? i.severity ?? 'info' : undefined };
      onSaved(await api.putContent(body, undefined, env));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not save the content.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="panel flag-form" aria-label={creating ? 'New content' : `Edit ${contentId(initial.key, initial.locale)}`} onSubmit={(e) => { e.preventDefault(); if (!problem) void save(); }}>
      <h2>{creating ? 'New content' : `Edit ${contentId(initial.key, initial.locale)}`}</h2>
      <div className="form-grid">
        <label>Key
          <input className="mono" value={i.key} disabled={!creating} onChange={(e) => set({ key: e.target.value })} placeholder="site-banner" aria-label="Key" aria-invalid={creating && i.key !== '' && !/^[a-z0-9][a-z0-9_.-]*$/.test(i.key)} />
          <span className="muted small">What the app asks for: <code>journey.content(&apos;{i.key || 'key'}&apos;)</code></span>
        </label>
        <label>Type
          <select value={i.type} onChange={(e) => set({ type: e.target.value as ContentType })} aria-label="Type">
            {TYPES.map((t) => <option key={t} value={t}>{TYPE_LABEL[t]}</option>)}
          </select>
          <span className="muted small">{TYPE_HINT[i.type]}</span>
        </label>
        <label>Language (optional)
          <input className="mono" value={i.locale ?? ''} disabled={!creating} onChange={(e) => set({ locale: e.target.value })} placeholder="every language" aria-label="Language" />
          <span className="muted small">A code such as fr or fr-CA. The text with no language is used for visitors whose language has no text of its own.</span>
        </label>
        {hasLook(i.type) && (
          <label>Look
            <select value={i.severity ?? 'info'} onChange={(e) => set({ severity: e.target.value as ContentItem['severity'] })} aria-label="Look">
              {SEVERITIES.map((s) => <option key={s} value={s}>{s[0]!.toUpperCase() + s.slice(1)}</option>)}
            </select>
          </label>
        )}
        <label className="wide">Content
          <textarea value={i.value} onChange={(e) => set({ value: e.target.value })} rows={4} maxLength={MAX_VALUE} aria-label="Content" placeholder="Scheduled maintenance tonight from 10 pm." />
          <span className="muted small">{i.value.length.toLocaleString('en-US')} of {MAX_VALUE.toLocaleString('en-US')} characters. Plain text: it is shown as text, so HTML is not used. Do not write anything about a person.</span>
        </label>
        <label>Starts (optional)
          <input type="datetime-local" value={toLocalInput(i.startsAt)} onChange={(e) => set({ startsAt: fromLocalInput(e.target.value) })} aria-label="Starts" />
        </label>
        <label>Ends (optional)
          <input type="datetime-local" value={toLocalInput(i.endsAt)} onChange={(e) => set({ endsAt: fromLocalInput(e.target.value) })} aria-label="Ends" />
        </label>
        <label className="inline switch-line"><input type="checkbox" role="switch" checked={i.enabled} onChange={(e) => set({ enabled: e.target.checked })} /> Switched on</label>
      </div>
      <div className="preview-box"><b className="small">Preview</b><Preview item={i} /></div>
      {problem && (i.key !== '' || !creating) && <p className="error small" role="alert">{problem}</p>}
      {error && <p className="error small" role="alert">{error}</p>}
      <div className="actions">
        <button type="submit" className="primary" disabled={busy || !!problem}>{busy ? 'Saving…' : 'Save content'}</button>
        <button type="button" className="ghost" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

/**
 * The page that changes one content item (`#/content/edit?app=&id=`, the id being the key, or `key@language`), like the page that creates one: a back
 * link, the form, and back to the list with a note. The key and language cannot change: they are what apps ask for.
 */
export function ContentEditPage({ params }: { params: URLSearchParams }) {
  const { api, claims } = useAuth();
  const app = useMicroApp(params, true);
  const { env, ready } = useAppEnvironment(app, params);
  const id = params.get('id') ?? '';
  const admin = !!claims?.journey_admin;
  const [item, setItem] = useState<ContentItem | null | undefined>(); // undefined while it loads, null when there is no such item
  const [error, setError] = useState('');
  useEffect(() => {
    if (!ready) return;
    const ac = new AbortController();
    setError('');
    setItem(undefined);
    api
      .getContent(app, ac.signal, env)
      .then((r) => {
        const row = r.items.find((x) => x.id === id);
        if (!row) return setItem(null);
        const { id: _i, status: _s, ...plain } = row;
        void _i;
        void _s;
        setItem(plain);
      })
      .catch((e: unknown) => {
        if ((e as Error).name !== 'AbortError') setError(e instanceof ApiError ? e.message : 'Could not load the content.');
      });
    return () => ac.abort();
  }, [api, app, env, ready, id]);
  const list = `/content?app=${encodeURIComponent(app)}&env=${encodeURIComponent(env)}`;
  return (
    <div className="new-page">
      <p className="small"><a href={`#${list}`}>← Dynamic Content</a></p>
      <div className="catalog-head">
        <div>
          <h1>Edit Content</h1>
          <p className="muted small env-line">In the micro app <b>{app}</b>, in the <b>{env}</b> environment: the text of the item, when it shows and in which language. Apps running in {env} show a change within about a minute.</p>
        </div>
      </div>
      {error && <p role="alert" className="error">{error}</p>}
      {!admin ? (
        <p className="notice small" role="status"><span aria-hidden="true">🔒</span> Only admins can change content.</p>
      ) : item === undefined && !error ? (
        <p className="muted">Loading…</p>
      ) : item === null ? (
        <p className="muted">There is no content “{id}” in {app}, in {env}. <a href={`#${list}`}>Back to the content</a>.</p>
      ) : item ? (
        <ContentForm key={id} initial={item} creating={false} env={env} onCancel={() => navigate(list)} onSaved={(i) => navigate(`${list}&edited=${encodeURIComponent(contentId(i.key, i.locale))}`)} />
      ) : null}
    </div>
  );
}

/**
 * Dynamic Content Management: the text of an app (banners, notifications, messages, labels and other text) written here and shown
 * in the app within about a minute, with no deployment, so business and product teams can change it without engineering. An item can
 * be in several languages and can be scheduled to go live and to end.
 */
export function ContentPage({ params }: { params: URLSearchParams }) {
  const { api } = useAuth();
  const app = useMicroApp(params, true);
  const { env, others, ready } = useAppEnvironment(app, params, '/content');
  const type = TYPES.find((t) => t === params.get('type')) ?? '';
  const q = params.get('q') ?? '';
  const [text, setText] = useState(q);
  const [rows, setRows] = useState<ContentRow[] | undefined>();
  const [canEdit, setCanEdit] = useState(false);
  const [error, setError] = useState('');
  const saved = params.get('saved') ?? params.get('edited'); // after creating an item, or after changing one on its own page
  const [note, setNote] = useState(saved ? `Saved ${saved}. Apps show it within about a minute.` : '');
  const [tick, setTick] = useState(0);
  const [confirming, setConfirming] = useState('');
  const [historyOf, setHistoryOf] = useState('');
  const [history, setHistory] = useState<HistoryEntry[] | 'loading' | 'error'>('loading');
  const shownFor = useRef('');
  const [copying, setCopying] = useState<ContentRow | undefined>(); // the item being copied to another environment
  const [copied, setCopied] = useState<{ id: string; env: string } | undefined>();

  useEffect(() => setText(q), [q]);
  const setParam = (patch: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) (v ? next.set(k, v) : next.delete(k));
    navigate(`/content?${next}`);
  };

  useEffect(() => {
    if (!ready) return;
    const ac = new AbortController();
    setError('');
    if (shownFor.current !== `${app}/${env}`) {
      shownFor.current = `${app}/${env}`; // another app or environment: do not show the old list while the new one loads (a refresh keeps it)
      setRows(undefined);
    }
    api
      .getContent(app, ac.signal, env)
      .then((r) => {
        setRows(r.items);
        setCanEdit(r.canEdit);
      })
      .catch((e: unknown) => {
        if ((e as Error).name !== 'AbortError') setError(e instanceof ApiError ? e.message : 'Could not load the content.');
      });
    return () => ac.abort();
  }, [api, app, env, ready, tick]);

  const shown = useMemo(() => {
    const needle = q.toLowerCase();
    return (rows ?? []).filter((r) => (!type || r.type === type) && (!needle || r.id.toLowerCase().includes(needle) || r.value.toLowerCase().includes(needle)));
  }, [rows, type, q]);
  const count = (t: ContentType | '') => (rows ?? []).filter((r) => !t || r.type === t).length;

  const toggle = async (r: ContentRow) => {
    setError('');
    setNote('');
    try {
      const { id: _id, status: _s, ...item } = r;
      void _id;
      void _s;
      await api.putContent({ ...item, enabled: !r.enabled }, undefined, env);
      setNote(`${r.id} is ${r.enabled ? 'switched off' : 'switched on'}. Apps show the change within about a minute.`);
      setTick((n) => n + 1);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not change the content.');
    }
  };
  const remove = async (r: ContentRow) => {
    setConfirming('');
    setError('');
    try {
      await api.deleteContent(r.app, r.id, undefined, env);
      setNote(`Deleted ${r.id}.`);
      setTick((n) => n + 1);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not delete the content.');
    }
  };
  const showHistory = (r: ContentRow) => {
    if (historyOf === r.id) {
      setHistoryOf('');
      return;
    }
    setHistoryOf(r.id);
    setHistory('loading');
    api.getContentHistory(r.app, r.id, undefined, env).then(setHistory).catch(() => setHistory('error'));
  };

  return (
    <div>
      <div className="catalog-head">
        <div>
          <h1>Dynamic Content Management</h1>
          <p className="muted small env-line">Content of <b>{app}</b> in the <b>{env}</b> environment. Update the text of an app (banners, notifications, messages, labels) in real time, with no deployment. Business and product teams can change wording themselves; an item can be scheduled and written in several languages. Apps show a change within about a minute.</p>
        </div>
        <div className="hm-controls">
          <EnvPicker />
          {canEdit && <a className="btn primary" href={`#${CREATE_PATH.content}?app=${encodeURIComponent(app)}&env=${encodeURIComponent(env)}`}>New content</a>}
        </div>
      </div>
      <div aria-live="polite">{error && <p role="alert" className="error">{error}</p>}{note && <p role="status" className="small">{note}</p>}{copied && <p role="status" className="small">Copied {copied.id} to {copied.env}. <a href={`#/content?app=${encodeURIComponent(app)}&env=${encodeURIComponent(copied.env)}`}>Open the content in {copied.env}</a></p>}</div>
      {copying && (
        <CopyDialog
          name={copying.id}
          from={env}
          environments={others}
          exists={async (to) => (await api.getContent(app, undefined, to)).items.some((x) => x.id === copying.id)}
          replaceText={`${copying.id} is already in {env}: copying replaces its text, look and schedule there.`}
          newText="It is not in {env} yet: it is created there with the text, look and schedule it has here."
          onCancel={() => setCopying(undefined)}
          onCopy={async (to) => {
            const { id: _id, status: _s, ...item } = copying;
            void _id;
            void _s;
            await api.putContent(item, undefined, to);
            setCopied({ id: copying.id, env: to });
            setCopying(undefined);
          }}
        />
      )}
      {rows && !canEdit && <p className="notice small" role="status"><span aria-hidden="true">🔒</span> Only admins can change content.</p>}
      <form className="iss-search" role="search" onSubmit={(e) => { e.preventDefault(); setParam({ q: text.trim() }); }}>
        <input type="search" value={text} onChange={(e) => setText(e.target.value)} placeholder="Search content by key or text" aria-label="Search content" />
      </form>
      <section className="iss-box" aria-label="Content">
        <header className="iss-tabs">
          <button type="button" className={type === '' ? 'on' : ''} aria-pressed={type === ''} onClick={() => setParam({ type: '' })}>All <span className="count">{rows ? count('') : '…'}</span></button>
          {TYPES.map((t) => (
            <button key={t} type="button" className={type === t ? 'on' : ''} aria-pressed={type === t} onClick={() => setParam({ type: t })}>{TYPE_LABEL[t]}s <span className="count">{rows ? count(t) : '…'}</span></button>
          ))}
        </header>
        {!rows ? (
          <p className="muted pad">Loading…</p>
        ) : shown.length === 0 ? (
          <p className="muted pad iss-empty">{rows.length === 0 ? `Nothing in ${env} yet.${canEdit ? ' Create some with New content' : ''}${canEdit && others.length > 0 ? ', or copy from another environment (⋯ menu of an item there, Copy to…).' : canEdit ? '.' : ''}` : 'No content matches.'}</p>
        ) : (
          <ul className="iss-list">
            {shown.map((r) => (
              <li key={r.id} className="iss-row content-row">
                <div className="iss-main">
                  <span className="mono iss-title">{r.id}</span>
                  <span className="label label-api">{TYPE_LABEL[r.type]}</span> {r.app !== app && <AppBadge app={r.app} />}
                  <span className={`badge ${STATUS_TONE[r.status]}`}>{STATUS_TEXT[r.status]}</span>
                  {r.locale && <span className="chip">{r.locale}</span>}
                  <div className="content-value"><Preview item={r} /></div>
                  <div className="iss-meta muted small">
                    Live {scheduleText(r, formatDateTime)}{r.updatedAt ? ` · updated ${ago(r.updatedAt)}${r.updatedBy ? ` by ${r.updatedBy}` : ''}` : ''}
                  </div>
                  {canEdit && historyOf === r.id && (
                    <div className="history-box" role="region" aria-label={`History of ${r.id}`}>
                      <b className="small">Change history</b>
                      {history === 'loading' ? <p className="muted small">Loading…</p> : history === 'error' ? <p className="error small" role="alert">Could not load the history.</p> : history.length === 0 ? <p className="muted small">No changes recorded.</p> : (
                        <ul className="history-list">
                          {history.map((h) => <li key={`${h.at}-${h.action}`}><span className="muted small" title={formatDateTime(h.at)}>{ago(h.at)}</span> · {describeContentChange(h.action, h.detail)} <span className="muted small">by {h.actor}</span></li>)}
                        </ul>
                      )}
                    </div>
                  )}
                </div>
                {canEdit && (
                  <div className="content-actions">
                    <label className="switch"><input type="checkbox" role="switch" checked={r.enabled} aria-label={`${r.id} is on`} onChange={() => void toggle(r)} /><span className="switch-ui" aria-hidden="true" />{r.enabled ? 'On' : 'Off'}</label>
                    {confirming === r.id ? (
                      <span role="alertdialog" aria-label={`Delete ${r.id}?`}>
                        <button type="button" className="danger" onClick={() => void remove(r)}>Delete it</button>{' '}
                        <button type="button" className="ghost" onClick={() => setConfirming('')}>Keep</button>
                      </span>
                    ) : (
                      <RowMenu
                        label={r.id}
                        items={[
                          { id: 'edit', label: 'Edit', onSelect: () => navigate(`/content/edit?app=${encodeURIComponent(r.app)}&env=${encodeURIComponent(env)}&id=${encodeURIComponent(r.id)}`) },
                          { id: 'history', label: historyOf === r.id ? 'Hide history' : 'History', onSelect: () => showHistory(r) },
                          ...(others.length > 0 ? [{ id: 'copy', label: 'Copy to…', onSelect: () => { setCopied(undefined); setNote(''); setCopying(r); } }] : []),
                          { id: 'delete', label: 'Delete', danger: true, onSelect: () => setConfirming(r.id) },
                        ]}
                      />
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
      <p className="note muted small">Content is plain text. Apps ask for an item by its key and show the text with a fallback of their own until it arrives. A visitor sees the item in their language, or the text with no language.</p>
    </div>
  );
}
