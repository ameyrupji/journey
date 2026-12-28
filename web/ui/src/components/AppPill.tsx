import { useId, useState } from 'react';
import { createPortal } from 'react-dom';
import type { CatalogService } from '../api/types';
import { appLabel, isEmail } from '../lib/catalog';

/** The app the API catalog assigns to a span. Hover or focus it to see the app's details. */
/** A stable colour for an app name, so the same app has the same dot on every row. */
export const appHue = (name: string) => [...name].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);

export function AppPill({ entry, className = 'app-chip app-pill', stopClick = true, compact = false }: { entry: CatalogService; className?: string; stopClick?: boolean; compact?: boolean }) {
  const id = useId();
  const [pos, setPos] = useState<{ x: number; y: number } | undefined>();
  // The card is fixed to the viewport so a scrolling list cannot clip it.
  const open = (el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    setPos({ x: Math.min(r.left, window.innerWidth - 300), y: r.bottom + 6 });
  };
  const rows: Array<[string, string | undefined]> = [
    ['Service', entry.service],
    ['App id', entry.appId],
    ['API URL', entry.apiUrl],
    ['Team', entry.team],
    ['Category', entry.category],
    ['Contact', entry.contact],
  ];
  return (
    <span
      className={compact ? `${className} app-dot` : className}
      style={compact ? { background: `hsl(${appHue(appLabel(entry))} 55% 42%)` } : undefined}
      aria-label={compact ? appLabel(entry) : undefined}
      tabIndex={0}
      aria-describedby={pos ? id : undefined}
      onMouseEnter={(e) => open(e.currentTarget)}
      onMouseLeave={() => setPos(undefined)}
      onFocus={(e) => open(e.currentTarget)}
      onBlur={() => setPos(undefined)}
      onKeyDown={(e) => e.key === 'Escape' && setPos(undefined)}
      onClick={stopClick ? (e) => e.stopPropagation() : undefined}
    >
      {compact ? appLabel(entry).charAt(0).toUpperCase() : appLabel(entry)}
      {pos &&
        createPortal(
        <span id={id} role="tooltip" className="app-card" style={{ left: pos.x, top: pos.y }} onClick={(e) => e.stopPropagation()}>
          <b>{appLabel(entry)}</b>
          <dl>
            {rows.map(([k, v]) => v && (
              <div key={k}>
                <dt>{k}</dt>
                <dd className={k === 'Service' || k === 'App id' || k === 'API URL' ? 'mono' : undefined}>{k === 'Contact' && isEmail(v) ? <a href={`mailto:${v}`}>{v}</a> : v}</dd>
              </div>
            ))}
          </dl>
        </span>
        , document.body)}
    </span>
  );
}
