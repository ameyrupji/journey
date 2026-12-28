import { describe, expect, it } from 'vitest';
import type { CatalogService, TimelineEvent } from '../src/api/types';
import { catalogBadge, groupBackend, indexCatalog, isEmail, isMapped, serviceKey, serviceOf } from '../src/lib/catalog';

const svc = (service: string, f: Partial<CatalogService> = {}): CatalogService => ({ service, imported: true, overridden: [], ...f });
const span = (app: string, service?: string, over: Partial<TimelineEvent> = {}): TimelineEvent => ({
  ts: 1, type: 'trace', app, name: 'GET /x', ...(service ? { attrs: { service } } : {}), ...over,
});

describe('serviceOf', () => {
  it('uses the service name ingest kept, else the span app (an unmapped service is its own app)', () => {
    expect(serviceOf(span('checkout', 'checkout-api'))).toBe('checkout-api');
    expect(serviceOf(span('inventory-api'))).toBe('inventory-api');
    expect(serviceOf({ ts: 1, type: 'trace', app: 'a', name: 'x', attrs: { service: '' } })).toBe('a');
  });
});

describe('catalog lookup', () => {
  const index = indexCatalog([svc('Checkout-API', { appId: 'APP-1', appName: 'Checkout' }), svc('only-team', { team: 'T' })]);
  it('matches by exact service name, ignoring case and spaces', () => {
    expect(serviceKey('  Checkout-API ')).toBe('checkout-api');
    expect(catalogBadge(span('checkout', 'checkout-api'), index)?.appName).toBe('Checkout');
    expect(catalogBadge(span('checkout', 'checkout-api-v2'), index)).toBeUndefined(); // no wildcards
  });
  it('needs an app id or name to count as mapped', () => {
    expect(isMapped(index.get('only-team'))).toBe(false);
    expect(isMapped(index.get('checkout-api'))).toBe(true);
    expect(isMapped(undefined)).toBe(false);
    expect(catalogBadge(span('only-team'), index)).toBeUndefined();
  });
  it('shows an app id when there is no name', () => {
    expect(catalogBadge(span('x', 'idonly'), indexCatalog([svc('idonly', { appId: 'APP-9' })]))?.appId).toBe('APP-9');
  });
});

describe('groupBackend', () => {
  const index = indexCatalog([
    svc('checkout-api', { appId: 'APP-1', appName: 'Checkout', team: 'Payments', category: 'billing', contact: '#pay' }),
    svc('checkout-worker', { appId: 'APP-1', appName: 'Checkout', team: 'Other', category: 'ignored' }),
    svc('claims-api', { appId: 'APP-2', appName: 'Claims' }),
  ]);
  const events = [
    span('checkout', 'checkout-api'),
    span('checkout', 'checkout-worker', { severity: 'error' }),
    span('claims', 'claims-api'),
    span('inventory-api'),
    span('legacy-api'),
  ];

  it('puts services of one app together, and unmapped services first, then apps by name', () => {
    const g = groupBackend(events, index);
    expect(g.map((x) => x.name)).toEqual(['Unmapped services', 'Checkout', 'Claims']);
    expect(g[0]).toMatchObject({ unmapped: true, key: 'unmapped', services: ['inventory-api', 'legacy-api'] });
    expect(g[1]).toMatchObject({ unmapped: false, appId: 'APP-1', services: ['checkout-api', 'checkout-worker'], errors: 1, contact: '#pay' });
    expect(g[1]!.events).toHaveLength(2);
  });
  it('keeps the first team and category it sees for an app instead of blending them', () => {
    const checkout = groupBackend(events, index).find((x) => x.appId === 'APP-1')!;
    expect(checkout.team).toBe('Payments');
    expect(checkout.category).toBe('billing');
  });
  it('treats everything as unmapped while there is no catalog', () => {
    const g = groupBackend(events, undefined);
    expect(g).toHaveLength(1);
    expect(g[0]).toMatchObject({ unmapped: true, services: ['checkout-api', 'checkout-worker', 'claims-api', 'inventory-api', 'legacy-api'] });
  });
  it('returns nothing for no events', () => {
    expect(groupBackend([], index)).toEqual([]);
  });
});

describe('isEmail', () => {
  it('links email addresses but not channels', () => {
    expect(isEmail('claims-platform@example.com')).toBe(true);
    expect(isEmail('#payments-oncall')).toBe(false);
    expect(isEmail('not an email@x')).toBe(false);
  });
});

describe('joining spans to API URLs', () => {
  const index = indexCatalog([
    svc('stock-api', { appName: 'Stock', apiUrl: 'https://api.example.com/api/stock/' }),
    svc('stock-admin', { appName: 'Stock Admin', apiUrl: '/api/stock/admin' }),
    svc('root-api', { appName: 'Everything', apiUrl: '/' }),
    svc('checkout-api', { appName: 'Checkout' }),
  ]);
  const at = (path: string, service = 'other') => span('x', service, { name: `GET ${path}` });

  it('joins an unknown service to the catalog row whose API URL is the longest prefix of the path', () => {
    expect(catalogBadge(at('/api/stock'), index)?.appName).toBe('Stock');
    expect(catalogBadge(at('/api/stock/12'), index)?.appName).toBe('Stock');
    expect(catalogBadge(at('/api/stock/admin/users'), index)?.appName).toBe('Stock Admin');
  });
  it('only matches whole path segments, and never on a bare "/" URL', () => {
    expect(catalogBadge(at('/api/stockroom'), index)).toBeUndefined();
    expect(catalogBadge(at('/anything'), index)).toBeUndefined();
  });
  it('lets the service name win over the URL', () => {
    expect(catalogBadge(at('/api/stock/1', 'checkout-api'), index)?.appName).toBe('Checkout');
  });
  it('groups URL-joined spans under that app', () => {
    const g = groupBackend([at('/api/stock/1', 'stray-service')], index);
    expect(g).toHaveLength(1);
    expect(g[0]).toMatchObject({ name: 'Stock', unmapped: false, services: ['stray-service'] });
  });
});
