import { mockEnvironments, setMockEnvironments } from './environments';
import type { CatalogService, SessionDetail, TimelineEvent } from '../api/types';
import { parseClaims } from '../lib/jwt';
import { CATALOG, MOCK_BASE, SESSIONS, fakeUserHash, makeReplayEvents } from './fixtures';
import { handleAppConfig, resetMockAppConfig } from './appconfig';
import { handleContent, resetMockContent } from './content';
import { handleRollouts, resetMockRollouts } from './rollouts';
import { handleExperiments, resetMockExperiments } from './experiments';
import { mockFeedback, mockFeedbackComments, mockFeedbackSurveys, mockSessionFeedback } from './feedback';
import { mockHeatmap } from './heatmap';
import { mockIssue, mockIssueEvents, mockErrorCapture, mockIssues, mockPerformance, mockSources, resetMockIssues, setMockErrorCapture, setMockIssueState, setMockSources } from './issues';
import { mockOverview } from './overview';
import { mockPageDetail, mockPageSessions } from './pagedetail';
import { mockPages } from './pages';
import { mockReleases } from './releases';

export interface MockResponse {
  status: number;
  body: unknown;
}

function detailAppsFor(token: string | undefined): string[] {
  const c = token ? parseClaims(token) : undefined;
  if (!c) return [];
  if (c.journey_admin || c.journey_apps?.includes('*')) return ['*'];
  return c.journey_apps ?? [];
}

const DAY_MS = 24 * 3600 * 1000;
const can = (detail: string[], app: string) => detail.includes('*') || detail.includes(app);

function redact(e: TimelineEvent, detail: string[]): TimelineEvent {
  if (can(detail, e.app)) return e;
  const { ts, type, app, name, severity, durationMs } = e;
  const route = e.type === 'nav' ? e.attrs?.route : undefined;
  const service = e.attrs?.service; // a backend span's service name is skeleton, like the real API
  const attrs = { ...(route ? { route } : {}), ...(typeof service === 'string' ? { service } : {}) };
  return { ts, type, app, name, severity, durationMs, ...(Object.keys(attrs).length ? { attrs } : {}) };
}

/** Hand edits by lower-cased service name; the fixture CATALOG stays as the "imported" rows. */
const OVERRIDES = new Map<string, CatalogService>();
const FIELDS = ['apiUrl', 'appId', 'appName', 'team', 'contact', 'category'] as const;

function effective(): CatalogService[] {
  const out = new Map(CATALOG.map((c) => [c.service.toLowerCase(), c]));
  for (const [k, o] of OVERRIDES) {
    const base = out.get(k);
    const set = FIELDS.filter((f) => o[f]);
    out.set(k, { ...(base ?? {}), ...o, ...Object.fromEntries(FIELDS.filter((f) => !o[f] && base?.[f]).map((f) => [f, base![f]])), imported: !!base, overridden: [...set] });
  }
  return [...out.values()];
}

/** The capture switch per app suite, as the real API keeps it. Maple Market is the one suite in the demo. */
const CAPTURE = new Map<string, { enabled: boolean; updatedBy?: string; updatedAt?: number }>([['maple-market', { enabled: true }]]);

/** Release notes by release name. 2.4.1 has a long text (to try Read more), 2.4.2 a short one, 2.4.0 none. */
const LONG = 'Fixes the price lookup on the catalog page, which threw a TypeError when a product had no price.\n\n- Catalog: show "Price on request" instead of failing.\n- Checkout: the order button is now green in the Complete purchase test.\n- API: products are cached for 30 seconds, which should make the catalog about a third faster.\n- Known issue: recommendations can take longer than a second on slow connections.\n\nRollout: 25% of sessions for the first 12 hours.';
const NOTES = new Map<string, { release: string; notes: string; updatedBy?: string; updatedAt?: number }>();
function resetNotes(): void {
  NOTES.clear();
  NOTES.set('2.4.1', { release: '2.4.1', notes: LONG, updatedBy: 'ada', updatedAt: Date.now() - 3 * 3600_000 });
  NOTES.set('2.4.2', { release: '2.4.2', notes: 'Rolls back the catalog cache and fixes the TypeError properly.', updatedBy: 'ada', updatedAt: Date.now() - 3600_000 });
}
resetNotes();

/** Test helper: forget every hand edit (catalog rows and the capture switch). */
export function resetMockCatalog(): void {
  OVERRIDES.clear();
  CAPTURE.set('maple-market', { enabled: true });
  resetMockIssues();
  resetMockExperiments();
  resetNotes();
  resetMockContent();
  resetMockAppConfig();
  resetMockRollouts();
}

/** Pure mock of the query API from docs/contracts.md, including authz and redaction. */
export function handleMock(rawUrl: string, authorization: string | null, method = 'GET', rawBody?: string): MockResponse {
  const token = authorization?.replace(/^Bearer\s+/i, '');
  if (!token || !parseClaims(token)) return { status: 401, body: { error: 'unauthorized' } };
  const detail = detailAppsFor(token);
  const url = new URL(rawUrl, MOCK_BASE);
  const path = url.pathname;
  const q = url.searchParams;

  if (path === '/healthz') return { status: 200, body: { ok: true } };
  if (path === '/v1/catalog/services') return { status: 200, body: { services: effective() } };
  const ov = /^\/v1\/catalog\/services\/([^/]+)\/override$/.exec(path);
  if (ov && (method === 'PUT' || method === 'DELETE')) {
    if (!parseClaims(token)?.journey_admin) return { status: 403, body: { error: 'only admins can edit the catalog' } };
    const service = decodeURIComponent(ov[1]!);
    const key = service.toLowerCase();
    if (method === 'DELETE') return OVERRIDES.delete(key) ? { status: 204, body: undefined } : { status: 404, body: { error: 'not found' } };
    let f: Partial<Record<(typeof FIELDS)[number], string>>;
    try {
      f = JSON.parse(rawBody || '{}');
    } catch {
      return { status: 400, body: { error: 'invalid body' } };
    }
    if (!FIELDS.some((k) => f[k]?.trim())) return { status: 400, body: { error: 'set at least one of appId, appName, team, contact, category, apiUrl' } };
    OVERRIDES.set(key, { service, ...Object.fromEntries(FIELDS.map((k) => [k, f[k]?.trim() || undefined])), updatedBy: parseClaims(token)?.sub, updatedAt: Date.now() } as CatalogService);
    return { status: 200, body: effective().find((c) => c.service.toLowerCase() === key) };
  }

  if (path === '/v1/overview') {
    const from = Number(q.get('from'));
    const to = Number(q.get('to'));
    if (!(from > 0 && to > from)) return { status: 400, body: { error: 'from and to are required (epoch ms), and to must be after from' } };
    const bucket = q.get('bucket') ?? 'day';
    if (bucket !== 'hour' && bucket !== 'day') return { status: 400, body: { error: 'bucket must be hour or day' } };
    if ((to - from) / 3600000 > (bucket === 'hour' ? 72 : 31 * 24)) return { status: 400, body: { error: bucket === 'hour' ? 'an hourly period is at most 72 hours' : 'the period is at most 31 days' } };
    return { status: 200, body: mockOverview(SESSIONS, from, to, bucket) };
  }
  const ac = handleAppConfig(method, path, q, rawBody, !!parseClaims(token)?.journey_admin, parseClaims(token)?.sub ?? 'someone');
  if (ac) return ac;
  const ro = handleRollouts(method, path, q, rawBody, !!parseClaims(token)?.journey_admin, parseClaims(token)?.sub ?? 'someone');
  if (ro) return ro;
  const ct = handleContent(method, path, q, rawBody, !!parseClaims(token)?.journey_admin, parseClaims(token)?.sub ?? 'someone');
  if (ct) return ct;
  const ab = handleExperiments(method, path, q, rawBody, !!parseClaims(token)?.journey_admin, parseClaims(token)?.sub ?? 'someone');
  if (ab) return ab;
  if (path === '/v1/release-notes' && method === 'GET') return { status: 200, body: { notes: [...NOTES.values()], canEdit: !!parseClaims(token)?.journey_admin } };
  const rn = /^\/v1\/release-notes\/([^/]+)$/.exec(path);
  if (rn && method === 'PUT') {
    if (!parseClaims(token)?.journey_admin) return { status: 403, body: { error: 'only admins can edit release notes' } };
    const release = decodeURIComponent(rn[1]!);
    let b: { notes?: unknown };
    try {
      b = JSON.parse(rawBody || '{}');
    } catch {
      return { status: 400, body: { error: 'invalid body' } };
    }
    if (typeof b.notes !== 'string') return { status: 400, body: { error: 'the body is {"notes": "what changed"}' } };
    const text = b.notes.trim();
    if (text.length > 4000) return { status: 400, body: { error: 'the notes are at most 4000 characters' } };
    if (!text) {
      NOTES.delete(release);
      return { status: 200, body: { release, notes: '' } };
    }
    const n = { release, notes: text, updatedBy: parseClaims(token)?.sub, updatedAt: Date.now() };
    NOTES.set(release, n);
    return { status: 200, body: n };
  }
  if (path === '/v1/issues' && method === 'GET') {
    const r = mockIssues(q, detail);
    return 'error' in r ? { status: 400, body: r } : { status: 200, body: r };
  }
  const issuePath = /^\/v1\/issues\/(\d+)(\/state|\/events)?$/.exec(path);
  if (issuePath) {
    const n = Number(issuePath[1]);
    if (issuePath[2] === '/events' && method === 'GET') {
      const r = mockIssueEvents(n, q, detail);
      return r ? { status: 200, body: r } : { status: 404, body: { error: 'no such issue' } };
    }
    if (issuePath[2] && method === 'PUT') {
      let body: { state?: unknown };
      try {
        body = JSON.parse(rawBody || '{}');
      } catch {
        return { status: 400, body: { error: 'invalid body' } };
      }
      if (body.state !== 'open' && body.state !== 'closed' && body.state !== 'ignored') return { status: 400, body: { error: 'the body is {"state": "open"}, {"state": "closed"} or {"state": "ignored"}' } };
      const r = setMockIssueState(n, body.state, parseClaims(token)?.sub, detail);
      return r ? { status: 200, body: r } : { status: 404, body: { error: 'no such issue' } };
    }
    if (!issuePath[2] && method === 'GET') {
      const r = mockIssue(n, q, detail);
      return r ? { status: 200, body: r } : { status: 404, body: { error: 'no such issue' } };
    }
  }
  if (path === '/v1/settings/environments' && method === 'GET') return { status: 200, body: mockEnvironments(!!parseClaims(token)?.journey_admin) };
  const envPut = /^\/v1\/settings\/environments\/([^/]+)$/.exec(path);
  if (envPut && method === 'PUT') {
    if (!parseClaims(token)?.journey_admin) return { status: 403, body: { error: 'only admins can change the Journey settings' } };
    let body: { environments?: unknown };
    try {
      body = JSON.parse(rawBody || '{}');
    } catch {
      return { status: 400, body: { error: 'invalid body' } };
    }
    const r = setMockEnvironments(decodeURIComponent(envPut[1]!), body.environments, true);
    return r ? { status: 200, body: r } : { status: 400, body: { error: 'an environment is a short name of letters, digits, ".", "_" or "-" (like production or staging), listed once' } };
  }
  if (path === '/v1/settings/errors' && method === 'GET') return { status: 200, body: { ...mockErrorCapture(), canEdit: !!parseClaims(token)?.journey_admin } };
  const errCap = /^\/v1\/settings\/errors\/([^/]+)$/.exec(path);
  if (errCap && method === 'PUT') {
    if (!parseClaims(token)?.journey_admin) return { status: 403, body: { error: 'only admins can change the Journey settings' } };
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(rawBody || '{}');
    } catch {
      return { status: 400, body: { error: 'invalid body' } };
    }
    const change: Record<string, boolean> = {};
    for (const k of ['javascript', 'api', 'backend']) if (typeof body[k] === 'boolean') change[k] = body[k] as boolean;
    if (!Object.keys(change).length) return { status: 400, body: { error: 'the body names the kinds to change, such as {"api": false}' } };
    const r = setMockErrorCapture(decodeURIComponent(errCap[1]!), change, parseClaims(token)?.sub);
    return r ? { status: 200, body: r } : { status: 404, body: { error: 'no such app' } };
  }
  if (path === '/v1/settings/issues' && method === 'GET') return { status: 200, body: { ...mockSources(), canEdit: !!parseClaims(token)?.journey_admin } };
  const iss = /^\/v1\/settings\/issues\/([^/]+)$/.exec(path);
  if (iss && method === 'PUT') {
    if (!parseClaims(token)?.journey_admin) return { status: 403, body: { error: 'only admins can change the Journey settings' } };
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(rawBody || '{}');
    } catch {
      return { status: 400, body: { error: 'invalid body' } };
    }
    const change: Record<string, boolean> = {};
    for (const k of ['javascript', 'api', 'backend']) if (typeof body[k] === 'boolean') change[k] = body[k] as boolean;
    if (!Object.keys(change).length) return { status: 400, body: { error: 'the body names the kinds to change, such as {"api": false}' } };
    const r = setMockSources(decodeURIComponent(iss[1]!), change, parseClaims(token)?.sub);
    return r ? { status: 200, body: r } : { status: 404, body: { error: 'no such app' } };
  }
  if (path === '/v1/releases') {
    const from = Number(q.get('from'));
    const to = Number(q.get('to'));
    if (!(from > 0 && to > from)) return { status: 400, body: { error: 'from and to are required (epoch ms), and to must be after from' } };
    const bucket = q.get('bucket') ?? 'day';
    if (bucket !== 'hour' && bucket !== 'day') return { status: 400, body: { error: 'bucket must be hour or day' } };
    const body = mockReleases(from, to, bucket);
    // browser and device are detail data
    body.stragglers.list = body.stragglers.list.map((s) => (can(detail, s.app ?? '') ? s : { ...s, browser: undefined, device: undefined }));
    return { status: 200, body };
  }
  if (path === '/v1/app-releases') {
    const from = Number(q.get('from'));
    const to = Number(q.get('to'));
    if (!(from > 0 && to > from)) return { status: 400, body: { error: 'from and to are required (epoch ms), and to must be after from' } };
    // Each micro app ships on its own: versions of their own, on different days (the same as the seed).
    const day = 86_400_000;
    const deploys: Record<string, Array<[string, number]>> = { shell: [['5.1.0', 13], ['5.1.1', 4]], catalog: [['1.8.0', 16], ['1.9.0', 8], ['1.9.1', 2]], checkout: [['3.3.0', 11], ['3.4.0', 6]] };
    const apps = Object.fromEntries(Object.entries(deploys).map(([a, l]) => [a, l.map(([release, ago]) => ({ release, firstSeen: Date.now() - ago * day })).filter((r) => r.firstSeen >= from && r.firstSeen < to)]));
    return { status: 200, body: { from, to, apps } };
  }
  if (path === '/v1/performance') {
    const from = Number(q.get('from'));
    const to = Number(q.get('to'));
    if (!(from > 0 && to > from)) return { status: 400, body: { error: 'from and to are required (epoch ms), and to must be after from' } };
    const bucket = q.get('bucket') ?? 'day';
    if (bucket !== 'hour' && bucket !== 'day') return { status: 400, body: { error: 'bucket must be hour or day' } };
    if ((to - from) / 3600000 > (bucket === 'hour' ? 72 : 31 * 24)) return { status: 400, body: { error: bucket === 'hour' ? 'an hourly period is at most 72 hours' : 'the period is at most 31 days' } };
    return { status: 200, body: mockPerformance(from, to, bucket, q.get('app') ?? '') };
  }
  if (path === '/v1/feedback' || path === '/v1/feedback/responses' || path === '/v1/feedback/surveys') {
    const from = Number(q.get('from'));
    const to = Number(q.get('to'));
    if (!(from > 0 && to > from)) return { status: 400, body: { error: 'from and to are required (epoch ms), and to must be after from' } };
    if (path === '/v1/feedback/responses') return { status: 200, body: mockFeedbackComments(from, to, detail, Number(q.get('limit')) || 10, q.get('cursor') ?? '') };
    const bucket = q.get('bucket') ?? 'day';
    if (bucket !== 'day' && bucket !== 'month') return { status: 400, body: { error: 'bucket must be day or month' } };
    if ((to - from) / DAY_MS > (bucket === 'day' ? 92 : 25 * 31)) return { status: 400, body: { error: bucket === 'day' ? 'a daily period is at most 92 days' : 'a monthly period is at most 25 months' } };
    if (path === '/v1/feedback/surveys') return { status: 200, body: mockFeedbackSurveys(from, to, bucket) };
    return { status: 200, body: mockFeedback(from, to, bucket) };
  }
  if (path === '/v1/settings/capture' && method === 'GET') {
    return { status: 200, body: { suites: [...CAPTURE.entries()].map(([suite, s]) => ({ suite, ...s })), canEdit: !!parseClaims(token)?.journey_admin } };
  }
  const cap = /^\/v1\/settings\/capture\/([^/]+)$/.exec(path);
  if (cap && method === 'PUT') {
    if (!parseClaims(token)?.journey_admin) return { status: 403, body: { error: 'only admins can change the Journey settings' } };
    const suite = decodeURIComponent(cap[1]!);
    if (!CAPTURE.has(suite)) return { status: 404, body: { error: 'no such app' } };
    let body: { enabled?: unknown };
    try {
      body = JSON.parse(rawBody || '{}');
    } catch {
      return { status: 400, body: { error: 'invalid body' } };
    }
    if (typeof body.enabled !== 'boolean') return { status: 400, body: { error: 'the body is {"enabled": true} or {"enabled": false}' } };
    const saved = { enabled: body.enabled, updatedBy: parseClaims(token)?.sub, updatedAt: Date.now() };
    CAPTURE.set(suite, saved);
    return { status: 200, body: { suite, ...saved } };
  }
  if (path === '/v1/heatmap') {
    const app = q.get('app') ?? '';
    const route = q.get('route') ?? '';
    if (!app || !route.startsWith('/')) return { status: 400, body: { error: 'app and route are required, and route must be a plain path' } };
    const kind = q.get('kind') ?? 'click';
    if (kind !== 'click' && kind !== 'rage' && kind !== 'dead') return { status: 400, body: { error: 'kind must be click, rage or dead' } };
    if (!can(detail, app)) return { status: 403, body: { error: 'heat maps need access to this app' } };
    return { status: 200, body: mockHeatmap(SESSIONS, app, route, q.get('from') ? Number(q.get('from')) : 0, q.get('to') ? Number(q.get('to')) : Number.MAX_SAFE_INTEGER, { kind, device: q.get('device') || undefined, browser: q.get('browser') || undefined }) };
  }
  if (path === '/v1/pages/sessions') {
    const app = q.get('app') ?? '';
    const route = q.get('route') ?? '';
    if (!app || !route.startsWith('/')) return { status: 400, body: { error: 'app and route are required, and route must be a plain path' } };
    const limit = Math.min(Math.max(Number(q.get('limit')) || 10, 1), 50);
    const offset = Math.max(Number(q.get('offset')) || 0, 0);
    const d = mockPageSessions(SESSIONS, app, route, q.get('from') ? Number(q.get('from')) : 0, q.get('to') ? Number(q.get('to')) : Number.MAX_SAFE_INTEGER, can(detail, app), { limit, offset, errorsOnly: q.get('errors') === '1' });
    return d ? { status: 200, body: d } : { status: 404, body: { error: 'no views of this page in these dates' } };
  }
  if (path === '/v1/pages/detail') {
    const app = q.get('app') ?? '';
    const route = q.get('route') ?? '';
    if (!app || !route.startsWith('/')) return { status: 400, body: { error: 'app and route are required, and route must be a plain path' } };
    const d = mockPageDetail(SESSIONS, app, route, q.get('from') ? Number(q.get('from')) : 0, q.get('to') ? Number(q.get('to')) : Number.MAX_SAFE_INTEGER, can(detail, app));
    return d ? { status: 200, body: d } : { status: 404, body: { error: 'no views of this page in these dates' } };
  }
  if (path === '/v1/pages') {
    // The fixture sessions sit at a fixed date, so unlike the real API the mock has no "last 7 days" default.
    const to = q.get('to') ? Number(q.get('to')) : Number.MAX_SAFE_INTEGER;
    const from = q.get('from') ? Number(q.get('from')) : 0;
    if (!(to > from)) return { status: 400, body: { error: 'to must be after from' } };
    return { status: 200, body: mockPages(SESSIONS, from, to, q.get('app') || undefined) };
  }

  if (path === '/v1/sessions') {
    const username = q.get('username')?.trim().toLowerCase();
    const hash = q.get('userHash') ?? (username ? fakeUserHash(username) : undefined);
    const sid = q.get('sessionId')?.trim();
    const from = q.get('from') ? Number(q.get('from')) : undefined;
    const to = q.get('to') ? Number(q.get('to')) : undefined;
    const limit = Math.min(Number(q.get('limit') ?? 50) || 50, 100);
    const sessions = SESSIONS.map((s) => ({ ...s.summary, ...(mockSessionFeedback(s.summary.sessionId, detail, s.summary.endedAt, false) ? { feedback: mockSessionFeedback(s.summary.sessionId, detail, s.summary.endedAt, false) } : {}) }))
      .filter((s) => (hash ? s.userHash === hash : true))
      .filter((s) => (sid ? s.sessionId === sid : true))
      .filter((s) => (from !== undefined ? s.startedAt >= from : true))
      .filter((s) => (to !== undefined ? s.startedAt <= to : true))
      .sort((a, b) => b.startedAt - a.startedAt);
    // a page at a time: `cursor` is how many were already given (c<N>), and `has` lists what a session must have, all of it
    const names = (q.get('has') ?? '').split(',').filter(Boolean);
    if (names.some((n) => !['errors', 'clicks', 'rage', 'feedback'].includes(n))) return { status: 400, body: { error: 'has is a list of errors, clicks, rage and feedback' } };
    const cursor = q.get('cursor');
    const offset = cursor === null ? 0 : /^c\d+$/.test(cursor) ? Number(cursor.slice(1)) : -1;
    if (offset < 0) return { status: 400, body: { error: 'invalid cursor' } };
    const matching = sessions.filter((s) => names.every((n) => (n === 'errors' ? s.errorCount > 0 : n === 'clicks' ? (s.stats?.clicks ?? 0) > 0 : n === 'rage' ? (s.stats?.rageClicks ?? 0) > 0 : !!s.feedback)));
    const page = matching.slice(offset, offset + limit);
    const nextCursor = offset + limit < matching.length ? `c${offset + limit}` : undefined;
    sessions.splice(0, sessions.length, ...page);
    const sums = sessions.map((s) => s.stats!);
    const durs = SESSIONS.filter((x) => sessions.some((y) => y.sessionId === x.summary.sessionId)).flatMap((x) => x.events.filter((e) => e.name === 'http.request').map((e) => e.durationMs ?? 0)).sort((a, b) => a - b);
    const aggregates = {
      apiCalls: sums.reduce((n, s) => n + s.apiCalls, 0),
      apiErrors: sums.reduce((n, s) => n + s.apiErrors, 0),
      apiP95Ms: durs.length ? durs[Math.min(durs.length - 1, Math.ceil(0.95 * durs.length) - 1)]! : 0,
    };
    return { status: 200, body: { sessions, aggregates, ...(nextCursor ? { nextCursor } : {}) } };
  }

  const m = /^\/v1\/sessions\/([^/]+)(?:\/(timeline|replay)(?:\/([^/]+)\/(\d+))?)?$/.exec(path);
  if (!m) return { status: 404, body: { error: 'not found' } };
  const session = SESSIONS.find((s) => s.summary.sessionId === decodeURIComponent(m[1]!));
  if (!session) return { status: 404, body: { error: 'not found' } };
  const sub = m[2];

  if (!sub) {
    const allowed = session.summary.apps.some((a) => can(detail, a));
    const body: SessionDetail = {
      ...session.summary,
      steps: session.steps,
      detailApps: detail,
      ...(mockSessionFeedback(session.summary.sessionId, detail, session.summary.endedAt, true) ? { feedback: mockSessionFeedback(session.summary.sessionId, detail, session.summary.endedAt, true) } : {}),
      ...(allowed ? { username: session.username } : {}),
    };
    return { status: 200, body };
  }

  if (sub === 'timeline') {
    const types = q.get('types')?.split(',').filter(Boolean);
    const app = q.get('app');
    const limit = Math.min(Number(q.get('limit') ?? 200) || 200, 200);
    const start = q.get('cursor') ? Number(atob(q.get('cursor')!).replace('i:', '')) : 0;
    const filtered = session.events.filter((e) => (!types || types.includes(e.type)) && (!app || e.app === app));
    const page = filtered.slice(start, start + limit).map((e) => redact(e, detail));
    const next = start + limit < filtered.length ? btoa(`i:${start + limit}`) : undefined;
    return { status: 200, body: { events: page, ...(next ? { nextCursor: next } : {}) } };
  }

  // replay
  const app = m[3] ?? q.get('app');
  if (!app || !can(detail, app)) return { status: 403, body: { error: 'forbidden' } };
  const first = session.steps.find((s) => s.app === app)?.ts ?? session.summary.startedAt;
  const all = makeReplayEvents(app, first);
  const size = Math.ceil(all.length / 3);
  const chunks = [0, 1, 2].map((i) => all.slice(i * size, (i + 1) * size));
  if (m[4] === undefined) {
    if (!session.summary.hasReplay || !session.summary.apps.includes(app)) return { status: 200, body: { chunks: [] } };
    return {
      status: 200,
      body: {
        chunks: chunks.map((c, seq) => ({
          seq,
          ts: c[0]!.timestamp,
          url: `/v1/sessions/${session.summary.sessionId}/replay/${app}/${seq}`,
        })),
      },
    };
  }
  const chunk = chunks[Number(m[4])];
  return chunk ? { status: 200, body: chunk } : { status: 404, body: { error: 'not found' } };
}

/** A fetch that answers `${MOCK_BASE}/...` locally. */
export function createMockFetch(latencyMs = 120, passthrough?: typeof fetch): typeof fetch {
  return async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(MOCK_BASE)) {
      if (passthrough) return passthrough(input, init);
      throw new TypeError(`mock fetch: unexpected URL ${url}`);
    }
    if (latencyMs) await new Promise((r) => setTimeout(r, latencyMs));
    if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
    const headers = new Headers(init?.headers);
    const { status, body } = handleMock(url, headers.get('Authorization'), init?.method ?? 'GET', typeof init?.body === 'string' ? init.body : undefined);
    return new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  };
}
