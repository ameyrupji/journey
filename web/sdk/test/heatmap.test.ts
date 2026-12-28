import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { trackClicks } from '../src/instrument';
import { FetchTracker } from '../src/routeload';
import { trackScroll } from '../src/telemetry';
import type { ClientEvent } from '../src/types';

let events: ClientEvent[];
const emit = (e: ClientEvent) => void events.push(e);
const names = () => events.map((e) => e.name);

beforeEach(() => {
  events = [];
  vi.useFakeTimers();
  document.body.innerHTML = '<div id="app"><button id="buy" data-testid="buy">Buy</button><input id="name"><a id="home" href="/home">Home</a><p>text</p></div>';
});
afterEach(() => {
  vi.useRealTimers();
});

const click = (el: Element, init: MouseEventInit = {}) => el.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 10, clientY: 20, ...init }));

describe('click positions', () => {
  it('records where on the page the click was, with the screen and page sizes so clicks from different screens line up', () => {
    Object.defineProperty(document.documentElement, 'scrollHeight', { configurable: true, value: 2400 });
    const stop = trackClicks(emit);
    click(document.getElementById('buy')!, { clientX: 100, clientY: 50 });
    stop();
    const c = events.find((e) => e.name === 'click')!;
    expect(c.attrs).toMatchObject({ selector: 'button#buy', x: 100, y: 50, dh: 2400, vw: window.innerWidth, vh: window.innerHeight });
    expect(typeof c.attrs!.px).toBe('number');
    expect(typeof c.attrs!.py).toBe('number');
  });
});

describe('rage clicks', () => {
  it('flags the third quick click on the same element, once per burst', () => {
    const stop = trackClicks(emit, { deadMs: 10_000 });
    const buy = document.getElementById('buy')!;
    for (let i = 0; i < 5; i++) {
      click(buy);
      vi.advanceTimersByTime(300);
    }
    expect(names().filter((n) => n === 'click')).toHaveLength(5);
    expect(names().filter((n) => n === 'click.rage')).toHaveLength(1); // the fourth and fifth click are the same burst
    expect(events.find((e) => e.name === 'click.rage')!.attrs).toMatchObject({ selector: 'button#buy', count: 3 });
    stop();
  });
  it('does not flag slow clicks, or clicks on different elements', () => {
    const stop = trackClicks(emit, { deadMs: 10_000 });
    for (let i = 0; i < 4; i++) {
      click(document.getElementById('buy')!);
      vi.advanceTimersByTime(1500);
    }
    click(document.getElementById('buy')!);
    click(document.getElementById('name')!);
    click(document.getElementById('home')!);
    expect(names()).not.toContain('click.rage');
    stop();
  });
  it('starts a new burst after a pause', () => {
    const stop = trackClicks(emit, { deadMs: 10_000 });
    const buy = document.getElementById('buy')!;
    for (const gap of [100, 100, 3000, 100, 100]) {
      click(buy);
      vi.advanceTimersByTime(gap);
    }
    click(buy);
    expect(names().filter((n) => n === 'click.rage')).toHaveLength(2);
    stop();
  });
});

describe('dead clicks', () => {
  it('flags a click after which nothing happened', () => {
    const stop = trackClicks(emit, { deadMs: 700 });
    click(document.getElementById('buy')!);
    vi.advanceTimersByTime(699);
    expect(names()).not.toContain('click.dead'); // not yet: the page still has time to react
    vi.advanceTimersByTime(5);
    expect(names().filter((n) => n === 'click.dead')).toHaveLength(1);
    expect(events.find((e) => e.name === 'click.dead')!.attrs).toMatchObject({ selector: 'button#buy' });
    stop();
  });
  it('does not flag a click that changed the page', async () => {
    const stop = trackClicks(emit, { deadMs: 700 });
    const buy = document.getElementById('buy')!;
    buy.addEventListener('click', () => document.getElementById('app')!.appendChild(document.createElement('div')));
    click(buy);
    await Promise.resolve(); // MutationObserver callbacks run as a microtask
    vi.advanceTimersByTime(800);
    expect(names()).not.toContain('click.dead');
    stop();
  });
  it('does not flag a click that started a request', () => {
    const tracker = new FetchTracker();
    const stop = trackClicks(emit, { deadMs: 700, tracker });
    const buy = document.getElementById('buy')!;
    buy.addEventListener('click', () => tracker.start());
    click(buy);
    vi.advanceTimersByTime(800);
    expect(names()).not.toContain('click.dead');
    stop();
  });
  it('never flags fields, labels or links, which respond in their own way', () => {
    const stop = trackClicks(emit, { deadMs: 700 });
    click(document.getElementById('name')!);
    click(document.getElementById('home')!);
    vi.advanceTimersByTime(800);
    expect(names()).not.toContain('click.dead');
    stop();
  });
  it('stops waiting when the SDK stops', () => {
    const stop = trackClicks(emit, { deadMs: 700 });
    click(document.getElementById('buy')!);
    stop();
    vi.advanceTimersByTime(800);
    expect(names()).not.toContain('click.dead');
  });
});

describe('scroll depth', () => {
  const page = (dh: number, vh: number, y: number) => {
    Object.defineProperty(document.documentElement, 'scrollHeight', { configurable: true, value: dh });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: vh });
    Object.defineProperty(window, 'scrollY', { configurable: true, value: y });
  };
  it('reports the deepest point reached on the page, counting the first screen', () => {
    page(2000, 500, 0);
    const t = trackScroll(emit);
    page(2000, 500, 600);
    window.dispatchEvent(new Event('scroll')); // 1100 of 2000: 55%
    page(2000, 500, 100);
    window.dispatchEvent(new Event('scroll')); // back up: the maximum stays
    t.flush();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'ui', name: 'scroll.depth', attrs: { maxPct: 55, dh: 2000, vh: 500 } });
    t.stop();
  });
  it('reports 100% for a page that fits on one screen', () => {
    page(400, 800, 0);
    const t = trackScroll(emit);
    t.flush();
    expect(events[0]!.attrs!.maxPct).toBe(100);
    t.stop();
  });
  it('credits the page being left on a client-side page change, then starts the next one fresh', () => {
    page(1000, 500, 0);
    const t = trackScroll(emit);
    const left = location.pathname;
    page(1000, 500, 500);
    window.dispatchEvent(new Event('scroll'));
    t.flush('/next');
    expect(events[0]!.attrs).toMatchObject({ route: left, maxPct: 100 });
    page(3000, 500, 0);
    t.flush(); // the next page: viewed from the top only
    expect(events[1]!.attrs).toMatchObject({ route: '/next', maxPct: 17 });
    t.stop();
  });
  it('does not report the same page view twice (tab hidden, then the page closed)', () => {
    page(1000, 500, 0);
    const t = trackScroll(emit);
    t.flush();
    t.flush();
    window.dispatchEvent(new Event('pagehide'));
    expect(events).toHaveLength(1);
    t.stop();
    expect(events).toHaveLength(1);
  });
  it('says nothing when the page has no size to measure', () => {
    page(0, 0, 0);
    const t = trackScroll(emit);
    t.flush();
    expect(events).toHaveLength(0);
    t.stop();
  });
});
