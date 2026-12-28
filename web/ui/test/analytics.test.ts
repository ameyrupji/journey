import { describe, expect, it } from 'vitest';
import type { SessionSummary, TimelineEvent } from '../src/api/types';
import { experienceScore, isLive, outcomeOf } from '../src/lib/analytics';
import { buildRows } from '../src/components/ApiWaterfall';
import { buildEnvelope, callInfo, isServerSpan, itemChip, laneOf, percentile, stepName } from '../src/lib/lanes';

const stats = { apiCalls: 4, apiErrors: 0, apiP95Ms: 200, jsErrors: 0, conversions: 0 };
const sess = (id: string, over: Partial<SessionSummary> = {}): SessionSummary => ({
  sessionId: id, userHash: 'h', startedAt: Date.UTC(2026, 10, 23, 10), endedAt: Date.UTC(2026, 10, 23, 10, 5), apps: [], errorCount: 0, eventCount: 1, hasReplay: false, path: ['catalog'], stats, ...over,
});

describe('outcome and score', () => {
  it('converted wins, then abandoned (reached checkout), else browsed', () => {
    expect(outcomeOf(sess('a', { stats: { ...stats, conversions: 1 } }), 'checkout')).toBe('Converted');
    expect(outcomeOf(sess('a', { path: ['catalog', 'checkout'] }), 'checkout')).toBe('Abandoned');
    expect(outcomeOf(sess('a'), 'checkout')).toBe('Browsed');
  });

  it('scores 100 minus friction and never goes below 0', () => {
    expect(experienceScore(stats)).toBe(100);
    expect(experienceScore({ ...stats, apiErrors: 2, jsErrors: 1 })).toBe(100 - 24 - 6);
    expect(experienceScore({ ...stats, lcpMs: 3000, apiP95Ms: 900 })).toBe(80);
    expect(experienceScore({ ...stats, apiErrors: 20 })).toBe(0);
    expect(experienceScore(undefined)).toBeUndefined();
  });

  it('is live for 30 s after the last event', () => {
    expect(isLive({ endedAt: 1000 }, 1000 + 29_000)).toBe(true);
    expect(isLive({ endedAt: 1000 }, 1000 + 31_000)).toBe(false);
  });

});

const ev = (over: Partial<TimelineEvent>): TimelineEvent => ({ ts: 1000, type: 'trace', app: 'checkout', name: 'x', ...over });

describe('lanes', () => {
  it('puts navigation and named business events in Journey, browser signals in Frontend, server spans in Backend', () => {
    expect(laneOf(ev({ type: 'nav', name: 'route_change' }))).toBe('journey');
    expect(laneOf(ev({ type: 'ui', name: 'conversion' }))).toBe('journey');
    expect(laneOf(ev({ type: 'ui', name: 'click' }))).toBe('frontend');
    expect(laneOf(ev({ type: 'trace', name: 'http.request' }))).toBe('frontend');
    expect(laneOf(ev({ type: 'error', name: 'js.error' }))).toBe('frontend');
    expect(laneOf(ev({ type: 'trace', name: 'POST /api/checkout' }))).toBe('backend');
    expect(laneOf(ev({ type: 'log', name: 'x' }))).toBe('backend');
  });

  it('tells server spans from child spans, with and without attrs', () => {
    expect(isServerSpan(ev({ name: 'db.query', attrs: { 'span.kind': 'internal' } }))).toBe(false);
    expect(isServerSpan(ev({ name: 'GET /x', attrs: { 'span.kind': 'server' } }))).toBe(true);
    expect(isServerSpan(ev({ name: 'POST /api/checkout' }))).toBe(true); // skeleton-only viewer
    expect(isServerSpan(ev({ name: 'inventory.reserve' }))).toBe(false);
  });

  it('reads method, path and status from either source', () => {
    expect(callInfo(ev({ attrs: { method: 'GET', path: '/a', status: 200 } }))).toEqual({ method: 'GET', path: '/a', status: 200 });
    expect(callInfo(ev({ name: 'POST /api/cart', attrs: { 'http.status_code': 503 } }))).toEqual({ method: 'POST', path: '/api/cart', status: 503 });
  });

  it('marks errors, slow spans and poor LCP', () => {
    expect(itemChip(ev({ severity: 'error' })).chip).toBe('ERROR');
    expect(itemChip(ev({ durationMs: 900 })).chip).toBe('SLOW');
    expect(itemChip(ev({ type: 'metric', name: 'web.lcp', durationMs: 3000 })).chip).toBe('POOR');
    expect(itemChip(ev({ durationMs: 20 })).chip).toBe('OK');
  });

  it('names steps and computes percentiles', () => {
    expect(stepName(ev({ type: 'nav', attrs: { route: '/checkout' } }))).toBe('Checkout');
    expect(stepName(ev({ type: 'ui', name: 'conversion' }))).toBe('Order confirmed');
    expect(stepName(ev({ type: 'ui', name: 'cart.add' }))).toBe('Cart add');
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95)).toBe(10);
    expect(percentile([], 95)).toBe(0);
  });

  it('keeps detail out of the envelope for apps the caller cannot open', () => {
    const e = ev({ attrs: { secret: 'x' }, traceId: 't1' });
    const session = { sessionId: 'abcdefgh-1', username: 'bob', detailApps: ['billing'] };
    const denied = buildEnvelope(e, 0, session);
    expect(denied).not.toHaveProperty('attrs');
    expect(denied).not.toHaveProperty('user_id');
    const allowed = buildEnvelope(e, 0, { ...session, detailApps: ['*'] });
    expect(allowed).toMatchObject({ event_id: 'evt_abcdefgh_001', user_id: 'bob', traceId: 't1', source: 'backend' });
  });
});

describe('waterfall rows', () => {
  it('joins browser calls to server spans by trace id and adds server-only and JS error rows', () => {
    const client = ev({ ts: 1000, name: 'http.request', traceId: 'T1', durationMs: 100, attrs: { method: 'POST', path: '/api/checkout', status: 503 }, severity: 'error' });
    const server = ev({ ts: 1010, name: 'POST /api/checkout', traceId: 'T1', durationMs: 80, attrs: { 'span.kind': 'server', 'http.status_code': 503 }, severity: 'error' });
    const orphan = ev({ ts: 2000, name: 'GET /api/products', traceId: 'T2', durationMs: 20, attrs: { 'span.kind': 'server', 'http.status_code': 200 } });
    const err = ev({ ts: 3000, type: 'error', name: 'js.error', attrs: { message: 'boom' } });
    const rows = buildRows([client, server, orphan, err]);
    expect(rows.map((r) => [r.label, !!r.client, !!r.server, r.failed])).toEqual([
      ['POST /api/checkout', true, true, true],
      ['GET /api/products', false, true, false],
      ['boom', false, false, true],
    ]);
    expect(rows[0]!.event).toBe(server); // the inspector shows the server side
  });
});

describe('impossible timestamps (a bad client clock)', () => {
  it('keeps the event envelope from throwing', () => {
    const env = buildEnvelope(ev({ ts: 9_000_000_000_000_000 }), 0, { sessionId: 'abcdefgh', username: undefined, detailApps: ['*'] });
    expect(env.timestamp).toBe('9000000000000000');
  });
});
