import { useEffect, useRef, useState } from 'react';
import { useAuth } from '../auth';
import type { AppReleasesResponse } from '../api/types';
import { overlayApps, overlayChoices, overlayParam, overlayShowsOwn, type OverlayApp } from '../lib/overlay';

const Tag = () => (
  <svg className="tr-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
    <path d="M2 2.8v4.4c0 .3.1.6.3.8l5.7 5.7c.4.4 1 .4 1.4 0l4.3-4.3c.4-.4.4-1 0-1.4L8 2.3a1.1 1.1 0 0 0-.8-.3H2.8c-.4 0-.8.4-.8.8Z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
    <circle cx="5.2" cy="5.2" r="1" fill="currentColor" />
  </svg>
);

/**
 * The drop-down that chooses whose releases a chart marks (check boxes, any number): the micro app on screen, ticked from the start and
 * badged "current", and any of the others. It is there only when one micro app is on screen: with all of them shown, every release is
 * marked already. The choice goes into the address (`rel=`).
 */
export function ReleaseOverlayPicker({ app, selected, showOwn, onChange }: { app: string; selected: string[]; showOwn: boolean; onChange: (patch: Record<string, string>) => void }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const choices = overlayChoices(app);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [open]);
  if (choices.length === 0) return null;
  const ticked = choices.filter((x) => (x === app ? showOwn : selected.includes(x)));
  const toggle = (a: string, on: boolean) => onChange({ rel: overlayParam(app, choices.filter((x) => (x === a ? on : ticked.includes(x)))) });
  const isDefault = showOwn && selected.length === 0;
  return (
    <div className="filter-menu ro-menu" ref={root} onKeyDown={(e) => e.key === 'Escape' && setOpen(false)}>
      <button type="button" className="tr-trigger" aria-haspopup="true" aria-expanded={open} aria-controls="release-overlay" title={ticked.length === 0 ? 'Choose whose releases the charts mark' : `Releases marked: ${ticked.join(', ')}`} onClick={() => setOpen((o) => !o)}>
        <Tag />
        <span>Show releases</span>
        {!isDefault && <span className="count">{ticked.length}</span>}
        <span aria-hidden="true" className="tr-caret">{open ? '▴' : '▾'}</span>
      </button>
      {open && (
        <div id="release-overlay" className="filter-menu-panel ro-panel" role="group" aria-label="Mark the releases of these micro apps">
          <ul>
            {choices.map((a, i) => (
              <li key={a}>
                <label>
                  <input type="checkbox" checked={ticked.includes(a)} onChange={(e) => toggle(a, e.target.checked)} />
                  <span>{a}</span>
                  {a === app && <span className="badge tone-muted">current</span>}
                </label>
              </li>
            ))}
          </ul>
          <p className="muted small filter-menu-note">The other apps’ versions are drawn as dashed lines like these, each in its own colour, with the labels above those of {app}.</p>
          {!isDefault && <button type="button" className="ghost" onClick={() => onChange({ rel: '' })}>Only {app}</button>}
        </div>
      )}
    </div>
  );
}

/**
 * The versions each micro app deployed in the period (one call for all of them). `data` are those of the apps added, numbered 1, 2 …
 * for colour and row; `own` are those of the micro app on screen, which the charts mark instead of the releases of the whole site when the
 * app reports versions of its own (`undefined` when it does not, or when the call failed: the chart still works with the site's releases).
 */
export function useReleaseOverlay(params: URLSearchParams, app: string, range: { from: number; to: number } | undefined): { selected: string[]; showOwn: boolean; data: OverlayApp[]; own: Array<{ release: string; firstSeen: number }> | undefined } {
  const { api } = useAuth();
  const selected = overlayApps(params, app);
  const showOwn = overlayShowsOwn(params, app);
  const [apps, setApps] = useState<AppReleasesResponse['apps']>({});
  const wanted = !!app && !!range;
  useEffect(() => {
    if (!wanted || !range) {
      setApps({});
      return;
    }
    const ac = new AbortController();
    api
      .getAppReleases({ from: range.from, to: range.to }, ac.signal)
      .then((r) => setApps(r.apps ?? {}))
      .catch(() => {
        if (!ac.signal.aborted) setApps({});
      });
    return () => ac.abort();
  }, [api, wanted, range?.from, range?.to]); // eslint-disable-line react-hooks/exhaustive-deps
  const data = selected.map((a, i): OverlayApp => ({ app: a, tone: i + 1, releases: apps[a] ?? [] }));
  const mine = app ? apps[app] : undefined;
  // the app's own versions, none when unticked (an empty list, so the charts do not fall back to the site's releases)
  return { selected, showOwn, data, own: !showOwn && app ? [] : mine && mine.length > 0 ? mine : undefined };
}

/** Legend entries for the apps added: a key in the app's colour. */
export function OverlayLegend({ data }: { data: OverlayApp[] }) {
  return (
    <>
      {data.filter((o) => o.releases.length > 0).map((o) => (
        <span key={o.app}><span className={`pf-key pf-krel tone-${o.tone}`} aria-hidden="true" /> {o.app} releases</span>
      ))}
    </>
  );
}
