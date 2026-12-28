import { useMemo, useState } from 'react';
import type { TimelineEvent } from '../api/types';
import { canSeeDetail } from '../lib/access';
import type { ConsoleEntry, ConsoleLevel } from '../lib/activity';
import { relSeconds } from '../lib/lanes';

type Filter = 'all' | ConsoleLevel;

export interface ConsolePanelProps {
  entries: ConsoleEntry[];
  originTs: number;
  detailApps: readonly string[];
  activeTs?: number;
  onJump: (e: TimelineEvent) => void;
}

const LABEL: Record<ConsoleLevel, string> = { error: 'ERRORS', warn: 'WARNINGS', info: 'INFO' };

/** Browser console output: filter by level or keyword. Messages are detail-tier, so they are hidden without access. */
export function ConsolePanel({ entries, originTs, detailApps, activeTs, onJump }: ConsolePanelProps) {
  const [filter, setFilter] = useState<Filter>('all');
  const [query, setQuery] = useState('');
  const counts = useMemo(() => ({ error: entries.filter((e) => e.level === 'error').length, warn: entries.filter((e) => e.level === 'warn').length, info: entries.filter((e) => e.level === 'info').length }), [entries]);
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return entries.filter((e) => (filter === 'all' || e.level === filter) && (!q || (e.message ?? '').toLowerCase().includes(q)));
  }, [entries, filter, query]);
  let currentIdx = -1;
  if (activeTs !== undefined) shown.forEach((e, i) => (e.event.ts <= activeTs ? (currentIdx = i) : undefined));

  if (entries.length === 0) {
    return <p className="muted pad">No console output was recorded for this session. The SDK only captures it when an app turns on <span className="mono">trackConsole</span>, because console messages can contain sensitive data.</p>;
  }

  return (
    <div className="console-panel">
      <div className="console-filters">
        <div className="pills" role="group" aria-label="Console level">
          <button type="button" className={filter === 'all' ? 'on' : ''} aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>ALL</button>
          {(['error', 'warn', 'info'] as const).map((l) => (
            <button key={l} type="button" className={filter === l ? 'on' : ''} aria-pressed={filter === l} onClick={() => setFilter(l)}>
              {LABEL[l]} {counts[l] > 0 && <span className={`count count-${l}`}>{counts[l]}</span>}
            </button>
          ))}
        </div>
        <label className="search">
          <span className="sr-only">Filter console by keyword</span>
          <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filter by keyword" />
        </label>
      </div>
      <ul className="console-list" aria-label="Console output">
        {shown.map((c, i) => {
          const allowed = canSeeDetail(detailApps, c.event.app);
          return (
            <li key={`${c.event.ts}-${i}`} className={`console-row lvl-${c.level}${i === currentIdx ? ' is-current' : ''}`}>
              <button type="button" onClick={() => onJump(c.event)}>
                <span className="lvl" aria-label={c.method}>{c.level === 'error' ? '✕' : c.level === 'warn' ? '!' : 'i'}</span>
                <span className="mono msg">{allowed ? c.message ?? c.event.name : <span className="muted">🔒 detail restricted ({c.event.app})</span>}</span>
                <span className="mono when">{relSeconds(c.event.ts - originTs)}</span>
              </button>
            </li>
          );
        })}
        {shown.length === 0 && <li className="muted pad">Nothing matches.</li>}
      </ul>
    </div>
  );
}
