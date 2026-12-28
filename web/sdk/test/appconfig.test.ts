import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('rrweb', () => ({ record: () => () => {} }));

import { getJourney, initJourney } from '../src';
import { getPath, valueOf } from '../src/appconfig';

const doc = { cart: { maxItems: 10, tiers: [{ min: 1 }, { min: 5 }] }, maintenance: false, theme: '#0969da', shipping: { freeOver: 50 }, empty: null };

describe('paths into the document', () => {
  it('follow keys and list positions', () => {
    expect(getPath(doc, 'cart.maxItems')).toBe(10);
    expect(getPath(doc, 'cart.tiers[1].min')).toBe(5);
    expect(getPath(doc, 'cart.tiers[0]')).toEqual({ min: 1 });
    expect(getPath(doc, 'shipping')).toEqual({ freeOver: 50 });
    expect(getPath(doc, 'maintenance')).toBe(false);
    expect(getPath(doc, '')).toBe(doc);
  });
  it('give undefined where there is nothing, and never throw', () => {
    for (const p of ['nope', 'cart.nope.deeper', 'cart.tiers[9]', 'cart.tiers[0].min.x', 'theme.x', 'cart[0]', 'empty.x', 'cart.tiers.min']) expect(getPath(doc, p), p).toBeUndefined();
  });
});

describe('which value an app gets', () => {
  it('is the configuration’s when it is the kind the app expects, and the fallback otherwise', () => {
    expect(valueOf(10, 5)).toBe(10);
    expect(valueOf('x', 'd')).toBe('x');
    expect(valueOf(false, true)).toBe(false);
    expect(valueOf({ freeOver: 50 }, { freeOver: 0 })).toEqual({ freeOver: 50 });
    expect(valueOf([1, 2], [] as number[])).toEqual([1, 2]);
    expect(valueOf(undefined, 5)).toBe(5); // no such element
    expect(valueOf('ten', 5)).toBe(5); // changed to the wrong kind: the app keeps its own default
    expect(valueOf(7, 'x')).toBe('x');
    expect(valueOf(7, { a: 1 })).toEqual({ a: 1 });
    expect(valueOf({ a: 1 }, [] as number[])).toEqual([]); // an object where a list is expected
    expect(valueOf([1], { a: 1 })).toEqual({ a: 1 }); // a list where an object is expected
    expect(valueOf(null, { a: 1 })).toEqual({ a: 1 });
  });
});

const INGEST = 'https://ingest.test';
let fetchMock: ReturnType<typeof vi.fn>;
let originalFetch: typeof fetch;
let body: { version: number; config: unknown; configs?: unknown };

beforeEach(() => {
  sessionStorage.clear();
  originalFetch = window.fetch;
  body = { version: 3, config: doc };
  fetchMock = vi.fn(async (url: string) => (String(url).includes('/v1/appconfig') ? new Response(JSON.stringify(body), { status: 200 }) : String(url).endsWith('/v1/flags') ? new Response('{"flags":[]}', { status: 200 }) : String(url).endsWith('/v1/content') ? new Response('{"items":[]}', { status: 200 }) : new Response('{}', { status: 202 })));
  window.fetch = fetchMock as unknown as typeof fetch;
});
afterEach(() => {
  getJourney()?.stop();
  window.fetch = originalFetch;
});

const start = () =>
  initJourney({ remoteConfig: false, ingestUrl: INGEST, appKey: 'key-catalog', getToken: () => 'jwt', gzip: false, trackClicks: false, trackInputs: false, trackVitals: false, trackSessionInfo: false, instrumentFetch: false, record: false, sessionId: 'sess-config-1', flushIntervalMs: 50 });

describe('journey.config()', () => {
  it('is the fallback until the active version arrives, then the value at the path, typed like the fallback', async () => {
    const j = start();
    expect(j.config('cart.maxItems', 5)).toBe(5); // not downloaded yet
    expect(j.configVersion()).toBe(0);
    await j.configReady();
    expect(j.config('cart.maxItems', 5)).toBe(10);
    expect(j.config('cart.tiers[1].min', 0)).toBe(5);
    expect(j.config('maintenance', true)).toBe(false);
    expect(j.config('shipping', { freeOver: 0 })).toEqual({ freeOver: 50 });
    expect(j.config('theme', '#000')).toBe('#0969da');
    expect(j.config('missing.path', 'default')).toBe('default');
    expect(j.config('theme', 3)).toBe(3); // a string where the app expects a number: the app's own default
    expect(j.configVersion()).toBe(3);
    expect(j.configAll()).toEqual(doc);
  });

  it('asks for the configuration with the key of the app, once', async () => {
    const j = start();
    await j.configReady();
    j.config('cart.maxItems', 1);
    j.configAll();
    const asked = fetchMock.mock.calls.filter((c) => String(c[0]).includes('/v1/appconfig'));
    expect(String(asked[0]![0])).toBe(`${INGEST}/v1/appconfig?names=all`); // the default document and every named one, in one call
    expect(asked).toHaveLength(1);
    expect((asked[0]![1] as RequestInit).headers).toMatchObject({ 'X-Journey-Key': 'key-catalog' });
  });

  it('works per micro app through forApp, with that app’s key and its own active version', async () => {
    const j = start();
    await j.configReady();
    body = { version: 7, config: { cart: { maxItems: 3 } } }; // what the checkout app's key is answered with
    const checkout = j.forApp('key-checkout');
    expect(checkout.config('cart.maxItems', 1)).toBe(1); // its configuration is being downloaded
    await checkout.configReady();
    expect(checkout.config('cart.maxItems', 1)).toBe(3);
    expect(checkout.configVersion()).toBe(7);
    expect(j.configVersion()).toBe(3);
  });

  it('tells listeners when a new version becomes active, and keeps the last one after a failed download', async () => {
    const j = start();
    const cb = vi.fn();
    j.onConfig(cb);
    await j.configReady();
    expect(cb).toHaveBeenCalledTimes(1);
    fetchMock.mockImplementation(async () => new Response('nope', { status: 500 }));
    expect(j.config('cart.maxItems', 1)).toBe(10);
    expect(j.configVersion()).toBe(3);
  });

  it('treats an app with no active version as an empty document', async () => {
    body = { version: 0, config: {} };
    const j = start();
    await j.configReady();
    expect(j.configVersion()).toBe(0);
    expect(j.config('cart.maxItems', 20)).toBe(20);
  });

  it('ignores an answer that is not a document', async () => {
    body = { version: 2, config: [1, 2] };
    const j = start();
    await j.configReady();
    expect(j.configVersion()).toBe(0);
    expect(j.config('cart.maxItems', 20)).toBe(20);
  });
});

describe('named configurations', () => {
  beforeEach(() => {
    body = { version: 3, config: doc, configs: { shipping: { version: 2, config: { freeFrom: 50, methods: ['standard', 'express'], express: { fee: 9 } } }, search: { version: 4, config: { pageSize: 12, suggestions: { enabled: true } } } } };
  });

  it('reads from the named configuration, and from the default one with no name or with `default`', async () => {
    const j = start();
    await j.configReady();
    expect(j.config('freeFrom', 0, 'shipping')).toBe(50);
    expect(j.config('methods', [] as string[], 'shipping')).toEqual(['standard', 'express']);
    expect(j.config('express.fee', 0, 'shipping')).toBe(9);
    expect(j.config('pageSize', 5, 'search')).toBe(12);
    expect(j.config('suggestions.enabled', false, 'search')).toBe(true);
    expect(j.config('cart.maxItems', 5)).toBe(10); // no name: the default document
    expect(j.config('cart.maxItems', 5, 'default')).toBe(10);
    expect(j.config('freeFrom', 0)).toBe(0); // a setting of another configuration is not in the default one
    expect(j.config('cart.maxItems', 5, 'shipping')).toBe(5);
  });

  it('gives the fallback for a name that does not exist, a path that is not there, and a value of the wrong kind', async () => {
    const j = start();
    await j.configReady();
    expect(j.config('freeFrom', 7, 'nope')).toBe(7);
    expect(j.config('nope.deeper', 'x', 'shipping')).toBe('x');
    expect(j.config('freeFrom', 'free', 'shipping')).toBe('free'); // a number where the app expects text
  });

  it('knows the version and the document of each, and none for a name that does not exist', async () => {
    const j = start();
    await j.configReady();
    expect(j.configVersion(undefined, 'shipping')).toBe(2);
    expect(j.configVersion(undefined, 'search')).toBe(4);
    expect(j.configVersion()).toBe(3);
    expect(j.configAll(undefined, 'search')).toEqual({ pageSize: 12, suggestions: { enabled: true } });
    expect(j.configVersion(undefined, 'nope')).toBe(0);
    expect(j.configAll(undefined, 'nope')).toEqual({});
  });

  it('is the fallback until they have been downloaded, which is one call for all of them', async () => {
    const j = start();
    expect(j.config('freeFrom', 1, 'shipping')).toBe(1);
    await j.configReady();
    expect(j.config('freeFrom', 1, 'shipping')).toBe(50);
    expect(fetchMock.mock.calls.filter((c) => String(c[0]).includes('/v1/appconfig'))).toHaveLength(1);
  });

  it('works per micro app through forApp, with the app’s own named configurations', async () => {
    const j = start();
    await j.configReady();
    body = { version: 7, config: { cart: { maxItems: 3 } }, configs: { shipping: { version: 1, config: { freeFrom: 80 } } } }; // what the checkout key is answered with
    const checkout = j.forApp('key-checkout');
    await checkout.configReady();
    expect(checkout.config('freeFrom', 0, 'shipping')).toBe(80);
    expect(checkout.configVersion('shipping')).toBe(1);
    expect(checkout.configAll('shipping')).toEqual({ freeFrom: 80 });
    expect(checkout.config('cart.maxItems', 1)).toBe(3);
    expect(j.config('freeFrom', 0, 'shipping')).toBe(50); // the host app's own is untouched
  });

  it('refreshes the named configurations together with the default one, and tells listeners when only a named one changed', async () => {
    vi.useFakeTimers();
    try {
      const j = initJourney({ remoteConfig: true, configPollMs: 5_000, ingestUrl: INGEST, appKey: 'key-catalog', getToken: () => 'jwt', gzip: false, trackClicks: false, trackInputs: false, trackVitals: false, trackSessionInfo: false, instrumentFetch: false, record: false, sessionId: 'sess-config-refresh', flushIntervalMs: 50 });
      const cb = vi.fn();
      j.onConfig(cb);
      await j.configReady();
      expect(j.config('freeFrom', 0, 'shipping')).toBe(50);
      expect(cb).toHaveBeenCalledTimes(1);
      body = { ...body, configs: { ...(body.configs as object), shipping: { version: 3, config: { freeFrom: 40 } } } }; // a new version of shipping only; the default is unchanged
      await vi.advanceTimersByTimeAsync(5_100);
      expect(j.config('freeFrom', 0, 'shipping')).toBe(40);
      expect(j.configVersion(undefined, 'shipping')).toBe(3);
      expect(j.configVersion()).toBe(3); // the default document did not change
      expect(cb).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(5_100); // nothing changed this time: nobody is told
      expect(cb).toHaveBeenCalledTimes(2);
      const asked = fetchMock.mock.calls.filter((c) => String(c[0]).includes('/v1/appconfig'));
      expect(asked.length).toBeGreaterThanOrEqual(3);
      expect(asked.every((c) => String(c[0]) === `${INGEST}/v1/appconfig?names=all`)).toBe(true); // every refresh is the one call for all of them
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the named ones of the answer from an ingest that has none (an empty set), so an old ingest never breaks reads', async () => {
    body = { version: 3, config: doc };
    const j = start();
    await j.configReady();
    expect(j.config('cart.maxItems', 5)).toBe(10);
    expect(j.config('freeFrom', 9, 'shipping')).toBe(9);
  });
});
