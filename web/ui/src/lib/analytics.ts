import type { SessionStats, SessionSummary } from '../api/types';

export type Outcome = 'Converted' | 'Abandoned' | 'Browsed';
export type Tone = 'good' | 'warn' | 'bad' | 'muted';

const LIVE_WINDOW_MS = 30_000;
export const SLOW_API_MS = 800;
export const SLOW_LCP_MS = 2500;

export function outcomeOf(s: Pick<SessionSummary, 'path' | 'stats'>, checkoutApp: string): Outcome {
  if ((s.stats?.conversions ?? 0) > 0) return 'Converted';
  return s.path?.includes(checkoutApp) ? 'Abandoned' : 'Browsed';
}

/**
 * Experience score (0-100), a deliberately simple heuristic so product, SRE and data teams can agree on it before
 * anyone tunes it: start at 100, -12 per failed API call, -6 per JS error, -10 for a slow LCP (>2.5 s) and -10 for a
 * slow API p95 (>800 ms).
 */
export function experienceScore(st: SessionStats | undefined): number | undefined {
  if (!st) return undefined;
  let score = 100 - 12 * st.apiErrors - 6 * st.jsErrors;
  if ((st.lcpMs ?? 0) > SLOW_LCP_MS) score -= 10;
  if (st.apiP95Ms > SLOW_API_MS) score -= 10;
  return Math.max(0, score);
}

export const scoreTone = (score: number | undefined): Tone => (score === undefined ? 'muted' : score >= 85 ? 'good' : score >= 65 ? 'warn' : 'bad');
export const outcomeTone = (o: Outcome): Tone => (o === 'Converted' ? 'good' : o === 'Abandoned' ? 'bad' : 'muted');

export const isLive = (s: Pick<SessionSummary, 'endedAt'>, now = Date.now()) => now - s.endedAt < LIVE_WINDOW_MS;
