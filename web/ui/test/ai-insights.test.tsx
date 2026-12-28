import { describe, expect, it } from 'vitest';
import { demoInsight } from '../src/components/AiInsights';

const d = { issue: { number: 3, app: 'checkout', occurrences: 1200, sessions: 300 }, releases: [{ release: '1.4.0', occurrences: 900, sessions: 200 }, { release: '1.5.0', occurrences: 300, sessions: 100 }] } as never;

describe('demoInsight', () => {
  it('ties the cause to the first release and the most common page', () => {
    const r = demoInsight(d, [{ route: '/cart', browser: 'Chrome' }, { route: '/cart', browser: 'Safari' }] as never);
    expect(r.cause).toContain('1.4.0');
    expect(r.cause).toContain('75%');
    expect(r.summary).toContain('/cart');
    expect(r.confidence).toBe('Medium');
  });
  it('is honest when no release is known', () => {
    const r = demoInsight({ ...(d as object), releases: [] } as never, []);
    expect(r.confidence).toBe('Low');
  });
});
