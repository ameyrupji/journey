import type { ReleaseRow, ReleasesResponse, Straggler } from '../api/types';

/** The releases oldest first: the order they were deployed, and the order they are stacked in the chart. */
export const oldestFirst = (rows: ReleaseRow[]): ReleaseRow[] => [...rows].sort((a, b) => a.firstSeen - b.firstSeen);

/** A colour class for a release by how old it is: the newest is blue, the one before amber, then purple, then grey. */
export function releaseClass(release: string, rows: ReleaseRow[]): string {
  const newest = [...rows].sort((a, b) => b.firstSeen - a.firstSeen).findIndex((r) => r.release === release);
  return `rel-c${Math.max(0, Math.min(newest, 3))}`;
}

export interface Adoption {
  /** Sessions active in the latest hour or day that has any, by whether they run the latest release. */
  onLatest: number;
  onOlder: number;
  /** The share on the latest release, in percent; undefined when nobody was active. */
  share: number | undefined;
}

/** How many of the sessions in a point of the chart run the latest release. */
export function adoptionOf(byRelease: Record<string, number>, latest: string): Adoption {
  const onLatest = byRelease[latest] ?? 0;
  const total = Object.values(byRelease).reduce((n, v) => n + v, 0);
  return { onLatest, onOlder: total - onLatest, share: total > 0 ? Math.round((onLatest / total) * 1000) / 10 : undefined };
}

/** The sessions of the period that are active right now, split by whether they run the latest release. */
export function activeNow(d: ReleasesResponse): { latest: number; older: number } {
  let latest = 0;
  let older = 0;
  for (const r of d.releases) (r.release === d.latest ? (latest += r.active) : (older += r.active));
  return { latest, older };
}

export const KIND_LABEL: Record<Straggler['kind'], string> = { carried: 'Never reloaded', served: 'Served the old build' };
export const KIND_HINT: Record<Straggler['kind'], string> = {
  carried: 'The session began before the latest release and the page was never reloaded, so it still runs the code it first loaded.',
  served: 'The session began after the latest release went out but was handed the old build, usually by a cache or a service worker.',
};

/** "3 h 20 min" or "2 days": how long, for a gap between two moments. */
export function spanText(ms: number): string {
  const min = Math.max(0, Math.round(ms / 60_000));
  if (min < 1) return 'under a minute';
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return min % 60 && h < 10 ? `${h} h ${min % 60} min` : `${h} h`;
  return `${Math.round(h / 24)} days`;
}

/** The first characters of the pseudonymous user, enough to tell people apart without writing the whole hash. */
export const shortUser = (hash: string): string => (hash ? hash.slice(0, 8) : '—');
