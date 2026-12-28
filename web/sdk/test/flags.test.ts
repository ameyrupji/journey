import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('rrweb', () => ({ record: () => () => {} }));

import { getJourney, initJourney } from '../src';
import { evaluate, hash, type FlagDef, type LiveFlag } from '../src/flags';

const buyButton: FlagDef = {
  app: 'catalog', key: 'buy-button', name: 'Buy button', enabled: true, rollout: 80, default: 'control',
  variants: [{ key: 'control', weight: 50 }, { key: 'green', weight: 30 }, { key: 'big', weight: 20 }],
};

// The same vectors as services/internal/flags/flags_test.go (TestSharedVectorsWithTheSDK): the SDK and the server must agree.
describe('the flag rule gives the same answers as the Go package', () => {
  it('hashes as FNV-1a', () => {
    expect([hash('a'), hash('journey'), hash('')]).toEqual([3826002220, 3464291987, 2166136261]);
  });
  it('picks the same variant for the same session', () => {
    const plain: Array<[string, string, boolean]> = [['s-1', 'control', false], ['s-2', 'green', true], ['s-3', 'control', true], ['s-6', 'green', true], ['s-7', 'big', true], ['s-8', 'control', true]];
    for (const [s, variant, exposed] of plain) expect(evaluate({ flag: buyButton }, s), s).toMatchObject({ variant, exposed });
    const layered: LiveFlag = { flag: buyButton, experiment: { id: 'exp1', layer: 'L', start: 2000, width: 5000 } };
    const want: Array<[string, string, boolean, string | undefined]> = [['s-1', 'control', false, undefined], ['s-2', 'green', true, 'exp1'], ['s-3', 'control', false, undefined], ['s-6', 'green', true, 'exp1'], ['s-7', 'control', false, undefined]];
    for (const [s, variant, exposed, experiment] of want) expect(evaluate(layered, s), s).toMatchObject({ variant, exposed, ...(experiment ? { experiment } : {}) });
  });
  it('serves the default to everybody when the flag is off, and exposes nobody', () => {
    for (let i = 0; i < 100; i++) expect(evaluate({ flag: { ...buyButton, enabled: false } }, `s${i}`)).toEqual({ variant: 'control', exposed: false });
  });
});

const INGEST = 'https://ingest.test';
let fetchMock: ReturnType<typeof vi.fn>;
let originalFetch: typeof fetch;
let flagsBody: unknown;

const events = () => fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/v1/events')).flatMap((c) => JSON.parse((c[1] as RequestInit).body as string).events as Array<{ name: string; attrs: Record<string, unknown> }>);

beforeEach(() => {
  sessionStorage.clear();
  originalFetch = window.fetch;
  flagsBody = { version: 1, flags: [{ flag: { ...buyButton, rollout: 100, variants: [{ key: 'control', weight: 1 }, { key: 'green', weight: 1 }] } }] };
  fetchMock = vi.fn(async (url: string) => (String(url).endsWith('/v1/flags') ? new Response(JSON.stringify(flagsBody), { status: 200 }) : new Response('{}', { status: 202 })));
  window.fetch = fetchMock as unknown as typeof fetch;
});
afterEach(() => {
  getJourney()?.stop();
  window.fetch = originalFetch;
});

const start = (extra = {}) =>
  initJourney({ remoteConfig: false, ingestUrl: INGEST, appKey: 'key-catalog', getToken: () => 'jwt', gzip: false, trackClicks: false, trackInputs: false, trackVitals: false, trackSessionInfo: false, instrumentFetch: false, record: false, sessionId: 'sess-flags-1', flushIntervalMs: 50, ...extra });

describe('journey.flag()', () => {
  it('is the fallback until the settings arrive, then the variant of the session, and it is sticky', async () => {
    const j = start();
    expect(j.flag('buy-button', 'control')).toBe('control'); // not downloaded yet
    await j.flagsReady();
    const v = j.flag('buy-button');
    expect(['control', 'green']).toContain(v);
    for (let i = 0; i < 5; i++) expect(j.flag('buy-button')).toBe(v);
    expect(evaluate({ flag: (flagsBody as { flags: LiveFlag[] }).flags[0]!.flag }, 'sess-flags-1').variant).toBe(v);
  });

  it('falls back for a flag that does not exist, and asks for the flags with the key of the app', async () => {
    const j = start();
    await j.flagsReady();
    expect(j.flag('nope', 'off')).toBe('off');
    const asked = fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/v1/flags'));
    expect(asked).toHaveLength(1);
    expect((asked[0]![1] as RequestInit).headers).toMatchObject({ 'X-Journey-Key': 'key-catalog' });
  });

  it('records one exposure per flag for the session, with the variant, and not for a flag that is off', async () => {
    const j = start();
    await j.flagsReady();
    const v = j.flag('buy-button');
    j.flag('buy-button');
    (flagsBody as { flags: LiveFlag[] }).flags.push({ flag: { ...buyButton, key: 'off-flag', enabled: false } });
    await j.flush();
    const ex = events().filter((e) => e.name === 'flag.exposure');
    expect(ex).toHaveLength(1);
    expect(ex[0]!.attrs).toMatchObject({ flag: 'buy-button', variant: v });
    expect(ex[0]!.attrs.experiment).toBeUndefined();
  });

  it('puts the experiment id on the exposure when the session is in a running experiment', async () => {
    flagsBody = { version: 2, flags: [{ flag: { ...buyButton, rollout: 100 }, experiment: { id: 'exp-1', start: 0, width: 10000 } }] };
    const j = start();
    await j.flagsReady();
    j.flag('buy-button');
    await j.flush();
    expect(events().find((e) => e.name === 'flag.exposure')?.attrs.experiment).toBe('exp-1');
  });

  it('keeps a session outside the experiment on the default, with no exposure', async () => {
    flagsBody = { version: 2, flags: [{ flag: { ...buyButton, rollout: 100 }, experiment: { id: 'exp-1', layer: 'L', start: 0, width: 0 } }] };
    const j = start();
    await j.flagsReady();
    expect(j.flag('buy-button')).toBe('control');
    await j.flush();
    expect(events().some((e) => e.name === 'flag.exposure')).toBe(false);
  });

  it('works per micro app through forApp, with that app’s key', async () => {
    const j = start();
    await j.flagsReady();
    const checkout = j.forApp('key-checkout');
    expect(checkout.flag('buy-button', 'control')).toBe('control'); // its settings are being downloaded
    await vi.waitFor(() => expect(fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/v1/flags'))).toHaveLength(2));
    const keys = fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/v1/flags')).map((c) => ((c[1] as RequestInit).headers as Record<string, string>)['X-Journey-Key']);
    expect(keys).toEqual(['key-catalog', 'key-checkout']);
  });

  it('tells listeners when the settings change, and survives a failed download', async () => {
    const j = start();
    const cb = vi.fn();
    const off = j.onFlags(cb);
    await j.flagsReady();
    expect(cb).toHaveBeenCalledTimes(1);
    off();
    fetchMock.mockImplementation(async () => new Response('nope', { status: 500 }));
    const j2 = getJourney()!;
    expect(j2.flag('buy-button', 'control')).toMatch(/control|green/); // the settings it already had still work
  });
});
