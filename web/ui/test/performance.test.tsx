import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PerfRelease } from '../src/api/types';
import { apiErrorRate, compare, errorSessionRate, markerIndex, MIN_SESSIONS, performancePeriod, runs, verdict } from '../src/lib/performance';
import { readIssuesRange } from '../src/lib/issues';
import { resetMockCatalog } from '../src/mock/handler';
import { PerformancePage } from '../src/pages/PerformancePage';
import { renderAuthed, pickRange, rangeButton } from './helpers';

beforeEach(() => {
  resetMockCatalog();
  window.location.hash = '';
});

const rel = (o: Partial<PerfRelease>): PerfRelease => ({
  release: '1', firstSeen: 0, sessions: 100, loadP50: 1500, loadP95: 3000, lcpP75: 1800, fcpP75: 900, ttfbP75: 250, apiCalls: 300, apiErrors: 6, apiP95: 600, serverP95: 380, errorSessions: 5, ...o,
});

describe('performance helpers', () => {
  it('leave a gap, not a zero, where nothing could be measured', () => {
    expect(runs([1, 2, undefined, 4, undefined, undefined, 7, 8]).map((r) => r.map((p) => p.i))).toEqual([[0, 1], [3], [6, 7]]);
    expect(runs([undefined, undefined])).toEqual([]);
    expect(apiErrorRate(rel({ apiCalls: 0, apiErrors: 0 }))).toBeUndefined();
    expect(apiErrorRate(rel({ apiCalls: 200, apiErrors: 5 }))).toBe(2.5);
    expect(errorSessionRate(rel({ sessions: 0, errorSessions: 0 }))).toBeUndefined();
  });

  it('place a deploy between the points of the chart', () => {
    const pts = [0, 1, 2, 3].map((d) => ({ at: d * 86_400_000, ...rel({}) }));
    expect(markerIndex(1.5 * 86_400_000, pts, 86_400_000)).toBe(1.5);
    expect(markerIndex(-5, pts, 86_400_000)).toBe(0);
    expect(markerIndex(99 * 86_400_000, pts, 86_400_000)).toBe(3);
  });

  it('compare a number with the one before: lower is better, within 5% is no change', () => {
    expect(compare(1000, 1300)).toEqual({ pct: 30, tone: 'bad' });
    expect(compare(1000, 800)).toEqual({ pct: -20, tone: 'good' });
    expect(compare(1000, 1040).tone).toBe('flat');
    expect(compare(undefined, 5)).toEqual({ pct: undefined, tone: 'flat' });
    expect(compare(0, 3)).toEqual({ pct: undefined, tone: 'bad' });
  });

  it('judge a release against the one before: a regression, an improvement, steady, or too few sessions', () => {
    const base = rel({});
    const worse = rel({ loadP95: 3900, lcpP75: 2400, apiP95: 780, apiErrors: 12 });
    const better = rel({ loadP95: 2400, lcpP75: 1400, apiP95: 480, apiErrors: 3 });
    expect(verdict(undefined, base)).toBeUndefined();
    expect(verdict(base, worse)).toBe('regression');
    expect(verdict(base, better)).toBe('improvement');
    expect(verdict(base, rel({ loadP95: 3050 }))).toBe('steady');
    expect(verdict(base, rel({ ...worse, sessions: MIN_SESSIONS - 1 }))).toBe('few');
    expect(verdict(rel({ sessions: 3 }), worse)).toBe('few');
    expect(verdict(base, rel({ loadP95: 3900 }))).toBe('steady'); // one number alone is not a verdict
  });

  it('chart whole hours or days up to now, in UTC', () => {
    const now = Date.UTC(2026, 10, 30, 12, 30);
    const hour = performancePeriod(readIssuesRange(new URLSearchParams('range=24h')), now);
    expect(hour).toMatchObject({ bucket: 'hour', from: Date.UTC(2026, 10, 29, 13), to: now });
    expect(performancePeriod(readIssuesRange(new URLSearchParams('range=7d')), now)).toMatchObject({ bucket: 'day', from: Date.UTC(2026, 10, 24), to: now });
    expect(performancePeriod(readIssuesRange(new URLSearchParams('')), now)).toMatchObject({ bucket: 'day', from: Date.UTC(2026, 10, 1), to: now });
    const bad = performancePeriod(readIssuesRange(new URLSearchParams('range=custom&from=2026-01-01&to=2026-11-01')), now);
    expect(bad.error).toMatch(/at most 31 days/);
  });
});

describe('the Performance page', () => {
  const page = (q = '') => <PerformancePage params={new URLSearchParams(q)} />;

  it('has the key numbers, four charts, and a dashed line with the version at each release deployed in the period', async () => {
    renderAuthed(page());
    expect(await screen.findByRole('heading', { level: 1, name: 'Performance' })).toBeInTheDocument();
    const tiles = await screen.findByRole('region', { name: 'Key numbers' });
    expect(within(tiles).getByText('Page load p95')).toBeInTheDocument();
    expect(within(tiles).getByText('API errors')).toBeInTheDocument();
    const charts = screen.getAllByRole('img').filter((x) => x.classList.contains('wk-chart'));
    expect(charts).toHaveLength(4);
    for (const c of charts) {
      const marks = [...c.querySelectorAll('.pf-release text')].map((t) => t.textContent);
      expect(marks).toEqual(['2.4.1', '2.4.2']); // 2.4.0 was deployed before the period
      expect(c.querySelectorAll('.pf-series')).toHaveLength(2);
    }
    expect(screen.getByRole('heading', { name: 'Page load time' })).toBeInTheDocument();
  });

  it('sets each release against the one before, in a table, with green and red changes and a verdict', async () => {
    renderAuthed(page());
    const section = (await screen.findByRole('heading', { name: 'Releases' })).closest('section')!;
    await waitFor(() => expect(within(section).getAllByRole('row')).toHaveLength(4));
    const rows = within(section).getAllByRole('row').slice(1) as [HTMLElement, HTMLElement, HTMLElement];
    expect(rows.map((r) => within(r).getByRole('rowheader').textContent)).toEqual(['2.4.0', '2.4.1', '2.4.2']);
    expect(rows[0]).toHaveTextContent('First in this period');
    expect(rows[1]).toHaveTextContent('Regression');
    expect(rows[1].querySelectorAll('.pf-bad').length).toBeGreaterThan(0);
    expect(rows[2]).toHaveTextContent('Improvement');
    expect(rows[2].querySelectorAll('.pf-good').length).toBeGreaterThan(0);
    expect(rows[1].querySelector('.pf-delta')).toHaveTextContent(/▲ 30%/);
  });

  it('compares the micro apps side by side, marks the slowest in each column, and shows one app on request', async () => {
    renderAuthed(<PerformancePage params={new URLSearchParams()} />);
    const table = await screen.findByRole('table', { name: 'Performance by micro app' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows.map((r) => within(r).getAllByRole('rowheader')[0]!.textContent)).toEqual(['catalog', 'checkout', 'shell']);
    const checkout = rows[1]!;
    expect(checkout.querySelectorAll('td.pf-bad').length).toBeGreaterThan(0); // the slowest micro app in a column is red
    expect(rows[0]!.querySelectorAll('td.pf-bad')).toHaveLength(0); // the quickest is not
    expect(screen.queryByText(/Showing .* only/)).not.toBeInTheDocument();
  });

  it('shows only the micro app picked in the menu, and leaves out the comparison of micro apps, which is for when all are shown', async () => {
    const sessions = () => Number(within(screen.getByRole('region', { name: 'Key numbers' })).getAllByText(/^[\d,]+$/)[0]!.textContent!.replace(/,/g, ''));
    const one = renderAuthed(page('app=checkout'));
    expect(await screen.findByText(/Showing/)).toHaveTextContent('Showing checkout only');
    await screen.findByRole('region', { name: 'Key numbers' });
    expect(screen.queryByRole('table', { name: 'Performance by micro app' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'By micro app' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Releases' })).toBeInTheDocument(); // the rest of the page is still there
    const forCheckout = sessions();
    one.unmount();
    renderAuthed(page());
    await screen.findByRole('table', { name: 'Performance by micro app' }); // all micro apps: the comparison is shown
    expect(sessions()).toBeGreaterThan(forCheckout); // checkout alone has fewer sessions than all the micro apps together
  });

  it('offers the other micro apps’ releases only when one micro app is shown, and marks them in their own colour with their own label rows', async () => {
    const user = userEvent.setup();
    renderAuthed(page());
    await screen.findByRole('region', { name: 'Key numbers' });
    expect(screen.queryByRole('button', { name: /^Show releases/ })).toBeNull(); // all micro apps shown: every release is marked already
    cleanup();
    renderAuthed(page('app=shell'));
    await screen.findByRole('region', { name: 'Key numbers' });
    await user.click(await screen.findByRole('button', { name: /^Show releases/ }));
    const group = screen.getByRole('group', { name: /Mark the releases of these micro apps/ });
    expect(within(group).getAllByRole('checkbox').map((c) => c.parentElement?.textContent)).toEqual(['shellcurrent', 'catalog', 'checkout']); // the app shown first, badged
    expect(within(group).getByRole('checkbox', { name: /shell/ })).toBeChecked(); // preselected
    await user.click(within(group).getByRole('checkbox', { name: 'catalog' }));
    expect(window.location.hash).toContain('rel=shell%2Ccatalog');
    cleanup();
    renderAuthed(page('app=shell&rel=shell,catalog'));
    await user.click(await screen.findByRole('button', { name: /^Show releases\s*2/ }));
    await user.click(within(screen.getByRole('group', { name: /Mark the releases of these micro apps/ })).getByRole('checkbox', { name: /shell/ }));
    expect(window.location.hash).toContain('rel=catalog');
    expect(window.location.hash).not.toContain('shell%2C');
  });

  it('keeps the release button short: a number in a circle counts the apps ticked, the names are in its tooltip', async () => {
    renderAuthed(page('app=shell&rel=shell,catalog,checkout'));
    const button = await screen.findByRole('button', { name: /^Show releases\s*3$/ });
    expect(button).toHaveAttribute('title', 'Releases marked: shell, catalog, checkout');
  });

  it('draws the releases of the apps added dashed in their own colour, labelled above those of the app shown, and keeps the release notes on hover', async () => {
    renderAuthed(page('app=shell&rel=shell,catalog,checkout'));
    await screen.findByRole('region', { name: 'Key numbers' });
    await waitFor(() => expect(document.querySelectorAll('.pf-release.tone-1').length).toBeGreaterThan(0));
    expect(document.querySelectorAll('.pf-release.tone-2').length).toBeGreaterThan(0);
    const own = document.querySelector('.pf-release:not(.tone-1):not(.tone-2) text')!;
    const one = document.querySelector('.pf-release.tone-1 text')!;
    const two = document.querySelector('.pf-release.tone-2 text')!;
    // each added app has a row of its own above the labels of the app shown: a smaller y is higher
    expect(Number(two.getAttribute('y'))).toBeLessThan(Number(one.getAttribute('y')));
    expect(Number(one.getAttribute('y'))).toBeLessThan(Number(own.getAttribute('y')));
    expect(screen.getAllByText('catalog releases').length).toBeGreaterThan(0);
    // the app shown marks its own versions (shell 5.x) rather than the releases of the whole site (2.4.x)
    const shown = [...document.querySelectorAll('.pf-release:not(.tone-1):not(.tone-2) text')].map((t) => t.textContent);
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.every((v) => /^5\./.test(v ?? ''))).toBe(true);
    expect([...document.querySelectorAll('.pf-release.tone-1 text')].every((t) => /^1\./.test(t.textContent ?? ''))).toBe(true); // catalog 1.x
    expect(document.querySelector('.pf-release.tone-1')!.getAttribute('aria-label')).toMatch(/of catalog/);
  });

  it('keeps the same time range control as Issues, and goes by the hour for 24 hours', async () => {
    const user = userEvent.setup();
    renderAuthed(page());
    expect(await rangeButton()).toHaveAccessibleName('Time range: Past 30 days');
    await pickRange(user, 'Past 24 hours');
    expect(window.location.hash).toContain('range=24h');
  });

  it('shows the hours of a day as points, and a custom range that is too long as an error', async () => {
    renderAuthed(page('range=24h'));
    const chart = (await screen.findAllByRole('img')).find((x) => x.classList.contains('wk-chart'))!;
    await waitFor(() => expect(chart.querySelectorAll('.pf-s0 .pf-point').length).toBe(24));
    renderAuthed(page('range=custom&from=2026-01-01&to=2026-11-01'));
    expect(await screen.findByText(/at most 31 days/)).toBeInTheDocument();
  });
});
