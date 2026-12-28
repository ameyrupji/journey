// @vitest-environment node
import { gunzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { Transport, gzipString } from '../src/transport';

describe('gzipString', () => {
  it('produces a real gzip stream', async () => {
    const z = await gzipString('hello '.repeat(500));
    expect(z).toBeDefined();
    expect(z![0]).toBe(0x1f);
    expect(z![1]).toBe(0x8b);
    expect(gunzipSync(z!).toString()).toBe('hello '.repeat(500));
  });
});

describe('Transport', () => {
  const mk = (fetchImpl: typeof fetch, extra = {}) =>
    new Transport({ ingestUrl: 'https://i.test/', getToken: () => 't', fetchImpl, gzip: true, retryBaseMs: 1, ...extra });

  describe('environments', () => {
    const answers: Record<string, unknown> = { '/v1/flags': { flags: [] }, '/v1/content': { items: [] }, '/v1/appconfig': { version: 2, config: { a: 1 } } };
    const fake = () => vi.fn(async (u: string) => new Response(JSON.stringify(answers[new URL(u).pathname] ?? {}), { status: 200 }));
    const asked = (f: ReturnType<typeof fake>) => f.mock.calls.map((c) => String(c[0]));

    it('sends the environment on the flags, content and configuration calls, encoded', async () => {
      const f = fake();
      const t = mk(f as unknown as typeof fetch, { environment: 'staging' });
      await t.fetchFlags('k1');
      await t.fetchContent('k1');
      await t.fetchAppConfig('k1');
      expect(asked(f)).toEqual(['https://i.test/v1/flags?environment=staging', 'https://i.test/v1/content?environment=staging', 'https://i.test/v1/appconfig?names=all&environment=staging']);
      const g = fake();
      await mk(g as unknown as typeof fetch, { environment: 'a b&c' }).fetchFlags('k1');
      expect(asked(g)).toEqual(['https://i.test/v1/flags?environment=a%20b%26c']);
    });

    it('sends nothing when the SDK has no environment, so ingest means production', async () => {
      const f = fake();
      const t = mk(f as unknown as typeof fetch);
      await t.fetchFlags('k1');
      await t.fetchContent('k1');
      await t.fetchAppConfig('k1');
      expect(asked(f)).toEqual(['https://i.test/v1/flags', 'https://i.test/v1/content', 'https://i.test/v1/appconfig?names=all']);
      const g = fake();
      await mk(g as unknown as typeof fetch, { environment: '' }).fetchFlags('k1');
      expect(asked(g)).toEqual(['https://i.test/v1/flags']);
    });
  });

  describe('the configuration answer', () => {
    const answer = (body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status: 200 }));
    const t = (f: ReturnType<typeof answer>) => mk(f as unknown as typeof fetch);

    it('keeps the default document and every named configuration, in an answer to names=all', async () => {
      const state = await t(answer({ version: 3, config: { cart: { maxItems: 10 } }, configs: { shipping: { version: 2, config: { freeFrom: 50 } }, search: { version: 1, config: { pageSize: 12 } } } })).fetchAppConfig('k1');
      expect(state).toEqual({ version: 3, config: { cart: { maxItems: 10 } }, configs: { shipping: { version: 2, config: { freeFrom: 50 } }, search: { version: 1, config: { pageSize: 12 } } } });
    });

    it('has no named configurations from an ingest that does not know them, and drops one that is not a document', async () => {
      expect((await t(answer({ version: 3, config: { a: 1 } })).fetchAppConfig('k1'))?.configs).toEqual({});
      const state = await t(answer({ version: 3, config: {}, configs: { ok: { version: 1, config: { a: 1 } }, bad1: { version: 'x', config: {} }, bad2: { version: 1, config: [1] }, bad3: 5 } })).fetchAppConfig('k1');
      expect(Object.keys(state!.configs)).toEqual(['ok']);
    });
  });

  it('gzips large bodies and sets Content-Encoding, Authorization and key', async () => {
    const f = vi.fn(async (_u: string, _i?: RequestInit) => new Response('{}', { status: 202 }));
    const ok = await mk(f as unknown as typeof fetch).post('/v1/events', { events: 'z'.repeat(5000) }, 'k1');
    expect(ok).toBe(true);
    const [url, init0] = f.mock.calls[0]!;
    const init = init0!;
    expect(url).toBe('https://i.test/v1/events');
    const h = init.headers as Record<string, string>;
    expect(h['Content-Encoding']).toBe('gzip');
    expect(h.Authorization).toBe('Bearer t');
    expect(h['X-Journey-Key']).toBe('k1');
    expect(JSON.parse(gunzipSync(init.body as Uint8Array).toString()).events).toHaveLength(5000);
  });

  it('does not gzip small bodies', async () => {
    const f = vi.fn(async (_u: string, _i?: RequestInit) => new Response('{}', { status: 202 }));
    await mk(f as unknown as typeof fetch).post('/v1/events', { a: 1 }, 'k');
    const init = f.mock.calls[0]![1]!;
    expect((init.headers as Record<string, string>)['Content-Encoding']).toBeUndefined();
  });

  it('does not retry 4xx and retries 429/5xx up to the limit', async () => {
    const f4 = vi.fn(async (_u: string, _i?: RequestInit) => new Response('x', { status: 401 }));
    expect(await mk(f4 as unknown as typeof fetch).post('/p', {}, 'k')).toBe(false);
    expect(f4).toHaveBeenCalledTimes(1);
    const f5 = vi.fn(async (_u: string, _i?: RequestInit) => new Response('x', { status: 429 }));
    expect(await mk(f5 as unknown as typeof fetch, { retries: 2 }).post('/p', {}, 'k')).toBe(false);
    expect(f5).toHaveBeenCalledTimes(3);
  });

  it('retries network errors', async () => {
    let n = 0;
    const f = vi.fn(async (_u: string, _i?: RequestInit) => {
      if (n++ === 0) throw new TypeError('network');
      return new Response('{}', { status: 202 });
    });
    expect(await mk(f as unknown as typeof fetch).post('/p', {}, 'k')).toBe(true);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('omits Authorization when there is no token', async () => {
    const f = vi.fn(async (_u: string, _i?: RequestInit) => new Response('{}', { status: 202 }));
    await mk(f as unknown as typeof fetch, { getToken: () => undefined }).post('/p', {}, 'k');
    expect((f.mock.calls[0]![1]!).headers).not.toHaveProperty('Authorization');
  });
});
