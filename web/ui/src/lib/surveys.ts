import type { CesBlock, CsatBlock } from '../api/types';
import { share } from './feedback';
import { formatDuration } from './format';

/** The four questions of the Feedback page. NPS is the default and leaves the address clean (`?tab=csat`, `ces`, `tasks`). */
export type SurveyTab = 'nps' | 'csat' | 'ces' | 'tasks';
export const SURVEY_TABS: Array<{ id: SurveyTab; label: string }> = [
  { id: 'nps', label: 'NPS' },
  { id: 'csat', label: 'CSAT' },
  { id: 'ces', label: 'CES' },
  { id: 'tasks', label: 'Task completion' },
];
export const readTab = (params: URLSearchParams): SurveyTab => {
  const t = params.get('tab');
  return t === 'csat' || t === 'ces' || t === 'tasks' ? t : 'nps';
};

/** A number rated in words, so colour is never the only signal. */
export interface Rating {
  tone: 'good' | 'bad' | 'muted';
  text: string;
}
/** CSAT is the % of answers that are 4 or 5: 80% and over is good, under 60% poor. */
export const csatRating = (pct: number, responses: number): Rating | undefined => (responses === 0 ? undefined : pct >= 80 ? { tone: 'good', text: 'Good' } : pct < 60 ? { tone: 'bad', text: 'Poor' } : { tone: 'muted', text: 'Fair' });
/** CES is the mean of 1 to 7, higher is easier: 5 and over is easy, under 4 hard. */
export const cesRating = (avg: number, responses: number): Rating | undefined => (responses === 0 ? undefined : avg >= 5 ? { tone: 'good', text: 'Easy' } : avg < 4 ? { tone: 'bad', text: 'Hard' } : { tone: 'muted', text: 'Mixed' });
/** The completion rate: 85% and over is good, under 70% poor. */
export const taskRating = (rate: number, responses: number): Rating | undefined => (responses === 0 ? undefined : rate >= 85 ? { tone: 'good', text: 'Good' } : rate < 70 ? { tone: 'bad', text: 'Poor' } : { tone: 'muted', text: 'Fair' });

export const toneClass = (r: Rating | undefined): string => (r?.tone === 'good' ? 'fb-good' : r?.tone === 'bad' ? 'fb-bad' : '');

/** Which side of the scale a score is on, for the colour of its bar: CSAT 4-5 satisfied, 3 neutral, 1-2 not; CES 5-7 easy, 4 neutral, 1-3 hard. */
export type Side = 'good' | 'neutral' | 'bad';
export const csatSide = (score: number): Side => (score >= 4 ? 'good' : score === 3 ? 'neutral' : 'bad');
export const cesSide = (score: number): Side => (score >= 5 ? 'good' : score === 4 ? 'neutral' : 'bad');
export const SIDE_CLASS: Record<Side, string> = { good: 'fb-pro', neutral: 'fb-pas', bad: 'fb-det' };

export const csatSplit = (b: CsatBlock) => ({ satisfied: b.satisfied, neutral: b.scores[2] ?? 0, unsatisfied: (b.scores[0] ?? 0) + (b.scores[1] ?? 0) });
export const cesSplit = (b: CesBlock) => ({ easy: b.easy, neutral: b.scores[3] ?? 0, hard: (b.scores[0] ?? 0) + (b.scores[1] ?? 0) + (b.scores[2] ?? 0) });

/** The value of a point of a chart, or undefined where nobody answered (a gap in the line, not a drop to zero). */
export const pctOf = (part: number, whole: number): number | undefined => (whole > 0 ? share(part, whole) : undefined);
export const avgOf = (avg: number, whole: number): number | undefined => (whole > 0 ? avg : undefined);

export const percentText = (part: number, whole: number): string => (whole > 0 ? `${share(part, whole)}%` : '—');
export const averageText = (avg: number, responses: number): string => (responses > 0 ? avg.toFixed(1) : '—');
export const timeText = (ms: number): string => (ms > 0 ? formatDuration(ms) : '—');
/** "find-product" -> "Find product". */
export const taskName = (id: string): string => {
  const t = id.replace(/[._-]+/g, ' ').trim();
  return t.charAt(0).toUpperCase() + t.slice(1);
};
