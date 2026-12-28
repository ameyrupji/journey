import { useEffect, useRef, useState } from 'react';
import { SESSION_FILTERS, type SessionFilter } from '../lib/useSessionSearch';

/**
 * One drop-down for the filters of the session list, each a check box. A session has to match every one that is ticked (AND), so ticking more
 * narrows the list. The choice is applied as soon as a box is ticked.
 */
export function SessionFilterMenu({ value, onChange }: { value: SessionFilter[]; onChange: (next: SessionFilter[]) => void }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [open]);

  const toggle = (id: SessionFilter, on: boolean) => onChange(SESSION_FILTERS.map((f) => f.id).filter((x) => (x === id ? on : value.includes(x))));
  const chosen = SESSION_FILTERS.filter((f) => value.includes(f.id)).map((f) => f.label);
  return (
    <div className="filter-menu" ref={root} onKeyDown={(e) => e.key === 'Escape' && setOpen(false)}>
      <button type="button" className="filter-menu-btn" aria-haspopup="true" aria-expanded={open} aria-controls="session-filters" onClick={() => setOpen((o) => !o)}>
        <span className="filter-menu-value">{chosen.length === 0 ? 'Anything' : chosen.join(' + ')}</span>
        <span aria-hidden="true" className="filter-menu-caret">{open ? '▴' : '▾'}</span>
      </button>
      {open && (
        <div id="session-filters" className="filter-menu-panel" role="group" aria-label="Show only sessions that have">
          <ul>
            {SESSION_FILTERS.map((f) => (
              <li key={f.id}>
                <label>
                  <input type="checkbox" checked={value.includes(f.id)} onChange={(e) => toggle(f.id, e.target.checked)} />
                  <span>
                    {f.label}
                    <small className="muted"> {f.hint}</small>
                  </span>
                </label>
              </li>
            ))}
          </ul>
          <p className="muted small filter-menu-note">A session must have every one you tick.</p>
          {value.length > 0 && (
            <button type="button" className="ghost" onClick={() => onChange([])}>
              Clear
            </button>
          )}
        </div>
      )}
    </div>
  );
}
