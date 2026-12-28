// Seeds the local stack with a believable three weeks of Maple Market traffic, through the real ingest path (ingest -> stream ->
// indexer -> Mongo and ClickHouse), so the Overview, Pages, Heat maps and Sessions pages have something to show.
//
//   node seed.mjs                 21 days up to now (a few hundred sessions per week)
//   node seed.mjs --days=21 --scale=2 --seed=7
//   SEED=1 ./stack.sh             start the stack, then seed it
//
// The same options always give the same data. It looks like a real site: busier on weekdays than weekends, a daily peak in the
// afternoon (UTC), traffic growing a little each day so this week beats the last, a mix of desktop, mobile and tablet (mobile is
// slower), a few percent of failed API calls, some rage and dead clicks, and about one session in six converting. A short incident
// yesterday evening raises the errors. Three releases go out: 2.4.0, then 2.4.1 nine days ago (slower, and it brings a new
// TypeError on the catalog page), then 2.4.2 three days ago (a fix: faster, fewer errors), each rolled out over about 12 hours.
// Some sessions that start shortly before a deploy stay open across it (a single-page app is not reloaded), so the old release keeps
// sending events afterwards. The micro apps also ship on their own: shell 5.x, catalog 1.x and checkout 3.x each have their own versions and deploy days (see APP_DEPLOYS). The API calls also leave a server span (sent as OpenTelemetry) so backend errors show up too. Running it again does nothing (it looks for its own sessions) unless you pass --force.
import crypto from 'node:crypto';

const arg = (name, def) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : def;
};
const DAYS = Number(arg('days', 21));
const SCALE = Number(arg('scale', 2));
const SEED = Number(arg('seed', 42));
const FORCE = process.argv.includes('--force');
const INGEST = process.env.INGEST_URL ?? 'http://127.0.0.1:8080';
const QUERY = process.env.QUERY_URL ?? 'http://127.0.0.1:8081';
const SECRET = process.env.JWT_HS256_SECRET ?? 'dev-secret';
const KEYS = { shell: 'key-shell', catalog: 'key-catalog', checkout: 'key-checkout' };

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const NOW = Date.now();

// ---------------------------------------------------------------- tokens
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function jwt(user, admin = false) {
  const h = b64({ alg: 'HS256', typ: 'JWT' });
  const p = b64({ sub: user, preferred_username: user, exp: Math.floor(Date.now() / 1000) + 7200, journey_apps: ['shell', 'catalog', 'checkout'], journey_admin: admin });
  return `${h}.${p}.${crypto.createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url')}`;
}

// ---------------------------------------------------------------- a small deterministic random source
function mulberry32(a) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(SEED);
const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
const logn = (median, sigma) => median * Math.exp(sigma * gauss());
const pickW = (pairs) => {
  let r = rnd() * pairs.reduce((n, p) => n + p[1], 0);
  for (const [v, w] of pairs) if ((r -= w) <= 0) return v;
  return pairs[pairs.length - 1][0];
};
const between = (a, b) => a + rnd() * (b - a);
const int = (a, b) => Math.floor(between(a, b + 1));
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// ---------------------------------------------------------------- when sessions start
// Share of a day's sessions by UTC hour: a broad afternoon peak and a quiet night.
const HOUR_WEIGHT = Array.from({ length: 24 }, (_, h) => 0.12 + Math.exp(-((h - 16) ** 2) / (2 * 4.2 ** 2)));
/** Sessions on a day: weekdays are busier than weekends, with a steady rise and some noise. */
function sessionsOn(dayStart, index, total) {
  const dow = new Date(dayStart).getUTCDay(); // 0 = Sunday
  const base = dow === 0 || dow === 6 ? 24 : 46;
  const growth = 1 + 0.55 * (index / Math.max(1, total - 1)); // up by about half over the period
  return Math.max(2, Math.round(base * growth * SCALE * (1 + 0.16 * gauss())));
}

// ---------------------------------------------------------------- people
const FIRST = ['alex', 'bianca', 'carlos', 'dana', 'elif', 'farid', 'grace', 'hiro', 'ines', 'jamal', 'kira', 'liam', 'mei', 'nora', 'omar', 'priya', 'quinn', 'rosa', 'sam', 'tara', 'uma', 'viktor', 'wen', 'xavi', 'yara', 'zane'];
const LAST = ['nguyen', 'garcia', 'okafor', 'smith', 'patel', 'kim', 'rossi', 'haddad', 'novak', 'silva', 'tanaka', 'adams'];
const USERS = FIRST.flatMap((f) => LAST.slice(0, 8).map((l) => `${f}.${l}`));

// ---------------------------------------------------------------- the site
const PAGES = {
  '/': { app: 'shell', el: 'section#view-login > p.lead', clicks: [['input#username', 0.5, 0.3, 4], ['button#login', 0.5, 0.45, 3]], apis: [] },
  '/catalog': {
    app: 'catalog', el: 'section#view-catalog > p.lead',
    clicks: [['button[data-testid="add-p1"]', 0.2, 0.62, 5], ['button[data-testid="add-p2"]', 0.5, 0.62, 4], ['button[data-testid="add-p3"]', 0.8, 0.62, 3], ['a#nav-checkout', 0.88, 0.06, 4], ['button#theme', 0.96, 0.06, 1]],
    apis: [['GET', '/api/products', 110], ['GET', '/api/recommendations', 230]],
  },
  '/checkout': {
    app: 'checkout', el: 'section#view-checkout > h1',
    clicks: [['input#ssn', 0.3, 0.45, 3], ['button#go', 0.22, 0.66, 6], ['button#outage', 0.5, 0.66, 1], ['button#promo', 0.15, 0.56, 2], ['button#burst', 0.78, 0.9, 1]],
    apis: [['GET', '/api/cart', 70], ['POST', '/api/checkout', 380]],
  },
  '/confirmation': { app: 'checkout', el: 'section#view-confirmation > h1', clicks: [['a#keep-shopping', 0.3, 0.4, 3]], apis: [['GET', '/api/cart', 70]] },
};
const DEVICES = {
  Desktop: { vw: [1280, 1440, 1920], speed: 1, os: [['Mac OS X', 50], ['Windows', 44], ['Linux', 6]], browsers: [['Chrome', 58], ['Safari', 18], ['Edge', 14], ['Firefox', 10]] },
  Mobile: { vw: [390, 412], speed: 1.7, os: [['iOS', 56], ['Android', 44]], browsers: [['Safari', 52], ['Chrome', 43], ['Firefox', 5]] },
  Tablet: { vw: [820, 1024], speed: 1.25, os: [['iOS', 70], ['Android', 30]], browsers: [['Safari', 65], ['Chrome', 35]] },
};
// What each release does to the site: how slow pages and calls are, and how often calls fail (1 = the baseline).
const RELEASES = { '2.4.0': { slow: 1, err: 1 }, '2.4.1': { slow: 1.3, err: 1.9 }, '2.4.2': { slow: 0.82, err: 0.7 }, '2.5.0': { slow: 1.15, err: 1.6 }, '2.5.1': { slow: 1.25, err: 2.2 } };
const DEPLOYS = [['2.4.1', NOW - 9 * DAY], ['2.4.2', NOW - 3 * DAY]];
// How happy people are with each release (NPS = % promoters - % detractors): 2.4.1 was slower and buggier, 2.4.2 fixed it.
const NPS = { '2.4.0': 30, '2.4.1': -12, '2.4.2': 50, '2.5.0': 38, '2.5.1': 24 }; // far enough apart that about 60 answers a release still tell the story
const COMMENTS = {
  promoter: ['Quick and easy, I found what I needed.', 'Checkout was painless.', 'Love how fast it is now.'],
  passive: ['Good, but the search could be better.', 'Works fine. Nothing special.'],
  detractor: ['The page took ages to load.', 'Checkout failed and I had to try again.', 'Something broke when I added to my cart.'],
};
/** The answer of a person who just bought, for their release: a score from 0 to 10 and sometimes a few words. */
function npsAnswer(release) {
  const nps = NPS[release] ?? 20;
  const u = rnd();
  const promoter = (75 + nps) / 200;
  const kind = u < promoter ? 'promoter' : u < promoter + 0.25 ? 'passive' : 'detractor';
  const score = kind === 'promoter' ? (rnd() < 0.6 ? 10 : 9) : kind === 'passive' ? (rnd() < 0.5 ? 8 : 7) : Math.round(clamp(logn(4.5, 0.4), 0, 6));
  const list = COMMENTS[kind];
  return { score, ...(rnd() < 0.4 ? { comment: list[Math.floor(rnd() * list.length)] } : {}) };
}
// More ways to ask, like NPS but with their own random source per session (so adding them does not move any other number of the seed):
// CSAT (1-5, "satisfied" = 4 or 5), CES (1-7, "easy" = 5 to 7) and task completion (completed / partial / failed, with the time it took).
// The same story as NPS: 2.4.1 was slower and buggier, 2.4.2 fixed it.
const CSAT = { '2.4.0': 0.78, '2.4.1': 0.55, '2.4.2': 0.88, '2.5.0': 0.83, '2.5.1': 0.74 }; // share of answers that are 4 or 5
const CES = { '2.4.0': 0.72, '2.4.1': 0.48, '2.4.2': 0.84, '2.5.0': 0.78, '2.5.1': 0.7 }; // share of answers that are 5 to 7
const strHash = (str) => { let h = 2166136261; for (const c of str) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return h >>> 0; };
const CSAT_COMMENTS = { good: ['Smooth order, thank you.', 'Everything arrived as described.'], ok: ['It was fine.'], bad: ['Too slow.', 'The page errored when I paid.'] };
function csatAnswer(srnd, release) {
  const sat = CSAT[release] ?? 0.7;
  const u = srnd();
  const kind = u < sat ? 'good' : u < sat + (1 - sat) * 0.45 ? 'ok' : 'bad';
  const score = kind === 'good' ? (srnd() < 0.6 ? 5 : 4) : kind === 'ok' ? 3 : srnd() < 0.5 ? 2 : 1;
  const list = CSAT_COMMENTS[kind];
  return { score, subject: 'checkout', ...(srnd() < 0.3 ? { comment: list[Math.floor(srnd() * list.length)] } : {}) };
}
function cesAnswer(srnd, release) {
  const easy = CES[release] ?? 0.65;
  const u = srnd();
  const kind = u < easy ? 'easy' : u < easy + (1 - easy) * 0.4 ? 'neutral' : 'hard';
  const score = kind === 'easy' ? [5, 6, 6, 7, 7][Math.floor(srnd() * 5)] : kind === 'neutral' ? 4 : [1, 2, 2, 3, 3][Math.floor(srnd() * 5)];
  return { score, task: 'checkout' };
}
// The micro apps ship on their own, apart from the releases of the whole site: each reports its own version on every route change
// (`appRelease`), and the charts mark these deploys per micro app. Days are before the time of seeding; the first version of each was
// already running when capture began.
const APP_BASE = { shell: '5.0.0', catalog: '1.7.0', checkout: '3.2.0' };
const APP_DEPLOYS = {
  shell: [['5.1.0', 13], ['5.1.1', 4]],
  catalog: [['1.8.0', 16], ['1.9.0', 8], ['1.9.1', 2]],
  checkout: [['3.3.0', 11], ['3.4.0', 6]],
};
function appReleaseAt(app, ts, env = 'production') {
  const e = ENVS[envOf(app, env)];
  let v = e ? e.apps[app].base : APP_BASE[app];
  for (const [name, daysAgo] of e ? e.apps[app].deploys : APP_DEPLOYS[app] ?? []) if (ts >= NOW - daysAgo * 24 * HOUR) v = name;
  return v;
}

// ---- environments. Every micro app runs in several: production (the one the data above is about), staging, qa (only catalog has one) and dev.
// A session lives in one environment; an app that has no such environment of its own (shell and checkout have no qa) runs it in staging. The lower
// environments run newer versions than production, are quieter, and fail more often (see RELEASES). They are seeded after production with a
// random stream of their own, so the production data above is the same as before.
const ENV_PLAN = [['staging', 0.15], ['dev', 0.06], ['qa', 0.04]]; // sessions per production session
const ENVS = {
  staging: { site: ['2.4.2', [['2.5.0', 5]]], apps: { shell: { base: '5.1.1', deploys: [['5.2.0', 8], ['5.2.1', 2]] }, catalog: { base: '1.9.1', deploys: [['1.10.0', 9], ['1.10.1', 3]] }, checkout: { base: '3.4.0', deploys: [['3.5.0', 7], ['3.5.1', 2]] } } },
  dev: { site: ['2.5.0', [['2.5.1', 3]]], apps: { shell: { base: '5.2.1', deploys: [['5.3.0', 4]] }, catalog: { base: '1.10.1', deploys: [['1.11.0', 3]] }, checkout: { base: '3.5.1', deploys: [['3.6.0', 2]] } } },
  qa: { site: ['2.5.0', [['2.5.1', 6]]], apps: { catalog: { base: '1.10.0', deploys: [['1.10.1', 5], ['1.11.0', 1]] } } },
};
/** The environment an app runs a session of environment `env` in. */
const envOf = (app, env) => (ENVS[env]?.apps[app] ? env : env === 'production' ? 'production' : 'staging');

/** The release a session runs: during the 12 hours after a deploy a quarter of sessions still run the old one. */
function releaseAt(ts, env = 'production') {
  if (env !== 'production') {
    const [base, deploys] = ENVS[env].site;
    let rel = base;
    for (const [name, daysAgo] of deploys) if (ts >= NOW - daysAgo * DAY) rel = name;
    return rel;
  }
  let rel = '2.4.0';
  for (const [name, at] of DEPLOYS) {
    if (ts < at) break;
    rel = name;
    const prev = Object.keys(RELEASES)[Object.keys(RELEASES).indexOf(name) - 1];
    if (ts < at + 12 * HOUR && rnd() < 0.25) rel = prev;
  }
  return rel;
}
const hex = (n) => Array.from({ length: n }, () => Math.floor(rnd() * 16).toString(16)).join('');
const SERVICES = { '/api/checkout': 'checkout-api', '/api/cart': 'checkout-api', '/api/products': 'catalog-api', '/api/recommendations': 'catalog-api' };
const SERVICE_KEY = { 'checkout-api': 'key-checkout', 'catalog-api': 'key-catalog' };
// ---------------------------------------------------------------- A/B tests
// Flags, layers and experiments of the demo. They are created through the query API (see setupExperiments), and sessions are assigned
// with the same rule as the SDK (web/sdk/src/flags.ts, services/internal/flags), so what the seed records is what the real SDK would.
const BUCKETS = 10000;
const fnv = (s) => { let h = 2166136261; for (const b of Buffer.from(s, 'utf8')) { h ^= b; h = Math.imul(h, 16777619) >>> 0; } return h >>> 0; };
const bucketOf = (salt, session) => fnv(`${salt}:${session}`) % BUCKETS;
function evaluateFlag(flag, exp, session) {
  const out = { variant: flag.default, exposed: false };
  if (!flag.enabled) return out;
  let experiment = '';
  if (exp) {
    const b = exp.layer ? bucketOf(`layer:${exp.layer}`, session) : bucketOf(`exp:${exp.id}`, session);
    if (b < exp.start || b >= exp.start + exp.width) return out;
    experiment = exp.id;
  }
  if (bucketOf(`rollout:${flag.key}`, session) >= (flag.rollout * BUCKETS) / 100) return out;
  const total = flag.variants.reduce((n, v) => n + v.weight, 0);
  let at = (bucketOf(`var:${flag.key}${experiment ? `:${experiment}` : ''}`, session) / BUCKETS) * total;
  for (const v of flag.variants) { if (at < v.weight) return { variant: v.key, exposed: true, experiment }; at -= v.weight; }
  return { variant: flag.variants.at(-1).key, exposed: true, experiment };
}
const two = (a, b) => [{ key: a, weight: 50 }, { key: b, weight: 50 }];
const FLAGS = [
  { app: 'checkout', key: 'place-order-button', name: 'Place order button', description: 'The wording and colour of the order button.', enabled: true, rollout: 100, default: 'control', variants: two('control', 'green') },
  { app: 'checkout', key: 'free-shipping-banner', name: 'Free shipping banner', description: 'A banner above the cart that says shipping is free.', enabled: true, rollout: 100, default: 'off', variants: two('off', 'on') },
  { app: 'catalog', key: 'recs-layout', name: 'Recommendations layout', description: 'A list or a grid of recommended products.', enabled: true, rollout: 100, default: 'list', variants: two('list', 'grid') },
  { app: 'catalog', key: 'trust-badge', name: 'Trust badge', description: 'A secure shopping badge under the products.', enabled: true, rollout: 100, default: 'hide', variants: two('hide', 'show') },
  { app: 'catalog', key: 'search-box', name: 'Search box', description: 'A search box in the header (not built yet).', enabled: false, rollout: 0, default: 'off', variants: two('off', 'on') },
];
const LAYERS = [
  { app: 'checkout', id: 'checkout-page', name: 'Checkout page', description: 'Tests on the checkout page, so no visitor is in two of them.' },
  { app: 'catalog', id: 'catalog-page', name: 'Catalog page', description: 'Tests on the catalog page.' },
];
// start and end are days ago. effect is what the variant does to the chance that a session who reaches checkout goes on to buy.
const EXPERIMENTS = [
  { app: 'checkout', id: 'order-button-test', name: 'Order button wording', hypothesis: 'A clearer green button (Complete purchase) makes more people buy.', flag: 'place-order-button', layer: 'checkout-page', traffic: 60, goal: { event: 'conversion', direction: 'up' }, start: 12, effect: { green: 1.8 } },
  { app: 'checkout', id: 'free-shipping-test', name: 'Free shipping banner', hypothesis: 'Saying shipping is free lifts conversion.', flag: 'free-shipping-banner', layer: 'checkout-page', traffic: 30, goal: { event: 'conversion', direction: 'up' }, start: 6, effect: { on: 1.03 } },
  { app: 'catalog', id: 'recs-layout-test', name: 'Recommendations as a grid', hypothesis: 'A grid gets more products into the cart than a list.', flag: 'recs-layout', layer: 'catalog-page', traffic: 40, goal: { event: 'cart.add', direction: 'up' }, start: 8, effect: {} },
  { app: 'catalog', id: 'trust-badge-test', name: 'Trust badge', hypothesis: 'A secure shopping badge builds trust.', flag: 'trust-badge', layer: 'catalog-page', traffic: 30, goal: { event: 'conversion', direction: 'up' }, start: 20, end: 10, effect: { show: 1.15 } },
  { app: 'catalog', id: 'search-box-test', name: 'Search box', hypothesis: 'Search helps people find products.', flag: 'search-box', layer: '', traffic: 50, goal: { event: 'cart.add', direction: 'up' }, draft: true, effect: {} },
];
const CONTENT = [
  { app: 'shell', key: 'site-banner', type: 'banner', severity: 'info', value: 'Spring sale: free shipping on orders over $50.', enabled: true },
  { app: 'shell', key: 'maintenance', type: 'banner', severity: 'warning', value: 'Scheduled maintenance on Sunday from 2 am to 3 am.', enabled: true, startsAt: NOW + 2 * DAY, endsAt: NOW + 2 * DAY + 3600_000 },
  { app: 'shell', key: 'old-promo', type: 'banner', severity: 'success', value: 'Winter clearance ends today.', enabled: true, startsAt: NOW - 20 * DAY, endsAt: NOW - 10 * DAY },
  { app: 'catalog', key: 'catalog.heading', type: 'label', value: 'Fresh from the market', enabled: true },
  { app: 'catalog', key: 'catalog.heading', locale: 'fr', type: 'label', value: 'Frais du marché', enabled: true },
  { app: 'catalog', key: 'empty-cart', type: 'message', value: 'Your cart is empty. Add something fresh to get started.', enabled: false },
  { app: 'checkout', key: 'order-placed', type: 'notification', severity: 'success', value: 'Thank you! Your order is on its way.', enabled: true },
];
// Application configuration: one JSON document per micro app, a version for every edit. The demo app reads cart.maxItems from the active version of catalog.
const V1 = { cart: { maxItems: 5 }, theme: { accent: '#0969da' }, shipping: { freeOver: 50 } };
const V2 = { cart: { maxItems: 10 }, theme: { accent: '#0969da' }, shipping: { freeOver: 50 }, recommendations: { count: 4, layout: 'list' } };
const V3 = { cart: { maxItems: 15 }, theme: { accent: '#0969da' }, shipping: { freeOver: 60, tiers: [{ min: 1, rate: 5 }, { min: 3, rate: 3 }] }, recommendations: { count: 6, layout: 'grid' } };
const CONFIG = [
  { app: 'catalog', doc: V1, note: 'First configuration', activate: true },
  { app: 'catalog', doc: V2, note: 'Bigger carts, and recommendations', activate: true },
  { app: 'catalog', doc: V3, note: 'For the spring release: a grid, rate tiers and bigger carts', activate: false }, // a draft, ready for a deployment
  { app: 'shell', doc: { maintenance: false }, note: 'First configuration', activate: true },
  { app: 'checkout', doc: { payment: { retryLimit: 2 } }, note: 'First configuration', activate: true },
];
// A micro app can also have several NAMED configurations next to its default document, each with versions, an active version and history of its own, and
// all of them read by the browser (journey.config(path, fallback, 'search')): catalog has `search` (two versions, the second active) and checkout has `shipping`.
const NAMED_CONFIG = [
  { app: 'catalog', name: 'search', doc: { suggestions: { enabled: false, minLength: 3 }, pageSize: 12 }, note: 'First configuration', activate: true },
  { app: 'catalog', name: 'search', doc: { suggestions: { enabled: true, minLength: 2 }, pageSize: 12 }, note: 'Suggestions on', activate: true },
  { app: 'checkout', name: 'shipping', doc: { freeFrom: 50, methods: ['standard', 'express'] }, note: 'First configuration', activate: true },
];
// A micro app can have several backends, each with a configuration of its own (its own versions, active version and history). checkout has two: the
// payments backend has a first version in use and a draft with a longer timeout, ready for a deployment. Browsers never get these.
const SERVICE_CONFIG = [
  { app: 'checkout', service: 'payments-api', doc: { provider: { timeoutMs: 2000, retries: 3 }, limits: { maxOrder: 5000 } }, note: 'First configuration', activate: true },
  { app: 'checkout', service: 'payments-api', doc: { provider: { timeoutMs: 3000, retries: 3 }, limits: { maxOrder: 5000 } }, note: 'A slower provider: a longer timeout', activate: false },
  { app: 'checkout', service: 'checkout-api', doc: { pool: { size: 20 }, cache: { ttlSeconds: 60 } }, note: 'First configuration', activate: true },
];
/** The slices of the layers, the way the server allocates them: first fit, in the order the experiments are started. */
const LIVE = []; // { flag, exp: { id, layer, start, width }, def } for the running or ended ones
function allocate() {
  const used = {};
  for (const e of [...EXPERIMENTS].filter((x) => !x.draft).sort((a, b) => b.start - a.start)) {
    const width = Math.round((e.traffic * BUCKETS) / 100);
    const taken = (used[e.layer] ??= []).filter((u) => !(u.endDay != null && u.endDay > e.start)).sort((a, b) => a.a - b.a);
    let at = 0;
    for (const u of taken) { if (u.a - at >= width) break; at = Math.max(at, u.b); }
    used[e.layer].push({ a: at, b: at + width, endDay: e.end ?? null });
    LIVE.push({ flag: FLAGS.find((f) => f.key === e.flag), def: e, exp: { id: e.id, layer: e.layer, start: e.layer ? at : 0, width } });
  }
}
allocate();
/** The experiments that were live at a time for a page of an app (a session sees at most one per flag). */
const liveAt = (ts, app) => LIVE.filter((l) => l.def.app === app && ts >= NOW - l.def.start * DAY && ts < (l.def.end ? NOW - l.def.end * DAY : Infinity));
const incident = (ts, env = 'production') => env === 'production' && ts > NOW - 20 * HOUR && ts < NOW - 17 * HOUR; // a bad few hours yesterday evening

// ---------------------------------------------------------------- one session
function buildSession(id, user, start, env = 'production') {
  const device = pickW([['Desktop', 62], ['Mobile', 33], ['Tablet', 5]]);
  const d = DEVICES[device];
  const browser = pickW(d.browsers);
  const os = pickW(d.os);
  const vw = d.vw[int(0, d.vw.length - 1)];
  const vh = device === 'Desktop' ? 800 : device === 'Mobile' ? 760 : 1000;
  const release = releaseAt(start, env);
  const rf = RELEASES[release];
  const spans = []; // server-side spans, sent separately as OpenTelemetry

  // the pages this person visits
  const route = [];
  if (rnd() < 0.22) route.push('/');
  route.push('/catalog');
  const bounced = rnd() < 0.2;
  // A/B tests: on the catalog page and the checkout page a session meets the experiments that are live then.
  const exposures = []; // { route, app, flag, variant, experiment }
  const meet = (page, app) => {
    let lift = 1;
    for (const l of liveAt(start, app)) {
      const r = evaluateFlag(l.flag, l.exp, id);
      if (!r.exposed) continue;
      exposures.push({ route: page, app, flag: l.flag.key, variant: r.variant, experiment: l.def.id });
      lift *= l.def.effect[r.variant] ?? 1;
    }
    return lift;
  };
  let lift = meet('/catalog', 'catalog');
  if (!bounced && rnd() < 0.58) {
    route.push('/checkout');
    lift *= meet('/checkout', 'checkout');
    if (rnd() < 0.3 * lift) route.push('/confirmation');
  }

  const srnd = mulberry32(strHash(id) ^ SEED ^ 0x5ca1ab1e); // survey answers use their own random stream
  const sbetween = (a, b) => Math.round(a + srnd() * (b - a));
  let coStart, coEnd, catStart, catEnd;
  const events = []; // { app, ev }
  const add = (app, ev) => events.push({ app, ev });
  let t = start;
  let ordered = false;
  const first = PAGES[route[0]].app;
  add(first, { ts: t, type: 'ui', name: 'session.start', attrs: { browser: browser === 'Chrome' ? 'Google Chrome' : browser, os, device, viewport: `${vw}x${vh}`, language: 'en-US', timezone: 'America/Chicago', release, environment: envOf(first, env), sdk: 'journey-sdk', sdkVersion: '0.1.0' } });

  route.forEach((r, i) => {
    const page = PAGES[r];
    const app = page.app;
    const dh = Math.round(vw * (r === '/checkout' ? 1.5 : r === '/catalog' ? 2.2 : 1.1));
    const at = (offset) => ({ ts: Math.round(t + offset) });
    if (r === '/checkout') coStart = t;
    if (r === '/catalog') catStart = t;
    add(app, { ...at(0), type: 'nav', name: 'route_change', attrs: { route: r, appRelease: appReleaseAt(app, t, env) } });
    for (const x of exposures.filter((e) => e.route === r)) add(x.app, { ...at(40), type: 'ui', name: 'flag.exposure', attrs: { route: r, flag: x.flag, variant: x.variant, experiment: x.experiment } });

    // how fast it loads: the first page is a full load, the rest are client-side page changes
    const slow = d.speed * rf.slow * (incident(t, env) ? 1.9 : 1);
    if (i === 0) {
      const ttfb = clamp(logn(170, 0.45) * slow, 40, 4000);
      const fcp = ttfb + clamp(logn(420, 0.5) * slow, 80, 5000);
      const lcp = fcp + clamp(logn(600, 0.7) * slow, 100, 9000);
      const load = lcp + clamp(logn(250, 0.6) * slow, 50, 6000);
      add(app, { ...at(ttfb), type: 'metric', name: 'web.ttfb', durationMs: Math.round(ttfb), attrs: { route: r } });
      add(app, { ...at(fcp), type: 'metric', name: 'web.fcp', durationMs: Math.round(fcp), attrs: { route: r } });
      add(app, { ...at(lcp), type: 'metric', name: 'web.lcp', durationMs: Math.round(lcp), attrs: { route: r, element: page.el, elementTag: page.el.split('>').pop().trim().split(/[.#]/)[0], ...(rnd() < 0.2 ? { lcpUrl: 'https://cdn.example.com/hero.jpg' } : {}) } });
      add(app, { ...at(load), type: 'metric', name: 'web.page_load', durationMs: Math.round(load), attrs: { route: r } });
      if (rnd() < 0.25) add(app, { ...at(lcp * 0.8), type: 'metric', name: 'web.longtask', durationMs: int(60, 320), attrs: { route: r } });
    } else {
      const ready = clamp(logn(260, 0.55) * slow, 40, 6000);
      add(app, { ...at(0), type: 'metric', name: 'web.route_load', durationMs: Math.round(ready), attrs: { route: r } });
    }

    // what the page asked the backend for
    for (const [method, path, median] of page.apis) {
      const err = (incident(t, env) ? 0.22 : 0.022) * rf.err * (path === '/api/checkout' ? 2.2 : 1);
      const failed = rnd() < err;
      const ms = clamp(logn(median, 0.5) * d.speed * rf.slow * (incident(t, env) ? 2 : 1) * (failed ? 1.8 : 1), 15, 8000);
      const status = failed ? pickW([[500, 5], [503, 4], [502, 1]]) : 200;
      const offset = between(100, 700);
      const traceId = hex(32);
      const spanId = hex(16);
      add(app, { ...at(offset), type: 'trace', name: 'http.request', severity: failed ? 'error' : 'info', durationMs: Math.round(ms), traceId, spanId, attrs: { method, path, status, route: r, requestHeaders: { accept: 'application/json' }, responseHeaders: { 'content-type': 'application/json' } } });
      spans.push({ service: SERVICES[path], traceId, name: `${method} ${path}`, start: Math.round(t + offset + 12), ms: Math.max(5, Math.round(ms * 0.62)), method, path, status, failed, release });
      if (failed && rnd() < 0.6) add(app, { ...at(between(800, 1400)), type: 'error', name: 'js.error', severity: 'error', attrs: { route: r, message: `Checkout failed with HTTP ${path === '/api/checkout' ? 503 : 500}` } });
    }
    // errors in the page's own code: the TypeError arrives with 2.4.1 and is gone in 2.4.2; the ReferenceError has always been there
    if (r === '/catalog' && release === '2.4.1' && rnd() < 0.045) add(app, { ...at(between(300, 3000)), type: 'error', name: 'js.error', severity: 'error', attrs: { route: r, message: "TypeError: Cannot read properties of undefined (reading 'price')" } });
    if (r === '/checkout' && rnd() < (release === '2.4.2' ? 0.006 : 0.016)) add(app, { ...at(between(300, 3000)), type: 'error', name: 'js.error', severity: 'error', attrs: { route: r, message: 'ReferenceError: promoCode is not defined' } });

    // clicks: where people press, with the odd rage click and dead click on the checkout page
    const clicks = int(1, r === '/confirmation' ? 2 : 5);
    for (let c = 0; c < clicks; c++) {
      const [sel, fx, fy] = pickW(page.clicks.map((p) => [p, p[3]]));
      const px = Math.round(clamp((fx + 0.025 * gauss()) * vw, 2, vw - 2));
      const py = Math.round(clamp((fy + 0.02 * gauss()) * vw * (dh / vw), 2, dh - 2));
      const attrs = { route: r, selector: sel, tag: sel.split(/[#.[]/)[0], x: px, y: Math.min(py, vh - 5), px, py, vw, vh, dh };
      const when = between(1200, 25_000);
      add(app, { ts: Math.round(t + when), type: 'ui', name: 'click', attrs });
      if (sel.includes('add-p')) add(app, { ts: Math.round(t + when + 5), type: 'ui', name: 'cart.add', attrs: { route: r } });
    }
    if (r === '/checkout') {
      if (rnd() < 0.05) {
        const [sel, fx, fy] = PAGES[r].clicks[1];
        const px = Math.round(fx * vw);
        const py = Math.round(fy * dh);
        const when = between(8000, 20_000);
        for (let k = 0; k < 4; k++) add(app, { ts: Math.round(t + when + k * 260), type: 'ui', name: 'click', attrs: { route: r, selector: sel, tag: 'button', x: px, y: Math.min(py, vh - 5), px, py, vw, vh, dh } });
        add(app, { ts: Math.round(t + when + 520), type: 'ui', name: 'click.rage', attrs: { route: r, selector: sel, tag: 'button', x: px, y: Math.min(py, vh - 5), px, py, vw, vh, dh, count: 3 } });
      }
      if (rnd() < 0.07) {
        const [sel, fx, fy] = PAGES[r].clicks[3];
        const px = Math.round(fx * vw);
        const py = Math.round(fy * dh);
        add(app, { ts: Math.round(t + between(5000, 15_000)), type: 'ui', name: 'click.dead', attrs: { route: r, selector: sel, tag: 'button', x: px, y: Math.min(py, vh - 5), px, py, vw, vh, dh } });
      }
    }

    if (r === '/confirmation') add(app, { ...at(between(600, 1500)), type: 'ui', name: 'conversion', attrs: { route: r } });
    if (r === '/confirmation' && rnd() < 0.7) add(app, { ...at(between(3000, 8000)), type: 'ui', name: 'feedback.nps', attrs: { route: r, ...npsAnswer(release) } });
    if (r === '/confirmation' && srnd() < 0.55) add(app, { ts: Math.round(t + sbetween(9000, 16_000)), type: 'ui', name: 'feedback.csat', attrs: { route: r, ...csatAnswer(srnd, release) } });
    if (r === '/confirmation' && srnd() < 0.45) add(app, { ts: Math.round(t + sbetween(10_000, 18_000)), type: 'ui', name: 'feedback.ces', attrs: { route: r, ...cesAnswer(srnd, release) } });
    if (r === '/checkout' && route.includes('/confirmation')) add(app, { ...at(between(9000, 14_000)), type: 'ui', name: 'checkout.submit', attrs: { route: r } });

    // how far down the page they got, reported when they leave it
    const depth = r === '/confirmation' ? 100 : Math.round(clamp(logn(r === '/checkout' ? 88 : 66, 0.35), 18, 100));
    const stay = between(12_000, 70_000) * (r === '/confirmation' ? 0.4 : 1);
    add(app, { ts: Math.round(t + stay), type: 'ui', name: 'scroll.depth', attrs: { route: r, maxPct: Math.max(Math.round((vh / dh) * 100), depth), dh, vh } });
    t += stay + 300;
    if (r === '/checkout') coEnd = t;
    if (r === '/catalog') catEnd = t;
    ordered = true;
  });
  void ordered;

  // Task completion: did the person manage what they came to do? Finding a product (the catalog) and checking out. A session that went on to
  // check out found something; one that reached the confirmation checked out. The rest left part-way, or hit an error.
  if (catEnd !== undefined && srnd() < 0.5) {
    const found = route.includes('/checkout');
    const outcome = found ? 'completed' : srnd() < 0.8 ? 'partial' : 'failed';
    add('catalog', { ts: Math.round(catEnd + 200), type: 'ui', name: 'feedback.task', attrs: { task: 'find-product', outcome, ...(outcome === 'completed' ? { durationMs: Math.round((catEnd - catStart) * (0.6 + srnd() * 0.4)) } : {}) } });
  }
  if (coEnd !== undefined && srnd() < 0.8) {
    const done = route.includes('/confirmation');
    const failP = release === '2.4.1' ? 0.5 : release === '2.4.2' ? 0.15 : 0.3; // of those who did not finish, how many hit an error
    const outcome = done ? 'completed' : srnd() < failP ? 'failed' : 'partial';
    add('checkout', { ts: Math.round(coEnd + 400), type: 'ui', name: 'feedback.task', attrs: { task: 'checkout', outcome, ...(outcome === 'completed' ? { durationMs: Math.round(Math.min(coEnd - coStart, 600_000) * rf.slow) } : {}) } });
  }

  // A single-page app session can stay open across a deploy: the tab is never reloaded, so the person keeps running the old release
  // and keeps sending events for hours afterwards. Some of the sessions that start just before a deploy do that.
  for (const [, deployedAt] of env === 'production' ? DEPLOYS : []) {
    if (start < deployedAt && start > deployedAt - 10 * HOUR && rnd() < 0.22) {
      const more = int(2, 6);
      for (let k = 0; k < more; k++) {
        const ts = Math.round(deployedAt + between(8 * 60_000, 20 * HOUR));
        if (ts < NOW - 60_000) add('catalog', { ts, type: 'ui', name: 'click', attrs: { route: '/catalog', selector: 'a#nav-checkout', tag: 'a' } });
      }
    }
  }

  const byApp = {};
  for (const { app, ev } of events) (byApp[app] ??= []).push(ev);
  for (const list of Object.values(byApp)) list.sort((a, b) => a.ts - b.ts);
  return { id, user, env, byApp, spans, converted: route.includes('/confirmation') };
}

// ---------------------------------------------------------------- the plan: every session of the period
const today = Math.floor(NOW / DAY) * DAY;
const plan = [];
let n = 0;
for (let d = DAYS - 1; d >= 0; d--) {
  const dayStart = today - d * DAY;
  const count = sessionsOn(dayStart, DAYS - 1 - d, DAYS);
  const day = new Date(dayStart).toISOString().slice(0, 10).replace(/-/g, '');
  for (let i = 0; i < count; i++) {
    const hour = pickW(HOUR_WEIGHT.map((w, h) => [h, w]));
    const start = dayStart + hour * HOUR + Math.floor(rnd() * HOUR);
    if (start > NOW - 90_000) continue; // nothing in the future
    plan.push({ id: `seed${day}x${String(i).padStart(3, '0')}`, user: USERS[Math.floor(rnd() * USERS.length)], start });
    n++;
  }
}
plan.sort((a, b) => a.start - b.start);

// The lower environments: a share of the production sessions of each day, with a random stream of their own (see ENV_PLAN).
{
  const erd = mulberry32(SEED ^ 0xe17e17);
  const extra = [];
  for (const [env, share] of ENV_PLAN) {
    for (const p of plan.filter((q) => q.env === undefined)) {
      if (erd() >= share) continue;
      const day = new Date(p.start).toISOString().slice(0, 10).replace(/-/g, '');
      const start = p.start + Math.floor(erd() * 40 * 60_000) - 20 * 60_000;
      if (start > NOW - 90_000) continue;
      extra.push({ id: `seed${day}${env[0]}${p.id.slice(-3)}`, user: USERS[Math.floor(erd() * USERS.length)], start, env });
    }
  }
  extra.sort((a, b) => a.start - b.start);
  plan.push(...extra);
}

// ---------------------------------------------------------------- sending
async function post(sess, key, events, tok, attempt = 0) {
  const res = await fetch(`${INGEST}/v1/events`, { method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'X-Journey-Key': key, 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: sess, events }) });
  if (res.status === 429 && attempt < 8) {
    await new Promise((r) => setTimeout(r, 250 * 2 ** attempt));
    return post(sess, key, events, tok, attempt + 1);
  }
  if (res.status !== 202) throw new Error(`ingest ${res.status} for ${sess}: ${await res.text()}`);
  const body = await res.json();
  if (body.capture === false) throw new Error('Journey capture is switched off for Maple Market (Administration > Journey configuration): switch it on first');
  return body.accepted ?? 0;
}

/** One OpenTelemetry request for a session's server spans, one resource per backend service (as a real exporter would send them). */
async function postSpans(sessionId, spans, env, attempt = 0) {
  const mk = (k, v) => ({ key: k, value: typeof v === 'number' ? { intValue: String(v) } : { stringValue: v } });
  const byService = {};
  for (const sp of spans) (byService[sp.service] ??= []).push(sp);
  const resourceSpans = Object.entries(byService).map(([service, list]) => ({
    resource: { attributes: [mk('service.name', service), mk('service.version', list[0].release), mk('deployment.environment.name', envOf(service === 'checkout-api' ? 'checkout' : 'catalog', env)), mk('container.name', `${service}-${list[0].release}`), mk('host.name', `ip-10-0-1-${service === 'checkout-api' ? 21 : 34}`)] },
    scopeSpans: [{ spans: list.map((sp) => ({
      traceId: sp.traceId, spanId: hex(16), name: sp.name, kind: 2,
      startTimeUnixNano: String(BigInt(sp.start) * 1_000_000n), endTimeUnixNano: String(BigInt(sp.start + sp.ms) * 1_000_000n),
      attributes: [mk('journey.session_id', sessionId), mk('http.method', sp.method), mk('http.route', sp.path), mk('http.status_code', sp.status)],
      status: sp.failed ? { code: 2, message: sp.status === 503 ? 'upstream unavailable' : 'internal error' } : {},
    })) }],
  }));
  const key = SERVICE_KEY[spans[0].service];
  const res = await fetch(`${INGEST}/v1/otlp/v1/traces`, { method: 'POST', headers: { 'X-Journey-Key': key, 'Content-Type': 'application/json' }, body: JSON.stringify({ resourceSpans }) });
  if (res.status === 429 && attempt < 8) {
    await new Promise((r) => setTimeout(r, 250 * 2 ** attempt));
    return postSpans(sessionId, spans, env, attempt + 1);
  }
  if (res.status >= 300) throw new Error(`otlp ${res.status} for ${sessionId}: ${await res.text()}`);
}

async function exists(id) {
  const r = await fetch(`${QUERY}/v1/sessions?sessionId=${id}`, { headers: { Authorization: `Bearer ${jwt('seed', true)}` } });
  return r.ok && ((await r.json()).sessions ?? []).length > 0;
}

if (!FORCE && plan.length) {
  const probes = [plan[0], plan[Math.floor(plan.length / 2)], plan.at(-1)];
  const found = await Promise.all(probes.map((q) => exists(q.id)));
  if (found.every(Boolean)) {
    console.log(`Already seeded (${probes.map((q) => q.id).join(', ')} exist). Use --force to add the same sessions again.`);
    process.exit(0);
  }
  if (found.some(Boolean)) {
    console.error('Only part of this data is there (an earlier run stopped half way, or used other options). Restart the stack (./stack.sh wipes it) and seed again, or use --force.');
    process.exit(1);
  }
}
try {
  const ok = await fetch(`${INGEST}/healthz`);
  if (!ok.ok) throw new Error(String(ok.status));
} catch (e) {
  console.error(`Cannot reach ingest at ${INGEST} (${e.message}). Start the stack first: ./stack.sh`);
  process.exit(1);
}

// Where the demo's flags, content and configuration are created: production, and local, the environment the Maple Market demo reports.
const ENVIRONMENTS = ['production', 'local'];

async function setupExperiments() {
  const tok = jwt('seed', true);
  const call = async (method, path, body) => {
    const r = await fetch(`${QUERY}${path}`, { method, headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${await r.text()}`);
    return r.json();
  };
  // Flags, content and configuration are kept per environment, and nothing is inherited: the same items go into production (what the Journey
  // pages show first) and into local (where the Maple Market demo runs and asks for them). Layers and experiments belong to the app.
  for (const env of ENVIRONMENTS) {
    const e = `environment=${env}`;
    for (const f of FLAGS) await call('PUT', `/v1/flags/${f.app}/${f.key}?${e}`, f);
    // Dynamic content: the demo app shows site-banner (a banner) and catalog.heading (a label, with a French text); the others show the statuses
    for (const c of CONTENT) await call('PUT', `/v1/content/${c.app}/${c.locale ? `${c.key}@${c.locale}` : c.key}?${e}`, c);
    // Application configuration: a version for every edit, the active one is what browsers get
    for (const c of CONFIG) await call('POST', `/v1/app-config/${c.app}/versions?${e}`, { doc: c.doc, note: c.note, activate: c.activate });
    for (const c of SERVICE_CONFIG) await call('POST', `/v1/app-config/${c.app}/versions?service=${c.service}&${e}`, { doc: c.doc, note: c.note, activate: c.activate });
    for (const c of NAMED_CONFIG) await call('POST', `/v1/app-config/${c.app}/versions?name=${c.name}&${e}`, { doc: c.doc, note: c.note, activate: c.activate });
  }
  for (const l of LAYERS) await call('PUT', `/v1/layers/${l.app}/${l.id}`, l);
  for (const e of [...EXPERIMENTS].sort((a, b) => b.start - a.start)) {
    await call('PUT', `/v1/experiments/${e.id}`, { app: e.app, name: e.name, hypothesis: e.hypothesis, flag: e.flag, goal: e.goal, layer: e.layer, traffic: e.traffic });
    if (e.draft) continue;
    await call('POST', `/v1/experiments/${e.id}/start`, { at: NOW - e.start * DAY });
    if (e.end) await call('POST', `/v1/experiments/${e.id}/end`, { at: NOW - e.end * DAY });
  }
  // the slices the server gave must be the ones the seed assumed, or the sessions would be counted in the wrong experiment
  const got = await call('GET', '/v1/experiments');
  for (const l of LIVE) {
    const e = got.experiments.find((x) => x.id === l.def.id);
    if (!e || (l.def.layer && e.layerStart !== l.exp.start)) throw new Error(`the server put ${l.def.id} at ${e?.layerStart}, the seed assumed ${l.exp.start}`);
  }
  console.log(`Set up ${FLAGS.length} flags, ${LAYERS.length} layers, ${EXPERIMENTS.length} experiments and ${CONTENT.length} content items and ${CONFIG.length + SERVICE_CONFIG.length + NAMED_CONFIG.length} configuration versions (each in ${ENVIRONMENTS.join(' and ')}) (${SERVICE_CONFIG.length} of them for backends).`);
}
await setupExperiments();

console.log(`Seeding ${plan.length} sessions over ${DAYS} days (seed ${SEED}, scale ${SCALE})…`);
let sent = 0;
let events = 0;
let converted = 0;
const queue = [...plan];
async function worker() {
  while (queue.length) {
    const p = queue.shift();
    const s = buildSession(p.id, p.user, p.start, p.env ?? 'production');
    const tok = jwt(p.user);
    for (const [app, list] of Object.entries(s.byApp)) {
      const accepted = await post(s.id, KEYS[app], list.map((ev) => ({ ...ev, environment: envOf(app, s.env) })), tok); // read the count first: adding to `events` across an await loses updates between workers
      events += accepted;
    }
    if (s.spans.length) await postSpans(s.id, s.spans, s.env);
    converted += s.converted ? 1 : 0;
    if (++sent % 100 === 0) console.log(`  ${sent}/${plan.length} sessions`);
  }
}
await Promise.all(Array.from({ length: 6 }, worker));
console.log(`Sent ${sent} sessions, ${events} events, ${converted} conversions. Waiting for the indexer…`);

// ---------------------------------------------------------------- wait until they show up
const admin = jwt('seed', true);
const from = today - (DAYS - 1) * DAY;
let seen = 0;
for (let i = 0; i < 90; i++) {
  const r = await fetch(`${QUERY}/v1/overview?from=${from}&to=${today + DAY}&bucket=day`, { headers: { Authorization: `Bearer ${admin}` } });
  const body = r.ok ? await r.json() : undefined;
  seen = body ? body.buckets.reduce((a, b) => a + b.sessions, 0) : 0;
  if (seen >= plan.length) {
    console.log('Sessions per day:');
    for (const b of body.buckets) console.log(`  ${new Date(b.at).toISOString().slice(0, 10)}  ${String(b.sessions).padStart(3)}  ${'#'.repeat(Math.round(b.sessions / 2))}`);
    console.log(`\nDone: ${seen} sessions are in. Open the Overview (#/) and try Past 24 hours, Past 7 days and Custom.`);
    process.exit(0);
  }
  await new Promise((r) => setTimeout(r, 1000));
}
console.error(`Only ${seen} of ${plan.length} sessions had been indexed after 90 seconds. Check the indexer log (/tmp/journey-stack/indexer.log).`);
process.exit(1);
