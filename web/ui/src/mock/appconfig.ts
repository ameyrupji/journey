import type { ConfigChange, ConfigStatus, ConfigVersion, HistoryEntry } from '../api/types';
import { countOf, diffDocs, docProblem, provenance, same, stringify, type Json } from '../lib/appconfig';
import type { Res } from './experiments';

/** An in-memory version of the application configuration API (docs/contracts.md), with the same rules: a version for every edit, one active, names for admins only. */
const HOUR = 3600 * 1000;
const bad = (error: string, status = 400): Res => ({ status, body: { error } });

interface Stored {
  version: number;
  doc: Json;
  note: string;
  base: number;
  createdBy: string;
  createdAt: number;
  changes: ConfigChange[];
  activations: Array<{ at: number; by: string }>;
}

let versions = new Map<string, Stored[]>();
let active = new Map<string, number>();
let audit = new Map<string, HistoryEntry[]>();

function add(app: string, doc: Json, by: string, at: number, note: string, base: number, activatedAt?: number): void {
  const list = versions.get(app) ?? [];
  const prev = list.at(-1);
  const changes = diffDocs(prev?.doc ?? {}, doc);
  const v: Stored = { version: list.length + 1, doc, note, base, createdBy: by, createdAt: at, changes, activations: activatedAt ? [{ at: activatedAt, by }] : [] };
  versions.set(app, [...list, v]);
  const c = countOf(changes);
  audit.set(app, [{ at, actor: by, action: 'config.version', detail: `version=${v.version} base=${base} added=${c.added} changed=${c.changed} removed=${c.removed}` }, ...(audit.get(app) ?? [])]);
  if (activatedAt) {
    active.set(app, v.version);
    audit.set(app, [{ at: activatedAt, actor: by, action: 'config.activate', detail: `version=${v.version} previous=${list.length}` }, ...(audit.get(app) ?? [])]);
  }
}

function fresh(): void {
  const now = Date.now();
  versions = new Map();
  active = new Map();
  audit = new Map();
  add('catalog', { cart: { maxItems: 5 }, theme: { accent: '#0969da' }, shipping: { freeOver: 50 } }, 'ada', now - 5 * 24 * HOUR, 'First configuration', 0, now - 5 * 24 * HOUR + 600_000);
  add('catalog', { cart: { maxItems: 10 }, theme: { accent: '#0969da' }, shipping: { freeOver: 50 }, recommendations: { count: 4, layout: 'list' } }, 'bo', now - 3 * 24 * HOUR, 'Bigger carts, and recommendations', 1, now - 3 * 24 * HOUR + 600_000);
  add('catalog', { cart: { maxItems: 10 }, theme: { accent: '#0969da' }, shipping: { freeOver: 60, tiers: [{ min: 1, rate: 5 }, { min: 3, rate: 3 }] }, recommendations: { count: 4, layout: 'list' } }, 'ada', now - 24 * HOUR, 'Raise free shipping, add rate tiers', 2, now - 24 * HOUR + 600_000);
  add('catalog', { cart: { maxItems: 15 }, theme: { accent: '#0969da' }, shipping: { freeOver: 60, tiers: [{ min: 1, rate: 5 }, { min: 3, rate: 3 }] }, recommendations: { count: 6, layout: 'grid' }, search: { pageSize: 20 } }, 'ada', now - 2 * HOUR, 'For the spring release: bigger carts, a grid and search', 3);
  add('shell', { maintenance: false }, 'ada', now - 6 * 24 * HOUR, 'First configuration', 0, now - 6 * 24 * HOUR + 600_000);
  add('checkout', { payment: { retryLimit: 2 } }, 'ada', now - 6 * 24 * HOUR, 'First configuration', 0, now - 6 * 24 * HOUR + 600_000);
  // the backends of checkout, each with a document of its own
  add('checkout/payments-api', { provider: { timeoutMs: 2000, retries: 3 }, limits: { maxOrder: 5000 } }, 'ada', now - 4 * 24 * HOUR, 'First configuration', 0, now - 4 * 24 * HOUR + 600_000);
  add('checkout/payments-api', { provider: { timeoutMs: 3000, retries: 3 }, limits: { maxOrder: 5000 } }, 'bo', now - 3 * HOUR, 'A slower provider: a longer timeout', 1);
  add('checkout/checkout-api', { pool: { size: 20 }, cache: { ttlSeconds: 60 } }, 'ada', now - 4 * 24 * HOUR, 'First configuration', 0, now - 4 * 24 * HOUR + 600_000);
  // staging has a configuration of its own, for catalog only: a smaller cart, active, and a draft after it
  add('catalog~staging', { cart: { maxItems: 3 }, theme: { accent: '#9a6700' } }, 'ada', now - 2 * 24 * HOUR, 'Staging: a small cart to test the limit', 0, now - 2 * 24 * HOUR + 600_000);
  add('catalog~staging', { cart: { maxItems: 3 }, theme: { accent: '#9a6700' }, shipping: { freeOver: 20 } }, 'bo', now - 5 * HOUR, 'Staging: free shipping from 20', 1);
  // the green channel of catalog: a copy of stable with another backend behind it, and a header for the gateway to route on
  add('catalog@green', { cart: { maxItems: 15 }, theme: { accent: '#0969da' }, journey: { apiBaseUrl: 'https://green.api.example.com', requestHeaders: { 'X-Release': 'green' } } }, 'ada', now - 6 * HOUR, 'The green backend', 0, now - 6 * HOUR + 600_000);
  add('catalog@green', { cart: { maxItems: 15 }, theme: { accent: '#1a7f37' }, journey: { apiBaseUrl: 'https://green.api.example.com', requestHeaders: { 'X-Release': 'green' } } }, 'bo', now - HOUR, 'A green accent while we test', 1);
}

/** The backends of each micro app (SERVICE_APPS): what an app can have a document for besides its browser one. */
const SERVICES: Record<string, string[]> = { checkout: ['checkout-api', 'payments-api'] };
fresh();
export function resetMockAppConfig(): void {
  fresh();
}

const KEY = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const ENV = /^[a-z0-9][a-z0-9-]{0,31}$/;
const CHANNEL = /^[a-z][a-z0-9-]{0,30}$/;
const SERVICE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MAX_NAMED = 20;

/** The environment a request is about (production when `environment` is absent) as the part of a scope that names it: nothing for production, `~staging` for another. */
function envTail(q: URLSearchParams): string | Res {
  const e = q.get('environment');
  if (e === null || e === '' || e === 'production') return '';
  return ENV.test(e) ? `~${e}` : bad('the environment is a short lower case name such as production');
}

/**
 * What the request is about: the app's browser document, a named configuration of it (`?name=`), or with ?service= one of its backends (admins only; a backend has one
 * configuration, so no name), in the channel named by ?channel= (stable by default) and the environment named by ?environment= (production by default).
 * A scope is written app[:name][/service][@channel][~environment].
 */
function scopeOf(app: string, q: URLSearchParams, admin: boolean): { scope: string } | Res {
  const service = q.get('service') ?? '';
  const channel = q.get('channel') ?? '';
  const name = q.get('name') ?? '';
  if (channel && channel !== 'stable' && !CHANNEL.test(channel)) return bad('the channel is a short lower case word such as preview, or stable');
  if (name && name !== 'default' && !NAME.test(name)) return bad('the name is a lower case word such as checkout-limits, or default');
  const tail = envTail(q);
  if (typeof tail !== 'string') return tail;
  const at = (channel && channel !== 'stable' ? `@${channel}` : '') + tail;
  const named = name && name !== 'default' ? `:${name}` : '';
  if (!service) return { scope: app + named + at };
  if (named) return bad('a backend service has one configuration');
  if (!SERVICE.test(service)) return bad('the service is a backend service name such as checkout-api');
  if (!admin) return bad('only admins can see the configuration of a backend', 403);
  if (!(SERVICES[app] ?? []).includes(service)) return bad('no such backend in this app', 404);
  return { scope: `${app}/${service}${at}` };
}
const statusOf = (v: Stored, act: number): ConfigStatus => (v.version === act ? 'active' : v.activations.length === 0 ? 'draft' : 'inactive');
const view = (app: string, v: Stored): ConfigVersion => {
  const c = countOf(v.changes);
  return { app, version: v.version, note: v.note || undefined, base: v.base, createdBy: v.createdBy, createdAt: v.createdAt, counts: c, activations: v.activations, status: statusOf(v, active.get(app) ?? 0) };
};

/** The names of the named configurations of an app that have a version in a scope's channel and environment (`at` is the `@channel~environment` tail). */
function namesOf(app: string, at: string): string[] {
  const out = new Set<string>();
  for (const [scope, list] of versions) {
    if (!list.length || !scope.startsWith(`${app}:`) || !scope.endsWith(at)) continue;
    const rest = scope.slice(app.length + 1, scope.length - at.length);
    if (!rest.includes('/') && !rest.includes('@') && !rest.includes('~')) out.add(rest);
  }
  return [...out].sort();
}

/** Every name an app has a named configuration under, in any channel or environment (the limit of 20 counts these). */
function allNames(app: string): Set<string> {
  const out = new Set<string>();
  for (const [scope, list] of versions) if (list.length && scope.startsWith(`${app}:`)) out.add(scope.slice(app.length + 1).split(/[@~/]/)[0]!);
  return out;
}

/** What an app has a configuration for: the browser's default document, its named ones, and each backend, with the active and newest version and who saved it. */
function targetsOf(app: string, channel: string, tail: string): Array<{ service: string; name: string; version: number; latest: number; versions: number; savedAt: number; savedBy: string }> {
  const at = (channel && channel !== 'stable' ? `@${channel}` : '') + tail;
  const row = (scope: string, service: string, name: string) => {
    const list = versions.get(scope) ?? [];
    const last = list.at(-1);
    return { service, name, version: active.get(scope) ?? 0, latest: last?.version ?? 0, versions: list.length, savedAt: last?.createdAt ?? 0, savedBy: last?.createdBy ?? '' };
  };
  return [
    row(app + at, '', 'default'),
    ...namesOf(app, at).map((n) => row(`${app}:${n}${at}`, '', n)),
    ...(SERVICES[app] ?? []).map((service) => row(`${app}/${service}${at}`, service, 'default')),
  ];
}

export function handleAppConfig(method: string, path: string, q: URLSearchParams, rawBody: string | undefined, admin: boolean, sub: string): Res | undefined {
  if (path === '/v1/app-config/targets' && method === 'GET') {
    const app = q.get('app') ?? '';
    if (!KEY.test(app)) return bad('app is required, a short lower case name such as catalog');
    if (!admin) return bad('only admins can see the configuration of a backend', 403);
    const channel = q.get('channel') ?? '';
    if (channel && channel !== 'stable' && !CHANNEL.test(channel)) return bad('the channel is a short lower case word such as preview, or stable');
    const tail = envTail(q);
    if (typeof tail !== 'string') return tail;
    return { status: 200, body: { app, channel: channel || 'stable', targets: targetsOf(app, channel, tail) } };
  }
  if (path === '/v1/app-config/names' && method === 'GET') {
    const app = q.get('app') ?? '';
    if (!KEY.test(app)) return bad('app is required, a short lower case name such as catalog');
    const channel = q.get('channel') ?? '';
    if (channel && channel !== 'stable' && !CHANNEL.test(channel)) return bad('the channel is a short lower case word such as preview, or stable');
    const tail = envTail(q);
    if (typeof tail !== 'string') return tail;
    return { status: 200, body: { app, channel: channel || 'stable', names: ['default', ...namesOf(app, (channel && channel !== 'stable' ? `@${channel}` : '') + tail)] } };
  }
  if (path === '/v1/app-config/channels' && method === 'GET') {
    const app = q.get('app') ?? '';
    if (!KEY.test(app)) return bad('app is required, a short lower case name such as catalog');
    const tail = envTail(q);
    if (typeof tail !== 'string') return tail;
    const names = new Set<string>();
    for (const [scope, list] of versions) {
      const [base = '', env = ''] = scope.split('~'); // a scope is app[/service][@channel][~environment]
      if (list.length && `${env ? '~' : ''}${env}` === tail && base.split('/')[0]!.split('@')[0]!.split(':')[0] === app && base.includes('@')) names.add(base.slice(base.lastIndexOf('@') + 1));
    }
    return { status: 200, body: { app, channels: ['stable', ...[...names].sort()] } };
  }
  if (path === '/v1/app-config' && method === 'GET') {
    const app = q.get('app') ?? '';
    if (!KEY.test(app)) return bad('app is required, a short lower case name such as catalog');
    const sc = scopeOf(app, q, admin);
    if ('status' in sc) return sc;
    const list = versions.get(sc.scope) ?? [];
    const act = list.find((v) => v.version === active.get(sc.scope));
    const body: Record<string, unknown> = { app, service: q.get('service') ?? '', name: q.get('name') || 'default', channel: q.get('channel') || 'stable', canEdit: admin, active: act ? { version: act.version, config: act.doc } : null };
    if (admin) {
      body.versions = [...list].reverse().map((v) => view(sc.scope, v));
      body.latest = list.length;
    }
    return { status: 200, body };
  }
  const m = /^\/v1\/app-config\/([^/]+)\/(versions|audit)(?:\/(\d+|x[^/]*))?(\/activate)?$/.exec(path);
  if (!m) return undefined;
  const appName = decodeURIComponent(m[1]!);
  const sc = scopeOf(appName, q, admin);
  if ('status' in sc) return sc;
  const app = sc.scope; // the micro app, or "app/service": what everything below is kept under
  const list = versions.get(app) ?? [];
  if (m[2] === 'audit' && method === 'GET') return admin ? { status: 200, body: { history: audit.get(app) ?? [] } } : bad('only admins can see the change history', 403);
  if (m[2] !== 'versions') return undefined;
  if (method === 'GET' && m[3]) {
    if (!admin) return bad('only admins can see the versions and who changed what', 403);
    const n = Number(m[3]);
    const v = list.find((x) => x.version === n);
    if (!v) return bad('no such version', 404);
    const body: Record<string, unknown> = { version: view(app, v), doc: v.doc, changes: v.changes, provenance: provenance(list.map((x) => ({ ...x })), n) };
    const against = q.get('against');
    if (against) {
      const o = list.find((x) => x.version === Number(against));
      if (!o) return bad('no such version to compare with', 404);
      const cs = diffDocs(o.doc, v.doc);
      body.compare = { against: o.version, changes: cs, counts: countOf(cs) };
    }
    return { status: 200, body };
  }
  if (method !== 'POST') return undefined;
  if (!admin) return bad('only admins can change flags, experiments and layers', 403);
  const act = active.get(app) ?? 0;
  const activate = (v: Stored): Res => {
    v.activations.push({ at: Date.now(), by: sub });
    audit.set(app, [{ at: Date.now(), actor: sub, action: 'config.activate', detail: `version=${v.version} previous=${act}` }, ...(audit.get(app) ?? [])]);
    active.set(app, v.version);
    return { status: 200, body: { app, active: v.version, previous: act } };
  };
  if (m[4] && m[3]) {
    const v = list.find((x) => x.version === Number(m[3]));
    if (!v) return bad('no such version', 404);
    if (v.version === act) return bad(`version ${v.version} is already the active version`, 409);
    return activate(v);
  }
  if (m[3]) return undefined;
  let b: { doc?: Json; note?: string; base?: number; activate?: boolean };
  try {
    b = JSON.parse(rawBody || '{}');
  } catch {
    return bad('the body is {"doc": {...}, "note": "what changed", "base": 3, "activate": false}');
  }
  if (b.doc === undefined) return bad('the document is empty');
  const problem = docProblem(b.doc);
  if (problem) return bad(problem);
  if ((b.note ?? '').length > 300) return bad('the note is at most 300 characters');
  const last = list.at(-1);
  if (last && same(last.doc, b.doc)) return bad(`no changes from version ${last.version}`, 409);
  const named = q.get('name');
  if (named && named !== 'default' && list.length === 0) {
    const have = allNames(appName);
    if (!have.has(named) && have.size >= MAX_NAMED) return bad(`an app has at most ${MAX_NAMED} named configurations`);
  }
  add(app, JSON.parse(stringify(b.doc)) as Json, sub, Date.now(), b.note ?? '', b.base && b.base > 0 && b.base <= list.length ? b.base : 0);
  const saved = versions.get(app)!.at(-1)!;
  if (b.activate) activate(saved);
  return { status: 200, body: view(app, saved) };
}
