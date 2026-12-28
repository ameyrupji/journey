import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('rrweb', () => ({ record: () => () => {} }));

import { getJourney, initJourney } from '../src';
import { pick, status, type ContentItem } from '../src/content';

const item = (key: string, locale: string | undefined, value: string, extra: Partial<ContentItem> = {}): ContentItem => ({ app: 'catalog', key, ...(locale ? { locale } : {}), type: 'banner', value, severity: 'info', enabled: true, ...extra });

// The same cases as services/internal/content/content_test.go (TestSharedVectorsWithTheSDK): the browser and the server pick the same item.
describe('the content rule gives the same answers as the Go package', () => {
  const now = 1_000_000;
  const items: ContentItem[] = [
    item('promo', undefined, 'Spring sale'),
    item('promo', 'fr', 'Soldes de printemps'),
    item('promo', 'fr-ca', 'Soldes du printemps (Canada)'),
    { app: 'catalog', key: 'later', type: 'text', value: 'Not yet', enabled: true, startsAt: now + 10 },
    { app: 'catalog', key: 'gone', type: 'text', value: 'Over', enabled: true, endsAt: now },
    { app: 'catalog', key: 'off', type: 'text', value: 'Off', enabled: false },
    { app: 'catalog', key: 'window', type: 'text', value: 'In the window', enabled: true, startsAt: now - 5, endsAt: now + 5 },
  ];
  it('picks by key, language and time', () => {
    const cases: Array<[string, string, string]> = [
      ['promo', '', 'Spring sale'], ['promo', 'en', 'Spring sale'], ['promo', 'fr', 'Soldes de printemps'], ['promo', 'FR', 'Soldes de printemps'],
      ['promo', 'fr-CA', 'Soldes du printemps (Canada)'], ['promo', 'fr-BE', 'Soldes de printemps'], ['promo', 'de', 'Spring sale'],
      ['later', '', ''], ['gone', '', ''], ['off', '', ''], ['window', '', 'In the window'], ['nope', '', ''],
    ];
    for (const [key, locale, want] of cases) expect(pick(items, key, locale, now)?.value ?? '', `${key}/${locale}`).toBe(want);
    expect(pick(items, 'window', '', now + 5)).toBeUndefined(); // ends at endsAt
    expect(pick(items, 'later', '', now + 10)).toBeDefined(); // starts at startsAt
  });
  it('says where an item is in its life', () => {
    const i = { app: 'a', key: 'k', type: 'text' as const, value: 'v', enabled: true, startsAt: 100, endsAt: 200 };
    expect([50, 100, 199, 200].map((n) => status(i, n))).toEqual(['scheduled', 'live', 'live', 'expired']);
    expect(status({ ...i, enabled: false }, 150)).toBe('off');
  });
});

const INGEST = 'https://ingest.test';
let fetchMock: ReturnType<typeof vi.fn>;
let originalFetch: typeof fetch;
let contentBody: { version: number; items: ContentItem[] };

beforeEach(() => {
  sessionStorage.clear();
  originalFetch = window.fetch;
  contentBody = { version: 1, items: [item('promo', undefined, 'Spring sale'), item('promo', 'fr', 'Soldes de printemps'), item('greeting', undefined, 'Hello', { type: 'text' })] };
  fetchMock = vi.fn(async (url: string) => (String(url).endsWith('/v1/content') ? new Response(JSON.stringify(contentBody), { status: 200 }) : String(url).endsWith('/v1/flags') ? new Response('{"flags":[]}', { status: 200 }) : new Response('{}', { status: 202 })));
  window.fetch = fetchMock as unknown as typeof fetch;
});
afterEach(() => {
  getJourney()?.stop();
  window.fetch = originalFetch;
});

const start = (extra = {}) =>
  initJourney({ remoteConfig: false, ingestUrl: INGEST, appKey: 'key-catalog', getToken: () => 'jwt', gzip: false, trackClicks: false, trackInputs: false, trackVitals: false, trackSessionInfo: false, instrumentFetch: false, record: false, sessionId: 'sess-content-1', flushIntervalMs: 50, locale: 'en', ...extra });

describe('what a browser is sent', () => {
  it('is enough to show the content: no app, no enabled flag, no author', () => {
    const sent: ContentItem[] = [{ key: 'promo', type: 'banner', value: 'Spring sale', severity: 'info' }, { key: 'promo', locale: 'fr', type: 'banner', value: 'Soldes' }, { key: 'soon', type: 'text', value: 'Soon', startsAt: 2_000_000 }];
    expect(pick(sent, 'promo', 'fr-CA', 1_000_000)?.value).toBe('Soldes');
    expect(pick(sent, 'promo', 'en', 1_000_000)?.value).toBe('Spring sale');
    expect(pick(sent, 'soon', 'en', 1_000_000)).toBeUndefined();
    expect(pick(sent, 'soon', 'en', 2_000_000)?.value).toBe('Soon');
    expect(status(sent[0]!, 1)).toBe('live');
  });
});

describe('journey.content()', () => {
  it('is the fallback until the content arrives, then the live text, and a fallback for a key that has none', async () => {
    const j = start();
    expect(j.content('promo', 'Welcome')).toBe('Welcome'); // not downloaded yet
    await j.contentReady();
    expect(j.content('promo', 'Welcome')).toBe('Spring sale');
    expect(j.content('missing', 'Welcome')).toBe('Welcome');
    expect(j.content('missing')).toBe('');
    expect(j.contentItem('promo')).toMatchObject({ type: 'banner', severity: 'info', value: 'Spring sale' });
    expect(j.contentItem('missing')).toBeUndefined();
  });

  it('asks for the content with the key of the app, once', async () => {
    const j = start();
    await j.contentReady();
    j.content('promo');
    j.content('greeting');
    const asked = fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/v1/content'));
    expect(asked).toHaveLength(1);
    expect((asked[0]![1] as RequestInit).headers).toMatchObject({ 'X-Journey-Key': 'key-catalog' });
  });

  it('uses the visitor’s language, and falls back to the text for every language', async () => {
    const fr = start({ locale: 'fr-CA' });
    await fr.contentReady();
    expect(fr.content('promo')).toBe('Soldes de printemps'); // fr-CA falls back to fr
    expect(fr.content('greeting')).toBe('Hello'); // there is no French greeting
  });

  it('works per micro app through forApp, with that app’s key', async () => {
    const j = start();
    await j.contentReady();
    const checkout = j.forApp('key-checkout');
    expect(checkout.content('promo', 'none')).toBe('none'); // its content is being downloaded
    await vi.waitFor(() => expect(fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/v1/content'))).toHaveLength(2));
    await checkout.contentReady();
    expect(checkout.content('promo')).toBe('Spring sale');
  });

  it('tells listeners when the content changes, and keeps working after a failed download', async () => {
    const j = start();
    const cb = vi.fn();
    j.onContent(cb);
    await j.contentReady();
    expect(cb).toHaveBeenCalledTimes(1);
    fetchMock.mockImplementation(async () => new Response('nope', { status: 500 }));
    expect(j.content('promo')).toBe('Spring sale'); // what it already had still works
  });

  it('does not show an item before it starts or after it ends', async () => {
    contentBody.items = [item('soon', undefined, 'Soon', { startsAt: Date.now() + 60_000 }), item('over', undefined, 'Over', { endsAt: Date.now() - 1 }), item('now', undefined, 'Now', { startsAt: Date.now() - 1000, endsAt: Date.now() + 60_000 })];
    const j = start();
    await j.contentReady();
    expect([j.content('soon', '-'), j.content('over', '-'), j.content('now', '-')]).toEqual(['-', '-', 'Now']);
  });
});
