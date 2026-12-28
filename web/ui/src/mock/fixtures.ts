import type { CatalogService, EventType, JourneyStep, RrwebEvent, SessionStats, SessionSummary, Severity, TimelineEvent } from '../api/types';

const T0_CATALOG = Date.UTC(2026, 10, 20, 9, 0, 0);

/** The API catalog the mock serves. `inventory-api` is deliberately missing, so sessions show an unmapped service. */
export const CATALOG: CatalogService[] = [
  { service: 'billing-api', apiUrl: '/api/billing', appId: 'APP-2002', appName: 'Billing', team: 'Payments', contact: '#payments-oncall', category: 'billing', imported: true, overridden: ['team'], updatedBy: 'ada', updatedAt: T0_CATALOG },
  { service: 'claims-api', apiUrl: 'https://api.example.com/api/claims', appId: 'APP-1001', appName: 'Claims Portal', team: 'Claims Platform', contact: 'claims-platform@example.com', category: 'claims', imported: true, overridden: [] },
];

export const MOCK_BASE = 'https://mock.journey.local';
export const T0 = Date.UTC(2026, 10, 23, 14, 0, 0);

function mulberry32(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Not the real HMAC: just a stable fake so the mock can match `userHash`. */
export function fakeUserHash(username: string): string {
  let h = 2166136261;
  for (const c of username.trim().toLowerCase()) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  return h.toString(16).padStart(8, '0').repeat(8);
}

export interface FixtureSession {
  summary: SessionSummary;
  username: string;
  steps: JourneyStep[];
  events: TimelineEvent[];
}

const ROUTES: Record<string, string[]> = {
  shell: ['/', '/dashboard'],
  claims: ['/claims', '/claims/42', '/claims/42/documents'],
  billing: ['/billing', '/billing/pay', '/billing/receipt'],
};

function build(opts: {
  id: string;
  username: string;
  apps: string[];
  startOffsetMin: number;
  count: number;
  errorEvery: number;
  seed: number;
  hasReplay: boolean;
  convert?: boolean;
  /** Add the richer browser telemetry: session info, page timings, a rage-click burst and console output. */
  rich?: boolean;
}): FixtureSession {
  const rnd = mulberry32(opts.seed);
  const start = T0 - opts.startOffsetMin * 60_000;
  const events: TimelineEvent[] = [];
  const steps: JourneyStep[] = [];
  let ts = start;
  let appIdx = 0;
  const visits: Record<string, number> = {};
  let app = opts.apps[0]!;
  const navigate = () => {
    app = opts.apps[appIdx % opts.apps.length]!;
    appIdx++;
    const routes = ROUTES[app] ?? ['/'];
    const n = (visits[app] = (visits[app] ?? 0) + 1) - 1;
    const route = routes[n % routes.length]!;
    steps.push({ ts, app, route });
    events.push({ ts, type: 'nav', app, name: 'route_change', severity: 'info', attrs: { route } });
  };
  navigate();
  if (opts.rich) {
    const at = (offset: number) => start + offset;
    events.push(
      { ts: at(2), type: 'ui', app: 'shell', name: 'session.start', severity: 'info', attrs: { browser: 'Chrome', os: 'Mac OS X', device: 'Desktop', viewport: '1280x800', timezone: 'America/Chicago', release: '2.4.1', environment: 'staging', dist: 'canary', sdk: 'journey-sdk', sdkVersion: '0.1.0', connection: '4g', downlinkMbps: 9.5, rttMs: 50, deviceMemoryGb: 8, cpuCores: 10 } },
      { ts: at(3), type: 'ui', app: 'shell', name: 'session.metadata', severity: 'info', attrs: { plan: 'pay_as_you_go' } },
      { ts: at(10), type: 'metric', app: 'shell', name: 'web.ttfb', severity: 'info', durationMs: 180 },
      { ts: at(11), type: 'metric', app: 'shell', name: 'web.fcp', severity: 'info', durationMs: 640 },
      { ts: at(12), type: 'metric', app: 'shell', name: 'web.lcp', severity: 'info', durationMs: 3100, attrs: { element: 'main#app > section.hero > img.banner', elementTag: 'img', lcpUrl: 'https://cdn.example.com/hero.jpg', lcpSize: 184320 } },
      { ts: at(13), type: 'metric', app: 'shell', name: 'web.page_load', severity: 'info', durationMs: 1500 },
      { ts: at(14), type: 'metric', app: 'shell', name: 'web.longtask', severity: 'info', durationMs: 120 },
      // backend spans: two services the catalog knows (apps claims and billing), and one it does not
      { ts: at(20), type: 'trace', app: 'claims', name: 'GET /api/claims/items', severity: 'info', durationMs: 85, traceId: 'aa'.repeat(16), spanId: 'a1'.repeat(8), attrs: { 'span.kind': 'server', service: 'claims-api', 'http.status_code': 200, 'service.version': '3.1.0', 'deployment.environment.name': 'staging', 'container.name': 'claims-api-7d9f', 'container.image.name': 'registry.example.com/claims-api', 'container.image.tag': '3.1.0', 'host.name': 'ip-10-0-4-17', 'process.runtime.name': 'OpenJDK Runtime Environment', 'process.runtime.version': '21.0.5', 'vcs.revision': 'a1b2c3d' } },
      { ts: at(21), type: 'trace', app: 'billing', name: 'POST /api/billing/pay', severity: 'error', durationMs: 320, traceId: 'bb'.repeat(16), spanId: 'b1'.repeat(8), attrs: { 'span.kind': 'server', service: 'billing-api', 'http.status_code': 503 } },
      // nested work behind the billing request: payments.authorize -> a call to the payment provider; and a database query under claims
      { ts: at(20), type: 'trace', app: 'claims', name: 'db.query items', severity: 'info', durationMs: 30, traceId: 'aa'.repeat(16), spanId: 'a2'.repeat(8), attrs: { 'span.kind': 'internal', service: 'claims-api', parentSpanId: 'a1'.repeat(8), 'db.system': 'postgresql' } },
      { ts: at(21), type: 'trace', app: 'billing', name: 'payments.authorize', severity: 'error', durationMs: 250, traceId: 'bb'.repeat(16), spanId: 'b2'.repeat(8), attrs: { 'span.kind': 'internal', service: 'billing-api', parentSpanId: 'b1'.repeat(8) } },
      { ts: at(21), type: 'trace', app: 'billing', name: 'POST demo-pay', severity: 'error', durationMs: 200, traceId: 'bb'.repeat(16), spanId: 'b3'.repeat(8), attrs: { 'span.kind': 'client', service: 'billing-api', parentSpanId: 'b2'.repeat(8) } },
      { ts: at(22), type: 'trace', app: 'inventory-api', name: 'GET /api/stock', severity: 'info', durationMs: 40, traceId: 'cc'.repeat(16), spanId: 'c1'.repeat(8), attrs: { 'span.kind': 'server', 'http.status_code': 200 } },
    );
  }
  for (let i = 1; i < opts.count; i++) {
    ts += Math.floor(40 + rnd() * 900);
    if (opts.rich && i === 20) {
      for (let k = 0; k < 5; k++) {
        events.push({ ts: ts + k * 150, type: 'ui', app, name: 'click', severity: 'info', attrs: { tag: 'button', selector: 'button#send-money', x: 400, y: 300 } });
      }
      ts += 800;
      events.push({ ts, type: 'log', app, name: 'console.warn', severity: 'warn', attrs: { message: 'payment token refresh deferred, retrying' } });
      ts += 200;
      events.push({ ts, type: 'log', app, name: 'console.error', severity: 'error', attrs: { message: 'TransferError: balance check failed' } });
      continue;
    }
    const r = rnd();
    if (i % 45 === 0) {
      navigate();
      continue;
    }
    const isError = opts.errorEvery > 0 && i % opts.errorEvery === 0;
    let type: EventType = r < 0.35 ? 'ui' : r < 0.75 ? 'trace' : r < 0.9 ? 'metric' : 'log';
    let name = type === 'ui' ? 'click' : type === 'trace' ? 'http.request' : type === 'metric' ? 'web.lcp' : 'browser.log';
    let severity: Severity = 'info';
    const e: TimelineEvent = { ts, type, app, name, severity };
    if (type === 'trace') {
      const status = isError ? 503 : 200;
      e.durationMs = Math.floor(20 + rnd() * 600);
      e.traceId = Math.floor(rnd() * 2 ** 32).toString(16).padStart(8, '0').repeat(4);
      e.spanId = Math.floor(rnd() * 2 ** 32).toString(16).padStart(8, '0').repeat(2);
      const method = rnd() < 0.8 ? 'GET' : 'POST';
      e.attrs = {
        method,
        path: `/api/${app}/items`,
        status,
        statusText: isError ? 'Service Unavailable' : 'OK',
        requestHeaders: { accept: 'application/json', ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) },
        responseHeaders: { 'content-type': 'application/json', 'x-request-id': e.traceId.slice(0, 12) },
        timing: { dnsMs: 2, connectMs: 8, waitMs: Math.round(e.durationMs * 0.7), downloadMs: 3 },
        ...(method === 'POST' ? { requestBody: JSON.stringify({ itemId: `${app}-${i % 9}`, quantity: 1 }) } : {}),
        responseBody: JSON.stringify(isError ? { error: 'upstream_unavailable', status } : { items: [{ id: `${app}-1`, status: 'ok' }], status }),
      };
      if (isError) severity = 'error';
    } else if (type === 'ui') {
      e.attrs = { tag: 'button', testid: `${app}-action-${i % 5}`, selector: `button[data-testid="${app}-action-${i % 5}"]`, x: 120 + (i % 7) * 40, y: 200 };
    } else if (type === 'metric') {
      e.durationMs = Math.round(800 + rnd() * 2400);
      e.attrs = { value: e.durationMs, unit: 'ms' };
    } else {
      e.attrs = { message: 'cache refreshed' };
    }
    if (isError && type !== 'trace') {
      type = 'error';
      name = 'js.error';
      severity = 'error';
      e.attrs = { message: 'TypeError: cannot read properties of undefined', stack: 'at render (claims.js:120:14)\nat commit (react.js:99:2)' };
    }
    e.type = type;
    e.name = name;
    e.severity = severity;
    events.push(e);
  }
  if (opts.convert) {
    ts += 400;
    events.push({ ts, type: 'ui', app, name: 'conversion', severity: 'info', attrs: { orderId: `ord-${opts.id}`, value: 42 } });
  }
  const endedAt = events[events.length - 1]!.ts;
  return {
    username: opts.username,
    steps,
    events,
    summary: {
      sessionId: opts.id,
      userHash: fakeUserHash(opts.username),
      startedAt: start,
      endedAt,
      apps: opts.apps,
      errorCount: events.filter((e) => e.severity === 'error').length,
      eventCount: events.length,
      hasReplay: opts.hasReplay,
      path: pathOf(steps),
      stats: statsOf(events),
    },
  };
}

/** Same rules as the query API: apps visited in order (repeats collapsed). */
export function pathOf(steps: JourneyStep[]): string[] {
  const path: string[] = [];
  for (const s of [...steps].sort((a, b) => a.ts - b.ts)) if (s.app && path.at(-1) !== s.app) path.push(s.app);
  return path;
}

/** Rage-click bursts from click times alone: 3 or more clicks, each within a second of the one before (what query-api counts). */
export function rageBursts(ts: number[]): number {
  let n = 0;
  let run = 0;
  ts.forEach((t, i) => {
    run = i > 0 && t - ts[i - 1]! <= 1000 ? run + 1 : 1;
    if (run === 3) n++;
  });
  return n;
}

export function statsOf(events: TimelineEvent[]): SessionStats {
  const clickTimes = events.filter((e) => e.type === 'ui' && e.name === 'click').map((e) => e.ts).sort((a, b) => a - b);
  const calls = events.filter((e) => e.name === 'http.request');
  const durs = calls.map((e) => e.durationMs ?? 0).sort((a, b) => a - b);
  const lcp = events.filter((e) => e.name === 'web.lcp').at(-1)?.durationMs;
  return {
    apiCalls: calls.length,
    apiErrors: calls.filter((e) => e.severity === 'error').length,
    apiP95Ms: durs.length ? durs[Math.min(durs.length - 1, Math.ceil(0.95 * durs.length) - 1)]! : 0,
    jsErrors: events.filter((e) => e.type === 'error').length,
    ...(lcp === undefined ? {} : { lcpMs: lcp }),
    conversions: events.filter((e) => e.name === 'conversion').length,
    clicks: clickTimes.length,
    rageClicks: rageBursts(clickTimes),
  };
}

export const SESSIONS: FixtureSession[] = [
  build({ id: 's-1001', username: 'alice', apps: ['shell', 'claims', 'billing'], startOffsetMin: 30, count: 1200, errorEvery: 173, seed: 1, hasReplay: true, convert: true, rich: true }),
  build({ id: 's-1002', username: 'alice', apps: ['shell', 'claims'], startOffsetMin: 300, count: 120, errorEvery: 0, seed: 2, hasReplay: true }),
  build({ id: 's-1003', username: 'bob', apps: ['shell', 'billing'], startOffsetMin: 90, count: 80, errorEvery: 40, seed: 3, hasReplay: true, rich: true }),
  build({ id: 's-1004', username: 'carol', apps: ['shell'], startOffsetMin: 600, count: 25, errorEvery: 0, seed: 4, hasReplay: false }),
];

/** A tiny fake page. Text is "***" like a real masked recording. */
export function makeReplayEvents(app: string, startTs: number): RrwebEvent[] {
  const text = (id: number, textContent: string) => ({ type: 3, id, textContent });
  const el = (id: number, tagName: string, attributes: Record<string, string>, childNodes: unknown[]) => ({
    type: 2,
    id,
    tagName,
    attributes,
    childNodes,
  });
  const doc = {
    type: 0,
    id: 1,
    childNodes: [
      el(2, 'html', {}, [
        el(3, 'head', {}, [el(12, 'style', {}, [text(13, 'body{font-family:sans-serif;margin:0} header{background:#1f4e79;color:#fff;padding:16px} main{padding:24px} button{padding:8px 16px;font-size:16px} .card{border:1px solid #bbb;padding:12px;margin:12px 0;border-radius:6px}')])]),
        el(4, 'body', {}, [
          el(5, 'header', {}, [el(6, 'h1', {}, [text(7, '*****')])]),
          el(14, 'main', {}, [
            el(10, 'div', { class: 'card' }, [el(15, 'p', {}, [text(11, '*** ***** *** ****')])]),
            el(8, 'button', {}, [text(9, '******')]),
          ]),
        ]),
      ]),
    ],
  };
  const out: RrwebEvent[] = [
    { type: 4, timestamp: startTs, data: { href: `https://example.test/${app}`, width: 800, height: 450 } },
    { type: 2, timestamp: startTs + 5, data: { node: doc, initialOffset: { left: 0, top: 0 } } },
  ];
  for (let i = 0; i < 60; i++) {
    const t = startTs + 500 + i * 400;
    out.push({
      type: 3,
      timestamp: t,
      data: { source: 1, positions: [{ x: 100 + i * 8, y: 120 + (i % 10) * 12, id: 8, timeOffset: 0 }] },
    });
    if (i % 15 === 14) out.push({ type: 3, timestamp: t + 20, data: { source: 2, type: 2, id: 8, x: 100 + i * 8, y: 130 } });
  }
  return out;
}
