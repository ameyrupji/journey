import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { PageStats, TimelineEvent } from '../src/api/types';
import type { FixtureSession } from '../src/mock/fixtures';
import { apiFailRate, bounceRate, errorRate, exitRate, lcpRating, pct, sortRows, viewsPerSession } from '../src/lib/pages';
import { mockPages } from '../src/mock/pages';
import { PagesPage } from '../src/pages/PagesPage';
import { renderAuthed } from './helpers';

const d0 = { n: 0, p50: 0, p75: 0, p95: 0, p99: 0 };
const page = (o: Partial<PageStats>): PageStats => ({
  app: 'shop', route: '/x', views: 0, sessions: 0, entries: 0, exits: 0, bounces: 0, avgTimeN: 0, avgTimeMs: 0,
  load: d0, ttfb: d0, fcp: d0, lcp: d0, cls: d0, jsErrors: 0, errorSessions: 0, apiCalls: 0, apiErrors: 0, apiP95Ms: 0, clicks: 0, ...o,
});

describe('page metric formulas', () => {
  it('compute the rates the way Adobe and Google define them', () => {
    const p = page({ views: 20, sessions: 10, entries: 8, exits: 5, bounces: 2, errorSessions: 1, apiCalls: 40, apiErrors: 3 });
    expect(bounceRate(p)).toBe(25); // 2 of the 8 sessions that started here
    expect(exitRate(p)).toBe(25); // 5 of 20 views ended a session
    expect(errorRate(p)).toBe(10);
    expect(apiFailRate(p)).toBe(7.5);
    expect(viewsPerSession(p)).toBe(2);
  });
  it('give nothing, not 0 or NaN, when there is nothing to divide by', () => {
    const p = page({});
    expect([bounceRate(p), exitRate(p), errorRate(p), apiFailRate(p), viewsPerSession(p), pct(1, 0)]).toEqual([undefined, undefined, undefined, undefined, undefined, undefined]);
    expect(lcpRating(p)).toBeUndefined();
  });
  it('rate LCP at the 75th percentile with Googles limits', () => {
    const lcp = (p75: number) => page({ lcp: { n: 50, p50: 0, p75, p95: 0, p99: 0 } });
    expect([lcpRating(lcp(2500)), lcpRating(lcp(2501)), lcpRating(lcp(4000)), lcpRating(lcp(4001))]).toEqual(['good', 'needs', 'needs', 'poor']);
  });
  it('sort by a column with the empty rows last whichever way it goes', () => {
    const rows = [page({ route: '/a', views: 5 }), page({ route: '/b', views: 9, bounces: 1, entries: 2 }), page({ route: '/c', views: 7, bounces: 1, entries: 4 })];
    expect(sortRows(rows, 'views', 'desc').map((r) => r.route)).toEqual(['/b', '/c', '/a']);
    expect(sortRows(rows, 'bounce', 'desc').map((r) => r.route)).toEqual(['/b', '/c', '/a']); // 50% then 25%, /a has no entries so it is last
    expect(sortRows(rows, 'bounce', 'asc').map((r) => r.route)).toEqual(['/c', '/b', '/a']);
    expect(sortRows(rows, 'page', 'asc').map((r) => r.route)).toEqual(['/a', '/b', '/c']);
  });
});

const ev = (ts: number, type: TimelineEvent['type'], name: string, extra: Partial<TimelineEvent> = {}): TimelineEvent => ({ ts, type, app: 'shop', name, severity: 'info', ...extra });
const nav = (ts: number, route: string, app = 'shop') => ev(ts, 'nav', 'route_change', { app, attrs: { route } });
const session = (id: string, events: TimelineEvent[]): FixtureSession => ({ summary: { sessionId: id } as FixtureSession['summary'], events } as FixtureSession);

describe('mockPages (the same maths as the query API)', () => {
  const T = 1_000_000;
  const sessions = [
    // s1: / (10 s) -> /cart (5 s) -> /pay (last page). One slow route load on /cart.
    session('s1', [nav(T, '/'), ev(T + 100, 'metric', 'web.page_load', { durationMs: 800 }), nav(T + 10_000, '/cart'), ev(T + 10_050, 'metric', 'web.route_load', { durationMs: 300 }), nav(T + 15_000, '/pay'), ev(T + 15_100, 'error', 'js.error', { severity: 'error' })]),
    // s2: only /  -> a bounce
    session('s2', [nav(T + 20_000, '/'), ev(T + 20_100, 'metric', 'web.page_load', { durationMs: 1200 })]),
    // s3: / then /cart, with a failed API call on /cart
    session('s3', [nav(T + 30_000, '/'), nav(T + 50_000, '/cart'), ev(T + 50_100, 'trace', 'http.request', { severity: 'error', durationMs: 90 })]),
  ];
  const res = mockPages(sessions, T - 1, T + 100_000, undefined);
  const get = (route: string) => res.pages.find((p) => p.route === route)!;

  it('counts views, sessions, entries, exits and bounces from the navigation order', () => {
    expect(get('/')).toMatchObject({ views: 3, sessions: 3, entries: 3, exits: 1, bounces: 1 }); // s2 only saw "/"
    expect(get('/cart')).toMatchObject({ views: 2, sessions: 2, entries: 0, exits: 1, bounces: 0 }); // s3 ended on /cart
    expect(get('/pay')).toMatchObject({ views: 1, exits: 1 });
  });
  it('measures time on page to the next page, and not on the last one', () => {
    expect(get('/')).toMatchObject({ avgTimeN: 2, avgTimeMs: 15_000 }); // s1 10 s, s3 20 s; s2 was the last page
    expect(get('/pay').avgTimeN).toBe(0);
  });
  it('attributes loads, errors and API calls to the page they happened on', () => {
    expect(get('/').load).toMatchObject({ n: 2, p50: 800, p99: 1200 });
    expect(get('/cart').load).toMatchObject({ n: 1, p50: 300 });
    expect(get('/pay')).toMatchObject({ jsErrors: 1, errorSessions: 1 });
    expect(get('/cart')).toMatchObject({ apiCalls: 1, apiErrors: 1 });
  });
  it('rolls the pages up per app and in total, and honours the app filter', () => {
    expect(res.apps).toHaveLength(1);
    expect(res.apps[0]).toMatchObject({ app: 'shop', views: 6, sessions: 3 }); // sessions are not double counted
    expect(res.total).toMatchObject({ views: 6, sessions: 3 });
    const other = mockPages(sessions, T - 1, T + 100_000, 'nope');
    expect(other.pages).toEqual([]);
    expect(other.total?.views).toBe(0);
  });
  it('only counts events inside the dates', () => {
    expect(mockPages(sessions, T + 25_000, T + 100_000, undefined).total?.views).toBe(2); // s3 only: its two page views
  });
});

describe('Pages page', () => {
  it('shows the totals and one table of pages, with the load percentiles, and lets you sort', async () => {
    renderAuthed(<PagesPage params={new URLSearchParams()} />);
    const pages = await screen.findByRole('table', { name: 'Pages' });
    const heads = within(pages).getAllByRole('columnheader').map((h) => h.textContent?.replace(/[▲▼]/g, '').trim());
    expect(heads).toEqual(['Page', 'Views', 'Sessions', 'Avg time on page', 'Bounce rate', 'Exit rate', 'Load p50', 'Load p95', 'Load p99', 'LCP p75', 'Sessions with errors', 'API calls failed']);
    const totals = await screen.findByRole('region', { name: 'Totals' });
    expect(within(totals).getByText('Page views')).toBeInTheDocument();
    expect(within(totals).getByText('Load time p95')).toBeInTheDocument();
    expect(within(totals).getByText('Load time p99')).toBeInTheDocument();
    expect(within(pages).getAllByRole('row').length).toBeGreaterThan(2);
    const user = userEvent.setup();
    await user.click(within(pages).getByRole('button', { name: /^Views/ }));
    expect(within(pages).getByRole('columnheader', { name: /^Views/ })).toHaveAttribute('aria-sort', 'ascending'); // it was already descending by default
    await user.click(within(pages).getByRole('button', { name: /^Page/ }));
    expect(within(pages).getByRole('columnheader', { name: /^Page/ })).toHaveAttribute('aria-sort', 'ascending');
  });

  it('has no application grid and no application filter, and shows the application as a pill on each page', async () => {
    renderAuthed(<PagesPage params={new URLSearchParams()} />);
    const pages = await screen.findByRole('table', { name: 'Pages' });
    expect(screen.queryByRole('table', { name: 'Applications' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Applications' })).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Application' })).not.toBeInTheDocument();
    const firstRow = within(pages).getAllByRole('row')[1]!;
    const pill = firstRow.querySelector('th .badge');
    expect(pill).not.toBeNull(); // the pill next to the page name
    expect(pill!.textContent).toMatch(/\S/);
  });

  it('lists only the pages of the micro app picked in the menu, and says so; all of them when none is picked', async () => {
    const apps = (t: HTMLElement) => [...t.querySelectorAll('tbody th .badge')].map((b) => b.textContent);
    const linkedApps = (t: HTMLElement) => [...t.querySelectorAll('tbody th a')].map((a) => /of (\S+)$/.exec(a.getAttribute('aria-label') ?? '')?.[1]);
    const all = renderAuthed(<PagesPage params={new URLSearchParams()} />);
    const everything = apps(await screen.findByRole('table', { name: 'Pages' }));
    expect(new Set(everything).size).toBeGreaterThan(1); // the fixtures have pages of several micro apps
    expect(screen.queryByText(/Showing .* only/)).not.toBeInTheDocument();
    all.unmount();
    renderAuthed(<PagesPage params={new URLSearchParams('app=shell')} />);
    const table = await screen.findByRole('table', { name: 'Pages' });
    expect(screen.getByText(/Showing/)).toHaveTextContent('Showing shell only');
    expect([...new Set(linkedApps(table))]).toEqual(['shell']); // every row is a page of shell
    expect(linkedApps(table).length).toBeLessThan(everything.length);
    expect(apps(table)).toEqual([]); // and the badge that says so is not repeated on every row
  });

  it('finds a page by name', async () => {
    const user = userEvent.setup();
    renderAuthed(<PagesPage params={new URLSearchParams()} />);
    await screen.findByRole('table', { name: 'Pages' });
    await user.type(screen.getByLabelText('Find a page'), '/zzz-not-a-page');
    expect(await screen.findByText('No page matches that search.')).toBeInTheDocument();
  });

  it('explains how the numbers are measured', async () => {
    renderAuthed(<PagesPage params={new URLSearchParams()} />);
    await screen.findByRole('table', { name: 'Pages' });
    const notes = document.querySelector('.metric-notes')!;
    expect(notes.textContent).toMatch(/Bounce rate is the sessions that saw only this page/);
    expect(notes.textContent).toMatch(/Adobe/);
    expect(notes.textContent).toMatch(/Core Web Vitals/);
    await waitFor(() => expect(notes).toBeInTheDocument());
  });
});
