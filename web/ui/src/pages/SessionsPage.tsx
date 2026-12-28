import { useState, type FormEvent } from 'react';
import { useAuth } from '../auth';
import { Badge } from '../components/Dashboard';
import { isLive } from '../lib/analytics';
import { npsKind, NPS_TONE } from '../lib/feedback';
import { formatDateTime, formatDuration } from '../lib/format';
import { navigate } from '../lib/route';
import { SessionFilterMenu } from '../components/SessionFilterMenu';
import { useSessionSearch, type By } from '../lib/useSessionSearch';

/** Sessions: search and filter the recorded sessions and open one to replay it. */
export function SessionsPage({ params }: { params: URLSearchParams }) {
  const { api } = useAuth();
  const { by, q, from, to, has, result, loading, loadingMore, error, sessions, hasMore, loadMore, filtered, setParam } = useSessionSearch(api, params, '/sessions');
  const [text, setText] = useState(q);
  const [mode, setMode] = useState<By>(by);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setParam({ by: text.trim() ? mode : '', q: text.trim() });
  };

  return (
    <div>
      <div className="catalog-head">
        <div>
          <h1>Sessions</h1>
          <p className="muted small">Every recorded session, newest first, ten at a time. Search, filter, and open one to replay it.</p>
        </div>
      </div>
      <form onSubmit={submit} className="filters-bar" role="search" aria-label="Filters">
        <label>
          Search by
          <select value={mode} onChange={(e) => setMode(e.target.value as By)}>
            <option value="username">Username</option>
            <option value="sessionId">Session / correlation ID</option>
          </select>
        </label>
        <label className="grow">
          {mode === 'username' ? 'Username (exact match)' : 'Session or correlation ID'}
          <input type="search" value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" placeholder={mode === 'username' ? 'Search a user…' : 'Paste an ID…'} />
        </label>
        <div className="filter-field">
          <span className="filter-label">Sessions with</span>
          <SessionFilterMenu value={has} onChange={(next) => setParam({ has: next.join(',') })} />
        </div>
        <label>
          From
          <input type="date" value={from} onChange={(e) => setParam({ from: e.target.value })} />
        </label>
        <label>
          To
          <input type="date" value={to} onChange={(e) => setParam({ to: e.target.value })} />
        </label>
        <div className="actions">
          <button type="submit" className="primary">
            Search
          </button>
          <button
            type="button"
            className="ghost"
            onClick={() => {
              setText('');
              navigate('/sessions');
            }}
          >
            Reset
          </button>
        </div>
      </form>

      <div aria-live="polite">
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
      </div>

      <section className="panel table-card">
        <h2>
          Sessions <small className="muted">{sessions.length ? `· ${sessions.length}${hasMore ? '+' : ''}` : ''}</small>
        </h2>
        {loading && !result && <p className="muted">Loading journeys…</p>}
        {result && sessions.length === 0 && !hasMore && (
          <p className="muted">{filtered ? `No sessions match these filters${q ? ` (“${q}”)` : ''}.` : 'No sessions recorded yet. Open the demo app, use it for a minute, then come back.'}</p>
        )}
        {sessions.length > 0 && (
          <div className="table-wrap">
            <table className="results">
              <caption className="sr-only">Sessions, newest first</caption>
              <thead>
                <tr>
                  <th scope="col">Session</th>
                  <th scope="col">Started</th>
                  <th scope="col">Duration</th>
                  <th scope="col">API p95</th>
                  <th scope="col">Errors</th>
                  <th scope="col">Page clicks</th>
                  <th scope="col">Rage clicks</th>
                  <th scope="col" title="The answer to: how likely are you to recommend us? (0 to 10)">Feedback</th>
                  <th scope="col">Playback</th>
                </tr>
              </thead>
              <tbody>
                {sessions.map((s) => (
                  <tr key={s.sessionId}>
                    <th scope="row">
                      <a href={`#/sessions/${encodeURIComponent(s.sessionId)}`}>{s.sessionId}</a>
                      {isLive(s) && <span className="live"> ● live</span>}
                    </th>
                    <td>{formatDateTime(s.startedAt)}</td>
                    <td>{formatDuration(s.endedAt - s.startedAt)}</td>
                    <td>{s.stats?.apiCalls ? `${s.stats.apiP95Ms} ms` : '—'}</td>
                    <td className={s.errorCount ? 'error-text' : ''}>{s.errorCount}</td>
                    <td>{s.stats?.clicks ?? '—'}</td>
                    <td className={s.stats?.rageClicks ? 'error-text' : ''}>{s.stats?.rageClicks ?? '—'}</td>
                    <td>{s.feedback ? <Badge tone={NPS_TONE[npsKind(s.feedback.score)]}><span title={`${npsKind(s.feedback.score)}: answered ${s.feedback.score} of 10`}>{s.feedback.score}</span></Badge> : <span className="muted" title="No answer, or no detail access to the app it was given in">—</span>}</td>
                    <td>
                      {s.hasReplay ? (
                        <a href={`#/sessions/${encodeURIComponent(s.sessionId)}`} aria-label={`Play session ${s.sessionId}`}>▶ Play</a>
                      ) : (
                        <span className="muted" title="No replay was recorded for this session">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {result && sessions.length > 0 && (
          <div className="load-more">
            <span className="muted small" role="status">
              Showing {sessions.length} {sessions.length === 1 ? 'session' : 'sessions'}{hasMore ? '' : ', the end of the list'}.
            </span>
            {hasMore && (
              <button type="button" onClick={() => void loadMore()} disabled={loadingMore}>
                {loadingMore ? 'Loading…' : 'Load more sessions'}
              </button>
            )}
          </div>
        )}
        {result && sessions.length === 0 && hasMore && (
          <div className="load-more">
            <span className="muted small">None of the sessions looked at so far match. There are older ones to look through.</span>
            <button type="button" onClick={() => void loadMore()} disabled={loadingMore}>
              {loadingMore ? 'Loading…' : 'Look further back'}
            </button>
          </div>
        )}
      </section>
    </div>
  );
}
