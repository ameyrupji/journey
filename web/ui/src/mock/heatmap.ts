import type { HeatCell, HeatElement, HeatFacet, HeatKind, HeatSession, Heatmap, TimelineEvent } from '../api/types';
import { detectRageClicks } from '../lib/activity';
import type { FixtureSession } from './fixtures';
import { collectHits, type PageHit } from './pagedetail';

const COLS = 40;
const MAX_ROWS = 480;
// Fixture clicks have no page position or screen size, so the mock assumes a 1280 wide, 2400 tall page.
const ASSUMED_VW = 1280;
const ASSUMED_DH = 2400;

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.ceil(s.length / 2) - 1)]! : 0;
};

interface Click {
  session: string;
  ts: number;
  el: string;
  tag: string;
  fx: number;
  fy: number;
  vw: number;
  vh: number;
  dh: number;
  kind: HeatKind;
}

const pointOf = (e: TimelineEvent, kind: HeatKind, session: string): Click | undefined => {
  const a = e.attrs ?? {};
  const px = num(a.px) ?? num(a.x);
  const py = num(a.py) ?? num(a.y);
  if (px === undefined || py === undefined) return undefined;
  const vw = num(a.vw) ?? ASSUMED_VW;
  const dh = num(a.dh) ?? ASSUMED_DH;
  return { session, ts: e.ts, el: str(a.selector) ?? '', tag: str(a.tag) ?? '', fx: Math.max(0, Math.min(1, px / vw)), fy: Math.max(0, Math.min(MAX_ROWS / COLS, py / vw)), vw, vh: num(a.vh) ?? 800, dh, kind };
};

/** The same shape as query-api's /v1/heatmap, from fixture sessions. */
export function mockHeatmap(sessions: FixtureSession[], app: string, route: string, from: number, to: number, f: { kind?: HeatKind; device?: string; browser?: string }): Heatmap {
  const kind = f.kind ?? 'click';
  const all = collectHits(sessions, app, route, from, to);
  const facet = (key: 'device' | 'browser'): HeatFacet[] => {
    const counts = new Map<string, number>();
    for (const h of all) {
      const v = str(h.start?.[key]);
      if (v) counts.set(v, (counts.get(v) ?? 0) + 1);
    }
    return [...counts.entries()].map(([name, sessions]) => ({ name, sessions })).sort((a, b) => b.sessions - a.sessions || a.name.localeCompare(b.name));
  };
  const hits: PageHit[] = all.filter((h) => (!f.device || str(h.start?.device) === f.device) && (!f.browser || str(h.start?.browser) === f.browser));

  const clicks: Click[] = [];
  for (const h of hits) {
    const id = h.session.summary.sessionId;
    const plain = h.events.filter((e) => e.type === 'ui' && e.name === 'click');
    for (const e of plain) {
      const c = pointOf(e, 'click', id);
      if (c) clicks.push(c);
    }
    // The SDK flags rage clicks as events; fixtures are older, so find the bursts in the clicks themselves.
    for (const burst of detectRageClicks(h.events)) {
      const last = burst.clicks[burst.clicks.length - 1]!;
      const c = pointOf(last, 'rage', id);
      if (c) clicks.push(c);
    }
    for (const e of h.events.filter((x) => x.name === 'click.rage')) {
      const c = pointOf(e, 'rage', id);
      if (c) clicks.push(c);
    }
    for (const e of h.events.filter((x) => x.name === 'click.dead')) {
      const c = pointOf(e, 'dead', id);
      if (c) clicks.push(c);
    }
  }
  const count = (k: HeatKind) => clicks.filter((c) => c.kind === k).length;

  const grid = new Map<string, number>();
  for (const c of clicks.filter((x) => x.kind === kind)) {
    const key = `${Math.min(COLS - 1, Math.floor(c.fx * COLS))},${Math.min(MAX_ROWS - 1, Math.floor(c.fy * COLS))}`; // square cells: down the page in page widths
    grid.set(key, (grid.get(key) ?? 0) + 1);
  }
  const cells: HeatCell[] = [...grid.entries()].map(([k, n]) => ({ x: Number(k.split(',')[0]), y: Number(k.split(',')[1]), n })).sort((a, b) => a.y - b.y || a.x - b.x);

  const byEl = new Map<string, Click[]>();
  for (const c of clicks.filter((x) => x.el)) byEl.set(c.el, [...(byEl.get(c.el) ?? []), c]);
  const elements: HeatElement[] = [...byEl.entries()]
    .map(([element, cs]) => {
      const mine = cs.filter((c) => c.kind === kind);
      const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
      return {
        element, tag: cs[0]!.tag, clicks: cs.filter((c) => c.kind === 'click').length, rage: cs.filter((c) => c.kind === 'rage').length, dead: cs.filter((c) => c.kind === 'dead').length,
        sessions: new Set(cs.map((c) => c.session)).size, cx: avg(mine.map((c) => c.fx)), cy: avg(mine.map((c) => c.fy)),
      };
    })
    .filter((e) => (kind === 'click' ? e.clicks : kind === 'rage' ? e.rage : e.dead) > 0)
    .sort((a, b) => (kind === 'click' ? b.clicks - a.clicks : kind === 'rage' ? b.rage - a.rage : b.dead - a.dead) || a.element.localeCompare(b.element))
    .slice(0, 25);

  const bySession = new Map<string, Click[]>();
  for (const c of clicks) bySession.set(c.session, [...(bySession.get(c.session) ?? []), c]);
  const sessionRows: HeatSession[] = [...bySession.entries()]
    .map(([sessionId, cs]) => ({ sessionId, clicks: cs.filter((c) => c.kind === 'click').length, rage: cs.filter((c) => c.kind === 'rage').length, dead: cs.filter((c) => c.kind === 'dead').length, lastAt: Math.max(...cs.map((c) => c.ts)) }))
    .sort((a, b) => b.rage - a.rage || b.dead - a.dead || b.lastAt - a.lastAt)
    .slice(0, 10);

  const depths = hits.flatMap((h) => h.events.filter((e) => e.name === 'scroll.depth')).map((e) => ({ p: num(e.attrs?.maxPct) ?? 0, vh: num(e.attrs?.vh) ?? 0, dh: num(e.attrs?.dh) ?? 0 }));
  const reach = Array.from({ length: 10 }, (_, i) => depths.filter((d) => d.p >= (i + 1) * 10).length);

  return {
    from, to, app, route, kind, cols: COLS, rows: MAX_ROWS,
    totals: { views: hits.reduce((n, h) => n + h.session.events.filter((e) => e.type === 'nav' && e.app === app && e.attrs?.route === route && e.ts >= from && e.ts < to).length, 0), sessions: hits.length, clicks: count('click'), rage: count('rage'), dead: count('dead') },
    viewport: clicks.length ? { vw: median(clicks.map((c) => c.vw)), dh: median(clicks.map((c) => c.dh)), vh: median(clicks.map((c) => c.vh)) } : { vw: 0, dh: 0, vh: 0 },
    cells, elements, sessions: sessionRows,
    scroll: { views: depths.length, reach, foldPct: depths.filter((d) => d.dh > 0).length ? Math.round(median(depths.filter((d) => d.dh > 0).map((d) => (d.vh * 100) / d.dh)) * 10) / 10 : 0 },
    devices: facet('device'), browsers: facet('browser'), filters: { device: f.device ?? '', browser: f.browser ?? '' },
  };
}
