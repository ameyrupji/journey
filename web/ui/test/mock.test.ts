import { describe, expect, it } from 'vitest';
import type { SessionDetail, TimelineResponse } from '../src/api/types';
import { QueryApi, ApiError } from '../src/api/client';
import { createMockFetch, handleMock } from '../src/mock/handler';
import { claimsOnly, admin, viewer } from './helpers';

const bearer = (t: string) => `Bearer ${t}`;
const get = (url: string, token: string | null) => handleMock(`https://mock.journey.local${url}`, token ? bearer(token) : null);

describe('mock query API (contract + authz)', () => {
  it('requires a token', () => {
    expect(get('/v1/sessions', null).status).toBe(401);
  });

  it('searches by username (exact, case-insensitive) and by session id', () => {
    const a = get('/v1/sessions?username=Alice', viewer());
    expect((a.body as { sessions: unknown[] }).sessions).toHaveLength(2);
    const none = get('/v1/sessions?username=ali', viewer());
    expect((none.body as { sessions: unknown[] }).sessions).toHaveLength(0);
    const one = get('/v1/sessions?sessionId=s-1003', viewer());
    expect((one.body as { sessions: Array<{ sessionId: string }> }).sessions[0]?.sessionId).toBe('s-1003');
  });

  it('every user sees the skeleton; only detail users see the username', () => {
    const v = get('/v1/sessions/s-1001', viewer()).body as SessionDetail;
    expect(v.steps.length).toBeGreaterThan(3);
    expect(v.username).toBeUndefined();
    expect(v.detailApps).toEqual([]);
    const c = get('/v1/sessions/s-1001', claimsOnly()).body as SessionDetail;
    expect(c.username).toBe('alice');
    expect(c.detailApps).toEqual(['claims']);
    expect((get('/v1/sessions/s-1001', admin()).body as SessionDetail).detailApps).toEqual(['*']);
  });

  it('redacts timeline detail for apps the caller cannot open', () => {
    const body = get('/v1/sessions/s-1001/timeline?limit=200', claimsOnly()).body as TimelineResponse;
    const claims = body.events.filter((e) => e.app === 'claims' && e.type === 'trace');
    const other = body.events.filter((e) => e.app !== 'claims' && e.type === 'trace');
    expect(claims.length).toBeGreaterThan(0);
    expect(other.length).toBeGreaterThan(0);
    expect(claims.every((e) => e.attrs && e.traceId)).toBe(true);
    // only the service name survives (skeleton, so the API catalog can label the span); everything else is gone
    expect(other.every((e) => Object.keys(e.attrs ?? {}).every((k) => k === 'service') && e.traceId === undefined)).toBe(true);
    expect(other.some((e) => e.attrs?.service === 'billing-api')).toBe(true);
    // nav route stays visible: it is skeleton
    const nav = body.events.find((e) => e.type === 'nav' && e.app !== 'claims');
    expect(nav?.attrs).toEqual({ route: expect.any(String) });
  });

  it('pages with a cursor and filters by type', () => {
    const p1 = get('/v1/sessions/s-1001/timeline?limit=200', admin()).body as TimelineResponse;
    expect(p1.events).toHaveLength(200);
    expect(p1.nextCursor).toBeDefined();
    const p2 = get(`/v1/sessions/s-1001/timeline?limit=200&cursor=${p1.nextCursor}`, admin()).body as TimelineResponse;
    expect(p2.events[0]!.ts).toBeGreaterThanOrEqual(p1.events[199]!.ts);
    const errs = get('/v1/sessions/s-1001/timeline?types=error', admin()).body as TimelineResponse;
    expect(errs.events.length).toBeGreaterThan(0);
    expect(errs.events.every((e) => e.type === 'error')).toBe(true);
  });

  it('forbids replay for apps without detail access', () => {
    expect(get('/v1/sessions/s-1001/replay?app=billing', claimsOnly()).status).toBe(403);
    expect(get('/v1/sessions/s-1001/replay?app=claims', viewer()).status).toBe(403);
    const ok = get('/v1/sessions/s-1001/replay?app=claims', claimsOnly());
    expect(ok.status).toBe(200);
    const chunks = (ok.body as { chunks: Array<{ url: string }> }).chunks;
    expect(chunks).toHaveLength(3);
    const events = get(chunks[0]!.url, claimsOnly()).body as unknown[];
    expect(events.length).toBeGreaterThan(1);
  });

  it('returns empty chunks when a session has no replay and 404 for unknown sessions', () => {
    expect((get('/v1/sessions/s-1004/replay?app=shell', admin()).body as { chunks: unknown[] }).chunks).toEqual([]);
    expect(get('/v1/sessions/nope', admin()).status).toBe(404);
  });
});

describe('QueryApi client', () => {
  it('sends the bearer token and maps errors', async () => {
    let unauthorized = 0;
    const api = new QueryApi({
      baseUrl: 'https://mock.journey.local/',
      getToken: () => viewer(),
      onUnauthorized: () => unauthorized++,
      fetchImpl: createMockFetch(0),
    });
    expect((await api.searchSessions({ username: 'bob' })).sessions.map((s) => s.sessionId)).toEqual(['s-1003']);
    await expect(api.listReplay('s-1001', 'claims')).rejects.toMatchObject({ status: 403 });
    await expect(api.getSession('nope')).rejects.toBeInstanceOf(ApiError);

    const anon = new QueryApi({
      baseUrl: 'https://mock.journey.local',
      getToken: () => undefined,
      onUnauthorized: () => unauthorized++,
      fetchImpl: createMockFetch(0),
    });
    await expect(anon.getSession('s-1001')).rejects.toMatchObject({ status: 401 });
    expect(unauthorized).toBe(1);
  });
});
