import { useMicroApp } from '../lib/microapp';
import { useEffect, useMemo, useState } from 'react';
import { ApiError } from '../api/client';
import type { Issue, IssueSource, IssuesParams, IssuesResponse, IssueState } from '../api/types';
import { AppBadge } from '../components/AppBadge';
import { RangePicker } from '../components/RangePicker';
import { useAuth } from '../auth';
import { formatDateTime } from '../lib/format';
import { ago, ISSUES_DEFAULT, issuesPeriod, readIssuesRange, SOURCE_HINT, SOURCE_LABEL } from '../lib/issues';
import { rangeQuery } from '../lib/range';
import { navigate } from '../lib/route';

const SORTS = [['recent', 'Last seen'], ['frequent', 'Most events'], ['newest', 'Newest']] as const;
const REFRESH_MS = 30_000;
const num = (n: number) => n.toLocaleString('en-US');

/** The little circle at the start of a row, as on GitHub: green and open, purple and checked when closed, grey and crossed out when ignored. */
export function StateIcon({ state, regressed = false }: { state: IssueState; regressed?: boolean }) {
  const label = state === 'closed' ? 'Closed' : state === 'ignored' ? 'Ignored' : regressed ? 'Open again (it happened after it was closed)' : 'Open';
  return (
    <svg className={`iss-icon iss-${state}${regressed ? ' iss-regressed' : ''}`} viewBox="0 0 16 16" width="16" height="16" role="img" aria-label={label}>
      <title>{label}</title>
      {state === 'open' ? (
        <>
          <circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <circle cx="8" cy="8" r="1.8" fill="currentColor" />
        </>
      ) : state === 'ignored' ? (
        <>
          <circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <path d="M4.6 11.4l6.8-6.8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </>
      ) : (
        <>
          <circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <path d="M5.2 8.2l2 2 3.6-3.9" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </>
      )}
    </svg>
  );
}

export const SourceLabel = ({ source }: { source: IssueSource }) => (
  <span className={`label label-${source}`} title={SOURCE_HINT[source]}>{SOURCE_LABEL[source]}</span>
);

/**
 * Issues: the errors captured from the app's pages and backend, grouped into numbered items that are open, closed or ignored, the way
 * GitHub lists issues. Open and Closed tabs with counts, a search box, filters for the kind of error and the app, a sort, and
 * the time range used by the other analytics pages (it opens on the past 30 days).
 */
export function IssuesPage({ params }: { params: URLSearchParams }) {
  const { api } = useAuth();
  const choice = readIssuesRange(params);
  const state: IssueState = params.get('state') === 'closed' ? 'closed' : params.get('state') === 'ignored' ? 'ignored' : 'open';
  const source = (['javascript', 'api', 'backend'] as const).find((s) => s === params.get('source')) ?? '';
  const app = useMicroApp(params);
  const sort = SORTS.find(([id]) => id === params.get('sort'))?.[0] ?? 'recent';
  const q = params.get('q') ?? '';
  const [text, setText] = useState(q);
  const [data, setData] = useState<IssuesResponse | undefined>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  const period = useMemo(() => issuesPeriod(choice), [choice.range, choice.from, choice.to, tick]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => setText(q), [q]);

  const setParam = (patch: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) (v ? next.set(k, v) : next.delete(k));
    navigate(`/issues?${next}`);
  };

  useEffect(() => {
    const ac = new AbortController();
    if (tick === 0) setLoading(true);
    setError('');
    const p: IssuesParams = { state, sort, ...(source ? { source } : {}), ...(app ? { app } : {}), ...(q ? { q } : {}), ...period };
    api
      .getIssues(p, ac.signal)
      .then(setData)
      .catch((e: unknown) => {
        if ((e as Error).name !== 'AbortError') setError(e instanceof ApiError ? e.message : 'Could not load the issues.');
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false);
      });
    return () => ac.abort();
  }, [api, state, sort, source, app, q, period, tick]);

  useEffect(() => {
    const id = window.setInterval(() => {
      if (!document.hidden) setTick((n) => n + 1);
    }, REFRESH_MS);
    return () => window.clearInterval(id);
  }, []);

  const keep = new URLSearchParams(rangeQuery(choice, ISSUES_DEFAULT)).toString();
  const filtered = !!(q || source);

  return (
    <div>
      <div className="catalog-head">
        <div>
          <h1>Issues</h1>
          <p className="muted small">Errors from the pages and the backend, grouped by cause. An issue closes with one click and opens again by itself if it happens again.</p>
        </div>
        <div className="hm-controls"><RangePicker value={choice} onChange={(patch) => setParam(patch)} def={ISSUES_DEFAULT} /></div>
      </div>
      <div aria-live="polite">{error && <p role="alert" className="error">{error}</p>}</div>

      <form className="iss-search" role="search" onSubmit={(e) => { e.preventDefault(); setParam({ q: text.trim() }); }}>
        <input type="search" value={text} onChange={(e) => setText(e.target.value)} placeholder="Search issues by title or #number" aria-label="Search issues" />
        <label>
          <span className="sr-only">Kind of error</span>
          <select value={source} onChange={(e) => setParam({ source: e.target.value })} aria-label="Kind of error">
            <option value="">All kinds</option>
            {(['javascript', 'api', 'backend'] as const).map((s) => <option key={s} value={s}>{SOURCE_LABEL[s]}</option>)}
          </select>
        </label>
        <label>
          <span className="sr-only">Sort by</span>
          <select value={sort} onChange={(e) => setParam({ sort: e.target.value === 'recent' ? '' : e.target.value })} aria-label="Sort by">
            {SORTS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        </label>
      </form>

      <section className="iss-box" aria-label="Issue list">
        <header className="iss-tabs">
          <button type="button" className={state === 'open' ? 'on' : ''} aria-pressed={state === 'open'} onClick={() => setParam({ state: '' })}>
            <StateIcon state="open" /> Open <span className="count">{data ? num(data.counts.open) : '…'}</span>
          </button>
          <button type="button" className={state === 'closed' ? 'on' : ''} aria-pressed={state === 'closed'} onClick={() => setParam({ state: 'closed' })}>
            <StateIcon state="closed" /> Closed <span className="count">{data ? num(data.counts.closed) : '…'}</span>
          </button>
          <button type="button" className={state === 'ignored' ? 'on' : ''} aria-pressed={state === 'ignored'} onClick={() => setParam({ state: 'ignored' })}>
            <StateIcon state="ignored" /> Ignored <span className="count">{data ? num(data.counts.ignored) : '…'}</span>
          </button>
          {filtered && <button type="button" className="iss-clear" onClick={() => setParam({ q: '', source: '' })}>Clear filters</button>}
        </header>
        {loading && !data ? (
          <p className="muted pad">Loading…</p>
        ) : data && data.issues.length === 0 ? (
          <p className="muted pad iss-empty">
            {filtered ? 'No issues match these filters.' : state === 'open' ? 'No open issues in this period. Nothing is failing, or nothing has been captured yet.' : state === 'ignored' ? 'No ignored issues in this period. Ignore an issue you do not plan to fix, and it moves here.' : 'No closed issues in this period.'}
          </p>
        ) : (
          <ul className="iss-list">
            {data?.issues.map((i: Issue) => (
              <li key={i.number} className="iss-row">
                <StateIcon state={i.state} regressed={i.regressed} />
                <div className="iss-main">
                  <a className="iss-title" href={`#/issues/${i.number}${keep ? `?${keep}` : ''}`}>{i.title}</a>
                  <SourceLabel source={i.source} /> {i.app !== app && <AppBadge app={i.app} />}
                  {i.regressed && <span className="label label-regressed" title="It was closed, and it happened again afterwards">Regressed</span>}
                  <div className="iss-meta muted small">
                    #{i.number} · last seen <span title={formatDateTime(i.lastSeen)}>{ago(i.lastSeen)}</span> · first seen {formatDateTime(i.firstSeen)}
                    {i.state === 'closed' && i.closedAt ? ` · closed by ${i.closedBy ?? 'someone'}` : ''}
                    {i.state === 'ignored' ? ` · ignored by ${i.ignoredBy ?? 'someone'}` : ''}
                  </div>
                </div>
                <div className="iss-counts">
                  <span title="Times it happened in this period"><b>{num(i.occurrences)}</b> {i.occurrences === 1 ? 'event' : 'events'}</span>
                  <span title="Sessions it happened in, in this period"><b>{num(i.sessions)}</b> {i.sessions === 1 ? 'session' : 'sessions'}</span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
      <p className="note muted small">
        Which kinds of error become issues is set under Administration → Journey configuration. Only apps you have detail access to are listed: error messages are detail data.
      </p>
    </div>
  );
}
