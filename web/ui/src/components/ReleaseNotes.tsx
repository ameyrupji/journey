import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { ReleaseNote } from '../api/types';
import { useAuth } from '../auth';
import { formatDateTime } from '../lib/format';
import { OVERLAY_ROW } from '../lib/overlay';
import { labelRows, preview } from '../lib/releasenotes';
import { navigate, releasePath } from '../lib/route';

interface Target {
  release: string;
  /** When the release first ran, if the chart knows it. */
  firstSeen?: number;
  /** The micro app, for a release marked as another app's. */
  app?: string;
}

interface NotesApi {
  notes: ReadonlyMap<string, ReleaseNote>;
  canEdit: boolean;
  /** Hover or focus on a marker: show the popover next to it. Leaving hides it after a moment, unless the pointer moves onto the popover. */
  hover(t: Target, el: Element): void;
  leave(): void;
  /** Go to the page of the release, where the notes are read in full and edited (straight into the editor with `editing`). */
  open(t: Target, editing?: boolean): void;
  /** Save the notes of a release (admins); empty text removes them. Updates every popover and table at once. */
  save(release: string, text: string): Promise<ReleaseNote>;
}

const NONE: NotesApi = { notes: new Map(), canEdit: false, hover: () => {}, leave: () => {}, open: () => {}, save: () => Promise.reject(new Error('no release notes here')) };
const Ctx = createContext<NotesApi>(NONE);

/** The release notes, shared by every page that marks a release: one load and one popover. */
export const useReleaseNotes = (): NotesApi => useContext(Ctx);

export function ReleaseNotesProvider({ children }: { children: ReactNode }) {
  const { api, token } = useAuth();
  const [notes, setNotes] = useState<Map<string, ReleaseNote>>(new Map());
  const [canEdit, setCanEdit] = useState(false);
  const [hover, setHover] = useState<{ t: Target; x: number; y: number } | undefined>();
  const timer = useRef<number | undefined>(undefined);

  // Loaded once, and again whenever the page changes (so notes an admin wrote meanwhile show up without a reload).
  const [route, setRoute] = useState(0);
  useEffect(() => {
    const on = () => {
      setRoute((n) => n + 1);
      setHover(undefined); // a popover left open belongs to the page that was left
    };
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  useEffect(() => {
    if (!token) return;
    const ac = new AbortController();
    api
      .getReleaseNotes(ac.signal)
      .then((r) => {
        setNotes(new Map(r.notes.map((n) => [n.release, n])));
        setCanEdit(r.canEdit);
      })
      .catch(() => {}); // the marks still work without notes
    return () => ac.abort();
  }, [api, token, route]);

  const cancel = () => window.clearTimeout(timer.current);
  const leave = useCallback(() => {
    cancel();
    timer.current = window.setTimeout(() => setHover(undefined), 180);
  }, []);
  const show = useCallback((t: Target, el: Element) => {
    cancel();
    const r = el.getBoundingClientRect();
    setHover({ t, x: Math.max(8, Math.min(r.left, window.innerWidth - 340)), y: r.bottom + 6 });
  }, []);
  const open = useCallback((t: Target, editing = false) => {
    cancel();
    setHover(undefined);
    navigate(releasePath(t.release, editing));
  }, []);
  const save = useCallback(
    async (release: string, text: string) => {
      const n = await api.putReleaseNotes(release, text);
      setNotes((cur) => {
        const next = new Map(cur);
        if (n.notes) next.set(n.release, n);
        else next.delete(n.release);
        return next;
      });
      return n;
    },
    [api],
  );

  const value = useMemo<NotesApi>(() => ({ notes, canEdit, hover: show, leave, open, save }), [notes, canEdit, show, leave, open, save]);
  const hn = hover && notes.get(hover.t.release);
  const pv = hn ? preview(hn.notes) : undefined;
  return (
    <Ctx.Provider value={value}>
      {children}
      {hover &&
        createPortal(
          <div className="notes-pop" role="tooltip" style={{ left: hover.x, top: hover.y }} onMouseEnter={cancel} onMouseLeave={leave}>
            <b>Release {hover.t.release}</b>
            {hover.t.app ? <span className="muted small"> · {hover.t.app}</span> : null}
            {hover.t.firstSeen ? <span className="muted small"> · first ran {formatDateTime(hover.t.firstSeen)}</span> : null}
            {pv ? (
              <>
                <p className="notes-preview">{pv.text}</p>
                <button type="button" className="link-btn" onClick={() => open(hover.t)}>{pv.truncated ? 'Read more' : 'Open release'}</button>
              </>
            ) : (
              <>
                <p className="muted small">No release notes yet.</p>
                <button type="button" className="link-btn" onClick={() => open(hover.t, canEdit)}>{canEdit ? 'Add notes' : 'Open release'}</button>
              </>
            )}
          </div>,
          document.body,
        )}
    </Ctx.Provider>
  );
}

/**
 * The dashed line and version label that mark a release on a chart. Hovering or focusing it shows the release's notes in a popover;
 * "Read more" (or a click, or Enter) goes to the page of the release. Drawn inside an <svg>.
 */
export function ReleaseMarker({ release, firstSeen, x, top, bottom, labelY, anchor, app, tone = 0 }: { release: string; firstSeen?: number; x: number; top: number; bottom: number; labelY: number; anchor: 'start' | 'end'; app?: string; tone?: number }) {
  const n = useReleaseNotes();
  const has = !!n.notes.get(release)?.notes;
  const t: Target = { release, firstSeen, ...(app ? { app } : {}) };
  return (
    <g
      className={`pf-release${has ? ' has-notes' : ''}${tone ? ` tone-${tone}` : ''}`}
      tabIndex={0}
      role="button"
      aria-label={`Release ${release}${app ? ` of ${app}` : ''}${has ? ' (has release notes)' : ''}: show release notes`}
      onMouseEnter={(e) => n.hover(t, e.currentTarget)}
      onMouseLeave={n.leave}
      onFocus={(e) => n.hover(t, e.currentTarget)}
      onBlur={n.leave}
      onClick={() => n.open(t)}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); n.open(t); } }}
    >
      <line className="pf-hit" x1={x} x2={x} y1={top} y2={bottom} />
      <line x1={x} x2={x} y1={top} y2={bottom} />
      <text x={anchor === 'end' ? x - 4 : x + 4} y={labelY} textAnchor={anchor}>{release}</text>
    </g>
  );
}

/**
 * All the release markers of a chart. Their version labels share one row; a label goes down a row only when it would touch another.
 * A marker near the right edge puts its label on its left, so it stays inside the chart.
 *
 * `extra` are the releases of other micro apps that were added: dashed lines in their own colour whose labels sit on a row of their own
 * ABOVE the labels of the app on screen (one row per app, `OVERLAY_ROW` high: the chart leaves that room above its plot), so the
 * versions of different apps never write over each other. Their lines are nudged sideways a little so a release that two apps
 * share is still seen twice.
 */
export function ReleaseMarkers({ items, top, bottom, labelY, rightFrom, extra = [] }: { items: Array<{ release: string; firstSeen: number; x: number }>; top: number; bottom: number; labelY: number; rightFrom: number; extra?: Array<{ app: string; tone: number; items: Array<{ release: string; firstSeen: number; x: number }> }> }) {
  const spots = items.map((i) => ({ x: i.x, anchor: (i.x > rightFrom ? 'end' : 'start') as 'start' | 'end', text: i.release }));
  const rows = labelRows(spots);
  return (
    <>
      {extra.map((e, k) => {
        const band = labelY - (k + 1) * OVERLAY_ROW;
        const nudged = e.items.map((i) => ({ ...i, x: i.x + e.tone * 2 }));
        const eSpots = nudged.map((i) => ({ x: i.x, anchor: (i.x > rightFrom ? 'end' : 'start') as 'start' | 'end', text: i.release }));
        return nudged.map((i, n) => (
          <ReleaseMarker key={`${e.app}-${i.release}`} release={i.release} firstSeen={i.firstSeen} x={i.x} top={band + 3} bottom={bottom} labelY={band} anchor={eSpots[n]!.anchor} app={e.app} tone={e.tone} />
        ));
      })}
      {items.map((i, n) => (
        <ReleaseMarker key={i.release} release={i.release} firstSeen={i.firstSeen} x={i.x} top={top} bottom={bottom} labelY={labelY + rows[n]! * 12} anchor={spots[n]!.anchor} />
      ))}
    </>
  );
}
