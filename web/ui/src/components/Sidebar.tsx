import { useEffect, useRef, useState } from 'react';
import { USE_MOCK } from '../config';
import type { Claims } from '../lib/jwt';
import { NavIcon } from './NavIcon';
import { APPS } from '../lib/apps';
import { APP_PATHS, ONE_APP_PATHS } from '../lib/microapp';
import { NAV, type NavItem } from '../lib/nav';
import { DeployBadge } from './DeployBadge';
import { Wordmark } from './Wordmark';
import { ThemeToggle } from './ThemeToggle';
import { UserMenu } from './UserMenu';

export interface SidebarProps {
  current: string;
  claims?: Claims;
  onSignOut: () => void;
  /** The micro app picked in the menu ('' is all of them). */
  microApp: string;
  onMicroApp: (app: string) => void;
}

/**
 * The app and micro app picker: one button that opens a nested list. Each app is a row, its micro apps are nested under it, and apps the
 * signed-in user cannot open are locked. Picking a micro app sets it for every page that works per micro app.
 */
function AppTree({ current, microApp, onMicroApp }: Pick<SidebarProps, 'current' | 'microApp' | 'onMicroApp'>) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const oneOnly = ONE_APP_PATHS.includes(current);
  const applies = APP_PATHS.includes(current);
  const product = APPS.find((a) => a.available) ?? APPS[0]!;
  // A page that works on one micro app at a time never shows "all": it uses the first, so the list shows that.
  const shown = microApp || (oneOnly ? product.microApps[0] ?? '' : '');

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [open]);

  const pick = (a: string) => {
    onMicroApp(a);
    setOpen(false);
  };
  return (
    <div className="app-switch" ref={root} onKeyDown={(e) => e.key === 'Escape' && setOpen(false)}>
      <button type="button" className="app-tree-btn" aria-haspopup="true" aria-expanded={open} aria-controls="app-tree" aria-label="App" onClick={() => setOpen((o) => !o)}>
        <span className="app-tree-name">{product.name}</span>
        <span className="app-tree-sub">{shown || 'All micro apps'}</span>
        <span aria-hidden="true" className="app-tree-caret">{open ? '▴' : '▾'}</span>
      </button>
      {open && (
        <div id="app-tree" className="app-tree" role="group" aria-label="Apps and micro apps">
          <ul>
            {APPS.map((a) => (
              <li key={a.id}>
                {a.available ? (
                  // The app itself is the way to see all of its micro apps: no separate "All micro apps" row.
                  <button type="button" className="app-tree-app" aria-pressed={shown === ''} disabled={oneOnly} title={oneOnly ? 'This page shows one micro app at a time' : `Show every micro app of ${a.name}`} onClick={() => pick('')}>
                    {a.name}
                  </button>
                ) : (
                  <span className="app-tree-app locked" aria-disabled="true">🔒 {a.name}<small> no access</small></span>
                )}
                {a.microApps.length > 0 && (
                  <ul aria-label={`Micro apps of ${a.name}`}>
                    {a.microApps.map((m) => (
                      <li key={m}>
                        <button type="button" className="app-tree-leaf" aria-pressed={shown === m} onClick={() => pick(m)}>
                          {m}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
          <p className="muted small app-tree-note">{oneOnly ? 'Applies to this page, which shows one micro app at a time.' : 'Choose the app itself to see all of its micro apps. '}{applies ? (oneOnly ? '' : 'Applies to this page.') : 'Applies to Issues, Performance, Feedback, Releases, Pages, Heat Maps, Experiments, Feature Flags, Dynamic Content, App Configuration, Version Rollout and Layers.'}</p>
        </div>
      )}
    </div>
  );
}

/** The left menu: the brand on top, the pages in the middle, who is signed in (with the account menu and theme) at the bottom. */
export function Sidebar({ current, claims, onSignOut, microApp, onMicroApp }: SidebarProps) {
  const link = (item: NavItem, child = false) => (
    <li key={item.id}>
      <a
        href={`#${item.path}`}
        className={`side-link${child ? ' side-child' : ''}`}
        aria-current={current === item.path ? 'page' : undefined}
      >
        <span className="side-label"><NavIcon id={item.id} />{item.label}</span>
        {!item.live && <small className="soon">soon</small>}
      </a>
      {item.children && <ul>{item.children.map((c) => link(c, true))}</ul>}
    </li>
  );
  return (
    <aside className="sidebar" aria-label="Sidebar">
      <div className="side-top">
        <a href="#/" className="brand" aria-label="Journey"><Wordmark when="signed-in" duration={1.3} delay={0.25} /></a>
        {USE_MOCK && <span className="mock-flag">mock data</span>}
        <DeployBadge />
      </div>
      <AppTree current={current} microApp={microApp} onMicroApp={onMicroApp} />
      <nav id="side-menu" className="side-nav" aria-label="Main">
        {NAV.map((g) => (
          <section key={g.label} aria-label={g.label}>
            <h2 className="side-head">{g.label}</h2>
            <ul>{g.items.map((i) => link(i))}</ul>
          </section>
        ))}
      </nav>
      <div className="side-foot">
        <UserMenu claims={claims} onSignOut={onSignOut} showName />
        <ThemeToggle />
      </div>
    </aside>
  );
}
