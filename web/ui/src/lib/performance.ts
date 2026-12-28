import type { PerfPoint, PerfRelease, PerfStats } from '../api/types';
import { periodsFor } from './overview';
import type { RangeChoice } from './range';

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

export interface PerfPeriod {
  from: number;
  to: number;
  bucket: 'hour' | 'day';
  summary: string;
  error?: string;
}

/**
 * The period to chart, up to now (the last hour or day is still filling): the past 24 hours are 24 whole hours ending with this
 * one, the past 7 and 30 days are whole UTC days ending with today, and a custom range is the days picked.
 */
export function performancePeriod(c: RangeChoice, now = Date.now()): PerfPeriod {
  const today = Math.floor(now / DAY) * DAY;
  if (c.range === '24h') return { from: Math.floor(now / HOUR) * HOUR - 23 * HOUR, to: now, bucket: 'hour', summary: 'The past 24 hours, by the hour (UTC).' };
  if (c.range === '30d') return { from: today - 29 * DAY, to: now, bucket: 'day', summary: 'The past 30 days, by the day (UTC).' };
  if (c.range === 'custom') {
    const p = periodsFor(c, now);
    return { from: p.current.from, to: Math.min(p.current.to, now), bucket: p.bucket, summary: p.summary.replace(/, compared with.*$/, '.'), ...(p.error ? { error: p.error } : {}) };
  }
  return { from: today - 6 * DAY, to: now, bucket: 'day', summary: 'The past 7 days, by the day (UTC).' };
}

/** A value that cannot be measured (nothing happened in that hour) is left out, so a chart has a gap and not a drop to zero. */
export type Value = number | undefined;

const time = (v: number): Value => (v > 0 ? v : undefined);
const rate = (part: number, whole: number): Value => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : undefined);

export const apiErrorRate = (s: PerfStats): Value => rate(s.apiErrors, s.apiCalls);
export const errorSessionRate = (s: PerfStats): Value => rate(s.errorSessions, s.sessions);

export interface Line {
  id: string;
  label: string;
  value: (s: PerfStats) => Value;
}
export interface ChartDef {
  id: string;
  title: string;
  hint: string;
  unit: 'ms' | '%';
  lines: Line[];
}

export const CHARTS: ChartDef[] = [
  {
    id: 'load', title: 'Page load time', hint: 'From the start of a full page load until the browser says it is done.', unit: 'ms',
    lines: [{ id: 'p50', label: 'p50 (typical)', value: (s) => time(s.loadP50) }, { id: 'p95', label: 'p95 (slow end)', value: (s) => time(s.loadP95) }],
  },
  {
    id: 'vitals', title: 'Paint times (p75)', hint: 'Largest contentful paint and first contentful paint at the 75th percentile, as Google measures Core Web Vitals.', unit: 'ms',
    lines: [{ id: 'lcp', label: 'Largest contentful paint', value: (s) => time(s.lcpP75) }, { id: 'fcp', label: 'First contentful paint', value: (s) => time(s.fcpP75) }],
  },
  {
    id: 'api', title: 'API response time (p95)', hint: 'How long calls took as the browser saw them, and how long the backend says it spent.', unit: 'ms',
    lines: [{ id: 'browser', label: 'Seen by the browser', value: (s) => time(s.apiP95) }, { id: 'server', label: 'Backend only', value: (s) => time(s.serverP95) }],
  },
  {
    id: 'errors', title: 'Errors', hint: 'Share of API calls that failed, and share of sessions that hit a JavaScript error.', unit: '%',
    lines: [{ id: 'api', label: 'API calls that failed', value: apiErrorRate }, { id: 'sessions', label: 'Sessions with an error', value: errorSessionRate }],
  },
];

/** The runs of consecutive points that have a value: each is drawn as one line, and a gap breaks it. */
export function runs(values: Value[]): Array<Array<{ i: number; v: number }>> {
  const out: Array<Array<{ i: number; v: number }>> = [];
  let cur: Array<{ i: number; v: number }> = [];
  values.forEach((v, i) => {
    if (v === undefined) {
      if (cur.length) out.push(cur);
      cur = [];
    } else cur.push({ i, v });
  });
  if (cur.length) out.push(cur);
  return out;
}

/** Where a deploy falls along the chart, as a position between the first point (0) and the last (n - 1). */
export const markerIndex = (at: number, points: PerfPoint[], unitMs: number): number => (points.length < 2 ? 0 : Math.max(0, Math.min(points.length - 1, (at - points[0]!.at) / unitMs)));

export interface Compared {
  pct: number | undefined;
  /** Lower is better for every number on the page. */
  tone: 'good' | 'bad' | 'flat';
}

/** The change from one release to the next: within 5% is no change. A rate that grows from nothing has no percentage. */
export function compare(before: Value, now: Value): Compared {
  if (before === undefined || now === undefined) return { pct: undefined, tone: 'flat' };
  if (before === 0) return { pct: undefined, tone: now > 0 ? 'bad' : 'flat' };
  const pct = Math.round(((now - before) / before) * 1000) / 10;
  return { pct, tone: Math.abs(pct) < 5 ? 'flat' : pct > 0 ? 'bad' : 'good' };
}

export interface Column {
  id: string;
  label: string;
  title: string;
  value: (s: PerfStats) => Value;
  format: (v: number) => string;
}
const ms = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(2)} s` : `${Math.round(v)} ms`);
const percent = (v: number) => `${v}%`;
export const COLUMNS: Column[] = [
  { id: 'load', label: 'Page load p95', title: '95 in 100 full page loads were faster than this', value: (s) => time(s.loadP95), format: ms },
  { id: 'lcp', label: 'LCP p75', title: 'Largest contentful paint, 75th percentile', value: (s) => time(s.lcpP75), format: ms },
  { id: 'api', label: 'API p95', title: 'API calls as the browser saw them, 95th percentile', value: (s) => time(s.apiP95), format: ms },
  { id: 'server', label: 'Backend p95', title: 'Time the backend spent on a request, 95th percentile', value: (s) => time(s.serverP95), format: ms },
  { id: 'apierr', label: 'API errors', title: 'Share of API calls that failed', value: apiErrorRate, format: percent },
  { id: 'errsess', label: 'Sessions with errors', title: 'Share of sessions that hit a JavaScript error', value: errorSessionRate, format: percent },
];

/** Fewer sessions than this on either side and a release is not judged: the numbers are too rough. */
export const MIN_SESSIONS = 20;
const SWING = 10; // percent

export type Verdict = 'regression' | 'improvement' | 'steady' | 'few';

/** How a release did against the one before: most numbers clearly worse, most clearly better, or about the same. The first release has nothing to compare with. */
export function verdict(before: PerfRelease | undefined, now: PerfRelease): Verdict | undefined {
  if (!before) return undefined;
  if (before.sessions < MIN_SESSIONS || now.sessions < MIN_SESSIONS) return 'few';
  let worse = 0;
  let better = 0;
  for (const c of COLUMNS) {
    const d = compare(c.value(before), c.value(now));
    if (d.pct === undefined) continue;
    if (d.pct >= SWING) worse++;
    else if (d.pct <= -SWING) better++;
  }
  return worse >= 2 && worse > better ? 'regression' : better >= 2 && better > worse ? 'improvement' : 'steady';
}
