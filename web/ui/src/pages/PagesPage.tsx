import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ApiError } from '../api/client';
import type { Dist, PageStats, PagesResponse } from '../api/types';
import { AppBadge } from '../components/AppBadge';
import { RangePicker } from '../components/RangePicker';
import { useAuth } from '../auth';
import { formatDuration } from '../lib/format';
import { apiFailRate, bounceRate, errorRate, exitRate, lcpRating, MIN_SAMPLES, sortRows, viewsPerSession, type SortKey } from '../lib/pages';
import { rangeParams, rangeQuery, readRange, type RangeChoice } from '../lib/range';
import { useMicroApp } from '../lib/microapp';
import { navigate } from '../lib/route';

/** The address of a page's detail view, keeping the time range being looked at. */
const detailQuery = (p: PageStats, range: RangeChoice) => new URLSearchParams({ app: p.app, route: p.route ?? '', ...rangeQuery(range) }).toString();
const num = (n: number) => n.toLocaleString('en-US');
const percent = (v: number | undefined) => (v === undefined ? '—' : `${v}%`);
const RATING_TEXT = { good: 'Good', needs: 'Needs work', poor: 'Poor' } as const;

/** A load-time percentile. Few samples make it a rough number, so it is dimmed and says how many there were. */
function Load({ d, at }: { d: Dist; at: 'p50' | 'p95' | 'p99' }) {
  if (d.n === 0) return <>—</>;
  const few = d.n < MIN_SAMPLES;
  return (
    <span className={few ? 'muted' : undefined} title={`${at.toUpperCase()} of ${num(d.n)} ${d.n === 1 ? 'load' : 'loads'}${few ? ' (too few for a reliable number)' : ''}`}>
      {formatDuration(d[at])}
    </span>
  );
}

interface Col {
  key: SortKey;
  label: string;
  title: string;
  cell: (p: PageStats) => ReactNode;
}

const COLS: Col[] = [
  { key: 'views', label: 'Views', title: 'Page views (Google Analytics: Views; Adobe: Page Views)', cell: (p) => num(p.views) },
  { key: 'sessions', label: 'Sessions', title: 'Sessions that viewed the page (Adobe: Visits)', cell: (p) => num(p.sessions) },
  { key: 'time', label: 'Avg time on page', title: 'Time from this page to the next one, averaged. The last page of a session has no time, as in Adobe.', cell: (p) => (p.avgTimeN > 0 ? formatDuration(p.avgTimeMs) : '—') },
  { key: 'bounce', label: 'Bounce rate', title: 'Sessions that saw only this page, as a share of the sessions that started on it', cell: (p) => percent(bounceRate(p)) },
  { key: 'exit', label: 'Exit rate', title: 'Share of views after which the session ended', cell: (p) => percent(exitRate(p)) },
  { key: 'p50', label: 'Load p50', title: 'Median load time: a full page load, or a client-side page change until the view is ready', cell: (p) => <Load d={p.load} at="p50" /> },
  { key: 'p95', label: 'Load p95', title: '95 in 100 loads were faster than this', cell: (p) => <Load d={p.load} at="p95" /> },
  { key: 'p99', label: 'Load p99', title: '99 in 100 loads were faster than this', cell: (p) => <Load d={p.load} at="p99" /> },
  {
    key: 'lcp',
    label: 'LCP p75',
    title: 'Largest contentful paint at the 75th percentile, rated as Google rates Core Web Vitals (good up to 2.5 s, poor over 4 s)',
    cell: (p) => {
      const rating = lcpRating(p);
      return rating ? (
        <span className={`rate rate-${rating}`} title={`${RATING_TEXT[rating]} · ${num(p.lcp.n)} samples`}>
          {formatDuration(p.lcp.p75)}
        </span>
      ) : (
        '—'
      );
    },
  },
  { key: 'errors', label: 'Sessions with errors', title: 'Share of sessions that hit a JavaScript error on the page', cell: (p) => <span className={p.errorSessions ? 'error-text' : undefined} title={`${num(p.jsErrors)} errors`}>{percent(errorRate(p))}</span> },
  { key: 'api', label: 'API calls failed', title: 'Share of the page’s API calls that failed', cell: (p) => <span className={p.apiErrors ? 'error-text' : undefined} title={`${num(p.apiErrors)} of ${num(p.apiCalls)} calls`}>{percent(apiFailRate(p))}</span> },
];

function Tile({ label, value, hint, tone }: { label: string; value: ReactNode; hint?: string; tone?: 'bad' }) {
  return (
    <article className="kpi">
      <small>{label}</small>
      <strong className={tone ? `tone-text-${tone}` : ''}>{value}</strong>
      {hint && <em>{hint}</em>}
    </article>
  );
}

interface TableProps {
  label: string;
  rows: PageStats[];
  first: string;
  sort: { key: SortKey; dir: 'asc' | 'desc' };
  onSort: (k: SortKey) => void;
  firstCell: (p: PageStats) => ReactNode;
  empty: string;
}

function StatsTable({ label, rows, first, sort, onSort, firstCell, empty }: TableProps) {
  const sorted = useMemo(() => sortRows(rows, sort.key, sort.dir), [rows, sort]);
  const th = (key: SortKey, text: string, title?: string) => (
    <th scope="col" aria-sort={sort.key === key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : undefined} title={title}>
      <button type="button" className="th-sort" onClick={() => onSort(key)}>
        {text}
        <span aria-hidden="true">{sort.key === key ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : ''}</span>
      </button>
    </th>
  );
  if (rows.length === 0) return <p className="muted pad">{empty}</p>;
  return (
    <div className="table-wrap">
      <table className="results pages-table" aria-label={label}>
        <thead>
          <tr>
            {th('page', first)}
            {COLS.map((c) => th(c.key, c.label, c.title))}
          </tr>
        </thead>
        <tbody>
          {sorted.map((p) => (
            <tr key={`${p.app}|${p.route ?? ''}`}>
              <th scope="row">{firstCell(p)}</th>
              {COLS.map((c) => (
                <td key={c.key}>{c.cell(p)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Pages: how each frontend page performs and is used. The numbers are the ones Google Analytics
 * and Adobe Analytics report for pages (views, sessions, time on page, bounce and exit rate) next to the speed numbers
 * developers want: load time at p50, p95 and p99 and the Core Web Vitals.
 */
export function PagesPage({ params }: { params: URLSearchParams }) {
  const { api } = useAuth();
  const choice = readRange(params);
  const app = useMicroApp(params);
  const dates = useMemo(() => rangeParams(choice.range, choice.from, choice.to), [choice.range, choice.from, choice.to]);
  const [data, setData] = useState<PagesResponse | undefined>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [find, setFind] = useState('');
  const [sort, setSort] = useState<{ key: SortKey; dir: 'asc' | 'desc' }>({ key: 'views', dir: 'desc' });

  const setParam = (patch: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) (v ? next.set(k, v) : next.delete(k));
    navigate(`/pages?${next}`);
  };

  useEffect(() => {
    const ac = new AbortController();
    setLoading(true);
    setError('');
    api
      .getPages({ ...dates, ...(app ? { app } : {}) }, ac.signal)
      .then(setData)
      .catch((e: unknown) => {
        if ((e as Error).name !== 'AbortError') setError(e instanceof ApiError ? e.message : 'Could not load the page analytics.');
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false);
      });
    return () => ac.abort();
  }, [api, dates, app]);

  const onSort = (key: SortKey) => setSort((s) => (s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: key === 'page' ? 'asc' : 'desc' }));
  const pages = useMemo(() => (data?.pages ?? []).filter((p) => !find.trim() || (p.route ?? '').toLowerCase().includes(find.trim().toLowerCase())), [data, find]);
  const total = data?.total;

  return (
    <div>
      <div className="catalog-head">
        <div>
          <h1>Pages</h1>
          <p className="muted small">How each page is used and how fast it loads, with the application each belongs to. {app ? <>Showing <b>{app}</b> only. </> : null}Times and rates cover the time range at the top right (the past 7 days by default).</p>
        </div>
        <div className="hm-controls"><RangePicker value={choice} onChange={setParam} /></div>
      </div>

      <form className="filters-bar" role="search" aria-label="Page filters" onSubmit={(e) => e.preventDefault()}>
        <label className="grow">
          Find a page
          <input type="search" value={find} onChange={(e) => setFind(e.target.value)} placeholder="/checkout" autoComplete="off" />
        </label>
        <button type="button" className="ghost" onClick={() => { setFind(''); navigate('/pages'); }} disabled={choice.range === '7d' && !find}>
          Reset
        </button>
      </form>

      <div aria-live="polite">{error && <p role="alert" className="error">{error}</p>}</div>
      {loading && !data && <p className="muted">Loading…</p>}

      {total && total.views > 0 && (
        <section className="kpis" aria-label="Totals" aria-live="polite">
          <Tile label="Page views" value={num(total.views)} hint={`${num(total.sessions)} ${total.sessions === 1 ? 'session' : 'sessions'} · ${viewsPerSession(total) ?? '—'} ${viewsPerSession(total) === 1 ? 'view' : 'views'} each`} />
          <Tile label="Load time p95" value={total.load.n ? formatDuration(total.load.p95) : '—'} hint={total.load.n ? `p50 ${formatDuration(total.load.p50)}` : 'no loads recorded'} />
          <Tile label="Load time p99" value={total.load.n ? formatDuration(total.load.p99) : '—'} hint={total.load.n ? `${num(total.load.n)} loads` : undefined} />
          <Tile label="Bounce rate" value={percent(bounceRate(total))} hint="sessions that saw one page" />
          <Tile label="Sessions with errors" value={percent(errorRate(total))} tone={total.errorSessions ? 'bad' : undefined} hint={`${num(total.jsErrors)} JavaScript ${total.jsErrors === 1 ? 'error' : 'errors'}`} />
        </section>
      )}

      <section className="panel table-card">
        <h2>
          Pages <small className="muted">{pages.length ? `· ${pages.length}` : ''}</small>
        </h2>
        <StatsTable
          label="Pages"
          rows={pages}
          first="Page"
          sort={sort}
          onSort={onSort}
          empty={loading ? 'Loading…' : find ? 'No page matches that search.' : 'No pages to show.'}
          firstCell={(p) => (
            <>
              <a className="mono" href={`#/pages/detail?${detailQuery(p, choice)}`} aria-label={`Open page ${p.route} of ${p.app}`}>{p.route}</a>{!app && <> <AppBadge app={p.app} /></>} {/* every row is the picked micro app: the badge would only repeat it */}
            </>
          )}
        />
      </section>

      <details className="panel metric-notes">
        <summary>How these are measured</summary>
        <dl>
          <dt>Views and sessions</dt>
          <dd>A view is one navigation to the page. A session counts once however many times it viewed the page. Google Analytics calls these Views and Sessions; Adobe Analytics calls them Page Views and Visits.</dd>
          <dt>Avg time on page</dt>
          <dd>The time until the next page in the same session. A gap of over 30 minutes is not counted, and the last page of a session has no time (Adobe does the same).</dd>
          <dt>Bounce rate and exit rate</dt>
          <dd>Bounce rate is the sessions that saw only this page divided by the sessions that started on it. Exit rate is the views that ended the session divided by all views of the page.</dd>
          <dt>Load p50, p95, p99</dt>
          <dd>How long pages took to load: the browser's load event for a page opened directly, and the time until the view is drawn and its API calls are done for a client-side page change. A p95 of 3 s means 95 loads in 100 were faster than 3 s. Numbers from fewer than {MIN_SAMPLES} loads are dimmed.</dd>
          <dt>LCP p75</dt>
          <dd>Largest contentful paint (when the main content appeared, for pages opened directly) at the 75th percentile, which is how Google rates Core Web Vitals: good up to 2.5 s, poor over 4 s.</dd>
          <dt>Sessions with errors, API calls failed</dt>
          <dd>The share of sessions that hit a JavaScript error on the page, and the share of the page's API calls that failed (5xx or no answer).</dd>
        </dl>
      </details>
    </div>
  );
}
