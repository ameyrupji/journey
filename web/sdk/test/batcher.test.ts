import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Batcher, splitBySize } from '../src/batcher';

describe('Batcher', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('flushes when maxItems is reached', () => {
    const flush = vi.fn();
    const b = new Batcher<number>({ maxItems: 3, intervalMs: 5000, flush });
    b.add(1);
    b.add(2);
    expect(flush).not.toHaveBeenCalled();
    b.add(3);
    expect(flush).toHaveBeenCalledWith([1, 2, 3]);
    expect(b.size).toBe(0);
  });

  it('flushes after the interval', () => {
    const flush = vi.fn();
    const b = new Batcher<number>({ maxItems: 100, intervalMs: 5000, flush });
    b.add(1);
    vi.advanceTimersByTime(4999);
    expect(flush).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(flush).toHaveBeenCalledWith([1]);
  });

  it('does not flush empty buffers and drain() empties without flushing', () => {
    const flush = vi.fn();
    const b = new Batcher<number>({ maxItems: 100, intervalMs: 1000, flush });
    void b.flush();
    expect(flush).not.toHaveBeenCalled();
    b.add(1);
    expect(b.drain()).toEqual([1]);
    vi.advanceTimersByTime(5000);
    expect(flush).not.toHaveBeenCalled();
  });
});

describe('splitBySize', () => {
  it('splits so each group stays under the limit', () => {
    const items = Array.from({ length: 10 }, () => 'x'.repeat(100));
    const groups = splitBySize(items, 350);
    expect(groups.length).toBeGreaterThan(1);
    for (const g of groups) expect(JSON.stringify(g).length).toBeLessThanOrEqual(350 + 20);
    expect(groups.flat()).toHaveLength(10);
  });
  it('gives an oversize item its own group', () => {
    const groups = splitBySize(['a', 'x'.repeat(1000), 'b'], 100);
    expect(groups.map((g) => g.length)).toEqual([1, 1, 1]);
  });
});
