import { useEffect, useMemo, useRef, useState } from 'react';
import type { TimelineEvent } from '../api/types';
import type { ActivityItem, ActivityKind } from '../lib/activity';

const MAX_ROWS = 1500;
const mmss = (ms: number) => `${Math.floor(Math.max(0, ms) / 60000)}:${String(Math.floor((Math.max(0, ms) % 60000) / 1000)).padStart(2, '0')}`;

function Icon({ kind }: { kind: ActivityKind }) {
  const common = { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'currentColor', 'aria-hidden': true } as const;
  switch (kind) {
    case 'visit':
      return <svg {...common}><path d="M14.5 1.5 1.5 6.8l5 1.7 1.7 5z" /></svg>;
    case 'input':
      return <svg {...common}><path d="M11.5 1.5 14.5 4.5 5 14H2v-3z" /></svg>;
    case 'error':
      return <svg {...common}><path d="M8 1 15 14H1z" /></svg>;
    case 'failed':
      return <svg {...common}><path d="M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1zm3 9.6L10.600 12 8 9.400 5.400 12 4 10.600 6.600 8 4 5.400 5.400 4 8 6.600 10.600 4 12 5.400 9.400 8z" /></svg>;
    case 'touchpoint':
      return <svg {...common}><path d="M3 1v14h1.500V9.500H13L11 5.500 13 1.500z" /></svg>;
    default: // click, rage
      return <svg {...common}><path d="M3 1.500 3 12l3-2.500L8 14l2-1-2-4.500H12z" /></svg>;
  }
}

export interface ActivityFeedProps {
  items: ActivityItem[];
  /** Absolute ms timestamp of the first event, so times read from the start of the session. */
  originTs: number;
  /** Absolute ms timestamp of the player position. */
  activeTs?: number;
  /** The event the user picked (a click here or elsewhere); its row is highlighted. */
  picked?: TimelineEvent;
  onJump: (e: TimelineEvent) => void;
}

/** What the user did, in order: pages (with load timings), clicks, inputs, rage clicks and errors. Click a row to jump. */
export function ActivityFeed({ items, originTs, activeTs, picked, onJump }: ActivityFeedProps) {
  const [query, setQuery] = useState('');
  const listRef = useRef<HTMLUListElement>(null);
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = q ? items.filter((i) => `${i.title} ${i.subtitle ?? ''}`.toLowerCase().includes(q)) : items;
    return list.slice(0, MAX_ROWS);
  }, [items, query]);

  let currentId: string | undefined;
  if (activeTs !== undefined) for (const i of shown) if (i.ts <= activeTs) currentId = i.id;
  else break;

  // Keep the row at the playhead in view as the replay plays.
  useEffect(() => {
    listRef.current?.querySelector('[data-current="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [currentId]);

  return (
    <div className="feed">
      <label className="search">
        <span className="sr-only">Search events</span>
        <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={`Search ${items.length} events`} />
      </label>
      {shown.length === 0 ? (
        <p className="muted pad">{items.length ? 'Nothing matches.' : 'No activity was recorded.'}</p>
      ) : (
        <ul ref={listRef} className="activity-list" aria-label="Activity">
          {shown.map((i) => (
            <li
              key={i.id}
              className={`act act-${i.kind} tone-${i.tone}${i.id === currentId ? ' is-current' : ''}${i.event === picked ? ' is-selected' : ''}${i.locked ? ' locked' : ''}`}
              data-current={i.id === currentId}
            >
              <button type="button" onClick={() => onJump(i.event)} aria-label={i.locked ? `${i.title}, ${mmss(i.ts - originTs)} in ${i.event.app}. Detail restricted.` : undefined}>
                <span className="act-icon"><Icon kind={i.kind} /></span>
                <span className="act-body">
                  <b>{i.title}</b>
                  {i.subtitle && <span className="mono act-sub">{i.subtitle}</span>}
                  {i.locked && <span className="act-sub"><span aria-hidden="true">🔒 </span>detail restricted ({i.event.app})</span>}
                </span>
                {i.kind !== 'visit' && <span className="act-time">{mmss(i.ts - originTs)}</span>}
              </button>
              {i.metrics && i.metrics.length > 0 && (
                <dl className="act-metrics">
                  {i.metrics.map((m) => (
                    <div key={m.label}>
                      <dt>{m.label}</dt>
                      <dd className={m.tone ? `m-${m.tone}` : ''}>{m.value}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </li>
          ))}
        </ul>
      )}
      {items.length > MAX_ROWS && !query && <p className="muted small pad">Showing the first {MAX_ROWS} of {items.length}. Search to narrow down.</p>}
    </div>
  );
}
