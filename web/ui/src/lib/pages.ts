import type { PageStats } from '../api/types';
import { rate, type Rating } from './activity';

/** Share of `part` in `whole` as a percentage with one decimal, or undefined when there is nothing to divide by. */
export const pct = (part: number, whole: number): number | undefined => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : undefined);

/** Adobe's bounce rate: sessions that saw only this page, as a share of the sessions that started on it. */
export const bounceRate = (p: PageStats) => pct(p.bounces, p.entries);
/** Adobe's exit rate: the share of this page's views after which the session ended. */
export const exitRate = (p: PageStats) => pct(p.exits, p.views);
/** The share of sessions that hit a JavaScript error on the page. */
export const errorRate = (p: PageStats) => pct(p.errorSessions, p.sessions);
/** The share of the page's API calls that failed. */
export const apiFailRate = (p: PageStats) => pct(p.apiErrors, p.apiCalls);
/** GA's "views per user", per session. */
export const viewsPerSession = (p: PageStats) => (p.sessions > 0 ? Math.round((p.views / p.sessions) * 10) / 10 : undefined);

/** Fewer samples than this and a percentile is a rough guide (a p99 of 5 loads is just the slowest one). */
export const MIN_SAMPLES = 20;

/** Google's Core Web Vitals rating for the 75th percentile of a vital. */
export const lcpRating = (p: PageStats): Rating | undefined => (p.lcp.n > 0 ? rate('lcp', p.lcp.p75) : undefined);

export type SortKey = 'page' | 'views' | 'sessions' | 'time' | 'bounce' | 'exit' | 'p50' | 'p95' | 'p99' | 'lcp' | 'errors' | 'api';
export const SORT_VALUE: Record<SortKey, (p: PageStats) => number | string | undefined> = {
  page: (p) => (p.route ?? p.app).toLowerCase(),
  views: (p) => p.views,
  sessions: (p) => p.sessions,
  time: (p) => (p.avgTimeN > 0 ? p.avgTimeMs : undefined),
  bounce: bounceRate,
  exit: exitRate,
  p50: (p) => (p.load.n > 0 ? p.load.p50 : undefined),
  p95: (p) => (p.load.n > 0 ? p.load.p95 : undefined),
  p99: (p) => (p.load.n > 0 ? p.load.p99 : undefined),
  lcp: (p) => (p.lcp.n > 0 ? p.lcp.p75 : undefined),
  errors: errorRate,
  api: apiFailRate,
};

/** Sort rows by a column. Rows with no value always go last, whichever way the column is sorted. */
export function sortRows(rows: PageStats[], key: SortKey, dir: 'asc' | 'desc'): PageStats[] {
  const get = SORT_VALUE[key];
  const sign = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const x = get(a);
    const y = get(b);
    if (x === undefined && y === undefined) return 0;
    if (x === undefined) return 1;
    if (y === undefined) return -1;
    return (typeof x === 'string' && typeof y === 'string' ? x.localeCompare(y) : Number(x) - Number(y)) * sign;
  });
}
