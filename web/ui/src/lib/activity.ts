import type { TimelineEvent } from '../api/types';
import { canSeeDetail } from './access';
import { callInfo, isClientCall, isFailed, isSystemEvent, isTouchpoint, stepName } from './lanes';

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** The name of the element an event is about. Falls back to tag/id/testid for events from older SDKs. */
export function selectorOfEvent(e: TimelineEvent): string | undefined {
  const a = e.attrs;
  if (!a) return undefined;
  const direct = str(a.selector);
  if (direct) return direct;
  const tag = str(a.tag);
  if (!tag) return undefined;
  return str(a.id) ? `${tag}#${a.id}` : str(a.testid) ? `${tag}[data-testid="${a.testid}"]` : tag;
}

export interface RageClick {
  start: number;
  end: number;
  count: number;
  selector: string;
  x?: number;
  y?: number;
  clicks: TimelineEvent[];
}

/**
 * Rage clicks: 3 or more clicks on the same element, each within 1 second of the one before. (Our own definition; there
 * is no standard.) Needs the click's selector, which is detail-tier, so a viewer without access to the app sees none.
 */
export function detectRageClicks(events: TimelineEvent[], min = 3, gapMs = 1000): RageClick[] {
  const clicks = events.filter((e) => e.type === 'ui' && e.name === 'click' && selectorOfEvent(e));
  const out: RageClick[] = [];
  let run: TimelineEvent[] = [];
  const close = () => {
    if (run.length >= min) {
      const last = run[run.length - 1]!;
      out.push({ start: run[0]!.ts, end: last.ts, count: run.length, selector: selectorOfEvent(last)!, x: num(last.attrs?.x), y: num(last.attrs?.y), clicks: run });
    }
    run = [];
  };
  for (const c of clicks) {
    const prev = run[run.length - 1];
    if (prev && (selectorOfEvent(prev) !== selectorOfEvent(c) || c.ts - prev.ts > gapMs)) close();
    run.push(c);
  }
  close();
  return out;
}

export type ActivityKind = 'visit' | 'click' | 'rage' | 'input' | 'error' | 'failed' | 'touchpoint';
export interface ActivityMetric {
  label: string;
  value: string;
  tone?: 'good' | 'warn' | 'bad';
}
export interface ActivityItem {
  id: string;
  kind: ActivityKind;
  ts: number;
  event: TimelineEvent;
  title: string;
  subtitle?: string;
  metrics?: ActivityMetric[];
  tone: 'ok' | 'warn' | 'bad';
  /** The row has detail-tier text (element, message, request) that the caller may not see for this app. */
  locked?: boolean;
}

const ms = (n: number) => `${Math.round(n).toLocaleString('en-US')}ms`;

/**
 * The right-hand activity feed: where the user went (with how fast the page came up), what they clicked and typed into,
 * rage clicks, errors and failed requests. Text that is detail-tier is only included when the caller may open the app.
 */
export function buildActivity(events: TimelineEvent[], detailApps: readonly string[]): ActivityItem[] {
  const items: ActivityItem[] = [];
  const navs = events.filter((e) => e.type === 'nav');
  const rage = detectRageClicks(events.filter((e) => canSeeDetail(detailApps, e.app)));
  const inRage = new Set(rage.flatMap((r) => r.clicks));
  const timing = (name: string, from: number, to: number) => events.find((e) => e.type === 'metric' && e.name === name && e.ts >= from && e.ts < to);

  events.forEach((e, i) => {
    const allowed = canSeeDetail(detailApps, e.app);
    const id = `${e.ts}-${i}`;
    if (e.type === 'nav') {
      const next = navs[navs.indexOf(e) + 1];
      const to = next ? next.ts : Infinity;
      const metrics: ActivityMetric[] = [];
      const add = (label: string, name: string, good: number, poor: number) => {
        const m = timing(name, e.ts, to);
        if (m?.durationMs !== undefined) metrics.push({ label, value: ms(m.durationMs), tone: m.durationMs <= good ? 'good' : m.durationMs > poor ? 'bad' : 'warn' });
      };
      add('Time to first byte', 'web.ttfb', 800, 1800);
      add('First contentful paint', 'web.fcp', 1800, 3000);
      add('Largest contentful paint', 'web.lcp', 2500, 4000);
      add('Page load', 'web.page_load', 3000, 6000);
      items.push({ id, kind: 'visit', ts: e.ts, event: e, title: 'Visited', subtitle: str(e.attrs?.route), metrics, tone: 'ok' });
    } else if (e.type === 'ui' && e.name === 'click' && !inRage.has(e)) {
      items.push({ id, kind: 'click', ts: e.ts, event: e, title: 'Clicked', subtitle: allowed ? selectorOfEvent(e) : undefined, tone: 'ok', locked: !allowed });
    } else if (e.type === 'ui' && e.name === 'input') {
      items.push({ id, kind: 'input', ts: e.ts, event: e, title: 'Input', subtitle: allowed ? selectorOfEvent(e) : undefined, tone: 'ok', locked: !allowed });
    } else if (e.type === 'error') {
      items.push({ id, kind: 'error', ts: e.ts, event: e, title: 'Error', subtitle: allowed ? str(e.attrs?.message) ?? e.name : undefined, tone: 'bad', locked: !allowed });
    } else if (isClientCall(e) && isFailed(e, callInfo(e).status)) {
      const info = callInfo(e);
      items.push({ id, kind: 'failed', ts: e.ts, event: e, title: 'Failed request', subtitle: allowed ? `${info.method ?? ''} ${info.path ?? ''} · ${info.status ?? 'no response'}`.trim() : undefined, tone: 'bad', locked: !allowed });
    } else if (isTouchpoint(e)) {
      items.push({ id, kind: 'touchpoint', ts: e.ts, event: e, title: stepName(e), tone: 'ok' });
    }
  });
  for (const r of rage) {
    items.push({ id: `rage-${r.start}`, kind: 'rage', ts: r.start, event: r.clicks[0]!, title: `${r.count} Clicks`, subtitle: r.selector, tone: 'bad' });
  }
  return items.sort((a, b) => a.ts - b.ts);
}

export interface SessionInfo {
  browser?: string;
  os?: string;
  device?: string;
  viewport?: string;
  language?: string;
  timezone?: string;
  /** The version of the app that ran, where it ran, and the SDK that recorded it. */
  release?: string;
  environment?: string;
  dist?: string;
  sdk?: string;
  /** Network and device strength, when the browser offered them: "4g · 9.5 Mbps · 50 ms", "8 GB · 10 cores". */
  network?: string;
  hardware?: string;
  referrer?: string;
  metadata: Record<string, string>;
}

/** Browser facts and app metadata from the `session.start` / `session.metadata` events (detail-tier, so may be empty). */
export function sessionInfo(events: TimelineEvent[]): SessionInfo {
  const start = events.find((e) => isSystemEvent(e) && e.name === 'session.start')?.attrs;
  const metadata: Record<string, string> = {};
  for (const e of events) {
    if (e.type === 'ui' && e.name === 'session.metadata' && e.attrs) for (const [k, v] of Object.entries(e.attrs)) metadata[k] = String(v);
  }
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const network = [str(start?.connection), n(start?.downlinkMbps) !== undefined ? `${n(start?.downlinkMbps)} Mbps` : undefined, n(start?.rttMs) !== undefined ? `${n(start?.rttMs)} ms` : undefined].filter(Boolean).join(' · ');
  const hardware = [n(start?.deviceMemoryGb) !== undefined ? `${n(start?.deviceMemoryGb)} GB` : undefined, n(start?.cpuCores) !== undefined ? `${n(start?.cpuCores)} cores` : undefined].filter(Boolean).join(' · ');
  const sdk = str(start?.sdk) ? `${str(start?.sdk)}${str(start?.sdkVersion) ? ` ${str(start?.sdkVersion)}` : ''}` : undefined;
  return {
    browser: str(start?.browser), os: str(start?.os), device: str(start?.device), viewport: str(start?.viewport), language: str(start?.language), timezone: str(start?.timezone),
    release: str(start?.release), environment: str(start?.environment), dist: str(start?.dist), sdk,
    network: network || undefined, hardware: hardware || undefined, referrer: str(start?.referrer), metadata,
  };
}

export type ConsoleLevel = 'error' | 'warn' | 'info';
export interface ConsoleEntry {
  event: TimelineEvent;
  level: ConsoleLevel;
  /** The raw method (log, info, warn, error, debug). */
  method: string;
  message?: string;
}

export function consoleEntries(events: TimelineEvent[]): ConsoleEntry[] {
  return events
    .filter((e) => e.type === 'log' && e.name.startsWith('console.'))
    .map((event) => {
      const method = event.name.slice('console.'.length);
      return { event, method, level: (method === 'error' ? 'error' : method === 'warn' ? 'warn' : 'info') as ConsoleLevel, message: str(event.attrs?.message) };
    });
}

export type Rating = 'good' | 'needs' | 'poor';
export interface Vital {
  key: 'ttfb' | 'fcp' | 'lcp' | 'cls' | 'load';
  label: string;
  /** Milliseconds, or the unitless layout-shift score for CLS. Undefined when it is detail-tier and not visible. */
  value?: number;
  unit: 'ms' | '';
  rating?: Rating;
  hint: string;
  ts: number;
  /** The element behind the timing, when the SDK recorded it: the largest paint (LCP) or the element that moved (layout shift). */
  element?: string;
}

const THRESHOLDS: Record<Vital['key'], [number, number]> = { ttfb: [800, 1800], fcp: [1800, 3000], lcp: [2500, 4000], cls: [0.1, 0.25], load: [3000, 6000] };
export const rate = (key: Vital['key'], v: number): Rating => (v <= THRESHOLDS[key][0] ? 'good' : v > THRESHOLDS[key][1] ? 'poor' : 'needs');

/** The first reading of each timing (the initial page load), in a fixed order. */
export function vitals(events: TimelineEvent[]): Vital[] {
  const spec: Array<[Vital['key'], string, string, string]> = [
    ['ttfb', 'web.ttfb', 'Time to first byte', 'How long the server took to start answering'],
    ['fcp', 'web.fcp', 'First contentful paint', 'When something first appeared on screen'],
    ['lcp', 'web.lcp', 'Largest contentful paint', 'When the main content finished appearing'],
    ['cls', 'web.cls', 'Layout shift', 'How much the page jumped around while loading'],
    ['load', 'web.page_load', 'Page load', 'When the page finished loading'],
  ];
  const out: Vital[] = [];
  for (const [key, name, label, hint] of spec) {
    const e = events.find((x) => x.type === 'metric' && x.name === name);
    if (!e) continue;
    const value = key === 'cls' ? num(e.attrs?.value) : e.durationMs;
    const element = str(key === 'lcp' ? e.attrs?.element : key === 'cls' ? e.attrs?.shiftElement : undefined);
    out.push({ key, label, value, unit: key === 'cls' ? '' : 'ms', rating: value === undefined ? undefined : rate(key, value), hint, ts: e.ts, ...(element ? { element } : {}) });
  }
  return out;
}

export const longTasks = (events: TimelineEvent[]) => events.filter((e) => e.type === 'metric' && e.name === 'web.longtask');
