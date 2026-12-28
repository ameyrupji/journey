import { useEffect, useId, useRef, useState } from 'react';
import type { Claims } from '../lib/jwt';

/** Display name: the username, else the name, else the subject. */
export function displayName(c?: Claims): string {
  const n = c?.preferred_username ?? (typeof c?.name === 'string' ? c.name : undefined) ?? c?.sub;
  return (n ?? '').trim();
}

/** The first character of the name, upper-cased; "?" when there is no name. */
export const initialOf = (name: string): string => ([...name.trim()][0] ?? '?').toUpperCase();

/** A profile image only from an https URL; anything else (data:, javascript:, http:) falls back to the initial. */
const imageOf = (c?: Claims): string | undefined => (typeof c?.picture === 'string' && /^https:\/\//i.test(c.picture) ? c.picture : undefined);

export function Avatar({ claims }: { claims?: Claims }) {
  const [broken, setBroken] = useState(false);
  const src = imageOf(claims);
  const name = displayName(claims);
  return (
    <span className="avatar" aria-hidden="true">
      {src && !broken ? <img src={src} alt="" referrerPolicy="no-referrer" onError={() => setBroken(true)} /> : initialOf(name)}
    </span>
  );
}

/** The signed-in user: a round profile picture (or the first letter of their name) that opens a menu with Settings and Sign out. */
export function UserMenu({ claims, onSignOut, showName = false }: { claims?: Claims; onSignOut: () => void; /** Show the name and role beside the picture (the left menu does). */ showName?: boolean }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const name = displayName(claims) || 'Signed in';

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => !root.current?.contains(e.target as Node) && setOpen(false);
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        button.current?.focus();
      }
    };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', key);
    root.current?.querySelector<HTMLElement>('[role=menuitem]')?.focus();
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', key);
    };
  }, [open]);

  // Arrow keys move between the items.
  const onMenuKey = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const items = [...(root.current?.querySelectorAll<HTMLElement>('[role=menuitem]') ?? [])];
    const i = items.indexOf(document.activeElement as HTMLElement);
    items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
  };

  return (
    <div className={`user-menu${showName ? ' with-name' : ''}`} ref={root}>
      <button ref={button} type="button" className="avatar-btn" aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined} aria-label={`Account menu for ${name}`} onClick={() => setOpen((o) => !o)}>
        <Avatar claims={claims} />
        {showName && (
          <span className="who-text">
            <b>{name}</b>
            <small>{claims?.journey_admin ? 'Admin' : 'Signed in'}</small>
          </span>
        )}
      </button>
      {open && (
        <div id={menuId} role="menu" aria-label="Account" className="menu" onKeyDown={onMenuKey}>
          <div className="menu-head" role="presentation">
            <Avatar claims={claims} />
            <span>
              <b>{name}</b>
              <small>{claims?.journey_admin ? 'Admin' : 'Signed in'}</small>
            </span>
          </div>
          <a role="menuitem" href="#/settings" onClick={() => setOpen(false)}>Settings</a>
          <button type="button" role="menuitem" onClick={() => { setOpen(false); onSignOut(); }}>Sign out</button>
        </div>
      )}
    </div>
  );
}
