import type { TimelineEvent } from '../api/types';

/** Events that must always get a marker, however long the session is. */
const notable = (e: TimelineEvent) => e.type === 'nav' || e.type === 'error' || e.severity === 'error' || e.severity === 'warn';

/**
 * Thin a long lane down to about `max` markers for drawing. Navigation, errors and warnings are always kept; the rest
 * is sampled evenly. The result stays in time order. Lanes at or under `max` are returned as they are.
 */
export function sampleTicks(items: TimelineEvent[], max = 800): TimelineEvent[] {
  if (items.length <= max) return items;
  const keep = new Set(items.filter(notable));
  const rest = items.filter((e) => !keep.has(e));
  const room = Math.max(0, max - keep.size);
  const step = Math.ceil(rest.length / Math.max(1, room));
  rest.forEach((e, i) => {
    if (room > 0 && i % step === 0) keep.add(e);
  });
  return items.filter((e) => keep.has(e));
}
