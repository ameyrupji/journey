import type { HeatCell, HeatElement, Heatmap } from '../api/types';

export { rangeParams, type RangeId } from './range';

/**
 * A colour for how busy a spot is, 0 (quiet) to 1 (busiest): cold blue through green and yellow to red, the scale people
 * know from weather maps and every other heat map. Quiet spots are also more see-through.
 */
export function heatColor(t: number): { fill: string; opacity: number } {
  const x = Math.max(0, Math.min(1, t));
  return { fill: `hsl(${Math.round(240 - 240 * x)} 85% 50%)`, opacity: Math.round((0.18 + 0.62 * x) * 100) / 100 };
}

/**
 * Spreads each cell's clicks onto its eight neighbours (the middle keeps most of them), so a few clicks show as a soft blob
 * instead of a single faint square. Counts become fractions; the total is kept.
 */
export function spread(cells: HeatCell[], cols: number, rows: number): HeatCell[] {
  const w = [[1 / 16, 2 / 16, 1 / 16], [2 / 16, 4 / 16, 2 / 16], [1 / 16, 2 / 16, 1 / 16]];
  const out = new Map<string, HeatCell>();
  for (const c of cells) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const x = c.x + dx;
        const y = c.y + dy;
        if (x < 0 || y < 0 || x >= cols || y >= rows) continue;
        const k = `${x},${y}`;
        const cur = out.get(k) ?? { x, y, n: 0 };
        cur.n += c.n * w[dy + 1]![dx + 1]!;
        out.set(k, cur);
      }
    }
  }
  return [...out.values()];
}

/** Each cell's intensity against the busiest cell. A square root keeps one hot spot from washing out the rest. */
export function intensities(cells: HeatCell[]): Array<HeatCell & { t: number }> {
  const max = Math.max(1, ...cells.map((c) => c.n));
  return cells.map((c) => ({ ...c, t: Math.sqrt(c.n / max) }));
}

/** The page's shape for drawing it: height over width, kept within a range that fits on screen. 0.5 to 6, and 1.6 when the size is unknown. */
export function pageAspect(vp: Heatmap['viewport']): number {
  if (!(vp.vw > 0) || !(vp.dh > 0)) return 1.6;
  return Math.max(0.5, Math.min(6, vp.dh / vp.vw));
}

/** How tall the first screen is, in page widths (0.6 for a screen 1000 px wide and 600 px tall); undefined when the sizes are unknown. */
export function foldHeight(vp: Heatmap['viewport']): number | undefined {
  return vp.vw > 0 && vp.vh > 0 ? vp.vh / vp.vw : undefined;
}

/** A distance down the page in page widths, as a percentage of a stage that is `aspect` page widths tall; held to the stage. */
export const downPct = (widths: number, aspect: number): number => (aspect > 0 ? Math.max(0, Math.min(100, (widths / aspect) * 100)) : 0);

/** An element's share of all the clicks on the page, as a percentage with one decimal (Adobe Activity Map's "percent"). */
export const clickShare = (e: Pick<HeatElement, 'clicks'>, totalClicks: number): number | undefined => (totalClicks > 0 ? Math.round((e.clicks / totalClicks) * 1000) / 10 : undefined);

/** Of the page views that reported a scroll depth, the share that got at least this far (10 to 100, in tens). */
export function reachPct(scroll: Heatmap['scroll'], pctDeep: number): number | undefined {
  const i = pctDeep / 10 - 1;
  return scroll.views > 0 && Number.isInteger(i) && i >= 0 && i < scroll.reach.length ? Math.round(((scroll.reach[i] ?? 0) / scroll.views) * 1000) / 10 : undefined;
}

/** The deepest tenth of the page that at least half of the views reached; 0 when fewer than half got past the first tenth. */
export function medianDepth(scroll: Heatmap['scroll']): number {
  let depth = 0;
  for (let k = 1; k <= scroll.reach.length; k++) if (scroll.views > 0 && (scroll.reach[k - 1] ?? 0) * 2 >= scroll.views) depth = k * 10;
  return depth;
}
