import type { Analysis, Experiment, ExperimentDetail, ExperimentRow, Flag, FlagRow, Layer, LayerRow } from '../api/types';

/** An in-memory version of the flags, experiments and layers API (docs/contracts.md), with the same rules: admins only write, a flag under test keeps its variants, a layer has room for so much. */
const DAY = 24 * 3600 * 1000;
const ENV = /^[a-z0-9][a-z0-9-]{0,31}$/;
const two = (a: string, b: string) => [{ key: a, weight: 50 }, { key: b, weight: 50 }];
const flag = (app: string, key: string, name: string, def: string, other: string, enabled = true): Flag => ({ app, key, name, description: '', enabled, rollout: 100, default: def, variants: two(def, other) });

interface State {
  /** Keyed `app/environment/key`: a flag belongs to one environment, and the same key can exist in several. */
  flags: Map<string, Flag>;
  layers: Map<string, Layer>;
  experiments: Map<string, Experiment>;
}

function fresh(): State {
  const now = Date.now();
  const s: State = { flags: new Map(), layers: new Map(), experiments: new Map() };
  for (const f of [flag('checkout', 'place-order-button', 'Place order button', 'control', 'green'), flag('checkout', 'free-shipping-banner', 'Free shipping banner', 'off', 'on'), flag('catalog', 'recs-layout', 'Recommendations layout', 'list', 'grid'), flag('catalog', 'search-box', 'Search box', 'off', 'on', false)]) s.flags.set(`${f.app}/production/${f.key}`, f);
  // staging has its own, smaller set: one flag of checkout, set differently (off), and one that production does not have
  s.flags.set('checkout/staging/place-order-button', { ...flag('checkout', 'place-order-button', 'Place order button', 'control', 'green', false), description: 'Staging copy: off until the test is ready.' });
  s.flags.set('checkout/staging/staging-only-banner', flag('checkout', 'staging-only-banner', 'Staging only banner', 'off', 'on'));
  s.layers.set('checkout/checkout-page', { app: 'checkout', id: 'checkout-page', name: 'Checkout page', description: 'Tests on the checkout page.' });
  s.layers.set('catalog/catalog-page', { app: 'catalog', id: 'catalog-page', name: 'Catalog page' });
  const ex = (e: Partial<Experiment> & Pick<Experiment, 'id' | 'app' | 'name' | 'flag'>): Experiment => ({ goal: { event: 'conversion', direction: 'up' }, traffic: 50, status: 'draft', layerStart: 0, createdAt: now, ...e });
  for (const e of [
    ex({ id: 'order-button-test', app: 'checkout', name: 'Order button wording', hypothesis: 'A clearer green button makes more people buy.', flag: 'place-order-button', layer: 'checkout-page', traffic: 60, status: 'running', layerStart: 0, startedAt: now - 12 * DAY, createdAt: now - 12 * DAY }),
    ex({ id: 'free-shipping-test', app: 'checkout', name: 'Free shipping banner', flag: 'free-shipping-banner', layer: 'checkout-page', traffic: 30, status: 'running', layerStart: 6000, startedAt: now - 6 * DAY, createdAt: now - 6 * DAY }),
    ex({ id: 'recs-layout-test', app: 'catalog', name: 'Recommendations as a grid', goal: { event: 'cart.add', direction: 'up' }, flag: 'recs-layout', layer: 'catalog-page', traffic: 40, status: 'ended', startedAt: now - 8 * DAY, endedAt: now - 2 * DAY, createdAt: now - 8 * DAY }),
    ex({ id: 'search-box-test', app: 'catalog', name: 'Search box', goal: { event: 'cart.add', direction: 'up' }, flag: 'search-box', status: 'draft', createdAt: now - DAY }),
  ]) s.experiments.set(e.id, e);
  return s;
}

let S = fresh();
export function resetMockExperiments(): void {
  S = fresh();
}

const arm = (key: string, sessions: number, goals: number, improvement: number, low: number, high: number, beats: number, best: number) => ({ key, sessions, goals, rate: goals / sessions, improvement, low, high, beatsBaseline: beats, bestProb: best });
const ANALYSES: Record<string, Analysis> = {
  'order-button-test': { baseline: 'control', winner: 'green', enoughData: true, srmP: 0.9, srm: false, arms: [arm('control', 173, 52, 0, 0, 0, 0, 0.011), arm('green', 169, 71, 0.395, 0.08, 0.77, 0.989, 0.989)] },
  'free-shipping-test': { baseline: 'off', enoughData: false, srmP: 1, srm: false, arms: [arm('off', 51, 15, 0, 0, 0, 0, 0.87), arm('on', 38, 7, -0.345, -0.7, 0.2, 0.13, 0.13)] },
  'recs-layout-test': { baseline: 'list', enoughData: true, srmP: 0.8, srm: false, arms: [arm('list', 195, 185, 0, 0, 0, 0, 0.78), arm('grid', 169, 157, -0.021, -0.07, 0.03, 0.22, 0.22)] },
};
const DAILY = (a: Analysis) => [0, 1, 2, 3].map((d, i, all) => ({ day: Math.floor(Date.now() / DAY) * DAY - (all.length - 1 - d) * DAY, arms: a.arms.map((x) => ({ key: x.key, sessions: Math.round(x.sessions / all.length), goals: Math.round((x.goals / all.length) * (0.9 + 0.07 * i)) })) }));

export interface Res {
  status: number;
  body: unknown;
}
const bad = (error: string, status = 400): Res => ({ status, body: { error } });
const KEY = /^[a-z0-9][a-z0-9_-]{0,62}$/;

/** The environment a request is about: the `environment` parameter, production when it is absent; a message when the name is not one. */
function envOf(q: URLSearchParams): string | Res {
  const e = q.get('environment');
  if (e === null || e === '') return 'production';
  return ENV.test(e) ? e : bad('the environment is a short lower case name such as production');
}
const flagIn = (app: string, key: string, env: string) => S.flags.get(`${app}/${env}/${key}`);
/** The flag an experiment is on: the experiment is per app and runs on the flag of that key in every environment that has it, so any environment's will do (production first). */
const flagAnywhere = (app: string, key: string): Flag | undefined => flagIn(app, key, 'production') ?? [...S.flags.entries()].find(([k]) => k.startsWith(`${app}/`) && k.endsWith(`/${key}`))?.[1];

function flagError(f: Flag): string {
  if (!KEY.test(f.key)) return 'the flag key is lower case letters, digits, - and _ (up to 63)';
  if (!f.name?.trim()) return 'the name is required (up to 80 characters)';
  if (!(f.rollout >= 0 && f.rollout <= 100)) return 'the rollout is a percentage from 0 to 100';
  if (!Array.isArray(f.variants) || f.variants.length < 2 || f.variants.length > 6) return 'a flag has 2 to 6 variants';
  if (new Set(f.variants.map((v) => v.key)).size !== f.variants.length) return 'a variant is listed twice';
  if (!(f.variants.reduce((n, v) => n + v.weight, 0) > 0)) return 'at least one variant needs a weight above 0';
  if (!f.variants.some((v) => v.key === f.default)) return 'the default must be one of the variants';
  return '';
}

export function handleExperiments(method: string, path: string, q: URLSearchParams, rawBody: string | undefined, admin: boolean, sub: string): Res | undefined {
  const body = (): Record<string, any> | undefined => {
    try {
      return JSON.parse(rawBody || '{}');
    } catch {
      return undefined;
    }
  };
  const write = (): Res | undefined => (admin ? undefined : bad('only admins can change flags, experiments and layers', 403));

  if (path === '/v1/flags' && method === 'GET') {
    const app = q.get('app') ?? '';
    if (!KEY.test(app)) return bad('app is required, a short lower case name such as catalog');
    const env = envOf(q);
    if (typeof env !== 'string') return env;
    const rows: FlagRow[] = [...S.flags.entries()].filter(([k, f]) => f.app === app && k.startsWith(`${app}/${env}/`)).map(([, f]) => f).sort((a, b) => a.key.localeCompare(b.key)).map((f) => {
      const e = [...S.experiments.values()].filter((x) => x.app === app && x.flag === f.key).sort((a, b) => (a.status === 'running' ? -1 : 0) - (b.status === 'running' ? -1 : 0) || (b.createdAt ?? 0) - (a.createdAt ?? 0))[0];
      const a = e && ANALYSES[e.id];
      return { ...f, exposures: a ? a.arms.map((x) => ({ key: x.key, sessions: x.sessions })) : [], ...(e ? { experiment: { id: e.id, status: e.status, name: e.name } } : {}) };
    });
    return { status: 200, body: { from: 0, to: Date.now(), flags: rows, canEdit: admin } };
  }
  const fp = /^\/v1\/flags\/([^/]+)\/([^/]+)$/.exec(path);
  if (fp && (method === 'PUT' || method === 'DELETE')) {
    const denied = write();
    if (denied) return denied;
    const [app, key] = [decodeURIComponent(fp[1]!), decodeURIComponent(fp[2]!)];
    const env = envOf(q);
    if (typeof env !== 'string') return env;
    const running = [...S.experiments.values()].filter((e) => e.app === app && e.flag === key);
    if (method === 'DELETE') {
      const e = running.find((x) => x.status !== 'ended');
      if (e) return bad(`the experiment ${e.id} uses this flag: end or delete it first`, 409);
      S.flags.delete(`${app}/${env}/${key}`);
      return { status: 200, body: { app, key } };
    }
    const b = body();
    if (!b) return bad('the body is a flag');
    const f: Flag = { description: '', ...b, app, key, updatedBy: sub, updatedAt: Date.now() } as Flag;
    const err = flagError(f);
    if (err) return bad(err);
    const cur = flagIn(app, key, env);
    const live = running.find((x) => x.status === 'running');
    if (live && cur && (cur.default !== f.default || JSON.stringify(cur.variants) !== JSON.stringify(f.variants))) return bad(`the flag has a running experiment (${live.id}): end it before changing the variants, weights or default`, 409);
    S.flags.set(`${app}/${env}/${key}`, f);
    return { status: 200, body: f };
  }

  if (path === '/v1/layers' && method === 'GET') {
    const app = q.get('app') ?? '';
    if (!KEY.test(app)) return bad('app is required, a short lower case name such as catalog');
    const rows: LayerRow[] = [...S.layers.values()].filter((l) => l.app === app).sort((a, b) => a.id.localeCompare(b.id)).map((l) => {
      const exps = [...S.experiments.values()].filter((e) => e.app === app && e.layer === l.id);
      return { ...l, experiments: exps.map((e) => ({ id: e.id, name: e.name, flag: e.flag, status: e.status, traffic: e.traffic, layerStart: e.layerStart })).sort((a, b) => a.layerStart - b.layerStart), used: exps.filter((e) => e.status === 'running').reduce((n, e) => n + e.traffic, 0) };
    });
    return { status: 200, body: { layers: rows, canEdit: admin } };
  }
  const lp = /^\/v1\/layers\/([^/]+)\/([^/]+)$/.exec(path);
  if (lp && (method === 'PUT' || method === 'DELETE')) {
    const denied = write();
    if (denied) return denied;
    const [app, id] = [decodeURIComponent(lp[1]!), decodeURIComponent(lp[2]!)];
    if (method === 'DELETE') {
      const e = [...S.experiments.values()].find((x) => x.app === app && x.layer === id && x.status !== 'ended');
      if (e) return bad(`the experiment ${e.id} is in this layer: end it or move it out first`, 409);
      S.layers.delete(`${app}/${id}`);
      return { status: 200, body: { app, id } };
    }
    const b = body();
    if (!b || !KEY.test(id) || !String(b.name ?? '').trim()) return bad('the layer needs a name and an id of lower case letters, digits, - and _');
    const l: Layer = { app, id, name: String(b.name), description: String(b.description ?? ''), updatedBy: sub, updatedAt: Date.now() };
    S.layers.set(`${app}/${id}`, l);
    return { status: 200, body: l };
  }

  if (path === '/v1/experiments' && method === 'GET') {
    const app = q.get('app');
    const rows: ExperimentRow[] = [...S.experiments.values()].filter((e) => !app || e.app === app).sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)).map((e) => ({ ...e, sessions: e.status === 'draft' ? 0 : (ANALYSES[e.id]?.arms.reduce((n, x) => n + x.sessions, 0) ?? 0) }));
    return { status: 200, body: { experiments: rows, canEdit: admin } };
  }
  const ep = /^\/v1\/experiments\/([^/]+)(?:\/(start|end))?$/.exec(path);
  if (ep) {
    const id = decodeURIComponent(ep[1]!);
    const cur = S.experiments.get(id);
    if (method === 'GET' && !ep[2]) {
      if (!cur) return bad('no such experiment', 404);
      const f = flagAnywhere(cur.app, cur.flag)!;
      const detail: ExperimentDetail = { experiment: cur, flag: f, canEdit: admin };
      if (cur.status !== 'draft') {
        const a = ANALYSES[cur.id] ?? { baseline: f.default, enoughData: false, srmP: 1, srm: false, arms: f.variants.map((v) => arm(v.key, 0, 0, 0, 0, 0, 0, 1 / f.variants.length)).map((x) => ({ ...x, rate: 0 })) };
        detail.results = a;
        detail.daily = ANALYSES[cur.id] ? DAILY(a) : [];
      }
      return { status: 200, body: detail };
    }
    const denied = method === 'GET' ? undefined : write();
    if (denied) return denied;
    if (method === 'DELETE') {
      if (!cur) return bad('no such experiment', 404);
      if (cur.status !== 'draft') return bad('only a draft can be deleted: an experiment that ran keeps its results', 409);
      S.experiments.delete(id);
      return { status: 200, body: { id } };
    }
    if (method === 'PUT' && !ep[2]) {
      const b = body();
      if (!b) return bad('the body is an experiment');
      if (cur && cur.status !== 'draft') {
        S.experiments.set(id, { ...cur, name: String(b.name ?? cur.name), hypothesis: String(b.hypothesis ?? cur.hypothesis ?? '') });
        return { status: 200, body: S.experiments.get(id) };
      }
      const e = { ...b, id, status: 'draft', layerStart: 0, createdAt: cur?.createdAt ?? Date.now(), createdBy: sub } as Experiment;
      if (!KEY.test(id) || !e.name?.trim() || !KEY.test(e.app ?? '')) return bad('the experiment needs a name, an app and an id of lower case letters, digits, - and _');
      if (!flagAnywhere(e.app, e.flag)) return bad(`the flag ${e.flag} does not exist in ${e.app}: create it first`);
      if (e.layer && !S.layers.has(`${e.app}/${e.layer}`)) return bad(`the layer ${e.layer} does not exist in ${e.app}`);
      if (!(e.traffic > 0 && e.traffic <= 100) || !e.goal?.event) return bad('the traffic is a percentage above 0 and up to 100, and the goal an event name');
      S.experiments.set(id, e);
      return { status: 200, body: e };
    }
    if (method === 'POST' && ep[2] && cur) {
      if (ep[2] === 'start') {
        if (cur.status !== 'draft') return bad('only a draft can be started; an experiment that has run cannot be started again (copy it into a new one)', 409);
        const on = [...S.flags.entries()].some(([k, f]) => k.startsWith(`${cur.app}/`) && k.endsWith(`/${cur.flag}`) && f.enabled);
        if (!on) return bad(`the flag ${cur.flag} is off: turn it on to start the experiment`, 409);
        const others = [...S.experiments.values()].filter((e) => e.id !== id && e.app === cur.app && e.status === 'running');
        if (others.some((e) => e.flag === cur.flag)) return bad('the experiment is already running on this flag', 409);
        let start = 0;
        if (cur.layer) {
          const used = others.filter((e) => e.layer === cur.layer).map((e) => ({ a: e.layerStart, b: e.layerStart + e.traffic * 100 })).sort((x, y) => x.a - y.a);
          const width = cur.traffic * 100;
          let at = 0;
          let found = -1;
          for (const u of used) {
            if (u.a - at >= width) { found = at; break; }
            at = Math.max(at, u.b);
          }
          if (found < 0 && 10000 - at >= width) found = at;
          if (found < 0) return bad(`the layer has no room for ${cur.traffic}% of its traffic: lower the traffic or end a running experiment in it`, 409);
          start = found;
        }
        S.experiments.set(id, { ...cur, status: 'running', startedAt: Date.now(), layerStart: start });
        return { status: 200, body: S.experiments.get(id) };
      }
      if (cur.status !== 'running') return bad('only a running experiment can be ended', 409);
      S.experiments.set(id, { ...cur, status: 'ended', endedAt: Date.now() });
      return { status: 200, body: S.experiments.get(id) };
    }
    if (!cur) return bad('no such experiment', 404);
  }
  return undefined;
}
