import type { CatalogService, TimelineEvent } from '../api/types';
import { callInfo, isServerSpan } from './lanes';

export type CatalogIndex = Map<string, CatalogService>;

export const serviceKey = (s: string) => s.trim().toLowerCase();
export const indexCatalog = (list: CatalogService[]): CatalogIndex => new Map(list.map((s) => [serviceKey(s.service), s]));

/**
 * The backend service a span came from. Ingest keeps the real service name in `attrs.service` when it mapped the service
 * to a micro app; otherwise the span's app already is the service name.
 */
export function serviceOf(e: TimelineEvent): string {
  const s = e.attrs?.service;
  return typeof s === 'string' && s !== '' ? s : e.app;
}

/** A service counts as mapped once the catalog names its app (by id or by name). */
export const isMapped = (c: CatalogService | undefined): c is CatalogService => !!c && !!(c.appId || c.appName);

export const appLabel = (c: CatalogService): string => c.appName ?? c.appId ?? c.service;

/** The path part of a catalog API URL ("https://x.com/api/shop/" -> "/api/shop"); undefined when it is too broad to join on. */
export function urlPrefix(apiUrl?: string): string | undefined {
  if (!apiUrl) return undefined;
  let p = apiUrl;
  if (!p.startsWith('/')) {
    try {
      p = new URL(apiUrl).pathname;
    } catch {
      return undefined;
    }
  }
  p = p.replace(/\/+$/, '');
  return p === '' ? undefined : p;
}

const prefixCache = new WeakMap<CatalogIndex, Array<[string, CatalogService]>>();
function prefixesOf(index: CatalogIndex): Array<[string, CatalogService]> {
  let list = prefixCache.get(index);
  if (!list) {
    list = [...index.values()].flatMap((c) => { const p = urlPrefix(c.apiUrl); return p ? [[p, c] as [string, CatalogService]] : []; }).sort((a, b) => b[0].length - a[0].length);
    prefixCache.set(index, list);
  }
  return list;
}

/**
 * The catalog row for a backend span. The service name decides first. When the catalog has no app for that service, the span's path
 * is joined to the row whose API URL is its longest matching prefix, so an API listed by URL still finds its app.
 */
export function entryFor(e: TimelineEvent, index: CatalogIndex | undefined): CatalogService | undefined {
  if (!index) return undefined;
  const byService = index.get(serviceKey(serviceOf(e)));
  if (isMapped(byService)) return byService;
  const path = callInfo(e).path;
  if (path) {
    const hit = prefixesOf(index).find(([p, c]) => isMapped(c) && (path === p || path.startsWith(p + '/')));
    if (hit) return hit[1];
  }
  return byService;
}

/** Short text for a span row: "Checkout (APP-2001)", or undefined when the catalog has no app for the span. */
export function catalogBadge(e: TimelineEvent, index: CatalogIndex | undefined): CatalogService | undefined {
  const c = entryFor(e, index);
  return isMapped(c) ? c : undefined;
}

export interface AppGroup {
  /** `unmapped` for services the catalog has no app for. */
  key: string;
  name: string;
  appId?: string;
  team?: string;
  contact?: string;
  category?: string;
  /** The catalog row that named this app (a mapped group only). */
  entry?: CatalogService;
  unmapped: boolean;
  services: string[];
  events: TimelineEvent[];
  /** Server spans that failed (an error severity or a 5xx). */
  errors: number;
}

/** Group backend events by the app the catalog assigns their service to. Unmapped services come first, then apps by name. */
export function groupBackend(events: TimelineEvent[], index: CatalogIndex | undefined): AppGroup[] {
  const groups = new Map<string, AppGroup>();
  for (const e of events) {
    const service = serviceOf(e);
    const c = entryFor(e, index);
    const mapped = isMapped(c);
    const key = mapped ? (c.appId ?? c.appName!).toLowerCase() : 'unmapped';
    let g = groups.get(key);
    if (!g) {
      g = mapped
        ? { key, name: appLabel(c), entry: c, appId: c.appId, team: c.team, contact: c.contact, category: c.category, unmapped: false, services: [], events: [], errors: 0 }
        : { key, name: 'Unmapped services', unmapped: true, services: [], events: [], errors: 0 };
      groups.set(key, g);
    }
    if (!g.services.includes(service)) g.services.push(service);
    g.events.push(e);
    if (e.severity === 'error' && isServerSpan(e)) g.errors++; // failed requests only: a failed child span would count its request twice
    // Two services of one app can carry different team or category values: show the first, never invent a blend.
    if (mapped && c.team && !g.team) g.team = c.team;
    if (mapped && c.category && !g.category) g.category = c.category;
  }
  return [...groups.values()].sort((a, b) => (a.unmapped === b.unmapped ? a.name.localeCompare(b.name) : a.unmapped ? -1 : 1));
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** A contact that is an email address can be a mailto link; a channel name ("#payments-oncall") stays as text. */
export const isEmail = (contact: string) => EMAIL.test(contact);
