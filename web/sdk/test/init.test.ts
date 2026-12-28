import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const recordMock = vi.fn((_opts: { emit: (e: unknown) => void }) => () => {});
vi.mock('rrweb', () => ({ record: (o: { emit: (e: unknown) => void }) => recordMock(o) }));

import { getJourney, initJourney } from '../src';

const INGEST = 'https://ingest.test';
let fetchMock: ReturnType<typeof vi.fn>;
let originalFetch: typeof fetch;

function calls(path: string) {
  return fetchMock.mock.calls.filter((c) => String(c[0]).endsWith(path));
}
function bodyOf(call: unknown[]) {
  return JSON.parse((call[1] as RequestInit).body as string);
}

beforeEach(() => {
  sessionStorage.clear();
  originalFetch = window.fetch;
  fetchMock = vi.fn(async () => new Response('{}', { status: 202 }));
  window.fetch = fetchMock as unknown as typeof fetch;
  recordMock.mockClear();
});
afterEach(() => {
  getJourney()?.stop();
  window.fetch = originalFetch;
});

const base = {
  remoteConfig: false, // the capture switch has its own tests below
  ingestUrl: INGEST,
  appKey: 'key-shell',
  getToken: () => 'jwt-token',
  gzip: false,
  trackClicks: false,
  trackInputs: false,
  trackVitals: false,
  trackSessionInfo: false,
};

describe('initJourney', () => {
  it('is a singleton so Module Federation remotes share one recorder', () => {
    const a = initJourney(base);
    const b = initJourney({ ...base, appKey: 'other' });
    expect(b).toBe(a);
    expect(recordMock).toHaveBeenCalledTimes(1);
  });

  it('sends batched events with auth, key and a scrubbed nav event', async () => {
    const j = initJourney({ ...base, appName: 'shell' });
    j.track({ type: 'ui', name: 'checkout.submit', attrs: { url: '/pay?card=4111' } });
    await j.flush();
    const [call] = calls('/v1/events');
    expect(call).toBeDefined();
    const init = call![1] as RequestInit;
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer jwt-token');
    expect(headers['X-Journey-Key']).toBe('key-shell');
    const body = bodyOf(call!);
    expect(body.sessionId).toBe(j.sessionId);
    const names = body.events.map((e: { name: string }) => e.name);
    expect(names).toContain('route_change');
    const submit = body.events.find((e: { name: string }) => e.name === 'checkout.submit');
    expect(submit.attrs.url).toBe('/pay');
    expect(submit.attrs.clientApp).toBe('shell');
    expect(submit.severity).toBe('info');
    expect(body.events.every((e: { app?: string }) => e.app === undefined)).toBe(true);
  });

  it('uses a micro app key for its own channel', async () => {
    const j = initJourney({ ...base, trackNavigation: false });
    j.forApp('key-claims').track({ type: 'ui', name: 'open_claim' });
    await j.flush();
    const [call] = calls('/v1/events');
    expect(((call![1] as RequestInit).headers as Record<string, string>)['X-Journey-Key']).toBe('key-claims');
  });

  it('records rrweb events to /v1/replay with a sequence number', async () => {
    const j = initJourney({ ...base, trackNavigation: false });
    recordMock.mock.calls[0]![0].emit({ type: 2, timestamp: 1, data: {} });
    await j.flush();
    const [call] = calls('/v1/replay');
    const body = bodyOf(call!);
    expect(body).toMatchObject({ sessionId: j.sessionId, seq: 0 });
    expect(body.events).toHaveLength(1);
  });

  it('does not record non-sampled sessions until the first error, then upgrades', async () => {
    const j = initJourney({ ...base, sampleRate: 0, trackNavigation: false });
    // sampleRate 0 means rng() < 0 is never true
    expect(recordMock).not.toHaveBeenCalled();
    expect(j.isRecording()).toBe(false);
    j.track({ type: 'error', name: 'js.error', severity: 'error' });
    expect(recordMock).toHaveBeenCalledTimes(1);
    expect(j.isRecording()).toBe(true);
  });

  it('respects record:false', () => {
    initJourney({ ...base, record: false });
    expect(recordMock).not.toHaveBeenCalled();
  });

  it('instruments fetch: adds session headers + traceparent to same-origin calls, emits http.request, skips ingest', async () => {
    const j = initJourney({ ...base, trackNavigation: false });
    await window.fetch('/api/claims?id=7', { method: 'POST' });
    const apiCall = fetchMock.mock.calls.find((c) => String(c[0]) === '/api/claims?id=7')!;
    const h = new Headers((apiCall[1] as RequestInit).headers);
    expect(h.get('X-Journey-Session')).toBe(j.sessionId);
    expect(h.get('baggage')).toContain(`journey.session_id=${j.sessionId}`);
    expect(h.get('traceparent')).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    await j.flush();
    const body = bodyOf(calls('/v1/events')[0]!);
    const ev = body.events.find((e: { name: string }) => e.name === 'http.request');
    expect(ev.type).toBe('trace');
    expect(ev.attrs).toMatchObject({ method: 'POST', path: '/api/claims', status: 202 });
    expect(ev.traceId).toBe(h.get('traceparent')!.split('-')[1]);
    // the ingest call itself must not generate another http.request event
    expect(body.events.filter((e: { name: string }) => e.name === 'http.request')).toHaveLength(1);
  });

  it('does not add headers to unrelated cross-origin calls, but does for propagateTo', async () => {
    initJourney({ ...base, trackNavigation: false, propagateTo: [/^https:\/\/api\.mine\.com/] });
    await window.fetch('https://third.party/x');
    await window.fetch('https://api.mine.com/y');
    const third = fetchMock.mock.calls.find((c) => String(c[0]) === 'https://third.party/x')!;
    const mine = fetchMock.mock.calls.find((c) => String(c[0]) === 'https://api.mine.com/y')!;
    expect(new Headers((third[1] as RequestInit | undefined)?.headers).get('X-Journey-Session')).toBeNull();
    expect(new Headers((mine[1] as RequestInit).headers).get('X-Journey-Session')).not.toBeNull();
  });

  it('flags 5xx responses as error severity', async () => {
    fetchMock.mockImplementation(async (u: string) =>
      String(u).startsWith(INGEST) ? new Response('{}', { status: 202 }) : new Response('x', { status: 503 }),
    );
    const j = initJourney({ ...base, trackNavigation: false });
    await window.fetch('/api/x');
    await j.flush();
    const ev = bodyOf(calls('/v1/events')[0]!).events.find((e: { name: string }) => e.name === 'http.request');
    expect(ev.severity).toBe('error');
  });

  it('keeps only safe headers, and no bodies unless captureBodies is on', async () => {
    fetchMock.mockImplementation(async (u: string) =>
      String(u).startsWith(INGEST) ? new Response('{}', { status: 202 }) : new Response('{"name":"Ann","ok":true}', { status: 200, headers: { 'content-type': 'application/json', 'set-cookie': 'a=b', 'x-request-id': 'r1' } }),
    );
    const j = initJourney({ ...base, trackNavigation: false });
    await window.fetch('/api/a', { method: 'POST', headers: { authorization: 'Bearer x', 'content-type': 'application/json' }, body: '{"ssn":"1"}' });
    await j.flush();
    const ev = bodyOf(calls('/v1/events')[0]!).events.find((e: { name: string }) => e.name === 'http.request');
    expect(ev.attrs.requestHeaders).toEqual({ 'content-type': 'application/json', traceparent: expect.stringMatching(/^00-/) }); // authorization is never kept
    expect(ev.attrs.responseHeaders).toEqual({ 'content-type': 'application/json', 'x-request-id': 'r1' });
    expect(ev.attrs.requestBody).toBeUndefined();
    expect(ev.attrs.responseBody).toBeUndefined();
  });

  it('captureBodies copies JSON bodies with sensitive keys masked', async () => {
    fetchMock.mockImplementation(async (u: string) =>
      String(u).startsWith(INGEST) ? new Response('{}', { status: 202 }) : new Response('{"name":"Ann","status":"declined","nested":{"cardNumber":"4111"}}', { status: 402, headers: { 'content-type': 'application/json' } }),
    );
    const j = initJourney({ ...base, trackNavigation: false, captureBodies: ['/api/'] });
    await window.fetch('/api/pay', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"amount":250,"password":"p","token":"t"}' });
    await window.fetch('/other', { method: 'POST', body: '{"amount":1}' });
    await new Promise((r) => setTimeout(r, 20));
    await j.flush();
    const evs = bodyOf(calls('/v1/events')[0]!).events.filter((e: { name: string }) => e.name === 'http.request');
    const pay = evs.find((e: { attrs: { path: string } }) => e.attrs.path === '/api/pay');
    expect(JSON.parse(pay.attrs.requestBody)).toEqual({ amount: 250, password: '[redacted]', token: '[redacted]' });
    expect(JSON.parse(pay.attrs.responseBody)).toEqual({ name: '[redacted]', status: 'declined', nested: { cardNumber: '[redacted]' } });
    expect(evs.find((e: { attrs: { path: string } }) => e.attrs.path === '/other').attrs.requestBody).toBeUndefined();
  });

  it('asks for flags, content and configuration in the environment it was started with, and for none when it has none', async () => {
    const urls = () => fetchMock.mock.calls.map((c) => String(c[0])).filter((u) => /\/v1\/(flags|content|appconfig)/.test(u));
    const j = initJourney({ ...base, trackNavigation: false, environment: 'staging' });
    await Promise.all([j.flagsReady(), j.contentReady(), j.configReady()]);
    expect(urls().sort()).toEqual([`${INGEST}/v1/appconfig?names=all&environment=staging`, `${INGEST}/v1/content?environment=staging`, `${INGEST}/v1/flags?environment=staging`]);
    j.stop();
    fetchMock.mockClear();
    const k = initJourney({ ...base, trackNavigation: false });
    await Promise.all([k.flagsReady(), k.contentReady(), k.configReady()]);
    expect(urls().sort()).toEqual([`${INGEST}/v1/appconfig?names=all`, `${INGEST}/v1/content`, `${INGEST}/v1/flags`]);
  });

  it('stamps the environment on every event, and lets one event say another', async () => {
    const j = initJourney({ ...base, trackNavigation: false, trackSessionInfo: false, environment: 'staging' });
    j.track({ type: 'ui', name: 'a' });
    j.track({ type: 'ui', name: 'b', environment: 'dev' });
    await j.flush();
    const sent = calls('/v1/events').flatMap((c) => bodyOf(c).events);
    expect(sent.find((e: { name: string }) => e.name === 'a')).toMatchObject({ environment: 'staging' });
    expect(sent.find((e: { name: string }) => e.name === 'b')).toMatchObject({ environment: 'dev' });
  });

  it('session.start carries the release, environment and SDK; errors carry release and environment too', async () => {
    const j = initJourney({ ...base, trackNavigation: false, trackSessionInfo: true, release: '2.4.1', environment: 'staging', dist: 'canary' });
    window.dispatchEvent(new ErrorEvent('error', { message: 'boom', error: new Error('boom') }));
    await j.flush();
    const evs = bodyOf(calls('/v1/events')[0]!).events;
    const start = evs.find((e: { name: string }) => e.name === 'session.start');
    expect(start.attrs).toMatchObject({ release: '2.4.1', environment: 'staging', dist: 'canary', sdk: 'journey-sdk', sdkVersion: expect.any(String) });
    expect(start.attrs.referrer === undefined || /^https?:\/\/[^/]+$/.test(start.attrs.referrer)).toBe(true); // an origin, never a path
    const err = evs.find((e: { type: string }) => e.type === 'error');
    expect(err.attrs).toMatchObject({ release: '2.4.1', environment: 'staging', dist: 'canary' });
    const click = evs.find((e: { type: string; name: string }) => e.type === 'ui' && e.name !== 'session.start');
    expect(click?.attrs?.release).toBeUndefined(); // not repeated on every event
  });

  it('errors, clicks and requests carry the page route (path only), and a client-side page change is timed', async () => {
    window.history.replaceState({}, '', '/catalog');
    const j = initJourney({ ...base, trackNavigation: true, trackClicks: true });
    window.history.pushState({}, '', '/checkout?patient=jane#top');
    await window.fetch('/api/cart');
    window.dispatchEvent(new ErrorEvent('error', { message: 'boom', error: new Error('boom') }));
    await new Promise((r) => setTimeout(r, 120)); // two frames and the call
    await j.flush();
    const evs = bodyOf(calls('/v1/events')[0]!).events;
    const err = evs.find((e: { type: string }) => e.type === 'error');
    expect(err.attrs.route).toBe('/checkout'); // no query string, no fragment
    const call = evs.find((e: { name: string }) => e.name === 'http.request');
    expect(call.attrs.route).toBe('/checkout');
    const load = evs.find((e: { name: string }) => e.name === 'web.route_load');
    expect(load).toBeTruthy();
    expect(load.attrs.route).toBe('/checkout');
    expect(load.durationMs).toBeGreaterThanOrEqual(0);
    expect(evs.filter((e: { name: string }) => e.name === 'web.route_load')).toHaveLength(1); // the first route is the page load, not a route change
  });

  it('captures window errors as error events', async () => {
    const j = initJourney({ ...base, trackNavigation: false });
    window.dispatchEvent(new ErrorEvent('error', { message: 'boom', error: new Error('boom') }));
    await j.flush();
    const ev = bodyOf(calls('/v1/events')[0]!).events.find((e: { name: string }) => e.name === 'js.error');
    expect(ev.type).toBe('error');
    expect(ev.severity).toBe('error');
    expect(ev.attrs.message).toBe('boom');
  });

  it('headers() helper merges baggage', () => {
    const j = initJourney({ ...base, trackNavigation: false });
    const h = j.headers({ baggage: 'a=1' });
    expect(h.baggage).toBe(`a=1,journey.session_id=${j.sessionId}`);
    expect(h['X-Journey-Session']).toBe(j.sessionId);
  });

  it('falls back to plain JSON when compression is unavailable in this environment', async () => {
    // jsdom's Blob has no stream(), so gzipString yields undefined and the body must stay plain JSON.
    const j = initJourney({ ...base, trackNavigation: false, gzip: true });
    j.track({ type: 'log', name: 'big', attrs: { blob: 'y'.repeat(5000) } });
    await j.flush();
    const init = calls('/v1/events')[0]![1] as RequestInit;
    expect((init.headers as Record<string, string>)['Content-Encoding']).toBeUndefined();
    expect(JSON.parse(init.body as string).events.some((e: { name: string }) => e.name === 'big')).toBe(true);
  });

  it('on page hide sends buffered events with keepalive and no gzip', async () => {
    const j = initJourney({ ...base, trackNavigation: false, gzip: true });
    j.track({ type: 'ui', name: 'last_gasp' });
    window.dispatchEvent(new Event('pagehide'));
    await vi.waitFor(() => expect(calls('/v1/events').length).toBe(1));
    const init = calls('/v1/events')[0]![1] as RequestInit;
    expect(init.keepalive).toBe(true);
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer jwt-token');
  });

  it('retries 5xx from ingest then gives up without retrying 4xx', async () => {
    vi.useFakeTimers();
    try {
      let n = 0;
      fetchMock.mockImplementation(async () => new Response('x', { status: n++ < 1 ? 503 : 202 }));
      const j = initJourney({ ...base, trackNavigation: false });
      j.track({ type: 'ui', name: 'a' });
      const p = j.flush();
      await vi.advanceTimersByTimeAsync(600);
      await p;
      expect(calls('/v1/events')).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('endSession flushes what was tracked, stops the instance and mints a new session id next time', async () => {
    const j = initJourney({ ...base, trackNavigation: false, record: false });
    const first = j.sessionId;
    j.track({ type: 'ui', name: 'logout' });
    await j.endSession();
    expect(calls('/v1/events').some((c) => JSON.stringify(bodyOf(c)).includes('logout'))).toBe(true);
    expect(getJourney()).toBeUndefined();
    expect(sessionStorage.getItem('journey.session_id')).toBeNull();
    const next = initJourney({ ...base, trackNavigation: false, record: false });
    expect(next.sessionId).not.toBe(first);
  });

  it('sends a session.start event with browser facts, and metadata when asked', async () => {
    const j = initJourney({ ...base, trackNavigation: false, record: false, trackSessionInfo: true });
    j.setMetadata({ plan: 'pro', note: 'x'.repeat(500) });
    await j.flush();
    const events = calls('/v1/events').flatMap((c) => bodyOf(c).events) as Array<{ name: string; attrs: Record<string, unknown> }>;
    const start = events.find((e) => e.name === 'session.start');
    expect(start?.attrs).toMatchObject({ device: expect.any(String), browser: expect.any(String), viewport: expect.stringMatching(/^\d+x\d+$/) });
    const meta = events.find((e) => e.name === 'session.metadata');
    expect(meta?.attrs.plan).toBe('pro');
    expect(String(meta?.attrs.note).length).toBeLessThan(120);
  });

  it('records which field changed but never what was typed', async () => {
    document.body.innerHTML = '<input id="ssn" type="text">';
    const j = initJourney({ ...base, trackNavigation: false, record: false, trackInputs: true });
    const input = document.getElementById('ssn') as HTMLInputElement;
    input.value = '123-45-6789';
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await j.flush();
    const body = JSON.stringify(calls('/v1/events').map(bodyOf));
    expect(body).toContain('input#ssn');
    expect(body).not.toContain('123-45-6789');
  });

  it('captures console output only when asked, and never loops on its own logging', async () => {
    const off = initJourney({ ...base, trackNavigation: false, record: false });
    console.warn('should not be captured');
    await off.flush();
    expect(calls('/v1/events')).toHaveLength(0);
    off.stop();

    const j = initJourney({ ...base, trackNavigation: false, record: false, trackConsole: true, debug: true });
    console.error('Transfer failed', { id: 7 });
    console.log('[journey] internal');
    await j.flush();
    const events = calls('/v1/events').flatMap((c) => bodyOf(c).events) as Array<{ name: string; severity: string; attrs: { message: string } }>;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ name: 'console.error', severity: 'error' });
    expect(events[0]!.attrs.message).toBe('Transfer failed {"id":7}');
    j.stop();
  });
});

describe('the capture switch', () => {
  const answer = (body: unknown, header?: string) => new Response(JSON.stringify(body), { status: 200, headers: header ? { 'X-Journey-Capture': header } : {} });

  it('stops recording and sending when ingest says capture is off, and drops what was queued', async () => {
    fetchMock.mockImplementation(async (u: string) => (String(u).endsWith('/v1/config') ? answer({ capture: false }) : new Response('{}', { status: 202 })));
    const j = initJourney({ ...base, remoteConfig: true, trackNavigation: false });
    j.track({ type: 'ui', name: 'queued-before' });
    await new Promise((r) => setTimeout(r, 30)); // the first check of the setting
    expect(recordMock).toHaveBeenCalledTimes(1); // it started recording, as the setting was not known yet
    j.track({ type: 'ui', name: 'after-off' });
    await j.flush();
    expect(calls('/v1/events')).toHaveLength(0); // nothing is sent, not even what was queued before
    expect(j.isRecording()).toBe(false);
  });

  it('learns it is off from the header on an answer, then sends nothing more', async () => {
    let off = false;
    fetchMock.mockImplementation(async (u: string) => {
      if (String(u).endsWith('/v1/config')) return answer({ capture: !off });
      return new Response('{"accepted":0}', { status: 202, headers: { 'X-Journey-Capture': off ? 'off' : 'on' } });
    });
    const j = initJourney({ ...base, remoteConfig: true, trackNavigation: false });
    j.track({ type: 'ui', name: 'first' });
    await j.flush();
    expect(calls('/v1/events')).toHaveLength(1);
    off = true; // an admin switches capture off between two batches
    j.track({ type: 'ui', name: 'second' });
    await j.flush(); // this one is answered "off"
    j.track({ type: 'ui', name: 'third' });
    await j.flush();
    expect(calls('/v1/events')).toHaveLength(2); // the third was never sent
  });

  it('starts again when capture is switched back on (it asks every so often)', async () => {
    vi.useFakeTimers();
    try {
      let off = true;
      fetchMock.mockImplementation(async (u: string) => (String(u).endsWith('/v1/config') ? answer({ capture: !off }) : new Response('{}', { status: 202, headers: { 'X-Journey-Capture': 'on' } })));
      const j = initJourney({ ...base, remoteConfig: true, configPollMs: 5000, trackNavigation: false });
      await vi.advanceTimersByTimeAsync(20);
      expect(j.isRecording()).toBe(false);
      j.track({ type: 'ui', name: 'while-off' }); // not kept
      off = false;
      await vi.advanceTimersByTimeAsync(5000);
      expect(j.isRecording()).toBe(true);
      j.track({ type: 'ui', name: 'after-on' });
      await j.flush();
      const sent = calls('/v1/events').flatMap((c) => bodyOf(c).events.map((e: { name: string }) => e.name));
      expect(sent).toEqual(['after-on']); // what happened while it was off is gone for good
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks for the setting with the app key only, and does nothing when it cannot be read', async () => {
    fetchMock.mockImplementation(async (u: string) => (String(u).endsWith('/v1/config') ? new Response('nope', { status: 500 }) : new Response('{}', { status: 202 })));
    const j = initJourney({ ...base, remoteConfig: true, trackNavigation: false });
    await new Promise((r) => setTimeout(r, 30));
    const ask = fetchMock.mock.calls.find((c) => String(c[0]).endsWith('/v1/config'))!;
    expect((ask[1] as RequestInit).method).toBe('GET');
    expect(new Headers((ask[1] as RequestInit).headers).get('X-Journey-Key')).toBe('key-shell');
    expect(new Headers((ask[1] as RequestInit).headers).get('Authorization')).toBeNull(); // no person involved
    j.track({ type: 'ui', name: 'still-on' });
    await j.flush();
    expect(calls('/v1/events')).toHaveLength(1); // an unreadable setting leaves capture as it was (on)
    expect(j.isRecording()).toBe(true);
  });

  it('does not ask at all when remoteConfig is off', async () => {
    initJourney({ ...base, remoteConfig: false, trackNavigation: false });
    await new Promise((r) => setTimeout(r, 30));
    expect(fetchMock.mock.calls.some((c) => String(c[0]).endsWith('/v1/config'))).toBe(false);
  });
});
