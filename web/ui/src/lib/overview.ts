import type { OverviewTotals } from '../api/types';
import type { RangeChoice } from './range';

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
export const WEEK = 7 * DAY;
export const MAX_DAYS = 31;

/** The UTC midnight that starts a YYYY-MM-DD date. */
export const dayStart = (d: string) => Date.parse(`${d}T00:00:00Z`);
export const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export type BucketUnit = 'hour' | 'day';

export interface Periods {
  /** The period being looked at and the one just before it, of the same length, each as [from, to) in epoch ms. */
  current: { from: number; to: number };
  previous: { from: number; to: number };
  /** Hours for a day, days for anything longer: what each point on the chart stands for. */
  bucket: BucketUnit;
  /** What to call the two periods on the chart. */
  labels: { now: string; before: string };
  /** One line saying what is being compared. */
  summary: string;
  /** Why there is nothing to show, when the choice cannot be turned into a period. */
  error?: string;
}

const compared = (from: number, to: number) => ({ current: { from, to }, previous: { from: from - (to - from), to: from } });

/**
 * The period for a choice of time range, and the one before it, always the same length: the past 24 hours against the 24 before
 * them, the past 7 days against the 7 before, a custom run of days against the same number of days before it. Everything is UTC,
 * so everybody sees the same hours and days. The past 24 hours are whole hours (24 of them, ending with the current one) and the
 * past 7 days are whole days (ending with today), so both periods line up point for point.
 */
export function periodsFor(choice: RangeChoice, now = Date.now()): Periods {
  const week = (): Periods => {
    const to = Math.floor(now / DAY) * DAY + DAY;
    return { ...compared(to - WEEK, to), bucket: 'day', labels: { now: 'This week', before: 'Previous week' }, summary: `The past 7 days, up to ${isoDay(to - 1)}, compared with the 7 days before.` };
  };
  if (choice.range === '24h') {
    const to = Math.floor(now / HOUR) * HOUR + HOUR;
    return { ...compared(to - DAY, to), bucket: 'hour', labels: { now: 'Past 24 hours', before: 'The 24 hours before' }, summary: 'The past 24 hours, compared with the 24 hours before.' };
  }
  if (choice.range === '30d') {
    const to = Math.floor(now / DAY) * DAY + DAY;
    return { ...compared(to - 30 * DAY, to), bucket: 'day', labels: { now: 'This month', before: 'Previous 30 days' }, summary: `The past 30 days, up to ${isoDay(to - 1)}, compared with the 30 days before.` };
  }
  if (choice.range === 'custom') {
    const today = Math.floor(now / DAY) * DAY;
    const f = choice.from ? dayStart(choice.from) : NaN;
    const t = choice.to ? dayStart(choice.to) : NaN;
    if (!Number.isFinite(f) && !Number.isFinite(t)) return week(); // nothing picked yet
    const toDay = Number.isFinite(t) ? t : today; // an open end is today
    const fromDay = Number.isFinite(f) ? f : toDay - 6 * DAY; // an open start is a week back
    const days = Math.round((toDay - fromDay) / DAY) + 1;
    const fail = (error: string): Periods => ({ ...week(), error });
    if (days < 1) return fail('The end date is before the start date.');
    if (days > MAX_DAYS) return fail(`Pick at most ${MAX_DAYS} days: each period is compared with the same number of days before it.`);
    return {
      ...compared(fromDay, toDay + DAY),
      bucket: days === 1 ? 'hour' : 'day',
      labels: { now: 'This period', before: 'Previous period' },
      summary: `${isoDay(fromDay)}${days > 1 ? ` to ${isoDay(toDay)}` : ''}, compared with the ${days} ${days === 1 ? 'day' : 'days'} before.`,
    };
  }
  return week();
}

const WEEKDAY = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: 'UTC' });

/** What to write under a point: "Mon 23" for a day, "14:00" for an hour. */
export function bucketLabel(at: number, unit: BucketUnit): string {
  const d = new Date(at);
  if (unit === 'hour') return `${String(d.getUTCHours()).padStart(2, '0')}:00`;
  return `${WEEKDAY.format(d)} ${String(d.getUTCDate()).padStart(2, '0')}`;
}

/** The full name of a bucket, for a tooltip. */
export function bucketTitle(at: number, unit: BucketUnit): string {
  return unit === 'hour' ? `${isoDay(at)} ${bucketLabel(at, 'hour')} UTC` : `${bucketLabel(at, 'day')} (${isoDay(at)})`;
}

/** Which labels to show along the bottom so they do not run into each other: every one up to 8 points, then every second, third... */
export const labelEvery = (points: number, fit = 8): number => Math.max(1, Math.ceil(points / fit));

export interface Change {
  /** Current minus previous. */
  diff: number;
  /** The change as a percentage of the previous value; undefined when there was nothing before to compare with. */
  pct: number | undefined;
  /** Within one percent either way counts as no change. */
  direction: 'up' | 'down' | 'flat';
}

export function change(current: number, previous: number): Change {
  const diff = current - previous;
  const pct = previous > 0 ? Math.round((diff / previous) * 1000) / 10 : undefined;
  const direction = pct === undefined ? (diff > 0 ? 'up' : diff < 0 ? 'down' : 'flat') : Math.abs(pct) < 1 ? 'flat' : pct > 0 ? 'up' : 'down';
  return { diff, pct, direction };
}

const share = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0);

export interface Metric {
  id: string;
  label: string;
  hint: string;
  value: (t: OverviewTotals) => number;
  format: (v: number) => string;
  /** Whether a rise is good news (more sessions) or bad news (more errors, a slower API). */
  higherIsBetter: boolean;
}

export const METRICS: Metric[] = [
  { id: 'sessions', label: 'Sessions', hint: 'every session in the week', value: (t) => t.sessions, format: (v) => v.toLocaleString('en-US'), higherIsBetter: true },
  { id: 'conversion', label: 'Conversion', hint: 'sessions that converted', value: (t) => share(t.converted, t.sessions), format: (v) => `${v}%`, higherIsBetter: true },
  { id: 'p95', label: 'API latency p95', hint: 'measured in the browser', value: (t) => t.apiP95Ms, format: (v) => `${Math.round(v).toLocaleString('en-US')} ms`, higherIsBetter: false },
  { id: 'apierr', label: 'API error rate', hint: '5xx and network failures', value: (t) => share(t.apiErrors, t.apiCalls), format: (v) => `${v}%`, higherIsBetter: false },
  { id: 'errsess', label: 'Sessions with errors', hint: 'hit a JavaScript error', value: (t) => share(t.withErrors, t.sessions), format: (v) => `${v}%`, higherIsBetter: false },
];

/** Whether a change is good, bad or neither for the metric. */
export const tone = (c: Change, higherIsBetter: boolean): 'good' | 'bad' | 'flat' => (c.direction === 'flat' ? 'flat' : (c.direction === 'up') === higherIsBetter ? 'good' : 'bad');

/** The size of one step on the chart's side scale: 1, 2, 5, 10, 20, 50 ... the smallest of those that is at least `v`. */
export function niceStep(v: number): number {
  if (!(v > 0)) return 1;
  const pow = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 5, 10]) if (m * pow >= v) return m * pow;
  return 10 * pow;
}

/** The side scale of a chart of counts whose highest value is `max`: four equal steps of a round whole-number size, from 0, so the top is at least `max`. */
export function yScale(max: number): { top: number; ticks: number[] } {
  const step = Math.max(1, niceStep(Math.max(0, max) / 4)); // sessions are whole numbers: never a half step
  return { top: step * 4, ticks: [0, 1, 2, 3, 4].map((i) => i * step) };
}

/** The points of a line for `values`, evenly spaced across `width` from `left`, and `height` tall from `top` (0 at the bottom, `scaleTop` at the top). */
export function linePoints(values: number[], box: { left: number; top: number; width: number; height: number }, scaleTop: number): Array<{ x: number; y: number }> {
  const n = values.length;
  return values.map((v, i) => ({
    x: n <= 1 ? box.left + box.width / 2 : box.left + (box.width * i) / (n - 1),
    y: box.top + box.height - (scaleTop > 0 ? Math.max(0, Math.min(1, v / scaleTop)) : 0) * box.height,
  }));
}

/** An SVG path through points, straight between them. */
export const pathOf = (pts: Array<{ x: number; y: number }>): string => pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${Math.round(p.x * 10) / 10} ${Math.round(p.y * 10) / 10}`).join(' ');
