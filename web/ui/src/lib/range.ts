const HOUR = 3600 * 1000;

export type RangeId = '24h' | '7d' | '30d' | 'custom';

export interface RangeChoice {
  range: RangeId;
  /** The days picked, as YYYY-MM-DD, for a custom range. */
  from: string;
  to: string;
}

/**
 * The time range in an address: `?range=24h`, `?range=7d`, `?range=30d` or `?range=custom&from=&to=`. A page says which one it opens on
 * (`def`, the past 7 days unless told otherwise) and whether it offers the past 30 days; anything else is `def`.
 */
export function readRange(params: URLSearchParams, def: RangeId = '7d'): RangeChoice {
  const r = params.get('range');
  const range: RangeId = r === '24h' || r === '7d' || r === 'custom' ? r : r === '30d' ? '30d' : def;
  return { range, from: params.get('from') ?? '', to: params.get('to') ?? '' };
}

/** The dates to ask for: the last 24 hours, the last 7 days (the server's default, so nothing is sent), or the days picked. */
export function rangeParams(range: RangeId, from: string, to: string, now = Date.now()): { from?: number; to?: number } {
  if (range === '24h') return { from: now - 24 * HOUR, to: now };
  if (range === '30d') return { from: now - 30 * 24 * HOUR, to: now };
  if (range === 'custom') {
    const f = from ? Date.parse(`${from}T00:00:00Z`) : undefined;
    const t = to ? Date.parse(`${to}T00:00:00Z`) + 86_399_999 : undefined;
    return { ...(f !== undefined && Number.isFinite(f) ? { from: f } : {}), ...(t !== undefined && Number.isFinite(t) ? { to: t } : {}) };
  }
  return {};
}

/** The address parts that keep a range when moving to another page: nothing for the page's default (the past 7 days unless `def` says otherwise). */
export function rangeQuery(c: RangeChoice, def: RangeId = '7d'): Record<string, string> {
  if (c.range === 'custom') return { range: 'custom', ...(c.from ? { from: c.from } : {}), ...(c.to ? { to: c.to } : {}) };
  return c.range === def ? {} : { range: c.range };
}
