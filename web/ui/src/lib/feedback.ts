import type { FbPoint, FbRelease, FbStats } from '../api/types';

const DAY = 24 * 3600 * 1000;

export type PeriodId = '7d' | '30d' | '90d' | '6m' | '12m';
export const PERIODS: Array<{ id: PeriodId; label: string }> = [
  { id: '7d', label: 'Past 7 days' },
  { id: '30d', label: 'Past 30 days' },
  { id: '90d', label: 'Past 90 days' },
  { id: '6m', label: 'Past 6 months' },
  { id: '12m', label: 'Past 12 months' },
];

export interface FbPeriod {
  id: PeriodId;
  bucket: 'day' | 'month';
  from: number;
  to: number;
  summary: string;
}

const startOfMonth = (t: number, back: number) => {
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - back, 1);
};

/**
 * The period to chart, up to now. Days for the past 30 or 90 days, months for 6 or 12 (this month so far included). `by=month` shows
 * a 30 or 90 day period by the month, and `by=day` a longer one still by the day, up to 92 days; a longer period is always by the month.
 */
export function feedbackPeriod(params: URLSearchParams, now = Date.now()): FbPeriod {
  const p = params.get('period');
  const id: PeriodId = p === '7d' || p === '90d' || p === '6m' || p === '12m' ? p : '30d';
  const today = Math.floor(now / DAY) * DAY;
  const by = params.get('by');
  const long = id === '6m' || id === '12m';
  const bucket: 'day' | 'month' = long ? 'month' : by === 'month' && id !== '7d' ? 'month' : 'day';
  const days = id === '7d' ? 7 : id === '90d' ? 90 : 30;
  const from = long ? startOfMonth(now, id === '6m' ? 5 : 11) : bucket === 'month' ? startOfMonth(today - (days - 1) * DAY, 0) : today - (days - 1) * DAY;
  const label = PERIODS.find((x) => x.id === id)!.label.toLowerCase();
  return { id, bucket, from, to: now, summary: `The ${label}, by the ${bucket} (UTC).` };
}

/** Where a deploy falls along the chart, as a position between the first point (0) and the last (n - 1). Months are not equally long, so by time. */
export function markerIndex(at: number, points: Array<Pick<FbPoint, 'at'>>): number {
  if (points.length < 2) return 0;
  const first = points[0]!.at;
  const last = points[points.length - 1]!.at;
  return Math.max(0, Math.min(points.length - 1, ((at - first) / (last - first)) * (points.length - 1)));
}

export const share = (n: number, whole: number): number => (whole > 0 ? Math.round((n / whole) * 1000) / 10 : 0);
export const signed = (v: number): string => `${v > 0 ? '+' : ''}${v}`;

/** NPS is only worth a number when somebody answered. */
export const npsValue = (s: FbStats): number | undefined => (s.responses > 0 ? s.nps : undefined);

/** Fewer answers than this on either side and a release is not judged. */
export const MIN_RESPONSES = 30;
const SWING = 5; // points of NPS

export type FbVerdict = 'better' | 'worse' | 'steady' | 'few';

/** How a release did against the one before: NPS up or down by at least 5 points. Higher is better, the other way round from the speed numbers. */
export function fbVerdict(before: FbRelease | undefined, now: FbRelease): { verdict: FbVerdict; delta: number } | undefined {
  if (!before) return undefined;
  const delta = Math.round((now.nps - before.nps) * 10) / 10;
  if (before.responses < MIN_RESPONSES || now.responses < MIN_RESPONSES) return { verdict: 'few', delta };
  return { verdict: delta >= SWING ? 'better' : delta <= -SWING ? 'worse' : 'steady', delta };
}

export type NpsKind = 'promoter' | 'passive' | 'detractor';
export const npsKind = (score: number): NpsKind => (score >= 9 ? 'promoter' : score >= 7 ? 'passive' : 'detractor');
export const NPS_TONE: Record<NpsKind, 'good' | 'muted' | 'bad'> = { promoter: 'good', passive: 'muted', detractor: 'bad' };

/** The label of a month on the bottom of a chart: "Nov 2026". */
export const monthLabel = (at: number): string => new Date(at).toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
