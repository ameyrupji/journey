import type { TimeRange } from './lanes';

export const ZOOM_BEFORE = 3000;
export const ZOOM_AFTER = 7000;

export type WaterfallMode = 'fit' | 'zoom';

/** Long sessions open zoomed on the selection; short ones show everything. */
export const defaultMode = (items: Array<{ start: number; end: number }>, range: TimeRange, longerThanMs = 20_000): WaterfallMode => {
  const lo = items.length ? Math.min(...items.map((r) => r.start)) : range.start;
  const hi = items.length ? Math.max(...items.map((r) => r.end)) : range.end;
  return hi - lo > longerThanMs ? 'zoom' : 'fit';
};

/**
 * The time window a waterfall draws: everything (`fit`), or the part around the selection (`zoom`: 3 s before, 7 s after) shrunk to the
 * calls inside it, so they fill the chart instead of sitting at one edge. `centre` is the moment followed (the selection, or the nearest call).
 */
export function waterfallWindow(items: Array<{ start: number; end: number }>, range: TimeRange, selectedTs: number | undefined, mode: WaterfallMode): { w0: number; w1: number; centre: number } {
  const lo = items.length ? Math.min(...items.map((r) => r.start)) : range.start;
  const hi = items.length ? Math.max(...items.map((r) => r.end)) : range.end;
  let w0 = lo - Math.max(50, (hi - lo) * 0.03);
  let w1 = hi + Math.max(50, (hi - lo) * 0.03);
  let centre = selectedTs ?? range.start;
  if (mode === 'zoom') {
    // Nothing near the selection (e.g. a journey event): centre on the nearest call instead.
    if (!items.some((r) => r.end >= centre - ZOOM_BEFORE && r.start <= centre + ZOOM_AFTER) && items.length) {
      centre = items.reduce((best, r) => (Math.abs(r.end - centre) < Math.abs(best - centre) ? r.end : best), items[0]!.end);
    }
    w0 = centre - ZOOM_BEFORE;
    w1 = centre + ZOOM_AFTER;
    const near = items.filter((r) => r.end >= w0 && r.start <= w1);
    if (near.length) {
      const a = Math.min(centre, ...near.map((r) => r.start));
      const b = Math.max(centre, ...near.map((r) => r.end));
      const pad = Math.max(150, (b - a) * 0.08);
      w0 = Math.max(w0, a - pad);
      w1 = Math.min(w1, b + pad);
    }
  }
  return { w0, w1, centre };
}
