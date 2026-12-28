import { MicroAppProvider } from '../src/lib/microapp';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { Heatmap, TimelineEvent } from '../src/api/types';
import { clickShare, downPct, foldHeight, heatColor, intensities, medianDepth, pageAspect, rangeParams, reachPct, spread } from '../src/lib/heatmap';
import { isSignalEvent, isTouchpoint, laneOf } from '../src/lib/lanes';
import { parseHash, menuPath } from '../src/lib/route';
import type { FixtureSession } from '../src/mock/fixtures';
import { mockHeatmap } from '../src/mock/heatmap';
import { HeatmapsPage } from '../src/pages/HeatmapsPage';
import { admin, renderAuthed, viewer, openRange, rangeButton } from './helpers';

describe('heat map maths', () => {
  it('colours quiet spots cold and see-through and busy spots hot and solid', () => {
    const cold = heatColor(0);
    const hot = heatColor(1);
    expect(cold.fill).toBe('hsl(240 85% 50%)'); // blue
    expect(hot.fill).toBe('hsl(0 85% 50%)'); // red
    expect(cold.opacity).toBeLessThan(hot.opacity);
    expect(heatColor(5).fill).toBe(hot.fill); // out of range is held to the ends
    expect(heatColor(-1).fill).toBe(cold.fill);
  });
  it('rates each cell against the busiest one, with a square root so one hot spot does not wash out the rest', () => {
    const t = intensities([{ x: 0, y: 0, n: 100 }, { x: 1, y: 0, n: 25 }, { x: 2, y: 0, n: 1 }]).map((c) => c.t);
    expect(t).toEqual([1, 0.5, 0.1]);
    expect(intensities([])).toEqual([]);
  });
  it('spreads a few clicks onto the neighbouring cells so they read as a blob, without changing the total', () => {
    const out = spread([{ x: 5, y: 5, n: 16 }], 40, 60);
    expect(out).toHaveLength(9);
    expect(out.find((c) => c.x === 5 && c.y === 5)!.n).toBe(4); // the middle keeps the most
    expect(out.find((c) => c.x === 4 && c.y === 4)!.n).toBe(1);
    expect(out.reduce((n, c) => n + c.n, 0)).toBeCloseTo(16);
  });
  it('keeps the spread inside the grid, and adds up clicks that share neighbours', () => {
    const corner = spread([{ x: 0, y: 0, n: 16 }], 40, 60);
    expect(corner).toHaveLength(4); // nothing outside the page
    expect(corner.every((c) => c.x >= 0 && c.y >= 0)).toBe(true);
    const two = spread([{ x: 5, y: 5, n: 16 }, { x: 6, y: 5, n: 16 }], 40, 60);
    expect(two.find((c) => c.x === 5 && c.y === 5)!.n).toBe(4 + 2); // its own share plus the neighbour's (a side neighbour gives 2/16 of its clicks)
    expect(spread([], 40, 60)).toEqual([]);
  });
  it('draws the page in the shape of the typical visit, within limits', () => {
    expect(pageAspect({ vw: 1000, dh: 2500, vh: 800 })).toBe(2.5);
    expect(pageAspect({ vw: 1000, dh: 100, vh: 800 })).toBe(0.5);
    expect(pageAspect({ vw: 100, dh: 100000, vh: 800 })).toBe(6);
    expect(pageAspect({ vw: 0, dh: 0, vh: 0 })).toBe(1.6);
    expect(foldHeight({ vw: 1000, dh: 2000, vh: 800 })).toBe(0.8); // the first screen is 0.8 page widths tall
    expect(foldHeight({ vw: 0, dh: 0, vh: 0 })).toBeUndefined();
  });
  it('places a distance down the page on the stage, whatever the page’s height: the top of the page is the anchor', () => {
    expect(downPct(0.5, 2)).toBe(25); // half a page width down a stage two widths tall
    expect(downPct(0.5, 4)).toBe(12.5); // the same distance on a taller copy of the page is a smaller share, so it stays on the same element
    expect(downPct(9, 2)).toBe(100); // held to the stage
    expect(downPct(-1, 2)).toBe(0);
    expect(downPct(1, 0)).toBe(0);
  });
  it("gives an element's share of the page's clicks, and nothing when there are none", () => {
    expect(clickShare({ clicks: 25 }, 200)).toBe(12.5);
    expect(clickShare({ clicks: 5 }, 0)).toBeUndefined();
  });
  it('turns scroll depths into reach: the share of views that got at least that far', () => {
    const scroll = { views: 10, reach: [10, 10, 9, 8, 6, 5, 3, 2, 1, 1], foldPct: 40 };
    expect(reachPct(scroll, 50)).toBe(60); // 6 of the 10 views got at least halfway
    expect(reachPct(scroll, 100)).toBe(10);
    expect(reachPct(scroll, 55)).toBeUndefined(); // only tenths
    expect(reachPct({ views: 0, reach: [], foldPct: 0 }, 50)).toBeUndefined();
    expect(medianDepth(scroll)).toBe(60); // at least half the views got to 60% (6 of 10)
    expect(medianDepth({ views: 0, reach: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], foldPct: 0 })).toBe(0);
  });
  it('turns the range choice into dates: 24 hours, the server default for a week, or the days picked', () => {
    const now = Date.UTC(2026, 10, 30, 12);
    expect(rangeParams('24h', '', '', now)).toEqual({ from: now - 86_400_000, to: now });
    expect(rangeParams('7d', '2026-01-01', '2026-01-02', now)).toEqual({});
    expect(rangeParams('custom', '2026-11-01', '2026-11-02', now)).toEqual({ from: Date.UTC(2026, 10, 1), to: Date.UTC(2026, 10, 2) + 86_399_999 });
    expect(rangeParams('custom', '', '', now)).toEqual({});
    expect(rangeParams('custom', 'junk', '', now)).toEqual({});
  });
});

describe('the SDK signals are not journey steps', () => {
  const ev = (name: string, type: TimelineEvent['type'] = 'ui'): TimelineEvent => ({ ts: 1, type, app: 'a', name });
  it('keeps rage clicks, dead clicks and scroll depth out of the journey lane and its touchpoints', () => {
    for (const name of ['click.rage', 'click.dead', 'scroll.depth']) {
      expect(isSignalEvent(ev(name))).toBe(true);
      expect(isTouchpoint(ev(name))).toBe(false);
      expect(laneOf(ev(name))).toBe('frontend');
    }
    expect(isTouchpoint(ev('cart.add'))).toBe(true); // a named business event still is one
    expect(isSignalEvent(ev('click'))).toBe(false);
  });
});

describe('routes and the menu', () => {
  it('opens Heat maps as a page of its own', () => {
    const r = parseHash('#/heatmaps?app=shop&route=%2Fcart');
    expect(r.name).toBe('heatmaps');
    expect(r.name === 'heatmaps' && r.params.get('route')).toBe('/cart');
    expect(menuPath(r)).toBe('/heatmaps');
  });
});

const ev = (ts: number, type: TimelineEvent['type'], name: string, extra: Partial<TimelineEvent> = {}): TimelineEvent => ({ ts, type, app: 'shop', name, severity: 'info', ...extra });
const nav = (ts: number, route: string) => ev(ts, 'nav', 'route_change', { attrs: { route } });
const start = (ts: number, device: string, browser: string) => ev(ts, 'ui', 'session.start', { attrs: { device, browser } });
const click = (ts: number, selector: string, px: number, py: number, name = 'click') => ev(ts, 'ui', name, { attrs: { selector, tag: selector.split(/[#.[]/)[0], px, py, vw: 1000, vh: 800, dh: 2000 } });
const scroll = (ts: number, maxPct: number) => ev(ts, 'ui', 'scroll.depth', { attrs: { route: '/cart', maxPct, vh: 800, dh: 2000 } });
const session = (id: string, events: TimelineEvent[]): FixtureSession => ({ summary: { sessionId: id }, events }) as unknown as FixtureSession;

const T = 7_000_000;
const sessions = [
  session('a', [start(T, 'Desktop', 'Chrome'), nav(T + 10, '/cart'), click(T + 20, 'button#buy', 100, 100), click(T + 5000, 'button#buy', 110, 120), click(T + 9000, 'a#help', 900, 1900), scroll(T + 9500, 100)]),
  session('b', [start(T + 100, 'Mobile', 'Safari'), nav(T + 110, '/cart'), click(T + 120, 'button#buy', 120, 110), click(T + 200, 'div#promo', 500, 700, 'click.dead'), scroll(T + 9500, 30)]),
  // three quick clicks on the same button: a rage burst, found in the clicks as the older fixtures have no click.rage events
  session('c', [start(T + 200, 'Desktop', 'Chrome'), nav(T + 210, '/cart'), click(T + 220, 'button#pay', 600, 400), click(T + 500, 'button#pay', 602, 401), click(T + 800, 'button#pay', 601, 399), scroll(T + 9500, 60)]),
  session('d', [nav(T + 300, '/home'), click(T + 310, 'button#other', 1, 1)]), // never viewed /cart
];
const END = T + 100_000;

describe('mockHeatmap (the same shape as the query API)', () => {
  const m = mockHeatmap(sessions, 'shop', '/cart', 0, END, {});
  it('counts the views, sessions and each kind of click for the page only', () => {
    expect(m.totals).toEqual({ views: 3, sessions: 3, clicks: 7, rage: 1, dead: 1 });
  });
  it('puts each click in a square cell, 40 across the page and counted down from the top in the same cell size', () => {
    expect(m.cols).toBe(40);
    const at = (x: number, y: number) => m.cells.find((c) => c.x === x && c.y === y)?.n;
    expect(at(4, 4)).toBe(3); // the three clicks near (100-120, 100-120) on a 1000 px wide page share one cell (25 px squares)
    expect(at(36, 76)).toBe(1); // a#help at (900, 1900): 1900 / 25 = row 76, however tall the page is
    expect(m.cells.reduce((n, c) => n + c.n, 0)).toBe(7);
  });
  it('ranks the elements by clicks, with their share, rage and dead counts, and where they sit', () => {
    expect(m.elements.map((e) => [e.element, e.clicks])).toEqual([['button#buy', 3], ['button#pay', 3], ['a#help', 1]]);
    const pay = m.elements.find((e) => e.element === 'button#pay')!;
    expect(pay).toMatchObject({ rage: 1, sessions: 1 });
    expect(pay.cx).toBeCloseTo(0.6, 1);
    expect(pay.cy).toBeCloseTo(0.4, 1); // 400 px down a 1000 px wide page: 0.4 page widths
  });
  it('can show only rage clicks or only dead clicks', () => {
    const rage = mockHeatmap(sessions, 'shop', '/cart', 0, END, { kind: 'rage' });
    expect(rage.elements.map((e) => e.element)).toEqual(['button#pay']);
    expect(rage.cells.reduce((n, c) => n + c.n, 0)).toBe(1);
    const dead = mockHeatmap(sessions, 'shop', '/cart', 0, END, { kind: 'dead' });
    expect(dead.elements.map((e) => e.element)).toEqual(['div#promo']);
  });
  it('narrows to a device or a browser, and lists what there is to choose from', () => {
    const mobile = mockHeatmap(sessions, 'shop', '/cart', 0, END, { device: 'Mobile' });
    expect(mobile.totals.sessions).toBe(1);
    expect(mobile.elements.map((e) => e.element)).toContain('button#buy');
    expect(mobile.devices.map((d) => [d.name, d.sessions])).toEqual([['Desktop', 2], ['Mobile', 1]]); // the menu still shows them all
    expect(mockHeatmap(sessions, 'shop', '/cart', 0, END, { browser: 'Safari' }).totals.sessions).toBe(1);
  });
  it('measures how far down people scrolled', () => {
    expect(m.scroll.views).toBe(3);
    expect(m.scroll.reach).toEqual([3, 3, 3, 2, 2, 2, 1, 1, 1, 1]);
    expect(m.scroll.foldPct).toBe(40); // an 800px screen on a 2000px page
  });
  it('lists the sessions behind the map, with the rage and dead ones first', () => {
    expect(m.sessions.map((s) => s.sessionId)).toEqual(['c', 'b', 'a']);
    expect(m.sessions[0]).toMatchObject({ rage: 1, clicks: 3 });
  });
  it('is empty, not an error, for a page nobody viewed', () => {
    const none = mockHeatmap(sessions, 'shop', '/nowhere', 0, END, {});
    expect(none.totals).toEqual({ views: 0, sessions: 0, clicks: 0, rage: 0, dead: 0 });
    expect(none.cells).toEqual([]);
  });
});

describe('Heat maps page', () => {
  // Fixture clicks have x and y on their sessions' pages, so the default page (the busiest one) has a map.
  it('opens on the busiest page with totals, a click map, numbered elements and the sessions behind it', async () => {
    renderAuthed(<HeatmapsPage params={new URLSearchParams()} />, admin());
    const totals = await screen.findByRole('region', { name: 'Heat map totals' });
    expect(within(totals).getByText('Page views')).toBeInTheDocument();
    expect(within(totals).getByText('Rage clicks')).toBeInTheDocument();
    expect(within(totals).getByText('Dead clicks')).toBeInTheDocument();
    expect(await screen.findByRole('group', { name: /map of/ })).toBeInTheDocument();
    expect(document.querySelectorAll('.hm-cell').length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: /^\d+: / }).length).toBeGreaterThan(0); // the numbered circles
    expect(screen.getByRole('table', { name: 'Most clicked elements' })).toBeInTheDocument();
    expect(screen.getByRole('table', { name: 'Sessions behind this heat map' })).toBeInTheDocument();
  });

  it('offers only the pages of the micro app picked in the menu', async () => {
    localStorage.setItem('journey.microapp', 'shell');
    renderAuthed(<MicroAppProvider><HeatmapsPage params={new URLSearchParams()} /></MicroAppProvider>, admin());
    const picker = (await screen.findByRole('combobox', { name: /Page/ })) as HTMLSelectElement;
    await waitFor(() => expect(picker.options.length).toBeGreaterThan(0));
    expect([...picker.options].every((o) => /^\//.test(o.textContent ?? '') && !(o.textContent ?? '').includes('·'))).toBe(true); // paths only: the micro app is the one picked, not repeated on each
  });

  it('switches between the click map, the scroll map and the elements list, and between all, rage and dead clicks', async () => {
    const user = userEvent.setup();
    renderAuthed(<HeatmapsPage params={new URLSearchParams()} />, admin());
    await screen.findByRole('group', { name: /map of/ });
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Click map', 'Scroll map', 'Elements']);
    expect(screen.getByRole('button', { name: 'Rage clicks' })).toHaveAttribute('aria-pressed', 'false');
    await user.click(screen.getByRole('button', { name: 'Rage clicks' }));
    expect(window.location.hash).toContain('kind=rage');
    await user.click(screen.getByRole('tab', { name: 'Scroll map' }));
    expect(window.location.hash).toContain('view=scroll');
  });

  it('shows the scroll map from the page when there is scroll data, and says so when there is none', async () => {
    renderAuthed(<HeatmapsPage params={new URLSearchParams('view=scroll')} />, admin());
    expect(await screen.findByText(/No scroll depth has been recorded for this page yet/)).toBeInTheDocument(); // the fixtures predate scroll tracking
  });

  it('has the one time range button, and a custom range shows its dates in it and in the absolute range', async () => {
    const user = userEvent.setup();
    renderAuthed(<HeatmapsPage params={new URLSearchParams('range=custom&from=2026-11-01&to=2026-11-30')} />, admin());
    await screen.findByRole('region', { name: 'Heat map totals' });
    expect(await rangeButton()).toHaveAccessibleName('Time range: 2026-11-01 → 2026-11-30');
    const panel = await openRange(user);
    expect(within(panel).getByLabelText('From')).toHaveValue('2026-11-01');
  });

  it('keeps the heat map from someone without access to the page’s app, and says why', async () => {
    renderAuthed(<HeatmapsPage params={new URLSearchParams('app=shell&route=%2F')} />, viewer());
    expect(await screen.findByRole('status')).toHaveTextContent(/need access to the shell app/);
    expect(screen.queryByRole('region', { name: 'Heat map totals' })).not.toBeInTheDocument();
    await waitFor(() => expect(document.querySelectorAll('.hm-cell')).toHaveLength(0));
  });
});
