import { describe, expect, it } from 'vitest';
import type { TimelineEvent } from '../src/api/types';
import { buildActivity, consoleEntries, detectRageClicks, sessionInfo, vitals } from '../src/lib/activity';
import { isBrowserLog, laneOf } from '../src/lib/lanes';

const ev = (over: Partial<TimelineEvent>): TimelineEvent => ({ ts: 0, type: 'ui', app: 'checkout', name: 'click', ...over });
const click = (ts: number, selector = 'button#go', extra: Record<string, unknown> = {}) => ev({ ts, attrs: { selector, ...extra } });

describe('detectRageClicks', () => {
  it('needs 3 clicks on one element, each within 1 s of the last', () => {
    expect(detectRageClicks([click(0), click(400), click(900)])).toMatchObject([{ count: 3, selector: 'button#go', start: 0, end: 900 }]);
    expect(detectRageClicks([click(0), click(400)])).toEqual([]); // only two
    expect(detectRageClicks([click(0), click(400), click(1600)])).toEqual([]); // the third is too late
    expect(detectRageClicks([click(0), click(300, 'a#x'), click(600)])).toEqual([]); // different elements
  });
  it('finds separate bursts, carries the position, and ignores clicks without a selector', () => {
    const burst = (t: number) => [click(t, 'button#go', { x: 10, y: 20 }), click(t + 200), click(t + 400)];
    const found = detectRageClicks([...burst(0), ...burst(10_000), ev({ ts: 500, attrs: {} })]);
    expect(found).toHaveLength(2);
    expect(found[0]!.x).toBeUndefined(); // the burst's last click carries no position here
    expect(detectRageClicks([click(0, 'button#go', { x: 1, y: 2 }), click(100, 'button#go', { x: 3, y: 4 }), click(200, 'button#go', { x: 5, y: 6 })])[0]).toMatchObject({ x: 5, y: 6 });
  });
  it('falls back to tag, id and testid for events from older SDKs', () => {
    const old = (ts: number) => ev({ ts, attrs: { tag: 'button', id: 'pay' } });
    expect(detectRageClicks([old(0), old(100), old(200)])[0]?.selector).toBe('button#pay');
  });
});

describe('buildActivity', () => {
  const events: TimelineEvent[] = [
    ev({ ts: 0, type: 'nav', name: 'route_change', attrs: { route: '/payments' } }),
    ev({ ts: 5, type: 'metric', name: 'web.lcp', durationMs: 1240 }),
    ev({ ts: 6, type: 'metric', name: 'web.fcp', durationMs: 412 }),
    click(500),
    ev({ ts: 1500, name: 'input', attrs: { selector: 'input#amount' } }),
    click(2000),
    click(2200),
    click(2400),
    ev({ ts: 2600, type: 'trace', name: 'http.request', severity: 'error', attrs: { method: 'POST', path: '/api/transfers', status: 500 } }),
    ev({ ts: 2700, type: 'error', name: 'js.error', severity: 'error', attrs: { message: 'TransferError' } }),
    ev({ ts: 3000, type: 'nav', name: 'route_change', attrs: { route: '/done' } }),
    ev({ ts: 3005, type: 'metric', name: 'web.lcp', durationMs: 9000 }),
  ];
  it('lists visits with the timings that belong to each page, clicks, inputs, a rage click, failures and errors', () => {
    const items = buildActivity(events, ['*']);
    expect(items.map((i) => `${i.kind}:${i.title}`)).toEqual([
      'visit:Visited', 'click:Clicked', 'input:Input', 'rage:3 Clicks', 'failed:Failed request', 'error:Error', 'visit:Visited',
    ]);
    const [first, , , , , , second] = items;
    expect(first!.metrics).toEqual([
      { label: 'First contentful paint', value: '412ms', tone: 'good' },
      { label: 'Largest contentful paint', value: '1,240ms', tone: 'good' },
    ]);
    expect(second!.metrics?.[0]).toMatchObject({ value: '9,000ms', tone: 'bad' }); // belongs to the second page only
    expect(items.find((i) => i.kind === 'rage')?.tone).toBe('bad');
    expect(items.find((i) => i.kind === 'failed')?.subtitle).toBe('POST /api/transfers · 500');
  });
  it('shows no element names, rage clicks or request details without detail access', () => {
    const items = buildActivity(events, []);
    expect(items.some((i) => i.kind === 'rage')).toBe(false);
    expect(items.filter((i) => i.kind === 'click')).toHaveLength(4); // every click is a plain click
    expect(items.every((i) => i.kind === 'visit' || !i.subtitle || i.kind === 'error')).toBe(true);
    expect(items.find((i) => i.kind === 'failed')?.subtitle).toBeUndefined();
  });
});

describe('session info, console and vitals', () => {
  it('reads browser facts and merges metadata', () => {
    const info = sessionInfo([
      ev({ type: 'ui', name: 'session.start', attrs: { browser: 'Chrome', os: 'Mac OS X', device: 'Desktop', viewport: '1280x800' } }),
      ev({ type: 'ui', name: 'session.metadata', attrs: { plan: 'pro' } }),
      ev({ type: 'ui', name: 'session.metadata', attrs: { tenant: 'acme', plan: 'team' } }),
    ]);
    expect(info).toMatchObject({ browser: 'Chrome', os: 'Mac OS X', device: 'Desktop', viewport: '1280x800' });
    expect(info.metadata).toEqual({ plan: 'team', tenant: 'acme' });
  });
  it('groups console output by level', () => {
    const entries = consoleEntries([
      ev({ type: 'log', name: 'console.error', attrs: { message: 'boom' } }),
      ev({ type: 'log', name: 'console.warn' }),
      ev({ type: 'log', name: 'console.debug' }),
      ev({ type: 'log', name: 'payments.audit' }), // a backend log, not console
    ]);
    expect(entries.map((e) => e.level)).toEqual(['error', 'warn', 'info']);
    expect(entries[0]!.message).toBe('boom');
  });
  it('rates each timing and keeps only the first page load', () => {
    const v = vitals([
      ev({ ts: 1, type: 'metric', name: 'web.lcp', durationMs: 5000 }),
      ev({ ts: 2, type: 'metric', name: 'web.lcp', durationMs: 100 }),
      ev({ ts: 3, type: 'metric', name: 'web.cls', attrs: { value: 0.12 } }),
      ev({ ts: 4, type: 'metric', name: 'web.ttfb', durationMs: 200 }),
    ]);
    expect(v.map((x) => [x.key, x.value, x.rating])).toEqual([['ttfb', 200, 'good'], ['lcp', 5000, 'poor'], ['cls', 0.12, 'needs']]);
  });
  it('puts browser logs, inputs and session events in the Frontend lane, and backend logs in Backend', () => {
    expect(laneOf(ev({ type: 'log', name: 'console.error' }))).toBe('frontend');
    expect(isBrowserLog(ev({ type: 'log', name: 'browser.checkout_failed' }))).toBe(true);
    expect(laneOf(ev({ type: 'log', name: 'payments.audit' }))).toBe('backend');
    expect(laneOf(ev({ type: 'ui', name: 'input' }))).toBe('frontend');
    expect(laneOf(ev({ type: 'ui', name: 'session.start' }))).toBe('frontend');
    expect(laneOf(ev({ type: 'ui', name: 'conversion' }))).toBe('journey');
  });
});
