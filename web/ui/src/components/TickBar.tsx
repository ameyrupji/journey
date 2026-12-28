import { useMemo, useRef, type MouseEvent } from 'react';
import type { TimelineEvent } from '../api/types';
import type { RageClick } from '../lib/activity';
import { isSignalEvent, isTouchpoint, relSeconds, type TimeRange } from '../lib/lanes';

export interface TickBarProps {
  events: TimelineEvent[];
  rage: RageClick[];
  range: TimeRange;
  /** Absolute ms timestamp of the player position. */
  activeTs?: number;
  /** Called while dragging, with an absolute timestamp. */
  onSeek: (ts: number) => void;
  /** A marker was clicked: select its event (the Breadcrumbs tab shows it). */
  onPick?: (e: TimelineEvent) => void;
}

type Tone = 'info' | 'warn' | 'bad';
const pct = (ts: number, r: TimeRange) => Math.max(0, Math.min(100, ((ts - r.start) / (r.end - r.start)) * 100));

/** The player's scrubber: progress plus a marker for each notable moment (red for errors and rage clicks). */
export function TickBar({ events, rage, range, activeTs, onSeek, onPick }: TickBarProps) {
  const ticks = useMemo(() => {
    const out: Array<{ ts: number; tone: Tone; event: TimelineEvent }> = [];
    for (const e of events) {
      if (e.severity === 'error' || e.type === 'error') out.push({ ts: e.ts, tone: 'bad', event: e });
      else if (e.severity === 'warn') out.push({ ts: e.ts, tone: 'warn', event: e });
      else if (e.type === 'nav' || (e.type === 'ui' && !isSignalEvent(e)) || isTouchpoint(e)) out.push({ ts: e.ts, tone: 'info', event: e });
    }
    for (const r of rage) if (r.clicks[0]) out.push({ ts: r.start, tone: 'bad', event: r.clicks[0] });
    return out;
  }, [events, rage]);
  const value = activeTs === undefined ? range.start : Math.max(range.start, Math.min(range.end, activeTs));
  const progress = pct(value, range);
  const trackRef = useRef<HTMLDivElement>(null);

  // A click (not a drag) on a marker selects its event. The range input sits over the markers, so find the nearest one by position.
  const onClick = (ev: MouseEvent<HTMLInputElement>) => {
    const box = trackRef.current?.getBoundingClientRect();
    if (!onPick || !box || box.width === 0) return;
    const x = ((ev.clientX - box.left) / box.width) * 100;
    const slop = (8 / box.width) * 100; // 8 px either side
    let best: (typeof ticks)[number] | undefined;
    for (const t of ticks) if (Math.abs(pct(t.ts, range) - x) <= slop && (!best || Math.abs(pct(t.ts, range) - x) < Math.abs(pct(best.ts, range) - x))) best = t;
    if (best) onPick(best.event);
  };

  return (
    <div className="tickbar">
      <div className="tick-track" aria-hidden="true" ref={trackRef}>
        <i className="tick-fill" style={{ width: `${progress}%` }} />
        {ticks.map((t, i) => (
          <i key={i} className={`tk tk-${t.tone}`} style={{ left: `${pct(t.ts, range)}%` }} />
        ))}
      </div>
      <input
        type="range"
        className="tick-range"
        min={range.start}
        max={range.end}
        step={10}
        value={value}
        onChange={(e) => onSeek(Number(e.target.value))}
        onClick={onClick}
        aria-label="Move through the session; the replay follows"
        aria-valuetext={relSeconds(value - range.start)}
        id="scrubber"
      />
    </div>
  );
}
