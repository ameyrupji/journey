import type { ReleasesResponse } from '../api/types';

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

/** Three releases, the last 3 days before the end of the period; some sessions stay on the older ones after it. */
export function mockReleases(from: number, to: number, bucket: 'hour' | 'day', now = Date.now()): ReleasesResponse {
  const every = bucket === 'hour' ? HOUR : DAY;
  const d1 = from + Math.round((to - from) * 0.4);
  const d2 = from + Math.round((to - from) * 0.75);
  const at = (t: number) => (t >= d2 ? 2 : t >= d1 ? 1 : 0);
  const names = ['2.4.0', '2.4.1', '2.4.2'];
  const adoption: ReleasesResponse['adoption'] = [];
  for (let t = Math.floor(from / every) * every; t < to; t += every) {
    const cur = at(t + every / 2);
    const by: Record<string, number> = { [names[cur]!]: 30 };
    // the older ones fade out over the three buckets after a deploy
    for (let k = 0; k < cur; k++) {
      const since = Math.round((t - (k + 1 === 1 ? d1 : d2)) / every);
      const left = Math.max(0, 8 - since * 3);
      if (left > 0 && t >= (k === 0 ? d1 : d2) - every) by[names[k]!] = left;
    }
    adoption.push({ at: t, byRelease: by });
  }
  const rows = [
    { release: '2.4.2', firstSeen: d2, lastSeen: to - 60_000, sessions: 300, active: 11, status: 'latest' as const },
    { release: '2.4.1', firstSeen: d1, lastSeen: to - 5 * 60_000, sessions: 410, active: 3, status: 'outdated' as const },
    { release: '2.4.0', firstSeen: from - 10 * DAY, lastSeen: d2 + 4 * HOUR, sessions: 280, active: 0, status: 'outdated' as const },
  ];
  void now;
  return {
    from, to, bucket, latest: '2.4.2', deployedAt: d2, releases: rows, adoption,
    stragglers: {
      sessions: 14, capped: false, users: 6,
      list: [
        { sessionId: 'sess-old-1', userHash: 'a1b2c3d4e5f6', release: '2.4.1', app: 'catalog', startedAt: d2 - 5 * HOUR, lastSeen: to - 5 * 60_000, events: 14, kind: 'carried', browser: 'Safari', device: 'Mobile' },
        { sessionId: 'sess-old-2', userHash: 'a1b2c3d4e5f6', release: '2.4.1', app: 'checkout', startedAt: d2 + 2 * HOUR, lastSeen: d2 + 3 * HOUR, events: 6, kind: 'served', browser: 'Google Chrome', device: 'Desktop' },
        { sessionId: 'sess-old-3', userHash: '99aa88bb77cc', release: '2.4.0', app: 'catalog', startedAt: d2 - 30 * HOUR, lastSeen: d2 + 4 * HOUR, events: 3, kind: 'carried', browser: 'Edge', device: 'Desktop' },
        // eleven more, so the list has more than one page
        ...Array.from({ length: 11 }, (_, k) => ({
          sessionId: `sess-old-${k + 4}`, userHash: `0${k % 4}ff00aa11bb`, release: k % 3 ? '2.4.1' : '2.4.0', app: k % 2 ? 'checkout' : 'catalog', startedAt: d2 - (k + 1) * HOUR, lastSeen: d2 - (k + 1) * 2 * 60_000 + 3 * HOUR, events: 2 + k, kind: (k % 4 === 0 ? 'served' : 'carried') as 'served' | 'carried', browser: 'Safari', device: 'Mobile',
        })),
      ],
    },
  };
}
