import { useVirtualizer } from '@tanstack/react-virtual';
import { useEffect, useId, useRef, type KeyboardEvent } from 'react';
import type { CatalogService, TimelineEvent } from '../api/types';
import { canSeeDetail } from '../lib/access';
import { SpanIcon } from './SpanIcon';
import { AppPill } from './AppPill';
import type { SpanRow } from '../lib/spans';
import { eventSummary, isServerSpan, itemChip, relSeconds } from '../lib/lanes';

export interface EventListProps {
  events: TimelineEvent[];
  originTs: number;
  detailApps: readonly string[];
  sessionId: string;
  username?: string;
  selected?: TimelineEvent;
  /** Scroll the selected row into view (when the selection follows the playhead). */
  followSelection: boolean;
  empty: string;
  onSelect: (e: TimelineEvent) => void;
  /** A short label shown after the event name (for example the app the API catalog assigns a span to). */
  badge?: (e: TimelineEvent) => CatalogService | undefined;
  /** Show spans as a tree: depth indents a row, and a span with children gets an expand / collapse button. */
  nest?: { info: (e: TimelineEvent) => SpanRow | undefined; onToggle: (e: TimelineEvent) => void };
  /** Fixed list height in pixels. Default is the standard events-list height. */
  height?: number;
  /** Leave out the user and session on each row (they are the same for every row, so a single-session view can drop them). */
  hideSession?: boolean;
  /** Show an icon for what each span does (database, HTTP, cache). */
  icons?: boolean;
}

/** Events for one source, virtualized so very long sessions stay fast. Rows are keyboard operable. */
export function EventList({ events, originTs, detailApps, sessionId, username, selected, followSelection, empty, onSelect, badge, height, hideSession = false, icons = false, nest }: EventListProps) {
  const scrollRef = useRef<HTMLUListElement>(null);
  const helpId = useId(); // several lists can be on one page (one per app group)
  const virtualizer = useVirtualizer({ count: events.length, getScrollElement: () => scrollRef.current, estimateSize: () => 62, overscan: 8 });
  const selectedIndex = selected ? events.indexOf(selected) : -1;

  useEffect(() => {
    if (followSelection && selectedIndex >= 0) virtualizer.scrollToIndex(selectedIndex, { align: 'auto' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedIndex, followSelection]);

  const onKeyDown = (ev: KeyboardEvent<HTMLLIElement>, i: number) => {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      onSelect(events[i]!);
    } else if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      const n = Math.max(0, Math.min(events.length - 1, i + (ev.key === 'ArrowDown' ? 1 : -1)));
      virtualizer.scrollToIndex(n);
      requestAnimationFrame(() => scrollRef.current?.querySelector<HTMLElement>(`[data-index="${n}"]`)?.focus());
    }
  };

  if (events.length === 0) return <p className="muted">{empty}</p>;

  return (
    <ul ref={scrollRef} className="events" role="listbox" aria-label="Events" aria-describedby={helpId} style={height ? { height } : undefined}>
      <li className="events-spacer" role="presentation" style={{ height: virtualizer.getTotalSize() }}>
        {virtualizer.getVirtualItems().map((v) => {
          const e = events[v.index]!;
          const allowed = canSeeDetail(detailApps, e.app);
          const chip = itemChip(e);
          const label = eventSummary(e, allowed);
          const tag = badge?.(e);
          const row = nest?.info(e);
          return (
            <div
              key={v.key}
              data-index={v.index}
              ref={virtualizer.measureElement}
              role="option"
              tabIndex={0}
              aria-selected={e === selected}
              aria-label={allowed ? undefined : `${relSeconds(e.ts - originTs)} ${e.name} in ${e.app}. Detail restricted.`}
              data-depth={row?.depth}
              className={`ev${e === selected ? ' is-selected' : ''}${allowed ? '' : ' locked'}`}
              style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${v.start}px)`, ...(row ? ({ '--depth': row.depth } as React.CSSProperties) : {}) }}
              onClick={() => onSelect(e)}
              onKeyDown={(ev) => onKeyDown(ev as unknown as KeyboardEvent<HTMLLIElement>, v.index)}
            >
              <div className="ev-main">
                <p>
                  {row && row.children > 0 ? (
                    <button
                      type="button"
                      className="ev-twisty"
                      aria-expanded={!row.collapsed}
                      aria-label={`${row.collapsed ? 'Expand' : 'Collapse'} ${e.name} (${row.children} ${row.children === 1 ? 'child span' : 'child spans'})`}
                      onClick={(ev) => { ev.stopPropagation(); nest!.onToggle(e); }}
                    >
                      {row.collapsed ? '▸' : '▾'}
                    </button>
                  ) : row ? <span className="ev-twisty ev-twisty-gap" aria-hidden="true" /> : null}
                  <span className="ev-t">{relSeconds(e.ts - originTs)}</span>
                  {icons && <SpanIcon event={e} />}
                  <b className="ev-n">{isServerSpan(e) ? 'trace' : e.name}</b>
                  {tag && <AppPill entry={tag} />}
                  {label && <span className="ev-l"> • {label}</span>}
                </p>
                {(!hideSession || !allowed) && (
                  <small className="mono">
                    {allowed ? (
                      <>
                        app: {e.app}
                        {username ? <> • user_id: <u>{username}</u></> : null} • session: {sessionId.slice(0, 8)}
                      </>
                    ) : (
                      <>
                        <span aria-hidden="true">🔒 </span>app: {e.app} • detail restricted
                      </>
                    )}
                  </small>
                )}
              </div>
              <span className={`chip tone-${chip.tone}`}>{chip.chip}</span>
            </div>
          );
        })}
      </li>
      <li id={helpId} className="sr-only" role="presentation">
        {events.length} events. Arrow keys move, Enter selects and seeks the replay.
      </li>
    </ul>
  );
}
