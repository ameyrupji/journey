import { useEffect, useRef } from 'react';
import { Replayer } from 'rrweb';
import 'rrweb/dist/style.css';
import type { HeatSession, RrwebEvent } from '../api/types';
import { useAuth } from '../auth';
import { replayApps } from '../lib/access';
import { fitSnapshot, SNAPSHOT_SESSIONS } from '../lib/snapshot';

export interface SnapshotState {
  status: 'loading' | 'ready' | 'none';
  /** Height over width of the whole page as it was drawn, so the map can take the same shape. */
  aspect?: number;
  /** The session the picture came from. */
  sessionId?: string;
}

const nextFrame = () => new Promise<void>((r) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => r()) : setTimeout(r, 16)));
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * A picture of the page for a heat map to sit on: one of the sessions that clicked on it, replayed to the moment of its last click on
 * the page, and drawn the whole page tall. It is the recorded copy of the page, so text and inputs are masked as they are in every
 * replay, and people without access to the app can't get it. The first session with a usable recording is used.
 */
export function PageSnapshot({ app, sessions, onState }: { app: string; sessions: HeatSession[]; onState: (s: SnapshotState) => void }) {
  const { api } = useAuth();
  const root = useRef<HTMLDivElement>(null);
  const onStateRef = useRef(onState);
  onStateRef.current = onState;
  const key = sessions.map((s) => s.sessionId).join(',');

  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const ac = new AbortController();
    let replayer: Replayer | undefined;
    let ro: ResizeObserver | undefined;
    el.replaceChildren();
    onStateRef.current({ status: 'loading' });

    const show = async (events: RrwebEvent[], at: number, sessionId: string) => {
      replayer = new Replayer(events, { root: el, mouseTail: false, skipInactive: false });
      const meta = replayer.getMetaData();
      replayer.pause(Math.max(0, Math.min(meta.totalTime, at - meta.startTime)));
      await nextFrame();
      await wait(200); // the page is rebuilt in the frame after the replayer is told where to stop
      if (ac.signal.aborted) return false;
      const iframe = replayer.wrapper?.querySelector('iframe') as HTMLIFrameElement | null;
      const viewport = events.find((e) => e.type === 4)?.data as { width?: number; height?: number } | undefined;
      const width = Number(iframe?.getAttribute('width')) || viewport?.width || 1280;
      let docHeight = 0;
      try {
        docHeight = iframe?.contentDocument?.documentElement?.scrollHeight ?? 0;
      } catch {
        docHeight = 0;
      }
      docHeight = Math.max(docHeight, Number(iframe?.getAttribute('height')) || 0, viewport?.height ?? 0);
      if (iframe) {
        iframe.setAttribute('height', String(docHeight)); // draw the whole page, not just the first screen
        iframe.style.height = `${docHeight}px`;
      }
      const fit = () => {
        const w = replayer?.wrapper;
        const scale = fitSnapshot(el.clientWidth, width).scale;
        if (w && scale > 0) {
          w.style.transformOrigin = 'top left';
          w.style.transform = `scale(${scale})`;
          w.style.height = `${docHeight}px`;
        }
      };
      fit();
      ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(fit) : undefined;
      ro?.observe(el);
      onStateRef.current({ status: 'ready', aspect: fitSnapshot(0, width, docHeight).aspect, sessionId });
      return true;
    };

    (async () => {
      for (const s of sessions.slice(0, SNAPSHOT_SESSIONS)) {
        if (ac.signal.aborted) return;
        try {
          const detail = await api.getSession(s.sessionId, ac.signal);
          const allowed = replayApps(detail.detailApps, detail.apps);
          for (const a of [app, ...allowed.filter((x) => x !== app)].filter((x) => allowed.includes(x))) {
            const chunks = await api.listReplay(s.sessionId, a, ac.signal);
            if (chunks.length === 0) continue;
            const parts = await Promise.all(chunks.map((c) => api.getReplayChunk(c, ac.signal)));
            const events = parts.flat().sort((x, y) => x.timestamp - y.timestamp);
            if (events.length < 2) continue;
            if (await show(events, s.lastAt, s.sessionId)) return;
          }
        } catch {
          if (ac.signal.aborted) return;
          // this session's recording is not usable; try the next one
        }
      }
      if (!ac.signal.aborted) onStateRef.current({ status: 'none' });
    })();

    return () => {
      ac.abort();
      ro?.disconnect();
      replayer?.destroy();
      el.replaceChildren();
    };
  }, [api, app, key]); // eslint-disable-line react-hooks/exhaustive-deps

  return <div ref={root} className="hm-snap" aria-hidden="true" />;
}
