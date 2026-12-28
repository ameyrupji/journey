import type { OverviewPeriod } from '../api/types';
import type { FixtureSession } from './fixtures';

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

/** The same numbers as query-api's /v1/overview, from the fixture sessions: totals over the events in [from, to), sessions per UTC day by start. */
export function mockOverview(sessions: FixtureSession[], from: number, to: number, bucket: 'hour' | 'day' = 'day'): OverviewPeriod {
  const inWindow = sessions.map((s) => ({ s, evs: s.events.filter((e) => e.ts >= from && e.ts < to) })).filter((x) => x.evs.length > 0);
  const calls = inWindow.flatMap((x) => x.evs.filter((e) => e.name === 'http.request'));
  const durs = calls.map((e) => e.durationMs ?? 0).sort((a, b) => a - b);
  const every = bucket === 'hour' ? HOUR : DAY;
  const counts = new Map<number, number>();
  for (const { summary } of sessions) {
    if (summary.startedAt >= from && summary.startedAt < to) {
      const k = Math.floor(summary.startedAt / every) * every;
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
  }
  const buckets: OverviewPeriod['buckets'] = [];
  for (let t = Math.floor(from / every) * every; t < to; t += every) buckets.push({ at: t, sessions: counts.get(t) ?? 0 });
  return {
    from,
    to,
    bucket,
    buckets,
    totals: {
      sessions: inWindow.length,
      converted: inWindow.filter((x) => x.evs.some((e) => e.name === 'conversion')).length,
      withErrors: inWindow.filter((x) => x.evs.some((e) => e.type === 'error')).length,
      apiCalls: calls.length,
      apiErrors: calls.filter((e) => e.severity === 'error').length,
      apiP95Ms: durs.length ? durs[Math.min(durs.length - 1, Math.ceil(0.95 * durs.length) - 1)]! : 0,
    },
  };
}
