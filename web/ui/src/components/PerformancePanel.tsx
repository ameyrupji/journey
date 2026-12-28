import type { TimelineEvent } from '../api/types';
import { longTasks, vitals, type Rating } from '../lib/activity';
import { formatDuration } from '../lib/format';
import { relSeconds } from '../lib/lanes';

const RATING: Record<Rating, string> = { good: 'Good', needs: 'Needs work', poor: 'Poor' };

export interface PerformancePanelProps {
  events: TimelineEvent[];
  originTs: number;
  onJump: (e: TimelineEvent) => void;
}

/** Page timings and web vitals for the first page load, plus the long tasks that froze the page. */
export function PerformancePanel({ events, originTs, onJump }: PerformancePanelProps) {
  const v = vitals(events);
  const tasks = longTasks(events);
  const blocked = tasks.reduce((n, t) => n + (t.durationMs ?? 0), 0);

  if (v.length === 0 && tasks.length === 0) {
    return <p className="muted pad">No page timings were recorded. The SDK captures them automatically (<span className="mono">trackVitals</span>) unless an app turns them off.</p>;
  }
  return (
    <div className="perf">
      <ul className="vitals" aria-label="Page timings">
        {v.map((x) => (
          <li key={x.key} className={`vital rating-${x.rating ?? 'none'}`}>
            <small>{x.label}</small>
            <strong>{x.value === undefined ? '—' : x.unit === 'ms' ? formatDuration(x.value) : x.value}</strong>
            {x.rating && <span className="badge-rating">{RATING[x.rating]}</span>}
            <em>{x.hint}</em>
            {x.element && (
              <span className="vital-el" title={x.key === 'lcp' ? 'The element the browser painted last: what the page was waiting for' : 'The element that moved'}>
                <small>{x.key === 'lcp' ? 'Element' : 'Moved'}</small> <code className="mono">{x.element}</code>
              </span>
            )}
          </li>
        ))}
      </ul>
      <h3>Long tasks <span className="muted small">· work that froze the page for 50 ms or more</span></h3>
      {tasks.length === 0 ? (
        <p className="muted small">None recorded.</p>
      ) : (
        <>
          <p className="small">
            <b>{tasks.length}</b> long {tasks.length === 1 ? 'task' : 'tasks'}, <b>{formatDuration(blocked)}</b> in total.
          </p>
          <ul className="longtasks">
            {[...tasks].sort((a, b) => (b.durationMs ?? 0) - (a.durationMs ?? 0)).slice(0, 10).map((t, i) => (
              <li key={i}>
                <button type="button" onClick={() => onJump(t)}>
                  <span className="mono">{relSeconds(t.ts - originTs)}</span>
                  <b>{formatDuration(t.durationMs ?? 0)}</b>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
