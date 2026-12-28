import { describe, expect, it } from 'vitest';
import type { TimelineEvent } from '../src/api/types';
import { sampleTicks } from '../src/lib/ticks';

const ev = (ts: number, over: Partial<TimelineEvent> = {}): TimelineEvent => ({ ts, type: 'trace', app: 'a', name: 'x', ...over });

describe('sampleTicks', () => {
  it('leaves short lanes alone', () => {
    const list = [ev(1), ev(2)];
    expect(sampleTicks(list, 10)).toBe(list);
  });
  it('thins a long lane to about the limit, keeping time order', () => {
    const list = Array.from({ length: 5000 }, (_, i) => ev(i));
    const out = sampleTicks(list, 800);
    expect(out.length).toBeLessThanOrEqual(810);
    expect(out.length).toBeGreaterThan(400);
    expect(out.map((e) => e.ts)).toEqual([...out.map((e) => e.ts)].sort((a, b) => a - b));
  });
  it('always keeps navigation, errors and warnings, however many there are', () => {
    const list = Array.from({ length: 3000 }, (_, i) => ev(i, i % 500 === 0 ? { type: 'nav' } : i % 777 === 0 ? { severity: 'error' } : i % 999 === 0 ? { severity: 'warn' } : {}));
    const important = list.filter((e) => e.type === 'nav' || e.severity);
    const out = sampleTicks(list, 100);
    for (const e of important) expect(out).toContain(e);
  });
  it('still returns the important ones when they alone exceed the limit', () => {
    const list = Array.from({ length: 300 }, (_, i) => ev(i, { severity: 'error' }));
    expect(sampleTicks(list, 100)).toHaveLength(300);
  });
});
