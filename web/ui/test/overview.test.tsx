import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { AuthProvider } from '../src/auth';
import { bucketLabel, bucketTitle, change, isoDay, labelEvery, linePoints, METRICS, niceStep, pathOf, periodsFor, tone, WEEK, yScale } from '../src/lib/overview';
import { createMockFetch } from '../src/mock/handler';
import { OverviewPage } from '../src/pages/OverviewPage';
import { admin, pickRange, rangeButton, renderAuthed } from './helpers';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 10, 30, 15, 42); // 30 November 2026, 15:42 UTC
const c = (range: '24h' | '7d' | 'custom', from = '', to = '') => ({ range, from, to });

describe('periodsFor: always the same length before', () => {
  it('compares the past 24 hours with the 24 before them, in whole hours that end with the current one', () => {
    const p = periodsFor(c('24h'), NOW);
    expect(p.bucket).toBe('hour');
    expect(p.current).toEqual({ from: Date.UTC(2026, 10, 29, 16), to: Date.UTC(2026, 10, 30, 16) }); // 24 hours, ending when this hour ends
    expect(p.previous).toEqual({ from: Date.UTC(2026, 10, 28, 16), to: Date.UTC(2026, 10, 29, 16) }); // the 24 hours before: 48 to 24 hours ago
    expect(p.labels).toEqual({ now: 'Past 24 hours', before: 'The 24 hours before' });
    expect(p.summary).toMatch(/past 24 hours, compared with the 24 hours before/);
    expect(p.error).toBeUndefined();
  });

  it('compares the past 7 days with the 7 before them, in whole UTC days that end with today', () => {
    const p = periodsFor(c('7d'), NOW);
    expect(p.bucket).toBe('day');
    expect(p.current.to).toBe(Date.UTC(2026, 11, 1)); // the end of today
    expect(p.current.to - p.current.from).toBe(WEEK);
    expect(p.previous).toEqual({ from: p.current.from - WEEK, to: p.current.from });
    expect(isoDay(p.current.to - 1)).toBe('2026-11-30');
    expect(p.labels).toEqual({ now: 'This week', before: 'Previous week' });
  });

  it('compares days picked with the same number of days before them', () => {
    const p = periodsFor(c('custom', '2026-11-17', '2026-11-23'), NOW);
    expect(p.bucket).toBe('day');
    expect(p.current).toEqual({ from: Date.UTC(2026, 10, 17), to: Date.UTC(2026, 10, 24) }); // both ends included
    expect(p.previous).toEqual({ from: Date.UTC(2026, 10, 10), to: Date.UTC(2026, 10, 17) });
    expect(p.labels).toEqual({ now: 'This period', before: 'Previous period' });
    expect(p.summary).toBe('2026-11-17 to 2026-11-23, compared with the 7 days before.');
    const three = periodsFor(c('custom', '2026-11-10', '2026-11-12'), NOW);
    expect(three.previous).toEqual({ from: Date.UTC(2026, 10, 7), to: Date.UTC(2026, 10, 10) }); // 3 days against 3 days, not a week
  });

  it('shows one picked day by the hour, against the day before', () => {
    const p = periodsFor(c('custom', '2026-11-23', '2026-11-23'), NOW);
    expect(p.bucket).toBe('hour');
    expect(p.current).toEqual({ from: Date.UTC(2026, 10, 23), to: Date.UTC(2026, 10, 24) });
    expect(p.previous).toEqual({ from: Date.UTC(2026, 10, 22), to: Date.UTC(2026, 10, 23) });
    expect(p.summary).toBe('2026-11-23, compared with the 1 day before.');
  });

  it('fills in an open end (today) or an open start (a week back), and treats no dates as the past 7 days', () => {
    expect(periodsFor(c('custom', '2026-11-27', ''), NOW).current).toEqual({ from: Date.UTC(2026, 10, 27), to: Date.UTC(2026, 11, 1) });
    expect(periodsFor(c('custom', '', '2026-11-23'), NOW).current).toEqual({ from: Date.UTC(2026, 10, 17), to: Date.UTC(2026, 10, 24) });
    expect(periodsFor(c('custom'), NOW)).toEqual(periodsFor(c('7d'), NOW));
  });

  it('says why when a custom range cannot be compared', () => {
    expect(periodsFor(c('custom', '2026-11-20', '2026-11-10'), NOW).error).toBe('The end date is before the start date.');
    expect(periodsFor(c('custom', '2026-09-01', '2026-11-01'), NOW).error).toMatch(/Pick at most 31 days/);
    expect(periodsFor(c('custom', '2026-10-01', '2026-10-31'), NOW).error).toBeUndefined(); // exactly 31 days is fine
    expect(periodsFor(c('custom', 'junk', 'junk'), NOW).error).toBeUndefined(); // junk is the same as nothing picked
  });
});

describe('bucket labels', () => {
  it('names an hour and a day, in UTC', () => {
    const at = Date.UTC(2026, 10, 23, 14);
    expect(bucketLabel(at, 'hour')).toBe('14:00');
    expect(bucketLabel(at, 'day')).toBe('Mon 23');
    expect(bucketTitle(at, 'hour')).toBe('2026-11-23 14:00 UTC');
    expect(bucketTitle(at, 'day')).toBe('Mon 23 (2026-11-23)');
  });
  it('thins the labels along the bottom so they never run into each other', () => {
    expect([7, 8, 9, 24, 25, 31].map((n) => labelEvery(n))).toEqual([1, 1, 2, 3, 4, 4]);
    expect(labelEvery(0)).toBe(1);
  });
});

describe('change', () => {
  it('is the difference, as a percentage of the previous value', () => {
    expect(change(150, 100)).toEqual({ diff: 50, pct: 50, direction: 'up' });
    expect(change(75, 100)).toMatchObject({ pct: -25, direction: 'down' });
    expect(change(100.5, 100).direction).toBe('flat'); // under 1% is no change
  });
  it('has no percentage when there was nothing before, but still says which way it went', () => {
    expect(change(5, 0)).toEqual({ diff: 5, pct: undefined, direction: 'up' });
    expect(change(0, 0)).toEqual({ diff: 0, pct: undefined, direction: 'flat' });
  });
  it('is good news for more sessions and bad news for more errors', () => {
    expect(tone(change(150, 100), true)).toBe('good');
    expect(tone(change(150, 100), false)).toBe('bad');
    expect(tone(change(50, 100), false)).toBe('good');
    expect(tone(change(100, 100), false)).toBe('flat');
  });
  it('turns totals into the metrics shown', () => {
    const t = { sessions: 40, converted: 10, withErrors: 4, apiCalls: 200, apiErrors: 10, apiP95Ms: 321 };
    expect(Object.fromEntries(METRICS.map((m) => [m.id, m.format(m.value(t))]))).toEqual({ sessions: '40', conversion: '25%', p95: '321 ms', apierr: '5%', errsess: '10%' });
    const none = { sessions: 0, converted: 0, withErrors: 0, apiCalls: 0, apiErrors: 0, apiP95Ms: 0 };
    expect(METRICS.map((m) => m.value(none))).toEqual([0, 0, 0, 0, 0]); // no division by zero
  });
});

describe('the line chart maths', () => {
  it('picks round steps for the side scale: 1, 2, 5, 10, 20, 50 ...', () => {
    expect([0, 0.3, 1, 1.1, 2, 3, 5, 7, 10, 11, 23, 120].map(niceStep)).toEqual([1, 0.5, 1, 2, 2, 5, 5, 10, 10, 20, 50, 200]);
  });
  it('makes four equal steps from zero whose top is at least the highest value', () => {
    expect(yScale(0)).toEqual({ top: 4, ticks: [0, 1, 2, 3, 4] }); // an empty chart still has a scale
    expect(yScale(4)).toEqual({ top: 4, ticks: [0, 1, 2, 3, 4] });
    expect(yScale(1)).toEqual({ top: 4, ticks: [0, 1, 2, 3, 4] }); // whole numbers only: never a step of 0.25
    expect(yScale(9)).toEqual({ top: 20, ticks: [0, 5, 10, 15, 20] }); // 9 / 4 = 2.25 rounds up to the next round step, 5
    for (const max of [1, 7, 13, 99, 250, 1234]) expect(yScale(max).top).toBeGreaterThanOrEqual(max);
  });
  it('spaces the points evenly across the chart, with zero at the bottom and the top of the scale at the top', () => {
    const box = { left: 10, top: 20, width: 600, height: 100 };
    expect(linePoints([0, 5, 10], box, 10)).toEqual([{ x: 10, y: 120 }, { x: 310, y: 70 }, { x: 610, y: 20 }]);
    expect(linePoints([4], box, 4)).toEqual([{ x: 310, y: 20 }]); // a single point sits in the middle
    expect(linePoints([99], box, 10)[0]!.y).toBe(20); // held to the chart
    expect(linePoints([3], box, 0)[0]!.y).toBe(120); // nothing to divide by
  });
  it('draws a straight line through the points', () => {
    expect(pathOf([{ x: 1, y: 2 }, { x: 3.04, y: 4.06 }])).toBe('M1 2 L3 4.1');
    expect(pathOf([])).toBe('');
  });
});

/** A fetch that records the addresses asked for, and answers from the mock API. */
function recording() {
  const urls: string[] = [];
  const inner = createMockFetch(0);
  const f = ((input: RequestInfo | URL, init?: RequestInit) => {
    urls.push(String(input));
    return inner(input, init);
  }) as typeof fetch;
  const overview = () => urls.filter((u) => u.includes('/v1/overview')).map((u) => new URL(u, 'http://x').searchParams);
  return { f, urls, overview };
}

describe('Overview page', () => {
  beforeEach(() => sessionStorage.setItem('journey.ui.token', admin()));
  // The fixture sessions are on 2026-11-23, so this custom week has data and the week before has none.
  const WEEK_OF_FIXTURES = 'range=custom&from=2026-11-17&to=2026-11-23';
  const renderOverview = (query: string) => {
    const rec = recording();
    render(
      <AuthProvider fetchImpl={rec.f}>
        <OverviewPage params={new URLSearchParams(query)} />
      </AuthProvider>,
    );
    return rec;
  };

  it('compares the period with the one before it, and has no funnel', async () => {
    renderAuthed(<OverviewPage params={new URLSearchParams(WEEK_OF_FIXTURES)} />);
    const kpis = await screen.findByRole('region', { name: 'Key numbers' });
    expect(within(kpis).getByText('Sessions').nextSibling).toHaveTextContent('4');
    expect(within(kpis).getAllByText(/new/).length).toBeGreaterThan(0); // 4 sessions against 0 before
    expect(within(kpis).getAllByText(/vs /).length).toBe(5);
    expect(screen.getByRole('heading', { name: 'Sessions per day' })).toBeInTheDocument();
    const table = screen.getByRole('table', { name: 'Sessions per day', hidden: true });
    expect(within(table).getAllByRole('columnheader', { hidden: true }).map((h) => h.textContent)).toEqual(['Day', 'This period', 'Previous period']);
    expect(within(table).getAllByRole('row', { hidden: true })).toHaveLength(8); // the heading and seven days
    expect(screen.queryByText('Funnel')).not.toBeInTheDocument();
  });

  it('has no switch for the comparison: it is always there', async () => {
    renderOverview(WEEK_OF_FIXTURES);
    await screen.findByRole('region', { name: 'Key numbers' });
    expect(screen.queryByRole('checkbox', { name: /Compare/ })).not.toBeInTheDocument();
    expect(document.querySelectorAll('path.wk-line-prev')).toHaveLength(1);
  });

  it('has the one time range button, saying the past 7 days to begin with', async () => {
    renderOverview('');
    await screen.findByRole('region', { name: 'Key numbers' });
    expect(await rangeButton()).toHaveAccessibleName('Time range: Past 7 days');
    expect(screen.queryByLabelText('From')).not.toBeInTheDocument();
  });

  it('compares the past 30 days with the 30 days before, by the day, and marks the releases on the chart', async () => {
    renderOverview('range=30d');
    await screen.findByRole('region', { name: 'Key numbers' });
    expect(await rangeButton()).toHaveAccessibleName('Time range: Past 30 days');
    expect(screen.getByRole('img', { name: /Sessions per day/ })).toBeInTheDocument();
    expect(await screen.findByText(/release deployed/)).toBeInTheDocument();
    expect(document.querySelectorAll('.pf-release').length).toBeGreaterThan(0);
  });

  it('asks for the period and the period of the same length just before it, by the day for 7 days', async () => {
    const rec = renderOverview('');
    await screen.findByRole('region', { name: 'Key numbers' });
    const [now, before] = rec.overview();
    expect(now!.get('bucket')).toBe('day');
    expect(Number(now!.get('to')) - Number(now!.get('from'))).toBe(WEEK);
    expect(Number(before!.get('to'))).toBe(Number(now!.get('from'))); // they meet: no gap and no overlap
    expect(Number(before!.get('to')) - Number(before!.get('from'))).toBe(WEEK);
  });

  it('asks for 24 hours by the hour, against the 24 hours before (48 to 24 hours ago), and draws both as lines of 24 points', async () => {
    const rec = renderOverview('range=24h');
    await screen.findByRole('region', { name: 'Key numbers' });
    const [now, before] = rec.overview();
    expect(now!.get('bucket')).toBe('hour');
    expect(before!.get('bucket')).toBe('hour');
    expect(Number(now!.get('to')) - Number(now!.get('from'))).toBe(DAY);
    expect(Number(before!.get('to')) - Number(before!.get('from'))).toBe(DAY);
    expect(Number(before!.get('to'))).toBe(Number(now!.get('from')));
    expect(screen.getByRole('heading', { name: 'Sessions per hour' })).toBeInTheDocument();
    const svg = screen.getByRole('img', { name: /Sessions per hour: past 24 hours compared with the 24 hours before/ });
    expect(svg.querySelectorAll('circle.wk-point-now')).toHaveLength(24);
    expect(svg.querySelectorAll('circle.wk-point-prev')).toHaveLength(24);
    expect(svg.querySelector('path.wk-line-prev')).not.toBeNull(); // the dotted line
    const legend = document.querySelector('.wk-legend')!;
    expect(legend).toHaveTextContent(/Past 24 hours/);
    expect(legend).toHaveTextContent(/The 24 hours before/);
    expect(legend).toHaveTextContent(/times are UTC/);
    const table = screen.getByRole('table', { name: 'Sessions per hour', hidden: true });
    expect(within(table).getAllByRole('columnheader', { hidden: true }).map((h) => h.textContent)).toEqual(['Hour', 'Past 24 hours', 'The 24 hours before']);
    expect(svg.querySelectorAll('text.wk-tick').length).toBeLessThan(24 + 5); // the hours along the bottom are thinned, not all 24
  });

  it('draws a week as seven points on two lines, labelled this week and previous week', async () => {
    renderOverview('');
    await screen.findByRole('region', { name: 'Key numbers' });
    const svg = screen.getByRole('img', { name: /Sessions per day: this week compared with previous week/ });
    expect(svg.querySelectorAll('circle.wk-point-now')).toHaveLength(7);
    // today has not ended, so the line is solid up to yesterday and dashed for the last stretch
    expect(svg.querySelector('path.wk-line-now')!.getAttribute('d')!.split('L')).toHaveLength(6); // M and five L: six days
    expect(svg.querySelector('path.wk-line-open')!.getAttribute('d')!.split('L')).toHaveLength(2); // yesterday to today
    expect(svg.querySelectorAll('circle.wk-point-open')).toHaveLength(1);
    expect(document.querySelector('.wk-legend')).toHaveTextContent(/This week.*Previous week/);
    expect(document.querySelector('.wk-legend')).toHaveTextContent(/the last point is still filling up/);
    const last = [...svg.querySelectorAll('circle.wk-point-now > title')].at(-1)!.textContent;
    expect(last).toMatch(/ so far/);
  });

  it('draws a finished period as one solid line with no hollow point', async () => {
    renderOverview(WEEK_OF_FIXTURES);
    await screen.findByRole('region', { name: 'Key numbers' });
    expect(document.querySelector('path.wk-line-open')).toBeNull();
    expect(document.querySelectorAll('circle.wk-point-open')).toHaveLength(0);
    expect(document.querySelector('path.wk-line-now')!.getAttribute('d')!.split('L')).toHaveLength(7);
    expect(document.querySelector('.wk-legend')).not.toHaveTextContent(/still filling up/);
  });

  it('marks the current hour as still filling up in the 24 hour view', async () => {
    renderOverview('range=24h');
    await screen.findByRole('region', { name: 'Key numbers' });
    expect(document.querySelectorAll('circle.wk-point-open')).toHaveLength(1);
    expect(document.querySelectorAll('circle.wk-point-now')).toHaveLength(24);
  });

  it('gives each point a tooltip with the time, the count, and the same time in the period before', async () => {
    renderOverview(WEEK_OF_FIXTURES);
    await screen.findByRole('region', { name: 'Key numbers' });
    const titles = [...document.querySelectorAll('circle.wk-point-now > title')].map((t) => t.textContent);
    expect(titles[6]).toMatch(/Mon 23 \(2026-11-23\): 4 sessions \(0 on Mon 16 \(2026-11-16\)\)/);
    expect(titles[0]).toMatch(/Tue 17 \(2026-11-17\): 0 sessions/);
  });

  it('shows one picked day by the hour', async () => {
    const rec = renderOverview('range=custom&from=2026-11-23&to=2026-11-23');
    await screen.findByRole('region', { name: 'Key numbers' });
    expect(rec.overview().every((q) => q.get('bucket') === 'hour')).toBe(true);
    expect(document.querySelectorAll('circle.wk-point-now')).toHaveLength(24);
  });

  it('asks nothing, and says why, for a custom range that is too long or backwards', async () => {
    const rec = renderOverview('range=custom&from=2026-06-01&to=2026-11-01');
    expect(await screen.findByRole('alert')).toHaveTextContent(/Pick at most 31 days/);
    expect(rec.overview()).toHaveLength(0);
    expect(screen.queryByRole('region', { name: 'Key numbers' })).not.toBeInTheDocument();
    renderOverview('range=custom&from=2026-11-20&to=2026-11-10');
    expect((await screen.findAllByRole('alert')).some((a) => /end date is before the start date/.test(a.textContent ?? ''))).toBe(true);
  });

  it('puts the choice in the address, and the past 7 days goes back to the plain address', async () => {
    const user = userEvent.setup();
    renderOverview('range=custom&from=2026-11-17&to=2026-11-23');
    await pickRange(user, 'Past 24 hours');
    expect(window.location.hash).toContain('range=24h');
    expect(window.location.hash).not.toContain('from=');
    await pickRange(user, 'Past 7 days');
    expect(window.location.hash).toBe('#/');
  });
});
