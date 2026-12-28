import { describe, expect, it, vi } from 'vitest';
import { FetchTracker, measureRouteLoad } from '../src/routeload';

describe('FetchTracker', () => {
  it('runs a waiter at once when nothing is in flight', () => {
    const cb = vi.fn();
    new FetchTracker().whenIdle(cb, 1000);
    expect(cb).toHaveBeenCalledTimes(1);
  });
  it('waits for every call to finish, and only runs the waiter once', () => {
    const t = new FetchTracker();
    const cb = vi.fn();
    t.start();
    t.start();
    t.whenIdle(cb, 10_000);
    t.end();
    expect(cb).not.toHaveBeenCalled();
    t.end();
    expect(cb).toHaveBeenCalledTimes(1);
    t.end(); // an extra end never goes negative
    t.whenIdle(cb, 10_000);
    expect(cb).toHaveBeenCalledTimes(2);
  });
  it('gives up after the cap, so a stuck call cannot hold a page load open for ever', async () => {
    vi.useFakeTimers();
    const t = new FetchTracker();
    const cb = vi.fn();
    t.start();
    t.whenIdle(cb, 500);
    vi.advanceTimersByTime(499);
    expect(cb).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2);
    expect(cb).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });
});

describe('measureRouteLoad', () => {
  it('reports a duration after the frames and the calls', async () => {
    const t = new FetchTracker();
    t.start();
    const done = vi.fn();
    measureRouteLoad(t, done);
    setTimeout(() => t.end(), 60);
    await new Promise((r) => setTimeout(r, 200));
    expect(done).toHaveBeenCalledTimes(1);
    expect(done.mock.calls[0]![0]).toBeGreaterThanOrEqual(50);
  });
});
