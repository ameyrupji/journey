import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

export interface RowMenuItem {
  id: string;
  label: string;
  onSelect: () => void;
  /** A destructive action: shown in red, set apart at the bottom. */
  danger?: boolean;
}

/**
 * The actions of one row (or card) in a "⋯" menu, so a list is not a wall of buttons. `label` names what the actions are for ("site-banner"): the
 * button reads "Actions for site-banner". The menu opens under the button (above it when there is no room), takes focus, moves with the arrow keys,
 * Home and End, and closes with Escape (focus goes back to the button), a click elsewhere, Tab or a scroll. It is drawn on the page itself, not inside
 * the table, so a scrolling table cannot clip it.
 */
export function RowMenu({ label, items }: { label: string; items: RowMenuItem[] }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; right: number } | undefined>();
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();

  const close = (returnFocus: boolean) => {
    setOpen(false);
    if (returnFocus) btn.current?.focus();
  };

  // under the button, right edges together; above it when it would run off the bottom of the screen
  useLayoutEffect(() => {
    if (!open || !btn.current) return;
    const b = btn.current.getBoundingClientRect();
    const h = menu.current?.offsetHeight ?? 0;
    const below = b.bottom + 4;
    setPos({ top: below + h > window.innerHeight && b.top - 4 - h > 0 ? b.top - 4 - h : below, right: Math.max(8, window.innerWidth - b.right) });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    (menu.current?.querySelector('[role="menuitem"]') as HTMLElement | null)?.focus();
    const away = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!menu.current?.contains(t) && !btn.current?.contains(t)) close(false);
    };
    const leave = () => close(false);
    document.addEventListener('mousedown', away);
    window.addEventListener('scroll', leave, true);
    window.addEventListener('resize', leave);
    return () => {
      document.removeEventListener('mousedown', away);
      window.removeEventListener('scroll', leave, true);
      window.removeEventListener('resize', leave);
    };
  }, [open]);

  const move = (to: 'next' | 'prev' | 'first' | 'last') => {
    const els = Array.from(menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
    if (els.length === 0) return;
    const at = els.indexOf(document.activeElement as HTMLElement);
    const next = to === 'first' ? 0 : to === 'last' ? els.length - 1 : to === 'next' ? (at + 1) % els.length : (at - 1 + els.length) % els.length;
    els[next]!.focus();
  };

  return (
    <>
      <button
        type="button"
        ref={btn}
        className="row-menu-btn"
        aria-label={`Actions for ${label}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' && !open) {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
          <circle cx="3" cy="8" r="1.5" fill="currentColor" />
          <circle cx="8" cy="8" r="1.5" fill="currentColor" />
          <circle cx="13" cy="8" r="1.5" fill="currentColor" />
        </svg>
      </button>
      {open &&
        createPortal(
          <div
            id={menuId}
            ref={menu}
            role="menu"
            aria-label={label}
            className="row-menu"
            style={{ top: pos?.top ?? -9999, right: pos?.right ?? 8 }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                close(true);
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                move('next');
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                move('prev');
              } else if (e.key === 'Home') {
                e.preventDefault();
                move('first');
              } else if (e.key === 'End') {
                e.preventDefault();
                move('last');
              } else if (e.key === 'Tab') {
                close(false);
              }
            }}
          >
            {items.map((it) => (
              <button
                key={it.id}
                type="button"
                role="menuitem"
                tabIndex={-1}
                className={`row-menu-item${it.danger ? ' danger' : ''}`}
                onClick={() => {
                  close(false);
                  it.onSelect();
                }}
              >
                {it.label}
              </button>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}
