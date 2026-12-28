import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { TimelineEvent } from '../src/api/types';
import { BackendWaterfall } from '../src/components/BackendWaterfall';
import { waterfallWindow } from '../src/lib/waterfall';

const T0 = 1_000_000;
const ev = (o: Partial<TimelineEvent> & { name: string; ts: number }): TimelineEvent => ({ type: 'trace', app: 'checkout', ...o });
const request = ev({ name: 'POST /api/checkout', ts: T0 + 100, durationMs: 400, spanId: 'a', attrs: { 'span.kind': 'server', status: 200, service: 'checkout-api' } });
const db = ev({ name: 'db.query orders', ts: T0 + 150, durationMs: 120, spanId: 'b', attrs: { parentSpanId: 'a', 'db.system': 'postgres', service: 'checkout-api' } });
const pay = ev({ name: 'POST /pay', ts: T0 + 300, durationMs: 150, spanId: 'c', attrs: { parentSpanId: 'a', 'span.kind': 'client', status: 503, service: 'payments-api' }, severity: 'error' });
const log = ev({ type: 'log', name: 'order saved', ts: T0 + 200 });
const range = { start: T0, end: T0 + 600 };

const show = (over: Partial<Parameters<typeof BackendWaterfall>[0]> = {}) => {
  const onSelect = vi.fn();
  const onToggle = vi.fn();
  render(<BackendWaterfall events={[request, db, log, pay]} range={range} nest collapsed={new Set()} onToggle={onToggle} onSelect={onSelect} {...over} />);
  return { onSelect, onToggle, rows: () => within(screen.getByRole('table', { name: 'Backend spans' })).getAllByRole('row').filter((r) => r.className.includes('wf-row')) };
};

describe('the backend waterfall', () => {
  it('has a row per span, the child calls nested under the request, and no row for a log', () => {
    const { rows } = show();
    expect(rows().map((r) => r.querySelector('.mono')?.textContent)).toEqual(['POST /api/checkout', 'db.query orders', 'POST /pay']);
    expect(rows()).toHaveLength(3);
    expect(rows()[2]!).toHaveAttribute('aria-label', expect.stringMatching(/failed/));
    expect(rows()[2]!.className).toMatch(/is-failed/);
    expect((rows()[1]!.querySelector('.wf-label') as HTMLElement).style.paddingLeft).toBe('32px'); // one level deeper than the request
  });

  it('puts each bar where its span ran on a shared axis, labelled in seconds from the start of the session', () => {
    const { rows } = show();
    const left = (i: number) => parseFloat((rows()[i]!.querySelector('.bar') as HTMLElement).style.left);
    expect(left(0)).toBeLessThan(left(1));
    expect(left(1)).toBeLessThan(left(2));
    expect(document.querySelectorAll('.wf-head .tick')).toHaveLength(5);
    expect(rows()[0]!.querySelector('.bar')!.className).toMatch(/bar-server/);
    expect(rows()[1]!.querySelector('.bar')!.className).toMatch(/bar-client/);
  });

  it('keeps the row for the request: a status dot (the number only for a failure), the duration, and the rest on hover', () => {
    const { rows } = show();
    expect(rows()[0]!.querySelector('.st-dot')!.className).toMatch(/ok/);
    expect(rows()[0]!.querySelector('.status')).toBeNull(); // a 200 is a green dot, not a number
    expect(rows()[2]!.querySelector('.st-dot')!.className).toMatch(/bad/);
    expect(rows()[2]!.querySelector('.status')).toHaveTextContent('503');
    expect(rows()[2]!.querySelector('.wf-nums strong')!.className).toMatch(/bad/);
    expect(rows()[0]!.querySelector('.wf-nums')).toHaveTextContent(/^400 ms$/); // only the duration on the right
    expect(rows()[2]!.getAttribute('title')).toMatch(/Status 503[\s\S]*Service payments-api[\s\S]*Starts 0\.3s/);
  });

  it('picks a span when its row is clicked, and collapses a parent without picking it', async () => {
    const { rows, onSelect, onToggle } = show();
    await userEvent.click(rows()[1]!);
    expect(onSelect).toHaveBeenCalledWith(db);
    await userEvent.click(screen.getByRole('button', { name: 'Collapse POST /api/checkout' }));
    expect(onToggle).toHaveBeenCalledWith(request);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('is flat, in time order, when nesting is off (a viewer without detail cannot see the parents)', () => {
    const { rows } = show({ nest: false });
    expect(rows()).toHaveLength(3);
    expect(screen.queryByRole('button', { name: /^Collapse/ })).toBeNull();
  });

  it('says so when there are no spans', () => {
    render(<BackendWaterfall events={[log]} range={range} nest collapsed={new Set()} onToggle={() => {}} onSelect={() => {}} />);
    expect(screen.getByText('No backend spans were captured in this session.')).toBeInTheDocument();
  });
});

describe('the waterfall window', () => {
  const items = [{ start: 0, end: 100 }, { start: 200, end: 400 }];
  it('shows everything for a short session, a little wider than the first and last call', () => {
    const w = waterfallWindow(items, { start: 0, end: 500 }, undefined, 'fit');
    expect(w.w0).toBeLessThan(0);
    expect(w.w1).toBeGreaterThan(400);
  });
  it('follows the selection but shrinks to the calls near it, so they fill the chart', () => {
    const w = waterfallWindow(items, { start: 0, end: 500 }, 50, 'zoom');
    expect(w.w1 - w.w0).toBeLessThan(1000);
    expect(w.w0).toBeLessThanOrEqual(0);
    expect(w.w1).toBeGreaterThanOrEqual(400);
  });
});
