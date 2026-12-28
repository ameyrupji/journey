import type { IssueSource } from '../api/types';
import { readRange, type RangeChoice } from './range';

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

/** The micro apps of Maple Market, for the filter. */
export const MICRO_APPS = ['shell', 'catalog', 'checkout'];

export const SOURCE_LABEL: Record<IssueSource, string> = { javascript: 'JavaScript', api: 'API call', backend: 'Backend' };
export const SOURCE_HINT: Record<IssueSource, string> = {
  javascript: 'The page threw an error (a js.error event).',
  api: 'A call from the browser to the backend failed (a 5xx answer or no answer).',
  backend: 'The backend recorded a failed request (a server span with an error status).',
};

/** Issues and the Performance page open on the past 30 days, so a release a week or two ago is still in view. */
export const ISSUES_DEFAULT = '30d' as const;
export const readIssuesRange = (params: URLSearchParams): RangeChoice => readRange(params, ISSUES_DEFAULT);

/** The period to ask the server for: always explicit, so the default of the page (30 days) and the server's (7 days) never disagree. */
export function issuesPeriod(c: RangeChoice, now = Date.now()): { from: number; to: number } {
  if (c.range === '24h') return { from: now - DAY, to: now };
  if (c.range === '7d') return { from: now - 7 * DAY, to: now };
  if (c.range === 'custom') {
    const f = c.from ? Date.parse(`${c.from}T00:00:00Z`) : NaN;
    const t = c.to ? Date.parse(`${c.to}T00:00:00Z`) + DAY - 1 : NaN;
    const to = Number.isFinite(t) ? t : now;
    const from = Number.isFinite(f) ? f : to - 7 * DAY;
    return { from, to: Math.max(to, from + 1) };
  }
  return { from: now - 30 * DAY, to: now };
}

/** "just now", "5 minutes ago", "3 hours ago", "2 days ago". */
export function ago(ts: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 45) return 'just now';
  const unit = (n: number, name: string) => `${n} ${name}${n === 1 ? '' : 's'} ago`;
  if (s < 3600) return unit(Math.max(1, Math.round(s / 60)), 'minute');
  if (s < DAY / 1000) return unit(Math.round(s / 3600), 'hour');
  return unit(Math.round(s / 86400), 'day');
}
