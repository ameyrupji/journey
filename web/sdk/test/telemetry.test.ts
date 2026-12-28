import { describe, expect, it, vi } from 'vitest';
import { cleanMetadata, describeClient, elementPath, lcpAttrs, selectorOf, trackConsole, worstShift } from '../src/telemetry';

describe('selectorOf', () => {
  const el = (html: string) => {
    document.body.innerHTML = html;
    return document.body.firstElementChild!;
  };
  it('prefers the id, then data-testid, then the first two classes, and never uses text', () => {
    expect(selectorOf(el('<button id="send-money">Send $250</button>'))).toBe('button#send-money');
    expect(selectorOf(el('<a data-testid="nav-pay">Payments</a>'))).toBe('a[data-testid="nav-pay"]');
    expect(selectorOf(el('<div class="card big huge">x</div>'))).toBe('div.card.big');
    expect(selectorOf(el('<span>Jane Doe</span>'))).toBe('span');
  });
  it('strips characters that could break a selector', () => {
    expect(selectorOf(el('<p id="a b&quot;c">x</p>'))).toBe('p#a_b_c');
  });
});

describe('describeClient', () => {
  it('adds network and device facts when the browser offers them', () => {
    const c = describeClient({ userAgent: 'Mozilla/5.0 Chrome/130', connection: { effectiveType: '4g', downlink: 9.5, rtt: 50, saveData: true }, deviceMemory: 8, hardwareConcurrency: 10, onLine: true }, { innerWidth: 1, innerHeight: 1 });
    expect(c).toMatchObject({ connection: '4g', downlinkMbps: 9.5, rttMs: 50, saveData: 1, deviceMemoryGb: 8, cpuCores: 10 });
    expect(c.online).toBeUndefined();
    expect(describeClient({ userAgent: 'Mozilla/5.0 Chrome/130' }, { innerWidth: 1, innerHeight: 1 }).connection).toBeUndefined();
  });
  const win = { innerWidth: 1280, innerHeight: 800, devicePixelRatio: 2 };
  it('reads Chrome on a Mac as a desktop', () => {
    const c = describeClient({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0 Safari/537.36', language: 'en-US' }, win);
    expect(c).toMatchObject({ browser: 'Chrome', os: 'Mac OS X', device: 'Desktop', viewport: '1280x800', language: 'en-US' });
  });
  it('tells Edge, Firefox, iPhone and Android apart', () => {
    expect(describeClient({ userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/130 Safari/537 Edg/130' }, win)).toMatchObject({ browser: 'Edge', os: 'Windows' });
    expect(describeClient({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0' }, win)).toMatchObject({ browser: 'Firefox', os: 'Linux' });
    expect(describeClient({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604' }, win)).toMatchObject({ os: 'iOS', device: 'Mobile' });
    expect(describeClient({ userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel) Chrome/130 Mobile Safari/537' }, win)).toMatchObject({ os: 'Android', device: 'Mobile' });
  });
});

describe('cleanMetadata', () => {
  it('keeps at most 10 short entries', () => {
    const many = Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`k${i}`, 'v']));
    expect(Object.keys(cleanMetadata(many))).toHaveLength(10);
    expect((cleanMetadata({ a: 'x'.repeat(300) }).a as string).length).toBeLessThan(110);
    expect(cleanMetadata({ n: 5, b: true })).toEqual({ n: 5, b: true });
  });
});

describe('trackConsole', () => {
  it('rate limits a log loop and restores the console on stop', () => {
    const emit = vi.fn();
    const original = console.info;
    const stop = trackConsole(emit, { perSecond: 3, perSession: 100 });
    for (let i = 0; i < 20; i++) console.info(`line ${i}`);
    expect(emit).toHaveBeenCalledTimes(3);
    stop();
    expect(console.info).toBe(original);
    console.info('after stop');
    expect(emit).toHaveBeenCalledTimes(3);
  });
});

describe('elementPath', () => {
  it('names the element and its ancestors up to one with an id, using no text', () => {
    document.body.innerHTML = '<main id="app"><section class="hero big"><div><img class="banner" alt="Jane Doe"></div></section></main>';
    expect(elementPath(document.querySelector('img')!)).toBe('main#app > section.hero.big > div > img.banner');
  });
  it('stops after four levels, and never reaches the html element', () => {
    document.body.innerHTML = '<div><div><div><div><div><p class="deep">x</p></div></div></div></div></div>';
    expect(elementPath(document.querySelector('p')!).split(' > ')).toHaveLength(4);
    expect(elementPath(document.body)).toBe('body');
  });
});

describe('lcpAttrs', () => {
  it('records the element, its tag and the image without its query string', () => {
    document.body.innerHTML = '<div id="top"><img class="banner"></div>';
    const a = lcpAttrs({ element: document.querySelector('img'), url: 'https://cdn.example.com/hero.jpg?patient=jane', size: 123456.7 });
    expect(a).toEqual({ element: 'div#top > img.banner', elementTag: 'img', lcpUrl: 'https://cdn.example.com/hero.jpg', lcpSize: 123457 });
  });
  it('has nothing when the browser gives no element (it was removed, or the page is cross-origin)', () => {
    expect(lcpAttrs({ element: null })).toEqual({});
    expect(lcpAttrs(undefined)).toEqual({});
  });
});

describe('worstShift', () => {
  it('picks the biggest shift that was not caused by input, and names the element that moved', () => {
    document.body.innerHTML = '<div id="ad"></div><p class="text">x</p>';
    const ad = document.getElementById('ad')!;
    const w = worstShift([
      { value: 0.05, hadRecentInput: false, sources: [{ node: document.querySelector('p') }] },
      { value: 0.4, hadRecentInput: true, sources: [{ node: document.querySelector('p') }] }, // after a click: expected, ignored
      { value: 0.2, hadRecentInput: false, sources: [{ node: null }, { node: ad }] },
    ]);
    expect(w).toEqual({ value: 0.2, element: 'div#ad' });
  });
  it('has nothing without shifts, and keeps the score when no element is named', () => {
    expect(worstShift([])).toBeUndefined();
    expect(worstShift([{ value: 0.3, hadRecentInput: true }])).toBeUndefined();
    expect(worstShift([{ value: 0.3, hadRecentInput: false, sources: [] }])).toEqual({ value: 0.3 });
  });
});
