import type { Dist, PageStats, PagesResponse, TimelineEvent } from '../api/types';
import type { FixtureSession } from './fixtures';

const DWELL_CAP = 30 * 60 * 1000;
const q = (sorted: number[], p: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]! : 0);
const dist = (xs: number[]): Dist => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? { n: s.length, p50: q(s, 50), p75: q(s, 75), p95: q(s, 95), p99: q(s, 99) } : { n: 0, p50: 0, p75: 0, p95: 0, p99: 0 };
};
const LOAD = new Set(['web.page_load', 'web.route_load']);

interface Acc { app: string; route: string; views: number; sessions: Set<string>; entries: number; exits: number; bounces: number; dwell: number[]; load: number[]; ttfb: number[]; fcp: number[]; lcp: number[]; cls: number[]; js: number; errSessions: Set<string>; api: number; apiErr: number; apiDur: number[]; clicks: number }
const blank = (app: string, route: string): Acc => ({ app, route, views: 0, sessions: new Set(), entries: 0, exits: 0, bounces: 0, dwell: [], load: [], ttfb: [], fcp: [], lcp: [], cls: [], js: 0, errSessions: new Set(), api: 0, apiErr: 0, apiDur: [], clicks: 0 });

/** The same numbers as query-api's /v1/pages, from the fixture sessions (a metric belongs to the last page viewed before it). */
export function mockPages(sessions: FixtureSession[], from: number, to: number, app: string | undefined): PagesResponse {
  const pages = new Map<string, Acc>();
  const apps = new Map<string, Acc>();
  const all = blank('', '');
  const accs = (a: string, route: string) => {
    const page = pages.get(`${a}\u0000${route}`) ?? blank(a, route);
    pages.set(`${a}\u0000${route}`, page);
    const ap = apps.get(a) ?? blank(a, '');
    apps.set(a, ap);
    return !app || a === app ? [page, ap, all] : [page, ap]; // the total covers only the chosen app
  };
  for (const s of sessions) {
    const id = s.summary.sessionId;
    const evs = s.events.filter((e) => e.ts >= from && e.ts < to).sort((a, b) => a.ts - b.ts);
    const navs = evs.filter((e) => e.type === 'nav' && typeof e.attrs?.route === 'string');
    navs.forEach((n, i) => {
      const next = navs[i + 1];
      const dwell = next ? next.ts - n.ts : undefined;
      for (const a of accs(n.app, n.attrs!.route as string)) {
        a.views++;
        a.sessions.add(id);
        if (i === 0) a.entries++;
        if (i === navs.length - 1) a.exits++;
        if (navs.length === 1) a.bounces++;
        if (dwell !== undefined && dwell >= 0 && dwell <= DWELL_CAP) a.dwell.push(dwell);
      }
    });
    let current: TimelineEvent | undefined;
    for (const e of evs) {
      if (e.type === 'nav') {
        current = e;
        continue;
      }
      if (!current) continue;
      const route = typeof e.attrs?.route === 'string' ? e.attrs.route : (current.attrs!.route as string);
      for (const a of accs(current.app, route)) {
        const d = e.durationMs;
        if (LOAD.has(e.name) && d !== undefined) a.load.push(d);
        if (e.name === 'web.ttfb' && d !== undefined) a.ttfb.push(d);
        if (e.name === 'web.fcp' && d !== undefined) a.fcp.push(d);
        if (e.name === 'web.lcp' && d !== undefined) a.lcp.push(d);
        if (e.name === 'web.cls' && typeof e.attrs?.value === 'number') a.cls.push(e.attrs.value);
        if (e.type === 'error') {
          a.js++;
          a.errSessions.add(id);
        }
        if (e.name === 'http.request') {
          a.api++;
          if (e.severity === 'error') a.apiErr++;
          a.apiDur.push(d ?? 0);
        }
        if (e.type === 'ui' && e.name === 'click') a.clicks++;
      }
    }
  }
  const out = (a: Acc): PageStats => ({
    app: a.app, ...(a.route ? { route: a.route } : {}), views: a.views, sessions: a.sessions.size, entries: a.entries, exits: a.exits, bounces: a.bounces,
    avgTimeN: a.dwell.length, avgTimeMs: a.dwell.length ? Math.round(a.dwell.reduce((x, y) => x + y, 0) / a.dwell.length) : 0,
    load: dist(a.load), ttfb: dist(a.ttfb), fcp: dist(a.fcp), lcp: dist(a.lcp), cls: dist(a.cls), jsErrors: a.js, errorSessions: a.errSessions.size,
    apiCalls: a.api, apiErrors: a.apiErr, apiP95Ms: q([...a.apiDur].sort((x, y) => x - y), 95), clicks: a.clicks,
  });
  const keep = (a: Acc) => !app || a.app === app;
  const byViews = (x: PageStats, y: PageStats) => y.views - x.views || x.app.localeCompare(y.app) || (x.route ?? '').localeCompare(y.route ?? '');
  return {
    from, to,
    pages: [...pages.values()].filter(keep).map(out).sort(byViews),
    apps: [...apps.values()].filter(keep).map(out).sort(byViews),
    total: out(all),
  };
}
