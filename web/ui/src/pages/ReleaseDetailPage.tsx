import { EnvPicker } from '../components/EnvPicker';
import { useEffect, useState } from 'react';
import { ApiError } from '../api/client';
import type { ReleaseRow } from '../api/types';
import { useReleaseNotes } from '../components/ReleaseNotes';
import { useAuth } from '../auth';
import { formatDateTime } from '../lib/format';
import { asNotes, LABEL_TEXT, loadGithub, sampleChanges, type DemoChange } from '../lib/githubdemo';
import { ago } from '../lib/issues';
import { performancePeriod } from '../lib/performance';
import { readIssuesRange } from '../lib/issues';
import { MAX_NOTES } from '../lib/releasenotes';
import { navigate } from '../lib/route';

const num = (n: number) => n.toLocaleString('en-US');

/**
 * The page of one release: how it ran (when it was deployed, its sessions), its release notes, which an admin writes and edits here,
 * and a Pull from GitHub button (admins) that previews pulling them from the repository set in Journey configuration. That part is a
 * demonstration only: it shows sample data and fetches nothing.
 */
export function ReleaseDetailPage({ release, params }: { release: string; params: URLSearchParams }) {
  const { api } = useAuth();
  const n = useReleaseNotes();
  const note = n.notes.get(release);
  const [row, setRow] = useState<ReleaseRow | undefined>();
  const [latest, setLatest] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [editing, setEditing] = useState(params.get('edit') === '1');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  // the GitHub preview: a button in the notes section; the repository is set in Journey configuration
  const [gh, setGh] = useState<'closed' | 'unset' | 'fetching' | 'done'>('closed');
  const [changes, setChanges] = useState<DemoChange[] | undefined>();

  const valid = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(release);

  useEffect(() => {
    if (!valid) return;
    const ac = new AbortController();
    const p = performancePeriod(readIssuesRange(new URLSearchParams('')));
    api
      .getReleases({ from: p.from, to: p.to, bucket: p.bucket }, ac.signal)
      .then((r) => {
        setRow(r.releases.find((x) => x.release === release));
        setLatest(r.latest);
      })
      .catch(() => {})
      .finally(() => setLoaded(true));
    return () => ac.abort();
  }, [api, release, valid]);

  const startEditing = (initial?: string) => {
    setText(initial ?? note?.notes ?? '');
    setSaved('');
    setError('');
    setEditing(true);
  };
  useEffect(() => {
    if (params.get('edit') === '1' && n.canEdit) startEditing();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [n.canEdit]);

  const save = async () => {
    setBusy(true);
    setError('');
    try {
      const r = await n.save(release, text);
      setEditing(false);
      setSaved(r.notes ? 'Release notes saved.' : 'Release notes removed.');
      if (params.get('edit')) navigate(`/releases/${encodeURIComponent(release)}`);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not save the notes.');
    } finally {
      setBusy(false);
    }
  };

  const pullFromGithub = () => {
    if (!loadGithub()) {
      setGh('unset');
      return;
    }
    setGh('fetching');
    setChanges(undefined);
    window.setTimeout(() => {
      setChanges(sampleChanges(release));
      setGh('done');
    }, 600);
  };

  if (!valid) {
    return (
      <div>
        <p className="crumbs"><a href="#/releases">← All releases</a></p>
        <p role="alert" className="error">&ldquo;{release}&rdquo; is not a release name: a version or tag such as 2.4.1.</p>
      </div>
    );
  }
  return (
    <div>
      <p className="crumbs"><a href="#/releases">← All releases</a></p>
      <div className="catalog-head">
        <div>
          <h1>Release {release} {latest === release && <span className="badge tone-good">Latest</span>}{loaded && latest && latest !== release && row && <span className="badge tone-warn">Outdated</span>}</h1>
          <p className="muted small">What this release changed, and how it ran. <a href="#/performance">Performance</a> shows how it compares with the release before.</p>
        </div>
        <div className="hm-controls"><EnvPicker /></div>
      </div>
      {saved && <p role="status" className="small">{saved}</p>}

      {row ? (
        <div className="tiles" role="region" aria-label="This release">
          <div className="tile"><span>First deployed</span><strong className="tile-date">{formatDateTime(row.firstSeen)}</strong></div>
          <div className="tile"><span>Sessions started</span><strong>{num(row.sessions)}</strong></div>
          <div className="tile"><span>Active now</span><strong>{num(row.active)}</strong></div>
          <div className="tile"><span>Last event</span><strong className="tile-date">{ago(row.lastSeen)}</strong></div>
        </div>
      ) : loaded ? (
        <p className="muted small">No session ran this release in the past 30 days, so there are no numbers to show. Its notes can still be written.</p>
      ) : null}

      <section className="panel" aria-labelledby="rn-notes">
        <div className="panel-head">
          <h2 id="rn-notes">Release notes</h2>
          {n.canEdit && !editing && (
            <div className="actions">
              <button type="button" onClick={pullFromGithub} disabled={gh === 'fetching'} title="A preview: shows sample data, nothing is fetched">{gh === 'fetching' ? 'Fetching…' : 'Pull from GitHub'} <span className="badge tone-muted">Preview</span></button>
              <button type="button" onClick={() => startEditing()}>{note?.notes ? 'Edit notes' : 'Add notes'}</button>
            </div>
          )}
        </div>
        {editing ? (
          <form onSubmit={(e) => { e.preventDefault(); void save(); }}>
            <label className="notes-edit">
              <span className="small">What changed in this release</span>
              <textarea value={text} onChange={(e) => setText(e.target.value)} rows={16} maxLength={MAX_NOTES} aria-label="Release notes" autoFocus />
            </label>
            <p className="muted small">{text.length.toLocaleString('en-US')} of {num(MAX_NOTES)} characters. Plain text about the software: do not write names, health information or anything else about a person. Leave it empty to remove the notes.</p>
            {error && <p className="error small" role="alert">{error}</p>}
            <div className="actions">
              <button type="submit" className="primary" disabled={busy}>{busy ? 'Saving…' : 'Save notes'}</button>
              <button type="button" className="ghost" onClick={() => { setEditing(false); setError(''); if (params.get('edit')) navigate(`/releases/${encodeURIComponent(release)}`); }}>Cancel</button>
            </div>
          </form>
        ) : note?.notes ? (
          <>
            <div className="notes-body">{note.notes}</div>
            {note.updatedAt ? <p className="muted small" title={formatDateTime(note.updatedAt)}>Updated {ago(note.updatedAt)}{note.updatedBy ? ` by ${note.updatedBy}` : ''}</p> : null}
          </>
        ) : (
          <p className="muted">No release notes have been written for this release.{n.canEdit ? ' Use Add notes, or Pull from GitHub.' : ''}</p>
        )}
        {n.canEdit && !editing && gh === 'unset' && (
          <div className="gh-demo" role="status">
            <p className="notice small"><span aria-hidden="true">ℹ️</span> No GitHub repository is set. Choose one under <a href="#/configuration">Administration → Journey configuration</a>, then come back and pull this release&apos;s notes.</p>
          </div>
        )}
        {n.canEdit && !editing && gh === 'done' && changes && (() => {
          const cfg = loadGithub();
          return (
            <div className="gh-demo" aria-label="Changes from GitHub">
              <p className="notice small" role="note"><span aria-hidden="true">ℹ️</span> This is a preview of a planned integration. Nothing is connected or fetched: the changes below are sample data, so you can see how it would look.</p>
              <h3 className="sub-h">Merged pull requests in release {release} <span className="muted small">of {cfg?.repo} (sample data)</span></h3>
              <ul className="gh-list">
                {changes.map((c) => (
                  <li key={c.number}>
                    <span className={`label gh-${c.label}`}>{LABEL_TEXT[c.label]}</span> {c.title} <span className="muted small">#{c.number} by @{c.author}</span>
                  </li>
                ))}
              </ul>
              <div className="actions">
                <button type="button" className="primary" onClick={() => { setGh('closed'); startEditing(asNotes(release, cfg?.repo ?? '', changes)); }}>Use as release notes</button>
                <button type="button" className="ghost" onClick={() => setGh('closed')}>Close</button>
              </div>
              <p className="muted small">&ldquo;Use as release notes&rdquo; puts the list into the editor, where you can change it before saving.</p>
            </div>
          );
        })()}
      </section>
    </div>
  );
}
