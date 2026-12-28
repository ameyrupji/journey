import { describe, expect, it } from 'vitest';
import { canSeeDetail, eventLabel, hasAnyDetail, replayApps } from '../src/lib/access';
import { isExpired, makeDevToken, parseClaims } from '../src/lib/jwt';
import { parseHash, menuPath } from '../src/lib/route';
import { indexAtOrBefore } from '../src/lib/lanes';
import type { TimelineEvent } from '../src/api/types';

describe('access helpers', () => {
  it('wildcard grants everything', () => {
    expect(canSeeDetail(['*'], 'claims')).toBe(true);
    expect(canSeeDetail(['billing'], 'claims')).toBe(false);
    expect(replayApps(['*'], ['shell', 'claims'])).toEqual(['shell', 'claims']);
    expect(replayApps(['claims'], ['shell', 'claims'])).toEqual(['claims']);
    expect(hasAnyDetail([], ['shell'])).toBe(false);
  });
  it('labels nav events with their route only', () => {
    const e: TimelineEvent = { ts: 1, type: 'nav', app: 'a', name: 'route_change', attrs: { route: '/x', secret: 's' } };
    expect(eventLabel(e)).toBe('route_change /x');
  });
});

describe('jwt', () => {
  it('round-trips claims and detects expiry', () => {
    const t = makeDevToken({ sub: 'u', preferred_username: 'ü-user', exp: 10 });
    expect(parseClaims(t)?.preferred_username).toBe('ü-user');
    expect(isExpired(parseClaims(t), 11_000)).toBe(true);
    expect(isExpired(parseClaims(t), 9_000)).toBe(false);
  });
  it('rejects garbage', () => {
    expect(parseClaims('nope')).toBeUndefined();
    expect(parseClaims('a.b.c')).toBeUndefined();
  });
});

describe('route', () => {
  it('parses hashes', () => {
    expect(parseHash('#/sessions/s%201')).toEqual({ name: 'session', id: 's 1' });
    expect(parseHash('#/login')).toEqual({ name: 'login' });
    const r = parseHash('#/sessions?by=username&q=alice');
    expect(r.name === 'sessions' && r.params.get('q')).toBe('alice');
    expect(parseHash('').name).toBe('overview');
    expect(parseHash('#/?from=2026-01-01').name).toBe('overview');
    expect(parseHash('#/pages?app=shop').name).toBe('pages');
    expect(menuPath(parseHash('#/pages'))).toBe('/pages');
    expect(parseHash('#/flows')).toEqual({ name: 'soon', id: 'flows' });
    expect(parseHash('#/rage-clicks').name).toBe('overview'); // no longer a page
    expect(parseHash('#/not-a-page').name).toBe('overview');
    expect(menuPath(parseHash('#/sessions/s-1'))).toBe('/sessions'); // a session opens under Sessions
  });
});

describe('indexAtOrBefore', () => {
  const ev = (ts: number): TimelineEvent => ({ ts, type: 'ui', app: 'a', name: 'x' });
  const events = [ev(10), ev(20), ev(30)];
  it('finds the last event at or before t', () => {
    expect(indexAtOrBefore(events, 5)).toBe(-1);
    expect(indexAtOrBefore(events, 10)).toBe(0);
    expect(indexAtOrBefore(events, 25)).toBe(1);
    expect(indexAtOrBefore(events, 99)).toBe(2);
    expect(indexAtOrBefore([], 5)).toBe(-1);
  });
});
