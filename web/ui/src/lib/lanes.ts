import type { SessionDetail, TimelineEvent } from '../api/types';
import { canSeeDetail } from './access';

/** The three swimlanes of the session timeline. */
export type Lane = 'journey' | 'frontend' | 'backend';

export const LANES: Array<{ id: Lane; label: string; sub: string }> = [
  { id: 'journey', label: 'Journey', sub: 'ANALYTICS' },
  { id: 'frontend', label: 'Frontend', sub: 'DOM / RUM' },
  { id: 'backend', label: 'Backend', sub: 'APM / LOG' },
];

/** Browser fetch spans emitted by the SDK. Everything else of type `trace` comes from a backend. */
export const isClientCall = (e: TimelineEvent) => e.type === 'trace' && e.name === 'http.request';

/** Events the SDK sends about the session itself (browser facts, metadata). They are not journey steps. */
export const isSystemEvent = (e: TimelineEvent) => e.type === 'ui' && e.name.startsWith('session.');

/** How a click went or how far down the page someone got. The SDK sends them for the heat maps; they are not journey steps either. */
export const isSignalEvent = (e: TimelineEvent) => e.type === 'ui' && (e.name === 'click.rage' || e.name === 'click.dead' || e.name === 'scroll.depth');

/** Named business events (cart.add, conversion, …) are journey touchpoints; clicks, inputs, heat map signals and system events are not. */
export const isTouchpoint = (e: TimelineEvent) => e.type === 'ui' && e.name !== 'click' && e.name !== 'input' && !isSystemEvent(e) && !isSignalEvent(e);

/** Browser-side log events (console output, or an app's own `browser.*` events) as opposed to backend logs. */
export const isBrowserLog = (e: TimelineEvent) => e.type === 'log' && (e.name.startsWith('console.') || e.name.startsWith('browser.'));

export function laneOf(e: TimelineEvent): Lane {
  if (e.type === 'nav' || isTouchpoint(e)) return 'journey';
  if ((e.type === 'log' && !isBrowserLog(e)) || (e.type === 'trace' && !isClientCall(e))) return 'backend';
  return 'frontend';
}

/** The tabs under the player. */
export type SessionTab = 'events' | 'console' | 'network' | 'backend';

/** Where a timeline marker leads: journey markers to Events, frontend ones to Network, backend ones to Backend. */
export const tabForLane = (lane: Lane): SessionTab => (lane === 'journey' ? 'events' : lane === 'frontend' ? 'network' : 'backend');

/** A backend request span (as opposed to a child span such as a DB query). */
export function isServerSpan(e: TimelineEvent): boolean {
  if (laneOf(e) !== 'backend' || e.type !== 'trace') return false;
  const kind = e.attrs?.['span.kind'];
  if (typeof kind === 'string') return kind === 'server';
  return /^[A-Z]+ \//.test(e.name); // skeleton-only viewers: no attrs, fall back to the "METHOD /path" name
}

export interface CallInfo {
  method?: string;
  path?: string;
  status?: number;
}

/** Method, path and status for a client call or server span. Falls back to parsing "METHOD /path" from the name. */
export function callInfo(e: TimelineEvent): CallInfo {
  const a = e.attrs ?? {};
  const num = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'string' && v !== '' ? Number(v) : undefined);
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  const m = /^([A-Z]+) (\/\S*)/.exec(e.name);
  return {
    method: str(a.method) ?? str(a['http.method']) ?? m?.[1],
    path: str(a.path) ?? str(a['http.route']) ?? m?.[2],
    status: num(a.status) ?? num(a['http.status_code']),
  };
}

export const isFailed = (e: TimelineEvent, status?: number) => e.severity === 'error' || (status !== undefined && status >= 500) || status === 0;

/** Index of the percentile value in an ascending list. */
export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

export interface TimeRange {
  start: number;
  end: number;
}

export function rangeOf(events: TimelineEvent[], session?: Pick<SessionDetail, 'startedAt' | 'endedAt'>): TimeRange {
  let start = session?.startedAt ?? Infinity;
  let end = session?.endedAt ?? -Infinity;
  for (const e of events) {
    start = Math.min(start, e.ts);
    // A metric's duration is its value (an LCP of 39 minutes from a tab left in the background), not time spent after `ts`, so only
    // spans widen the range. Otherwise one such number squeezes every other event into the left edge of the timeline.
    end = Math.max(end, e.ts + (e.type === 'metric' ? 0 : e.durationMs ?? 0));
  }
  if (!Number.isFinite(start)) return { start: 0, end: 1 };
  return { start, end: Math.max(end, start + 1000) };
}

/** "1:05" style or "3.2s" for short spans, used on axes and lists. */
export function relSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

/** A short title for a route, e.g. "/checkout/pay" -> "Pay". */
export function routeTitle(route: string): string {
  const seg = route.split('/').filter(Boolean).pop() ?? 'Home';
  return seg.charAt(0).toUpperCase() + seg.slice(1);
}

export interface Envelope {
  [key: string]: unknown;
}

/** The event as the backend stored it, for the inspector. Detail fields only appear for apps the caller may open. */
export function buildEnvelope(
  e: TimelineEvent,
  index: number,
  session: Pick<SessionDetail, 'sessionId' | 'username' | 'detailApps'>,
): Envelope {
  const allowed = canSeeDetail(session.detailApps, e.app);
  const base: Envelope = {
    event_id: `evt_${session.sessionId.slice(0, 8)}_${String(index + 1).padStart(3, '0')}`,
    timestamp: Number.isNaN(new Date(e.ts).getTime()) ? String(e.ts) : new Date(e.ts).toISOString(), // an impossible time must not break the page
    event_name: e.name,
    source: laneOf(e),
    session_id: session.sessionId,
    ...(allowed && session.username ? { user_id: session.username } : {}),
    microApp: e.app,
    type: e.type,
    ...(e.severity ? { severity: e.severity } : {}),
  };
  if (!allowed) return base;
  const info = callInfo(e);
  return {
    ...base,
    ...(info.method ? { method: info.method } : {}),
    ...(info.path ? { path: info.path } : {}),
    ...(info.status !== undefined ? { status: info.status } : {}),
    ...(e.durationMs !== undefined ? { durationMs: e.durationMs } : {}),
    ...(e.traceId ? { traceId: e.traceId } : {}),
    ...(e.spanId ? { spanId: e.spanId } : {}),
    ...(e.attrs ? { attrs: e.attrs } : {}),
  };
}

export const SLOW_MS = 500;
export type ItemTone = 'ok' | 'warn' | 'error';

/** Colour class and chip text for an event row, using skeleton fields only. */
export function itemChip(e: TimelineEvent): { tone: ItemTone; chip: string } {
  if (e.severity === 'error' || e.type === 'error') return { tone: 'error', chip: 'ERROR' };
  if (e.severity === 'warn') return { tone: 'warn', chip: 'WARN' };
  if (e.name === 'web.lcp' && (e.durationMs ?? 0) > 2500) return { tone: 'warn', chip: 'POOR' };
  if (e.type === 'trace' && (e.durationMs ?? 0) > SLOW_MS) return { tone: 'warn', chip: 'SLOW' };
  return { tone: 'ok', chip: 'OK' };
}

/** A readable name for a journey step ("Order confirmed", "Cart add", or the route's title). */
export function stepName(e: TimelineEvent): string {
  if (e.type === 'nav') return typeof e.attrs?.route === 'string' ? routeTitle(e.attrs.route) : e.name;
  if (e.name === 'conversion') return 'Order confirmed';
  const t = e.name.replace(/[_.]/g, ' ');
  return t.charAt(0).toUpperCase() + t.slice(1);
}

/** What a row shows after the event name. Detail (attrs) is only used when the caller may open the app. */
export function eventSummary(e: TimelineEvent, allowed: boolean): string {
  if (e.type === 'nav') return typeof e.attrs?.route === 'string' ? e.attrs.route : '';
  const parts: string[] = [];
  if (allowed) {
    const info = callInfo(e);
    if (info.method) parts.push(`${info.method} ${info.path ?? ''}`.trim());
    if (info.status !== undefined) parts.push(String(info.status));
    const msg = e.attrs?.message;
    if (!info.method && typeof msg === 'string') parts.push(msg);
    const sel = e.attrs?.selector;
    if (typeof sel === 'string') parts.push(sel);
    const prod = e.attrs?.productId ?? e.attrs?.orderId;
    if (typeof prod === 'string') parts.push(prod);
  }
  if (e.durationMs !== undefined) parts.push(`${Math.round(e.durationMs)} ms`);
  return parts.join(' · ');
}

/** Last index with ts <= t in a list sorted by ts, or -1. */
export function indexAtOrBefore(list: TimelineEvent[], t: number): number {
  let lo = 0;
  let hi = list.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid]!.ts <= t) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}
