import type { ContentItem, ContentRow, ContentStatus, HistoryEntry } from '../api/types';
import type { Res } from './experiments';

/** An in-memory version of the dynamic content API (docs/contracts.md), with the same rules: admins only write, the id is the key and @locale. */
const HOUR = 3600 * 1000;
const bad = (error: string, status = 400): Res => ({ status, body: { error } });
const KEY = /^[a-z0-9][a-z0-9_.-]{0,62}$/;
const TYPES = ['text', 'label', 'message', 'notification', 'banner'];
const SEVERITIES = ['info', 'success', 'warning', 'error'];
const idOf = (i: Pick<ContentItem, 'key' | 'locale'>) => (i.locale ? `${i.key}@${i.locale}` : i.key);
const ENV = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** The environment a request is about: the `environment` parameter, production when it is absent; a message when the name is not one. */
function envOf(q: URLSearchParams): string | Res {
  const e = q.get('environment');
  if (e === null || e === '') return 'production';
  return ENV.test(e) ? e : bad('the environment is a short lower case name such as production');
}

/** Keyed `app/environment/id`: an item belongs to one environment, and the same id can exist in several. */
let items = new Map<string, ContentItem>();
let history = new Map<string, HistoryEntry[]>();

function fresh(): void {
  const now = Date.now();
  items = new Map();
  history = new Map();
  const add = (i: Omit<ContentItem, 'updatedBy' | 'updatedAt'>, env = 'production') => items.set(`${i.app}/${env}/${idOf(i)}`, { ...i, updatedBy: 'ada', updatedAt: now - 2 * HOUR });
  add({ app: 'shell', key: 'site-banner', type: 'banner', value: 'Spring sale: free shipping on orders over $50.', severity: 'info', enabled: true });
  add({ app: 'shell', key: 'maintenance', type: 'banner', value: 'Scheduled maintenance on Sunday from 2 am to 3 am.', severity: 'warning', enabled: true, startsAt: now + 48 * HOUR, endsAt: now + 52 * HOUR });
  add({ app: 'shell', key: 'old-promo', type: 'banner', value: 'Winter clearance ends today.', severity: 'success', enabled: true, endsAt: now - 24 * HOUR });
  add({ app: 'catalog', key: 'catalog.heading', type: 'label', value: 'Fresh from the market', enabled: true });
  add({ app: 'catalog', key: 'catalog.heading', locale: 'fr', type: 'label', value: 'Frais du marché', enabled: true });
  add({ app: 'catalog', key: 'empty-cart', type: 'message', value: 'Your cart is empty. Add something fresh to get started.', enabled: false });
  add({ app: 'checkout', key: 'order-placed', type: 'notification', value: 'Thank you! Your order is on its way.', severity: 'success', enabled: true });
  // staging has its own, smaller set
  add({ app: 'shell', key: 'site-banner', type: 'banner', value: 'Staging: the spring sale banner, for testing.', severity: 'info', enabled: true }, 'staging');
  history.set('shell/production/site-banner', [
    { at: now - 2 * HOUR, actor: 'ada', action: 'content.save', detail: 'item=site-banner type=banner enabled=on' },
    { at: now - 30 * HOUR, actor: 'bo', action: 'content.save', detail: 'item=site-banner type=banner enabled=off' },
  ]);
}
fresh();
export function resetMockContent(): void {
  fresh();
}

const status = (i: ContentItem, now: number): ContentStatus => (!i.enabled ? 'off' : i.startsAt && now < i.startsAt ? 'scheduled' : i.endsAt && now >= i.endsAt ? 'expired' : 'live');

export function handleContent(method: string, path: string, q: URLSearchParams, rawBody: string | undefined, admin: boolean, sub: string): Res | undefined {
  const flagHist = /^\/v1\/flags\/([^/]+)\/([^/]+)\/history$/.exec(path);
  if (flagHist && method === 'GET') {
    if (!admin) return bad('only admins can see the change history', 403);
    const now = Date.now();
    return { status: 200, body: { history: [{ at: now - 3 * HOUR, actor: 'ada', action: 'flag.save', detail: `flag=${flagHist[2]} enabled=true rollout=25 default=control variants=control:50,green:50` }, { at: now - 30 * HOUR, actor: 'bo', action: 'flag.save', detail: `flag=${flagHist[2]} enabled=true rollout=5 default=control variants=control:50,green:50` }] } };
  }
  if (path === '/v1/content' && method === 'GET') {
    const app = q.get('app') ?? '';
    if (!KEY.test(app)) return bad('app is required, a short lower case name such as catalog');
    const now = Date.now();
    const env = envOf(q);
    if (typeof env !== 'string') return env;
    const rows: ContentRow[] = [...items.entries()].filter(([k, i]) => i.app === app && k.startsWith(`${app}/${env}/`)).map(([, i]) => i).sort((a, b) => idOf(a).localeCompare(idOf(b))).map((i) => ({ ...i, id: idOf(i), status: status(i, now) }));
    return { status: 200, body: { items: rows, canEdit: admin, now } };
  }
  const cp = /^\/v1\/content\/([^/]+)\/([^/]+?)(\/history)?$/.exec(path);
  if (!cp) return undefined;
  const [app, id] = [decodeURIComponent(cp[1]!), decodeURIComponent(cp[2]!)];
  const env = envOf(q);
  if (typeof env !== 'string') return env;
  if (cp[3] && method === 'GET') {
    if (!admin) return bad('only admins can see the change history', 403);
    return { status: 200, body: { history: history.get(`${app}/${env}/${id}`) ?? [] } };
  }
  if (method !== 'PUT' && method !== 'DELETE') return undefined;
  if (!admin) return bad('only admins can change flags, experiments and layers', 403);
  if (method === 'DELETE') {
    items.delete(`${app}/${env}/${id}`);
    return { status: 200, body: { app, id } };
  }
  let b: Partial<ContentItem>;
  try {
    b = JSON.parse(rawBody || '{}');
  } catch {
    return bad('the body is an item');
  }
  const item = { ...b, app, value: String(b.value ?? '').trim(), updatedBy: sub, updatedAt: Date.now() } as ContentItem;
  if (!KEY.test(item.key ?? '')) return bad('the key is lower case letters, digits, . - and _ (up to 63), such as promo-banner');
  if (!TYPES.includes(item.type)) return bad('the type is text, label, message, notification or banner');
  if (!item.value) return bad('the content is required');
  if (item.value.length > 1000) return bad('the content is at most 1000 characters');
  if (item.severity && !SEVERITIES.includes(item.severity)) return bad('the severity is info, success, warning or error');
  if (item.startsAt && item.endsAt && item.endsAt <= item.startsAt) return bad('it must end after it starts');
  if (item.type !== 'banner' && item.type !== 'notification') delete item.severity;
  else item.severity ??= 'info';
  if (idOf(item) !== id) return bad(`the id in the address is the key, and @locale after it when there is a locale (${idOf(item)})`);
  items.set(`${app}/${env}/${id}`, item);
  history.set(`${app}/${env}/${id}`, [{ at: Date.now(), actor: sub, action: 'content.save', detail: `env=${env} item=${id} type=${item.type} enabled=${item.enabled ? 'on' : 'off'}` }, ...(history.get(`${app}/${env}/${id}`) ?? [])]);
  return { status: 200, body: item };
}
