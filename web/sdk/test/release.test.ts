import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('rrweb', () => ({ record: () => () => {} }));

import { getJourney, initJourney } from '../src';
import { personKey, requestHeadersOf, resolveRelease, type ResolveDeps } from '../src/release';

const b64 = (o: object) => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const tokenFor = (sub: string) => `${b64({ alg: 'HS256' })}.${b64({ sub, preferred_username: sub })}.sig`;

const GREEN = { journey: { requestHeaders: { 'X-Release': 'green' }, apiBaseUrl: 'https://green.api.example.com' }, cart: { max: 3 } };

/** A fake ingest: answers /v1/release and /v1/appconfig, and counts the calls. */
function fakeJourney(answer: object | undefined, config: object | undefined) {
  const calls: string[] = [];
  const getJson: ResolveDeps['getJson'] = async (path) => {
    calls.push(path);
    return path.startsWith('/v1/release') ? answer : config;
  };
  return { calls, getJson };
}

const deps = (over: Partial<ResolveDeps> & { getJson: ResolveDeps['getJson'] }): ResolveDeps => ({
  appKey: 'key-catalog',
  environment: 'production',
  getToken: () => tokenFor('jane'),
  session: sessionStorage,
  ...over,
});

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => vi.useRealTimers());

describe('environments', () => {
  const answer = { app: 'catalog', version: '1.2.0', channel: 'green', reason: 'user', ttl: 300 };
  it('sends no environment on the configuration call when the SDK has none (ingest then means production)', async () => {
    const f = fakeJourney(answer, { version: 1, config: GREEN });
    await resolveRelease(deps({ ...f, environment: undefined }));
    expect(f.calls).toEqual(['/v1/release?environment=production', '/v1/appconfig?channel=green']);
  });
  it('never shares a cached answer between two environments of the same app and person', async () => {
    const f = fakeJourney(answer, { version: 1, config: GREEN });
    await resolveRelease(deps({ ...f, environment: 'staging' }));
    sessionStorage.clear(); // a new page load: only the cache in localStorage is left
    const g = fakeJourney({ ...answer, version: '1.0.0', channel: 'stable' }, { version: 3, config: {} });
    const r = await resolveRelease(deps({ ...g, environment: 'local' }));
    expect(g.calls[0]).toBe('/v1/release?environment=local'); // asked again: staging's answer was not used for local
    expect(r).toMatchObject({ version: '1.0.0', environment: 'local', source: 'network' });
    sessionStorage.clear();
    const h = fakeJourney(undefined, undefined);
    const back = await resolveRelease(deps({ ...h, environment: 'staging' }));
    expect(h.calls).toEqual([]); // staging's own answer is still inside its ttl
    expect(back).toMatchObject({ version: '1.2.0', environment: 'staging', source: 'cache' });
  });
});

describe('resolving a release', () => {
  it('asks Journey for the person’s release, then for that channel’s configuration', async () => {
    const f = fakeJourney({ app: 'catalog', version: '1.2.0', channel: 'green', reason: 'user', ttl: 300 }, { version: 1, config: GREEN, channel: 'green' });
    const r = await resolveRelease(deps(f));
    expect(r).toMatchObject({ app: 'catalog', version: '1.2.0', channel: 'green', reason: 'user', source: 'network', environment: 'production' });
    expect(r.config).toEqual(GREEN);
    expect(r.requestHeaders).toEqual({ 'X-Release': 'green' });
    expect(f.calls).toEqual(['/v1/release?environment=production', '/v1/appconfig?channel=green&environment=production']);
  });

  it('keeps the answer for its ttl: inside it there is no call at all', async () => {
    const f = fakeJourney({ app: 'catalog', version: '1.2.0', channel: 'green', reason: 'user', ttl: 300 }, { version: 1, config: GREEN });
    await resolveRelease(deps(f));
    sessionStorage.clear(); // a new session (another page load): the cache is in localStorage
    const again = await resolveRelease(deps(f));
    expect(again).toMatchObject({ version: '1.2.0', channel: 'green', source: 'cache' });
    expect(f.calls).toHaveLength(2); // the first resolution only
  });

  it('asks again once the ttl has passed, and uses the new answer', async () => {
    let t = 1_000_000;
    const first = fakeJourney({ app: 'catalog', version: '1.1.0', channel: 'stable', reason: 'default', ttl: 60 }, { version: 1, config: {} });
    await resolveRelease(deps({ ...first, now: () => t }));
    sessionStorage.clear();
    t += 61_000;
    const second = fakeJourney({ app: 'catalog', version: '1.2.0', channel: 'green', reason: 'user', ttl: 60 }, { version: 1, config: GREEN });
    const r = await resolveRelease(deps({ ...second, now: () => t }));
    expect(r).toMatchObject({ version: '1.2.0', channel: 'green', source: 'network' });
  });

  it('uses the last answer when the ttl has passed and Journey cannot be reached', async () => {
    let t = 1_000_000;
    const ok = fakeJourney({ app: 'catalog', version: '1.2.0', channel: 'green', reason: 'user', ttl: 60 }, { version: 1, config: GREEN });
    await resolveRelease(deps({ ...ok, now: () => t }));
    sessionStorage.clear();
    t += 3_600_000;
    const down = fakeJourney(undefined, undefined);
    const r = await resolveRelease(deps({ ...down, now: () => t }));
    expect(r).toMatchObject({ version: '1.2.0', channel: 'green', source: 'cache' });
    expect(r.requestHeaders).toEqual({ 'X-Release': 'green' });
  });

  it('falls back to stable and the app’s newest version when there is nothing to go on', async () => {
    const r = await resolveRelease(deps(fakeJourney(undefined, undefined)));
    expect(r).toMatchObject({ version: '', channel: 'stable', reason: 'default', source: 'default', config: {}, requestHeaders: {} });
  });

  it('uses a release only together with its own configuration: no configuration is a failure', async () => {
    const r = await resolveRelease(deps(fakeJourney({ app: 'catalog', version: '1.2.0', channel: 'green', reason: 'user', ttl: 300 }, undefined)));
    expect(r.source).toBe('default');
    expect(r.channel).toBe('stable'); // never green with no green headers
  });

  it('does not wait longer than the timeout for a Journey that does not answer', async () => {
    vi.useFakeTimers();
    const hang: ResolveDeps['getJson'] = () => new Promise(() => {});
    const p = resolveRelease(deps({ getJson: hang, timeoutMs: 1500 }));
    await vi.advanceTimersByTimeAsync(1499);
    let done = false;
    void p.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect(await p).toMatchObject({ source: 'default', channel: 'stable' });
  });

  it('is fixed for the session: a later change of the rules does not move the person', async () => {
    const f1 = fakeJourney({ app: 'catalog', version: '1.1.0', channel: 'stable', reason: 'default', ttl: 1 }, { version: 1, config: {} });
    const a = await resolveRelease(deps(f1));
    const f2 = fakeJourney({ app: 'catalog', version: '1.2.0', channel: 'green', reason: 'user', ttl: 1 }, { version: 1, config: GREEN });
    const b = await resolveRelease(deps({ ...f2, now: () => Date.now() + 10_000_000 }));
    expect(b).toEqual(a);
    expect(f2.calls).toHaveLength(0);
  });

  it('is kept per person: another person does not get the first person’s cache', async () => {
    const f = fakeJourney({ app: 'catalog', version: '1.2.0', channel: 'green', reason: 'user', ttl: 300 }, { version: 1, config: GREEN });
    await resolveRelease(deps(f));
    sessionStorage.clear();
    const other = fakeJourney({ app: 'catalog', version: '1.1.0', channel: 'stable', reason: 'default', ttl: 300 }, { version: 1, config: {} });
    const r = await resolveRelease(deps({ ...other, getToken: () => tokenFor('bob') }));
    expect(r).toMatchObject({ version: '1.1.0', channel: 'stable', source: 'network' });
    expect(Object.keys(localStorage).join()).not.toMatch(/jane|bob/); // no names in keys
    expect(personKey(tokenFor('jane'))).toMatch(/^[0-9a-f]{8}$/);
  });

  it('signed out: nobody to target, nothing asked, nothing kept', async () => {
    const f = fakeJourney({ app: 'catalog', version: '1.2.0', channel: 'green', reason: 'user', ttl: 300 }, { version: 1, config: GREEN });
    const r = await resolveRelease(deps({ ...f, getToken: () => undefined }));
    expect(r.source).toBe('default');
    expect(f.calls).toHaveLength(0);
    expect(localStorage.length + sessionStorage.length).toBe(0);
  });
});

describe('the request headers of a configuration', () => {
  it('keep only X- headers that are safe to send', () => {
    expect(
      requestHeadersOf({
        journey: {
          requestHeaders: {
            'X-Release': 'green',
            Authorization: 'Bearer x',
            Cookie: 'a=b',
            'X-Journey-Key': 'k',
            'x-journey-session': 's',
            'X-Num': 5,
            'X-Bad': 'a\nb',
            'X-Ok-2': 'blue',
          },
        },
      }),
    ).toEqual({ 'X-Release': 'green', 'X-Ok-2': 'blue' });
  });
  it('are at most five, and nothing for a document with none', () => {
    const many = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`X-H${i}`, 'v']));
    expect(Object.keys(requestHeadersOf({ journey: { requestHeaders: many } }))).toHaveLength(5);
    expect(requestHeadersOf({})).toEqual({});
    expect(requestHeadersOf(null)).toEqual({});
    expect(requestHeadersOf({ journey: { requestHeaders: [1] } })).toEqual({});
  });
});

describe('the release in a running SDK', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let originalFetch: typeof fetch;
  const INGEST = 'https://ingest.test';
  beforeEach(() => {
    originalFetch = window.fetch;
    fetchMock = vi.fn(async (url: unknown) => {
      const u = String(url);
      if (u.includes('/v1/release')) return new Response(JSON.stringify({ app: 'catalog', version: '1.2.0', channel: 'green', reason: 'user', ttl: 300 }), { status: 200 });
      if (u.includes('/v1/appconfig')) return new Response(JSON.stringify({ version: 1, config: GREEN, channel: 'green' }), { status: 200 });
      return new Response('{}', { status: 202 });
    });
    window.fetch = fetchMock as unknown as typeof fetch;
  });
  afterEach(() => {
    getJourney()?.stop();
    window.fetch = originalFetch;
  });
  const base = { remoteConfig: false, ingestUrl: INGEST, appKey: 'key-shell', getToken: () => tokenFor('jane'), gzip: false, trackClicks: false, trackInputs: false, trackVitals: false, trackSessionInfo: false, trackNavigation: false };

  it('forApp(key).release() sends the app key and the person’s token, and records the release on the session', async () => {
    const j = initJourney({ ...base, environment: 'staging', resolveAppKey: (p) => (p.startsWith('/api/products') ? 'key-catalog' : undefined) });
    const r = await j.forApp('key-catalog').release();
    expect(r).toMatchObject({ version: '1.2.0', channel: 'green', source: 'network', environment: 'staging' });
    const rel = fetchMock.mock.calls.find((c) => String(c[0]).includes('/v1/release'))!;
    expect(String(rel[0])).toBe(`${INGEST}/v1/release?environment=staging`);
    expect((rel[1] as RequestInit).headers).toMatchObject({ 'X-Journey-Key': 'key-catalog', Authorization: `Bearer ${tokenFor('jane')}` });
    const cfg = fetchMock.mock.calls.find((c) => String(c[0]).includes('/v1/appconfig'))!;
    expect(String(cfg[0])).toBe(`${INGEST}/v1/appconfig?channel=green&environment=staging`); // the channel's configuration is read from the environment the app runs in
    await j.flush();
    const sent = fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/v1/events')).flatMap((c) => JSON.parse((c[1] as RequestInit).body as string).events);
    expect(sent.find((e: { name: string }) => e.name === 'session.metadata')?.attrs).toMatchObject({ catalog_release_version: '1.2.0', catalog_release_channel: 'green' });
  });

  it('the host app’s own release is recorded as release_version and release_channel', async () => {
    const j = initJourney(base);
    await j.release();
    await j.flush();
    const sent = fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/v1/events')).flatMap((c) => JSON.parse((c[1] as RequestInit).body as string).events);
    expect(sent.find((e: { name: string }) => e.name === 'session.metadata')?.attrs).toMatchObject({ release_version: '1.2.0', release_channel: 'green' });
  });

  it('adds the channel’s request headers to the calls of that micro app only', async () => {
    const j = initJourney({ ...base, resolveAppKey: (p) => (p.startsWith('/api/products') ? 'key-catalog' : p.startsWith('/api/cart') ? 'key-checkout' : undefined) });
    await j.forApp('key-catalog').release();
    await fetch('/api/products');
    await fetch('/api/cart');
    await fetch('/api/products', { headers: { 'X-Release': 'mine' } }); // the app's own choice wins
    const header = (path: string, n = 0) => {
      const call = fetchMock.mock.calls.filter((c) => String(c[0]).endsWith(path))[n]!;
      return new Headers((call[1] as RequestInit).headers).get('X-Release');
    };
    expect(header('/api/products')).toBe('green');
    expect(header('/api/cart')).toBeNull();
    expect(header('/api/products', 1)).toBe('mine');
  });
});
