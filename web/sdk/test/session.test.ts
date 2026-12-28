import { beforeEach, describe, expect, it } from 'vitest';
import { getOrCreateSessionId, mergeBaggage, nextReplaySeq, sessionHeaders, traceparent } from '../src/session';

beforeEach(() => sessionStorage.clear());

describe('session id', () => {
  it('is minted once and reused', () => {
    const a = getOrCreateSessionId();
    expect(a).toMatch(/^[0-9a-f-]{36}$/);
    expect(getOrCreateSessionId()).toBe(a);
    expect(sessionStorage.getItem('journey.session_id')).toBe(a);
  });
  it('honours an override and stores it', () => {
    expect(getOrCreateSessionId(sessionStorage, 'abc')).toBe('abc');
    expect(getOrCreateSessionId()).toBe('abc');
  });
  it('works when storage is unavailable', () => {
    expect(getOrCreateSessionId(undefined)).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('replay seq', () => {
  it('increments and survives', () => {
    expect([nextReplaySeq(), nextReplaySeq(), nextReplaySeq()]).toEqual([0, 1, 2]);
  });
});

describe('headers', () => {
  it('sets the session header and baggage', () => {
    expect(sessionHeaders('s 1')).toEqual({ 'X-Journey-Session': 's 1', baggage: 'journey.session_id=s%201' });
  });
  it('merges into existing baggage and replaces a stale session entry', () => {
    expect(mergeBaggage('userId=1, journey.session_id=old', 's2')).toBe('userId=1,journey.session_id=s2');
  });
  it('formats traceparent', () => {
    expect(traceparent('a'.repeat(32), 'b'.repeat(16))).toBe(`00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`);
  });
});
