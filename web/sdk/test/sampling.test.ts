import { beforeEach, describe, expect, it } from 'vitest';
import { ReplaySampler } from '../src/sampling';

beforeEach(() => sessionStorage.clear());

describe('ReplaySampler', () => {
  it('records everything at rate 1', () => {
    expect(new ReplaySampler(1, sessionStorage).shouldRecord).toBe(true);
  });
  it('drops a session when the draw is above the rate', () => {
    const s = new ReplaySampler(0.1, sessionStorage, () => 0.9);
    expect(s.shouldRecord).toBe(false);
  });
  it('keeps a session when the draw is below the rate', () => {
    expect(new ReplaySampler(0.1, sessionStorage, () => 0.05).shouldRecord).toBe(true);
  });
  it('always keeps error sessions: upgrade turns recording on once', () => {
    const s = new ReplaySampler(0, sessionStorage, () => 0.5);
    expect(s.shouldRecord).toBe(false);
    expect(s.upgradeOnError()).toBe(true);
    expect(s.shouldRecord).toBe(true);
    expect(s.upgradeOnError()).toBe(false);
  });
  it('keeps the same decision across reloads of the session', () => {
    new ReplaySampler(0, sessionStorage, () => 0.5);
    expect(new ReplaySampler(1, sessionStorage).shouldRecord).toBe(false);
  });
});
