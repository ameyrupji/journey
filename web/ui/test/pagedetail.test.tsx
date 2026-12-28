import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { PageDim, TimelineEvent } from '../src/api/types';
import { slowestGroup } from '../src/lib/pagedetail';
import { parseHash, menuPath } from '../src/lib/route';
import type { FixtureSession } from '../src/mock/fixtures';
import { mockPageDetail } from '../src/mock/pagedetail';
import { PageDetailPage } from '../src/pages/PageDetailPage';
import { PagesPage } from '../src/pages/PagesPage';
import { admin, renderAuthed, viewer } from './helpers';

const ev = (ts: number, type: TimelineEvent['type'], name: string, extra: Partial<TimelineEvent> = {}): TimelineEvent => ({ ts, type, app: 'shop', name, severity: 'info', ...extra });
const nav = (ts: number, route: string) => ev(ts, 'nav', 'route_change', { attrs: { route } });
const start = (ts: number, browser: string, device: string, os: string) => ev(ts, 'ui', 'session.start', { attrs: { browser, device, os } });
const call = (ts: number, path: string, ms: number, severity: 'info' | 'error' = 'info') => ev(ts, 'trace', 'http.request', { durationMs: ms, severity, attrs: { method: 'GET', path } });
const load = (ts: number, ms: number) => ev(ts, 'metric', 'web.page_load', { durationMs: ms });
const session = (id: string, events: TimelineEvent[]): FixtureSession => ({ summary: { sessionId: id } as FixtureSession['summary'], events } as FixtureSession);

const lcp = (ts: number, ms: number, element: string) => ev(ts, 'metric', 'web.lcp', { durationMs: ms, attrs: { element, elementTag: element.split('.').pop()!.split('#')[0], lcpUrl: 'https://cdn.example.com/hero.jpg' } });
const cls = (ts: number, value: number, shiftElement: string) => ev(ts, 'metric', 'web.cls', { durationMs: value * 1000, attrs: { value, shiftElement } });

const T = 5_000_000;
const sessions = [
  session('a', [start(T, 'Chrome', 'Desktop', 'Mac OS X'), nav(T + 10, '/cart'), load(T + 20, 400), call(T + 30, '/api/cart', 120), lcp(T + 40, 700, 'main#app > h1.title')]),
  session('b', [start(T + 1000, 'Safari', 'Mobile', 'iOS'), nav(T + 1010, '/cart'), load(T + 1020, 2400), call(T + 1030, '/api/cart', 900, 'error'), call(T + 1040, '/api/recs', 300), ev(T + 1050, 'metric', 'web.longtask', { durationMs: 180 }), lcp(T + 1060, 3400, 'main#app > section.hero > img.banner'), cls(T + 1070, 0.3, 'div#ad-slot')]),
  session('c', [start(T + 2000, 'Chrome', 'Mobile', 'Android'), nav(T + 2010, '/cart'), load(T + 2020, 1800), ev(T + 2030, 'error', 'js.error', { severity: 'error' }), lcp(T + 2040, 4200, 'main#app > section.hero > img.banner'), cls(T + 2050, 0.1, 'div#ad-slot')]),
  session('d', [nav(T + 3000, '/home')]), // never saw /cart
];

describe('mockPageDetail (the same shape as the query API)', () => {
  const d = mockPageDetail(sessions, 'shop', '/cart', 0, T + 100_000, true)!;
  it('lists only the sessions that viewed the page, newest first, with their load time and errors', () => {
    expect(d.sessions.map((s) => s.sessionId)).toEqual(['c', 'b', 'a']);
    expect(d.sessions[0]).toMatchObject({ loadMs: 1800, loadN: 1, jsErrors: 1, apiFailed: 0, browser: 'Chrome', device: 'Mobile' });
    expect(d.sessions[1]).toMatchObject({ apiFailed: 1, loadMs: 2400 });
  });
  it('splits the page by device, browser and operating system', () => {
    expect(d.devices!.map((x) => [x.name, x.sessions])).toEqual([['Mobile', 2], ['Desktop', 1]]);
    expect(d.browsers!.map((x) => [x.name, x.sessions])).toEqual([['Chrome', 2], ['Safari', 1]]);
    expect(d.oses!).toHaveLength(3);
    const mobile = d.devices!.find((x) => x.name === 'Mobile')!;
    expect(mobile.load).toMatchObject({ n: 2, p95: 2400 }); // slower than desktop
    expect(d.devices!.find((x) => x.name === 'Desktop')!.load.p95).toBe(400);
    expect(mobile).toMatchObject({ errorSessions: 1, apiCalls: 2, apiErrors: 1 });
  });
  it('ranks API calls by p95, so the slow ones are on top', () => {
    expect(d.apis!.map((a) => [a.path, a.calls, a.p95Ms])).toEqual([['/api/cart', 2, 900], ['/api/recs', 1, 300]]);
    expect(d.apis![0]).toMatchObject({ errors: 1, totalMs: 1020 });
  });
  it('counts long tasks, and holds back the detail from a caller without access', () => {
    expect(d.longTasks).toMatchObject({ count: 1, sessions: 1, totalMs: 180 });
    const skeleton = mockPageDetail(sessions, 'shop', '/cart', 0, T + 100_000, false)!;
    expect(skeleton.detail).toBe(false);
    expect(skeleton.apis).toBeUndefined();
    expect(skeleton.devices).toBeUndefined();
    expect(skeleton.sessions[0]!.browser).toBeUndefined();
    expect(skeleton.longTasks.count).toBe(1); // a count of long tasks is not detail
  });
  it('names the element that was the largest paint, slowest first, and the element that moved', () => {
    expect(d.elements!.map((e) => [e.element, e.count, e.slow])).toEqual([['main#app > section.hero > img.banner', 2, 2], ['main#app > h1.title', 1, 0]]);
    expect(d.elements![0]).toMatchObject({ p50Ms: 3400, p75Ms: 4200, url: 'https://cdn.example.com/hero.jpg' });
    expect(d.shifts).toEqual([{ element: 'div#ad-slot', count: 2, p75: 0.3, worst: 0.3 }]);
    const skeleton = mockPageDetail(sessions, 'shop', '/cart', 0, T + 100_000, false)!;
    expect(skeleton.elements).toBeUndefined(); // an element is detail data
    expect(skeleton.shifts).toBeUndefined();
  });
  it('has nothing for a page that was not viewed', () => {
    expect(mockPageDetail(sessions, 'shop', '/nope', 0, T + 100_000, true)).toBeUndefined();
  });
});

describe('slowestGroup', () => {
  const dim = (name: string, p95: number, n = 50): PageDim => ({ name, sessions: n, views: n, load: { n, p50: p95 / 2, p75: p95, p95, p99: p95 }, lcp: { n: 0, p50: 0, p75: 0, p95: 0, p99: 0 }, errorSessions: 0, apiCalls: 0, apiErrors: 0 });
  it('says which group is slowest and by how much', () => {
    expect(slowestGroup([dim('Desktop', 1000), dim('Mobile', 2500)], 'device')).toBe("Mobile is the slowest device: its p95 load is 2.5× Desktop's.");
  });
  it('says so when no group stands out, and says nothing without a fair comparison', () => {
    expect(slowestGroup([dim('A', 1000), dim('B', 1100)], 'browser')).toBe('No browser is much slower than another.');
    expect(slowestGroup([dim('Desktop', 1000)], 'device')).toBeUndefined(); // one group
    expect(slowestGroup([dim('Desktop', 1000), dim('Mobile', 5000, 3)], 'device')).toBeUndefined(); // too few loads on one
    expect(slowestGroup([dim('Desktop', 1000), dim('Unknown', 5000)], 'device')).toBeUndefined(); // "Unknown" is not a group to blame
    expect(slowestGroup(undefined, 'device')).toBeUndefined();
  });
});

describe('Page detail page', () => {
  const params = (app = 'claims', route = '/claims') => new URLSearchParams({ app, route });

  it('shows the phases, slow API calls, devices, browsers, systems and the sessions, each a click from its replay', async () => {
    renderAuthed(<PageDetailPage params={params()} />, admin());
    expect(await screen.findByRole('table', { name: 'Load phases' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Where the time goes' })).toBeInTheDocument();
    for (const name of ['Devices', 'Browsers', 'Operating systems']) expect(screen.getByRole('table', { name })).toBeInTheDocument();
    const sessionsTable = await screen.findByRole('table', { name: 'Sessions that viewed this page' });
    const links = within(sessionsTable).getAllByRole('link', { name: /^s-/ });
    expect(links.length).toBeGreaterThan(0);
    expect(links[0]).toHaveAttribute('href', expect.stringMatching(/^#\/sessions\/s-/));
    expect(within(sessionsTable).getAllByRole('link', { name: /^Play session/ }).length).toBe(links.length);
    expect(screen.getByRole('link', { name: '← Pages' })).toHaveAttribute('href', expect.stringContaining('#/pages?'));
  });

  it('shows which element is slow to render, with a plain-words summary of the worst one', async () => {
    renderAuthed(<PageDetailPage params={params('shell', '/')} />, admin());
    expect(await screen.findByRole('heading', { name: 'What is slow to render' })).toBeInTheDocument();
    const table = screen.getByRole('table', { name: 'Slowest elements to render' });
    expect(within(table).getByText('main#app > section.hero > img.banner')).toBeInTheDocument(); // the fixture's slow LCP element (3.1 s)
    expect(screen.getByRole('status')).toHaveTextContent(/is the slowest-rendering element/);
  });

  it('holds back API calls and the browser and device split from someone without access to the app', async () => {
    renderAuthed(<PageDetailPage params={params()} />, viewer());
    expect(await screen.findByRole('table', { name: 'Load phases' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(/need access to the claims app/);
    expect(screen.queryByRole('table', { name: 'Devices' })).not.toBeInTheDocument();
    expect(screen.queryByRole('table', { name: 'API calls from this page' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'What is slow to render' })).not.toBeInTheDocument();
    expect(await screen.findByRole('table', { name: 'Sessions that viewed this page' })).toBeInTheDocument(); // the session list is not detail
  });

  it('says so for a page with no views', async () => {
    renderAuthed(<PageDetailPage params={params('claims', '/not-a-page')} />, admin());
    expect(await screen.findByRole('alert')).toHaveTextContent(/no views in these dates/);
  });
});

describe('opening a page', () => {
  it('the Pages table links each page to its detail, keeping the app', async () => {
    renderAuthed(<PagesPage params={new URLSearchParams()} />, admin());
    const table = await screen.findByRole('table', { name: 'Pages' });
    const link = within(table).getAllByRole('link', { name: /^Open page/ })[0]!;
    const href = link.getAttribute('href')!;
    expect(href).toMatch(/^#\/pages\/detail\?/);
    const r = parseHash(href);
    expect(r.name).toBe('pageDetail');
    expect(r.name === 'pageDetail' && r.params.get('route')).toMatch(/^\//);
    expect(menuPath(r)).toBe('/pages'); // Pages stays highlighted in the menu
  });
});
