import type { Issue, IssueState, IssueDetail, IssueOccurrence, IssueSourceSetting, IssuesResponse, PerfPoint, PerfRelease, PerformanceResponse } from '../api/types';

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

interface Seed extends Omit<Issue, 'state' | 'regressed' | 'firstSeen' | 'lastSeen' | 'closedAt' | 'closedBy' | 'ignoredAt' | 'ignoredBy'> {
  /** Hours before the end of the period the issue first and last happened. */
  first: number;
  last: number;
  /** The release it showed up in. */
  release: string;
}

/** Issues like the ones the demo apps raise, oldest first (that is how they are numbered). */
const SEEDS: Seed[] = [
  { number: 1, title: 'Checkout failed with HTTP 503', source: 'javascript', app: 'checkout', occurrences: 36, sessions: 35, first: 600, last: 5, release: '2.4.0' },
  { number: 2, title: 'POST /api/checkout failed with 503', source: 'api', app: 'checkout', occurrences: 18, sessions: 18, first: 580, last: 5, release: '2.4.0' },
  { number: 3, title: 'POST /api/checkout failed: internal error', source: 'backend', app: 'checkout', occurrences: 14, sessions: 14, first: 580, last: 6, release: '2.4.0' },
  { number: 4, title: "TypeError: Cannot read properties of undefined (reading 'price')", source: 'javascript', app: 'catalog', occurrences: 16, sessions: 16, first: 200, last: 80, release: '2.4.1' },
  { number: 5, title: 'ReferenceError: promoCode is not defined', source: 'javascript', app: 'checkout', occurrences: 7, sessions: 7, first: 400, last: 30, release: '2.4.0' },
  { number: 6, title: 'GET /api/recommendations failed with 503', source: 'api', app: 'catalog', occurrences: 12, sessions: 12, first: 500, last: 20, release: '2.4.0' },
];

const STATE = new Map<number, { state: IssueState; at?: number; by?: string }>();
/** Which kinds of error are issues, per suite. */
const SOURCES = new Map<string, IssueSourceSetting>([['maple-market', { suite: 'maple-market', javascript: true, api: true, backend: true }]]);

/** Which kinds of error are captured at all, per suite. */
const CAPTURE = new Map<string, IssueSourceSetting>([['maple-market', { suite: 'maple-market', javascript: true, api: true, backend: true }]]);

export function mockErrorCapture(): { suites: IssueSourceSetting[] } {
  return { suites: [...CAPTURE.values()] };
}
export function setMockErrorCapture(suite: string, change: Partial<IssueSourceSetting>, by: string | undefined): IssueSourceSetting | undefined {
  const cur = CAPTURE.get(suite);
  if (!cur) return undefined;
  const next = { ...cur, ...change, suite, updatedBy: by, updatedAt: Date.now() };
  CAPTURE.set(suite, next);
  return next;
}

export function resetMockIssues(): void {
  STATE.clear();
  CAPTURE.set('maple-market', { suite: 'maple-market', javascript: true, api: true, backend: true });
  SOURCES.set('maple-market', { suite: 'maple-market', javascript: true, api: true, backend: true });
}

const view = (s: Seed, to: number): Issue => {
  const st = STATE.get(s.number);
  const { first, last, release: _release, ...rest } = s;
  void _release;
  const lastSeen = to - last * HOUR;
  const base = { ...rest, firstSeen: to - first * HOUR, lastSeen };
  if (st?.state === 'ignored') return { ...base, state: 'ignored', regressed: false, ignoredAt: st.at, ignoredBy: st.by };
  const regressed = st?.state === 'closed' && lastSeen > (st.at ?? 0);
  if (st?.state === 'closed') return { ...base, state: regressed ? 'open' : 'closed', regressed, closedAt: st.at, closedBy: st.by };
  return { ...base, state: 'open', regressed: false };
};

export function mockSources(): { suites: IssueSourceSetting[] } {
  return { suites: [...SOURCES.values()] };
}
export function setMockSources(suite: string, change: Partial<IssueSourceSetting>, by: string | undefined): IssueSourceSetting | undefined {
  const cur = SOURCES.get(suite);
  if (!cur) return undefined;
  const next = { ...cur, ...change, suite, updatedBy: by, updatedAt: Date.now() };
  SOURCES.set(suite, next);
  return next;
}

const allowed = (s: Seed, detail: string[]) => detail.includes('*') || detail.includes(s.app);
const sourceOn = (s: Seed) => SOURCES.get('maple-market')![s.source];

export function mockIssues(q: URLSearchParams, detail: string[], now = Date.now()): IssuesResponse | { error: string } {
  const to = Number(q.get('to')) || now;
  const from = Number(q.get('from')) || to - 7 * DAY;
  const state = q.get('state') ?? 'open';
  const sort = q.get('sort') ?? 'recent';
  if (!['open', 'closed', 'ignored', 'all'].includes(state)) return { error: 'state must be open, closed, ignored or all' };
  const needle = (q.get('q') ?? '').toLowerCase().replace(/^#/, '');
  const list = SEEDS.filter((s) => allowed(s, detail) && sourceOn(s) && to - s.last * HOUR >= from && (!q.get('source') || s.source === q.get('source')) && (!q.get('app') || s.app === q.get('app')))
    .map((s) => view(s, to))
    .filter((i) => !needle || i.title.toLowerCase().includes(needle) || String(i.number) === needle);
  const counts = { open: list.filter((i) => i.state === 'open').length, closed: list.filter((i) => i.state === 'closed').length, ignored: list.filter((i) => i.state === 'ignored').length };
  const shown = list.filter((i) => state === 'all' || i.state === state);
  shown.sort(sort === 'frequent' ? (a, b) => b.occurrences - a.occurrences || a.number - b.number : sort === 'newest' ? (a, b) => b.number - a.number : (a, b) => b.lastSeen - a.lastSeen || a.number - b.number);
  return { from, to, issues: shown, counts };
}

export function mockIssue(n: number, q: URLSearchParams, detail: string[], now = Date.now()): IssueDetail | undefined {
  const s = SEEDS.find((x) => x.number === n);
  if (!s || !allowed(s, detail)) return undefined;
  const to = Number(q.get('to')) || now;
  const from = Number(q.get('from')) || to - 14 * DAY;
  const bucket = to - from <= 72 * HOUR ? 'hour' : 'day';
  const every = bucket === 'hour' ? HOUR : DAY;
  const buckets: IssueDetail['buckets'] = [];
  const lastAt = to - s.last * HOUR;
  const firstAt = to - s.first * HOUR;
  const span = Math.max(1, Math.round((lastAt - firstAt) / every));
  for (let t = Math.floor(from / every) * every; t < to; t += every) buckets.push({ at: t, sessions: t + every > firstAt && t <= lastAt ? Math.max(0, Math.round(s.occurrences / span)) : 0 });
  const all = mockEvents(s, to);
  const deploys = [{ release: '2.4.1', firstSeen: from + Math.round((to - from) * 0.5) }];
  return { from, to, bucket, issue: view(s, to), buckets, recent: all.slice(0, 10), recentMore: all.length > 10, deploys, releases: [{ release: s.release, firstSeen: firstAt, occurrences: s.occurrences, sessions: s.sessions }] };
}

/** The events of an issue, newest first: one per occurrence, up to 25. */
function mockEvents(s: Seed, to: number): IssueOccurrence[] {
  const lastAt = to - s.last * HOUR;
  return Array.from({ length: Math.min(25, s.occurrences) }, (_, k) => ({
    at: lastAt - k * 3 * HOUR, sessionId: `sess-${s.number}-${k + 1}`, route: s.app === 'shell' ? '/' : `/${s.app}`, release: s.release, browser: k % 2 ? 'Safari' : 'Google Chrome', device: k % 3 ? 'Desktop' : 'Mobile',
  }));
}

export function mockIssueEvents(n: number, q: URLSearchParams, detail: string[], now = Date.now()): { events: IssueOccurrence[]; more: boolean; offset: number } | undefined {
  const s = SEEDS.find((x) => x.number === n);
  if (!s || !allowed(s, detail)) return undefined;
  const limit = Math.min(Math.max(Number(q.get('limit')) || 10, 1), 50);
  const offset = Math.max(Number(q.get('offset')) || 0, 0);
  const all = mockEvents(s, Number(q.get('to')) || now);
  return { events: all.slice(offset, offset + limit), more: offset + limit < all.length, offset };
}

export function setMockIssueState(n: number, state: IssueState, by: string | undefined, detail: string[]): { number: number; state: IssueState; closedAt?: number; closedBy?: string; ignoredAt?: number; ignoredBy?: string } | undefined {
  const s = SEEDS.find((x) => x.number === n);
  if (!s || !allowed(s, detail)) return undefined;
  STATE.set(n, { state, at: Date.now(), by });
  return { number: n, state, ...(state === 'closed' ? { closedAt: Date.now(), closedBy: by } : {}), ...(state === 'ignored' ? { ignoredAt: Date.now(), ignoredBy: by } : {}) };
}

/** How each micro app compares with the whole: checkout is the slowest, catalog the quickest, and a share of the sessions each. In name order, as the API lists them. */
const APP_SHARE: Record<string, { k: number; n: number }> = { catalog: { k: 0.8, n: 0.7 }, checkout: { k: 1.45, n: 0.4 }, shell: { k: 1, n: 1 } };

/** Three releases over the period, the middle one slower and flakier (a regression) and the last one a fix. */
export function mockPerformance(from: number, to: number, bucket: 'hour' | 'day', app = ''): PerformanceResponse {
  const share = app ? APP_SHARE[app] ?? { k: 1, n: 0 } : { k: 1, n: 1 };
  const every = bucket === 'hour' ? HOUR : DAY;
  const deploys = [{ release: '2.4.0', at: from - 10 * DAY, k: 1, e: 1 }, { release: '2.4.1', at: from + Math.round((to - from) * 0.4), k: 1.3, e: 1.9 }, { release: '2.4.2', at: from + Math.round((to - from) * 0.75), k: 0.82, e: 0.7 }];
  const stats = (k0: number, e: number, sessions0: number, a = share) => {
    const k = k0 * a.k;
    const sessions = Math.round(sessions0 * a.n);
    return {
    sessions, loadP50: Math.round(1500 * k), loadP95: Math.round(3300 * k), lcpP75: Math.round(1800 * k), fcpP75: Math.round(950 * k), ttfbP75: Math.round(250 * k),
    apiCalls: sessions * 3, apiErrors: Math.round(sessions * 3 * 0.022 * e), apiP95: Math.round(620 * k), serverP95: Math.round(380 * k), errorSessions: Math.round(sessions * 0.05 * e),
    };
  };
  const series: PerfPoint[] = [];
  const sessionsPer = bucket === 'hour' ? 8 : 40;
  for (let t = Math.floor(from / every) * every; t < to; t += every) {
    const d = [...deploys].reverse().find((x) => t + every / 2 >= x.at)!;
    series.push({ at: t, ...stats(d.k, d.e, sessionsPer) });
  }
  const total = series.length;
  const byRelease: PerfRelease[] = deploys.map((d) => {
    const n = series.filter((p) => ([...deploys].reverse().find((x) => p.at + every / 2 >= x.at)!.release) === d.release).length;
    return { release: d.release, firstSeen: d.at, ...stats(d.k, d.e, Math.max(0, n) * sessionsPer) };
  }).filter((r) => r.sessions > 0);
  return {
    from, to, bucket,
    totals: stats(1.05, 1.2, total * sessionsPer),
    series,
    releases: byRelease.filter((r) => r.firstSeen >= from && r.firstSeen < to),
    byRelease,
    byApp: Object.entries(APP_SHARE).map(([name, a]) => ({ app: name, ...stats(1.05, 1.2, total * sessionsPer, a) })),
  };
}
