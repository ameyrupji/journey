import type { TimelineEvent } from '../api/types';

export function canSeeDetail(detailApps: readonly string[], app: string): boolean {
  return detailApps.includes('*') || detailApps.includes(app);
}

export function hasAnyDetail(detailApps: readonly string[], sessionApps: readonly string[]): boolean {
  return detailApps.includes('*') ? sessionApps.length > 0 : sessionApps.some((a) => detailApps.includes(a));
}

export function replayApps(detailApps: readonly string[], sessionApps: readonly string[]): string[] {
  return detailApps.includes('*') ? [...sessionApps] : sessionApps.filter((a) => detailApps.includes(a));
}

/** What the row shows for an event: skeleton fields are always safe. */
export function eventLabel(e: TimelineEvent): string {
  const route = e.type === 'nav' && typeof e.attrs?.route === 'string' ? ` ${e.attrs.route}` : '';
  return `${e.name}${route}`;
}
