import { scrubUrl, truncate } from './scrub';
import type { ClientEvent } from './types';

type Emit = (event: ClientEvent, path?: string) => void;

/**
 * A short CSS-like name for an element, for the click and input trail: its tag plus the id, the data-testid or the first
 * two classes. Never its text or value (they can hold sensitive data).
 */
export function selectorOf(el: Element): string {
  const tag = el.tagName.toLowerCase();
  const clean = (s: string) => s.replace(/[^\w-]/g, '_').slice(0, 40);
  if (el.id) return `${tag}#${clean(el.id)}`;
  const testid = el.getAttribute('data-testid');
  if (testid) return `${tag}[data-testid="${clean(testid)}"]`;
  const classes = [...el.classList].slice(0, 2).map(clean);
  return classes.length ? `${tag}.${classes.join('.')}` : tag;
}

/**
 * Where an element sits, for pointing at it in the page: its own selector and up to three ancestors, stopping at one with an
 * id ("main#app > section.hero > img.banner"). Tags, ids, test ids and classes only, never text.
 */
export function elementPath(el: Element, maxDepth = 4): string {
  const parts: string[] = [];
  let cur: Element | null = el;
  for (let i = 0; cur && i < maxDepth && cur !== document.documentElement; i++) {
    parts.unshift(selectorOf(cur));
    if (cur.id) break;
    cur = cur.parentElement;
  }
  return truncate(parts.join(' > '), 200);
}

interface LcpEntryLike {
  element?: Element | null;
  url?: string;
  size?: number;
}

/** What to record about the element that was the largest paint: where it is, what kind, and the image it showed. Read at once, because the browser drops `element` if the node is later removed. */
export function lcpAttrs(entry: LcpEntryLike | undefined): Record<string, unknown> {
  const el = entry?.element;
  if (!el) return {};
  return {
    element: elementPath(el),
    elementTag: el.tagName.toLowerCase(),
    ...(entry?.url ? { lcpUrl: scrubUrl(entry.url) } : {}), // no query string: image URLs can carry ids
    ...(entry?.size ? { lcpSize: Math.round(entry.size) } : {}),
  };
}

interface ShiftEntryLike {
  value: number;
  hadRecentInput: boolean;
  sources?: Array<{ node?: Node | null }>;
}

/** The layout shift with the biggest score (ignoring shifts right after a click or key press) and the element that moved, if the browser says. */
export function worstShift(entries: ShiftEntryLike[]): { value: number; element?: string } | undefined {
  let worst: ShiftEntryLike | undefined;
  for (const e of entries) if (!e.hadRecentInput && (!worst || e.value > worst.value)) worst = e;
  if (!worst) return undefined;
  const node = worst.sources?.map((s) => s.node).find((n): n is Element => !!n && n.nodeType === 1);
  return { value: worst.value, ...(node ? { element: elementPath(node) } : {}) };
}

/** Edits to form fields: which field changed and its type, never what was typed. */
export function trackInputs(emit: Emit): () => void {
  const onChange = (e: Event) => {
    const el = e.target;
    if (!(el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement)) return;
    emit(
      { type: 'ui', name: 'input', attrs: { selector: selectorOf(el), inputType: el instanceof HTMLInputElement ? el.type : el.tagName.toLowerCase() } },
      scrubUrl(location.href),
    );
  };
  document.addEventListener('change', onChange, { capture: true });
  return () => document.removeEventListener('change', onChange, { capture: true });
}

const CONSOLE_LEVELS = ['log', 'info', 'warn', 'error', 'debug'] as const;

function formatArg(a: unknown): string {
  if (typeof a === 'string') return a;
  if (a instanceof Error) return a.message;
  try {
    return JSON.stringify(a) ?? String(a);
  } catch {
    return String(a);
  }
}

export interface ConsoleLimits {
  perSecond: number;
  perSession: number;
}

/**
 * Console output, as `log` events named console.<level>. Off by default, because console messages are free text and
 * often carry sensitive data: turn it on only for apps that keep sensitive data out of their logs. The original console
 * still runs first. Rate limited, so a log loop cannot flood ingest.
 */
export function trackConsole(emit: Emit, limits: ConsoleLimits = { perSecond: 30, perSession: 300 }): () => void {
  const originals = new Map<(typeof CONSOLE_LEVELS)[number], (...args: unknown[]) => void>();
  let inHook = false;
  let windowStart = 0;
  let inWindow = 0;
  let total = 0;
  for (const level of CONSOLE_LEVELS) {
    const original = console[level].bind(console) as (...args: unknown[]) => void;
    originals.set(level, console[level] as (...args: unknown[]) => void);
    console[level] = (...args: unknown[]) => {
      original(...args);
      if (inHook) return;
      const message = args.map(formatArg).join(' ');
      if (message.startsWith('[journey]')) return; // the SDK's own debug output
      const now = Date.now();
      if (now - windowStart >= 1000) {
        windowStart = now;
        inWindow = 0;
      }
      if (inWindow++ >= limits.perSecond || total >= limits.perSession) return;
      total++;
      inHook = true;
      try {
        emit(
          { type: 'log', name: `console.${level}`, severity: level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'info', attrs: { message: truncate(message, 300) } },
          scrubUrl(location.href),
        );
      } finally {
        inHook = false;
      }
    };
  }
  return () => {
    for (const [level, fn] of originals) console[level] = fn;
  };
}

type Observe = (type: string, cb: (entries: PerformanceEntryList) => void) => void;

const observe: Observe = (type, cb) => {
  try {
    const po = new PerformanceObserver((list) => cb(list.getEntries()));
    po.observe({ type, buffered: true });
  } catch {
    /* entry type not supported in this browser */
  }
};

const MAX_LONG_TASKS = 50;

/**
 * Page timings and web vitals as `metric` events (durations in ms): web.ttfb, web.fcp, web.lcp, web.cls (attrs.value),
 * web.page_load and web.longtask. LCP and CLS settle over time, so they are sent once, at the first click or key press,
 * when the page is hidden, or when the SDK stops, whichever comes first.
 */
export function trackVitals(emit: Emit): () => void {
  const path = () => scrubUrl(location.href);
  // These timings belong to the page that was opened, even if the person has moved on by the time LCP settles.
  const landing = location.pathname;
  const send = (name: string, durationMs: number, attrs?: Record<string, unknown>) =>
    emit({ type: 'metric', name, durationMs: Math.round(durationMs), attrs: { route: landing, ...attrs } }, path());

  const onLoad = () =>
    setTimeout(() => {
      const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
      if (!nav) return;
      send('web.ttfb', nav.responseStart);
      send('web.page_load', nav.loadEventEnd || nav.duration, { domContentLoadedMs: Math.round(nav.domContentLoadedEventEnd) });
    }, 0);
  if (document.readyState === 'complete') onLoad();
  else window.addEventListener('load', onLoad, { once: true });

  observe('paint', (entries) => {
    for (const e of entries) if (e.name === 'first-contentful-paint') send('web.fcp', e.startTime);
  });

  let lcp = -1;
  let lcpExtra: Record<string, unknown> = {};
  observe('largest-contentful-paint', (entries) => {
    const last = entries[entries.length - 1];
    if (last) {
      lcp = last.startTime;
      lcpExtra = lcpAttrs(last as unknown as LcpEntryLike); // the element, while the node is still in the page
    }
  });
  let cls = 0;
  let worst: { value: number; element?: string } | undefined;
  observe('layout-shift', (entries) => {
    const shifts = entries as unknown as ShiftEntryLike[];
    for (const e of shifts) if (!e.hadRecentInput) cls += e.value;
    const w = worstShift(shifts);
    if (w && (!worst || w.value > worst.value)) worst = w;
  });
  let longTasks = 0;
  observe('longtask', (entries) => {
    // A long task belongs to the page being shown now, which after a client-side page change is not the page that was opened.
    for (const e of entries) if (longTasks++ < MAX_LONG_TASKS) send('web.longtask', e.duration, { route: location.pathname });
  });

  const settle = () => {
    if (lcp >= 0) {
      send('web.lcp', lcp, lcpExtra);
      lcp = -1;
    }
    if (cls > 0) {
      // durationMs holds the score times 1000, so it can be summarised like the other timings; attrs.value is the plain score.
      emit({ type: 'metric', name: 'web.cls', durationMs: Math.round(cls * 1000), attrs: { route: landing, value: Math.round(cls * 1000) / 1000, ...(worst?.element ? { shiftElement: worst.element, shiftValue: Math.round(worst.value * 1000) / 1000 } : {}) } }, path());
      cls = 0;
    }
  };
  const onFirstInput = () => {
    settle();
    document.removeEventListener('click', onFirstInput, true);
    document.removeEventListener('keydown', onFirstInput, true);
  };
  const onHidden = () => {
    if (document.visibilityState === 'hidden') settle();
  };
  document.addEventListener('click', onFirstInput, true);
  document.addEventListener('keydown', onFirstInput, true);
  document.addEventListener('visibilitychange', onHidden);
  window.addEventListener('pagehide', settle);
  return () => {
    settle();
    document.removeEventListener('click', onFirstInput, true);
    document.removeEventListener('keydown', onFirstInput, true);
    document.removeEventListener('visibilitychange', onHidden);
    window.removeEventListener('pagehide', settle);
  };
}

export interface ClientNavigator {
  userAgent: string;
  language?: string;
  userAgentData?: { brands?: Array<{ brand: string }>; platform?: string; mobile?: boolean };
  connection?: { effectiveType?: string; downlink?: number; rtt?: number; saveData?: boolean };
  deviceMemory?: number;
  hardwareConcurrency?: number;
  onLine?: boolean;
}

/** Browser, system and screen facts for the session header. Nothing that identifies a person (no IP, no fingerprint). */
export function describeClient(nav: ClientNavigator = navigator, win: { innerWidth: number; innerHeight: number; devicePixelRatio?: number } = window): Record<string, string | number> {
  const ua = nav.userAgent;
  const brand = nav.userAgentData?.brands?.map((b) => b.brand).find((b) => !/not.?a.?brand|chromium/i.test(b));
  const browser =
    (/Edg\//.test(ua) && 'Edge') ||
    (/Firefox\//.test(ua) && 'Firefox') ||
    brand ||
    (/Chrome\//.test(ua) && 'Chrome') ||
    (/Safari\//.test(ua) && 'Safari') ||
    'Unknown';
  const os =
    (/iPhone|iPad|iPod/.test(ua) && 'iOS') ||
    (/Android/.test(ua) && 'Android') ||
    (/Mac OS X/.test(ua) && 'Mac OS X') ||
    (/Windows/.test(ua) && 'Windows') ||
    (/Linux/.test(ua) && 'Linux') ||
    nav.userAgentData?.platform ||
    'Unknown';
  const device = /iPad|Tablet/.test(ua) ? 'Tablet' : nav.userAgentData?.mobile || /Mobi|Android|iPhone/.test(ua) ? 'Mobile' : 'Desktop';
  let timezone = '';
  try {
    timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    /* ignore */
  }
  const out: Record<string, string | number> = { browser, os, device, viewport: `${win.innerWidth}x${win.innerHeight}`, language: nav.language ?? '', timezone, pixelRatio: win.devicePixelRatio ?? 1 };
  // Context Sentry and Dynatrace show for a session: network quality and how strong the device is. Only what the browser offers.
  const c = nav.connection;
  if (c?.effectiveType) out.connection = c.effectiveType;
  if (typeof c?.downlink === 'number') out.downlinkMbps = c.downlink;
  if (typeof c?.rtt === 'number') out.rttMs = c.rtt;
  if (c?.saveData) out.saveData = 1;
  if (typeof nav.deviceMemory === 'number') out.deviceMemoryGb = nav.deviceMemory;
  if (typeof nav.hardwareConcurrency === 'number') out.cpuCores = nav.hardwareConcurrency;
  if (nav.onLine === false) out.online = 0;
  return out;
}

/** Plain facts the app wants on the session ("plan", "tenant", ...): few, short, and never sensitive. */
export function cleanMetadata(meta: Record<string, string | number | boolean>): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(meta).slice(0, 10)) {
    out[truncate(k, 40)] = typeof v === 'string' ? truncate(v, 100) : v;
  }
  return out;
}

export interface ScrollTracker {
  /** Report how far down the page the person got, then start measuring the next page (`nextRoute`, default the current one). */
  flush(nextRoute?: string): void;
  stop(): void;
}

/**
 * How far down each page the person scrolled, as a `scroll.depth` event with `maxPct` (the deepest point reached, as a share of
 * the page height, counting the first screen), the page height `dh` and the viewport height `vh`. One per page view, sent when
 * they leave it (a client-side page change, the tab being hidden, or the SDK stopping).
 */
export function trackScroll(emit: Emit): ScrollTracker {
  let route = location.pathname;
  let max = 0;
  let sent = false;
  const measure = () => {
    const dh = document.documentElement.scrollHeight;
    const vh = window.innerHeight;
    if (!dh || !vh) return undefined;
    return { dh, vh, pct: Math.min(100, Math.round(((window.scrollY + vh) / dh) * 100)) };
  };
  const onScroll = () => {
    const m = measure();
    if (m && m.pct > max) max = m.pct;
    sent = false; // the person moved on this page since the last report
  };
  const flush = (next?: string) => {
    const m = measure();
    if (m && !sent) emit({ type: 'ui', name: 'scroll.depth', attrs: { route, maxPct: Math.max(max, m.pct), dh: m.dh, vh: m.vh } }, scrubUrl(location.href));
    route = next ?? location.pathname;
    max = 0;
    sent = next !== undefined ? false : true;
  };
  const onHidden = () => {
    if (document.visibilityState === 'hidden') flush();
  };
  const onPageHide = () => flush();
  window.addEventListener('scroll', onScroll, { passive: true });
  document.addEventListener('visibilitychange', onHidden);
  window.addEventListener('pagehide', onPageHide);
  return {
    flush,
    stop: () => {
      flush();
      window.removeEventListener('scroll', onScroll);
      document.removeEventListener('visibilitychange', onHidden);
      window.removeEventListener('pagehide', onPageHide);
    },
  };
}
