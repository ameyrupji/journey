import type { Dist, PageApi, PageDetail, PageDim, PageElement, PageSession, PageShift, TimelineEvent } from '../api/types';
import type { FixtureSession } from './fixtures';
import { mockPages } from './pages';

const q = (sorted: number[], p: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]! : 0);
const dist = (xs: number[]): Dist => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? { n: s.length, p50: q(s, 50), p75: q(s, 75), p95: q(s, 95), p99: q(s, 99) } : { n: 0, p50: 0, p75: 0, p95: 0, p99: 0 };
};
const LOAD = new Set(['web.page_load', 'web.route_load']);
const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);

/** The same shape as query-api's /v1/pages/detail, from fixture sessions. `detail` is whether the caller may open the app. */
export interface PageHit {
  session: FixtureSession;
  viewedAt: number;
  /** The events that happened on the page in this session (a metric or click belongs to the last page viewed before it). */
  events: TimelineEvent[];
  start?: Record<string, unknown>;
}

/** The sessions that viewed a page in [from, to), newest first, with what happened on the page in each. */
export function collectHits(sessions: FixtureSession[], app: string, route: string, from: number, to: number): PageHit[] {
  const hits: PageHit[] = [];
  for (const s of sessions) {
    const evs = s.events.filter((e) => e.ts >= from && e.ts < to).sort((a, b) => a.ts - b.ts);
    const navs = evs.filter((e) => e.type === 'nav' && e.app === app && e.attrs?.route === route);
    if (navs.length === 0) continue;
    let current: TimelineEvent | undefined;
    const onPage: TimelineEvent[] = [];
    for (const e of evs) {
      if (e.type === 'nav') {
        current = e;
        continue;
      }
      const at = str(e.attrs?.route) ?? (current?.attrs?.route as string | undefined);
      if (at === route) onPage.push(e);
    }
    hits.push({ session: s, viewedAt: navs[0]!.ts, events: onPage, start: s.events.find((e) => e.name === 'session.start')?.attrs });
  }
  return hits.sort((a, b) => b.viewedAt - a.viewedAt);
}

export interface MockPaging {
  limit: number;
  offset: number;
  errorsOnly: boolean;
}
const FIRST_PAGE: MockPaging = { limit: 10, offset: 0, errorsOnly: false };
const hasErrors = (s: PageSession) => s.jsErrors + s.apiFailed > 0;

/** One slice of a page's sessions as query-api returns it: those with errors first, then the newest. */
export function pageSessionsSlice(rows: PageSession[], paging: MockPaging) {
  const ordered = [...rows].sort((a, b) => Number(hasErrors(b)) - Number(hasErrors(a)) || b.viewedAt - a.viewedAt || a.sessionId.localeCompare(b.sessionId));
  const pool = paging.errorsOnly ? ordered.filter(hasErrors) : ordered;
  return { sessions: pool.slice(paging.offset, paging.offset + paging.limit), total: rows.length, withErrors: rows.filter(hasErrors).length, offset: paging.offset };
}

/** Just the sessions of a page (the "load more" call). */
export function mockPageSessions(sessions: FixtureSession[], app: string, route: string, from: number, to: number, detail: boolean, paging: MockPaging) {
  const d = mockPageDetail(sessions, app, route, from, to, detail, { limit: 100000, offset: 0, errorsOnly: false }); // every row, to slice here
  return d ? pageSessionsSlice(d.sessions, paging) : undefined;
}

export function mockPageDetail(sessions: FixtureSession[], app: string, route: string, from: number, to: number, detail: boolean, paging: MockPaging = FIRST_PAGE): PageDetail | undefined {
  const page = mockPages(sessions, from, to, app).pages.find((p) => p.route === route && p.app === app);
  if (!page) return undefined;
  const hits = collectHits(sessions, app, route, from, to);

  const rows: PageSession[] = hits.map((h) => {
    const loads = h.events.filter((e) => LOAD.has(e.name) && e.durationMs !== undefined).map((e) => e.durationMs!);
    return {
      sessionId: h.session.summary.sessionId, viewedAt: h.viewedAt, loadMs: loads.length ? Math.max(...loads) : 0, loadN: loads.length,
      jsErrors: h.events.filter((e) => e.type === 'error').length, apiFailed: h.events.filter((e) => e.name === 'http.request' && e.severity === 'error').length,
      ...(detail ? { browser: str(h.start?.browser) ?? '', device: str(h.start?.device) ?? '' } : {}),
    };
  });

  const dim = (key: 'browser' | 'device' | 'os'): PageDim[] => {
    const groups = new Map<string, PageHit[]>();
    for (const h of hits) {
      const k = str(h.start?.[key]) ?? 'Unknown';
      groups.set(k, [...(groups.get(k) ?? []), h]);
    }
    return [...groups.entries()]
      .map(([name, hs]) => {
        const evs = hs.flatMap((h) => h.events);
        const calls = evs.filter((e) => e.name === 'http.request');
        return {
          name, sessions: hs.length, views: hs.length,
          load: dist(evs.filter((e) => LOAD.has(e.name) && e.durationMs !== undefined).map((e) => e.durationMs!)),
          lcp: dist(evs.filter((e) => e.name === 'web.lcp' && e.durationMs !== undefined).map((e) => e.durationMs!)),
          errorSessions: hs.filter((h) => h.events.some((e) => e.type === 'error')).length,
          apiCalls: calls.length, apiErrors: calls.filter((e) => e.severity === 'error').length,
        };
      })
      .sort((a, b) => b.sessions - a.sessions || a.name.localeCompare(b.name));
  };

  const all = hits.flatMap((h) => h.events);
  const byCall = new Map<string, { m: string; p: string; d: number[]; err: number }>();
  for (const e of all.filter((x) => x.name === 'http.request')) {
    const m = str(e.attrs?.method) ?? '';
    const p = str(e.attrs?.path) ?? '';
    const k = `${m} ${p}`;
    const g = byCall.get(k) ?? { m, p, d: [], err: 0 };
    g.d.push(e.durationMs ?? 0);
    if (e.severity === 'error') g.err++;
    byCall.set(k, g);
  }
  const apis: PageApi[] = [...byCall.values()]
    .map((g) => ({ method: g.m, path: g.p, calls: g.d.length, errors: g.err, p50Ms: q([...g.d].sort((a, b) => a - b), 50), p95Ms: q([...g.d].sort((a, b) => a - b), 95), totalMs: g.d.reduce((x, y) => x + y, 0) }))
    .sort((a, b) => b.p95Ms - a.p95Ms || b.calls - a.calls)
    .slice(0, 15);
  const byEl = new Map<string, { tag: string; url?: string; d: number[] }>();
  for (const e of all.filter((x) => x.name === 'web.lcp' && str(x.attrs?.element))) {
    const k = str(e.attrs?.element)!;
    const g = byEl.get(k) ?? { tag: str(e.attrs?.elementTag) ?? '', url: str(e.attrs?.lcpUrl), d: [] };
    g.d.push(e.durationMs ?? 0);
    byEl.set(k, g);
  }
  const elements: PageElement[] = [...byEl.entries()]
    .map(([element, g]) => {
      const s = [...g.d].sort((a, b) => a - b);
      return { element, tag: g.tag, ...(g.url ? { url: g.url } : {}), count: s.length, slow: s.filter((x) => x > 2500).length, p50Ms: q(s, 50), p75Ms: q(s, 75), p95Ms: q(s, 95) };
    })
    .sort((a, b) => b.slow - a.slow || b.count - a.count || a.element.localeCompare(b.element))
    .slice(0, 10);
  const byShift = new Map<string, number[]>();
  for (const e of all.filter((x) => x.name === 'web.cls' && str(x.attrs?.shiftElement))) {
    const k = str(e.attrs?.shiftElement)!;
    byShift.set(k, [...(byShift.get(k) ?? []), typeof e.attrs?.value === 'number' ? e.attrs.value : 0]);
  }
  const shifts: PageShift[] = [...byShift.entries()]
    .map(([element, v]) => {
      const s = [...v].sort((a, b) => a - b);
      return { element, count: s.length, p75: q(s, 75), worst: s[s.length - 1]! };
    })
    .sort((a, b) => b.worst - a.worst || b.count - a.count)
    .slice(0, 10);
  const tasks = all.filter((e) => e.name === 'web.longtask').map((e) => e.durationMs ?? 0);

  return {
    from, to, app, route, page, detail,
    sessions: pageSessionsSlice(rows, paging).sessions, sessionsTotal: rows.length, sessionsWithErrors: rows.filter(hasErrors).length,
    longTasks: { count: tasks.length, sessions: hits.filter((h) => h.events.some((e) => e.name === 'web.longtask')).length, totalMs: tasks.reduce((a, b) => a + b, 0), p95Ms: q([...tasks].sort((a, b) => a - b), 95) },
    ...(detail ? { apis, elements, shifts, browsers: dim('browser'), devices: dim('device'), oses: dim('os') } : {}),
  };
}
