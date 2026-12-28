import type { TimelineEvent } from '../api/types';

export interface SpanRow {
  event: TimelineEvent;
  /** 0 for a root span (or any event without a known parent). */
  depth: number;
  /** Direct children in the list. */
  children: number;
  collapsed: boolean;
}

/** The parent's span id, when the viewer may see it (it lives in the detail, so restricted viewers get a flat list). */
export const parentOf = (e: TimelineEvent): string | undefined => {
  const p = e.attrs?.parentSpanId;
  return typeof p === 'string' && p !== '' ? p : undefined;
};

/** True when at least one event in the list has a parent that is also in the list. */
export function hasNesting(events: TimelineEvent[]): boolean {
  const ids = new Set(events.flatMap((e) => (e.spanId ? [e.spanId] : [])));
  return events.some((e) => {
    const p = parentOf(e);
    return !!p && p !== e.spanId && ids.has(p);
  });
}

/**
 * Lay events out as a tree: each span is followed by its children (by start time), indented by depth. A span whose parent is
 * not in the list (the parent is in the browser, another service, or hidden by a filter) is a root. Spans under a collapsed
 * parent are left out. Never loops, even on bad data (a span that is its own ancestor).
 */
export function nestSpans(events: TimelineEvent[], collapsed: ReadonlySet<string> = new Set()): SpanRow[] {
  const order = new Map(events.map((e, i) => [e, i]));
  const byTime = (a: TimelineEvent, b: TimelineEvent) => a.ts - b.ts || order.get(a)! - order.get(b)!;
  const bySpan = new Map<string, TimelineEvent>();
  for (const e of events) if (e.spanId && !bySpan.has(e.spanId)) bySpan.set(e.spanId, e);

  const kids = new Map<TimelineEvent, TimelineEvent[]>();
  const roots: TimelineEvent[] = [];
  for (const e of events) {
    const p = parentOf(e);
    const parent = p && p !== e.spanId ? bySpan.get(p) : undefined;
    if (parent) kids.set(parent, [...(kids.get(parent) ?? []), e]);
    else roots.push(e);
  }

  const out: SpanRow[] = [];
  const seen = new Set<TimelineEvent>();
  // Spans under a collapsed parent are hidden on purpose: mark them seen so the cycle check below does not bring them back.
  const hide = (list: TimelineEvent[]) => {
    for (const k of list) {
      if (seen.has(k)) continue;
      seen.add(k);
      hide(kids.get(k) ?? []);
    }
  };
  const walk = (e: TimelineEvent, depth: number) => {
    if (seen.has(e)) return;
    seen.add(e);
    const c = (kids.get(e) ?? []).sort(byTime);
    const isCollapsed = !!e.spanId && collapsed.has(e.spanId) && c.length > 0;
    out.push({ event: e, depth, children: c.length, collapsed: isCollapsed });
    if (isCollapsed) hide(c);
    else for (const k of c) walk(k, depth + 1);
  };
  for (const r of roots.sort(byTime)) walk(r, 0);
  // A cycle (each span the parent of the other) has no root: show those spans too, flat, rather than lose them.
  for (const e of [...events].sort(byTime)) if (!seen.has(e)) walk(e, 0);
  return out;
}
