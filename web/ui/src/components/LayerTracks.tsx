import { useMemo, useState, type CSSProperties, type MouseEvent } from 'react';
import type { TimelineEvent } from '../api/types';
import { itemChip, LANES, laneOf, relSeconds, stepName, type Lane, type TimeRange } from '../lib/lanes';
import { sampleTicks } from '../lib/ticks';

export interface LayerTracksProps {
  events: TimelineEvent[];
  range: TimeRange;
  /** Absolute ms timestamp of the player position. */
  activeTs?: number;
  selected?: TimelineEvent;
  onSelect: (e: TimelineEvent) => void;
  /** Click on an empty part of a track: jump there (absolute ms timestamp). */
  onSeek: (ts: number) => void;
}

const pct = (ts: number, r: TimeRange) => Math.max(0, Math.min(100, ((ts - r.start) / (r.end - r.start)) * 100));

/**
 * The main timeline split by layer. Each layer (Journey, Frontend, Backend) is a thin track in the same style as the
 * scrubber above it. Opening it lets the markers drop from the main timeline into their own track; closing lifts them back.
 */
export function LayerTracks({ events, range, activeTs, selected, onSelect, onSeek }: LayerTracksProps) {
  const [open, setOpen] = useState(false);
  const lanes = useMemo(() => {
    const byLane: Record<Lane, TimelineEvent[]> = { journey: [], frontend: [], backend: [] };
    for (const e of events) byLane[laneOf(e)].push(e);
    return LANES.map((lane) => ({ ...lane, total: byLane[lane.id].length, items: sampleTicks(byLane[lane.id]) }));
  }, [events]);
  const playhead = activeTs === undefined ? 0 : pct(activeTs, range);

  // The markers do not change while the playhead moves, so build them once per data or selection change.
  const ticks = useMemo(
    () =>
      lanes.map((lane, li) =>
        lane.items.map((e, i) => {
        const tone = itemChip(e).tone;
        const next = lane.id === 'journey' && e.type === 'nav' ? lane.items.slice(i + 1).find((n) => n.type === 'nav') : undefined;
        return (
          <span key={`${e.ts}-${i}`}>
            <i
              className={`lt${tone === 'error' ? ' lt-bad' : tone === 'warn' ? ' lt-warn' : ''}${e === selected ? ' is-selected' : ''}`}
              data-i={i}
              style={{ left: `${pct(e.ts, range)}%`, '--delay': `${li * 70 + (i % 16) * 10}ms` } as CSSProperties}
              title={`${relSeconds(e.ts - range.start)} · ${e.name} · ${e.app}`}
            />
            {lane.id === 'journey' && e.type === 'nav' && (
              <span className="layer-label" style={{ left: `${pct(e.ts, range)}%`, maxWidth: `calc(${next ? pct(next.ts, range) - pct(e.ts, range) : 100 - pct(e.ts, range)}% - 10px)` }}>
                {stepName(e)}
              </span>
            )}
          </span>
        );
                }),
      ),
    [lanes, range, selected],
  );

  const onTrackClick = (e: MouseEvent<HTMLDivElement>, items: TimelineEvent[]) => {
    const tick = (e.target as HTMLElement).closest<HTMLElement>('[data-i]');
    if (tick) return onSelect(items[Number(tick.dataset.i)]!);
    const rect = e.currentTarget.getBoundingClientRect();
    onSeek(range.start + ((e.clientX - rect.left) / rect.width) * (range.end - range.start));
  };

  return (
    <div className="timeline-layers">
      <button type="button" className="layers-toggle" aria-expanded={open} aria-controls="layer-tracks" onClick={() => setOpen((v) => !v)}>
        <svg className="chev" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M3 4.500 6 7.500 9 4.500" /></svg>
        <span>Layers</span>
        <span className="layer-legend">
          {lanes.map((l) => (
            <span key={l.id}>
              <i className={`lg lg-${l.id}`} />
              {l.label} <b>{l.total}</b>
            </span>
          ))}
        </span>
      </button>

      <div id="layer-tracks" className={`layers${open ? ' open' : ''}`} aria-hidden={!open}>
        <div className="layers-inner">
          {lanes.map((lane, li) => (
            <div key={lane.id} className={`layer layer-${lane.id}`} style={{ '--order': li } as CSSProperties}>
              <div className="layer-head">
                <b>{lane.label}</b>
                <small>{lane.sub}</small>
                <span className="layer-count">{lane.total} events</span>
              </div>
              <div className="layer-track" role="group" aria-label={`${lane.label} events`} onClick={(e) => onTrackClick(e, lane.items)}>
                <i className="layer-line" />
                <i className="layer-fill" style={{ width: `${playhead}%` }} />
                {ticks[li]}
                <i className="layer-playhead" style={{ left: `${playhead}%` }} aria-hidden="true" />
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
