import { Replayer } from 'rrweb';
import 'rrweb/dist/style.css';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError } from '../api/client';
import type { RrwebEvent, SessionDetail, TimelineEvent } from '../api/types';
import { useAuth } from '../auth';
import { replayApps } from '../lib/access';
import type { RageClick } from '../lib/activity';
import { laneOf, tabForLane, type SessionTab, type TimeRange } from '../lib/lanes';
import { LayerTracks } from './LayerTracks';
import { TickBar } from './TickBar';

export interface PlayerConsoleProps {
  session: SessionDetail;
  events: TimelineEvent[];
  range: TimeRange;
  /** Rage clicks found in the session; a badge appears on the replay while one happens. */
  rage: RageClick[];
  selected?: TimelineEvent;
  /** Ask the player to jump to an absolute timestamp. `n` makes repeated seeks to the same ts fire. */
  seek?: { ts: number; n: number };
  /** Absolute player position, a few times per second. */
  onTime: (absoluteTs: number) => void;
  /** The user pressed play or dragged the scrubber: lists should follow the playhead again. */
  onFollow: () => void;
  /** Previous / next event buttons and dot clicks. */
  /** Select an event and seek to it; `tab` also opens that tab under the player. */
  onJump: (e: TimelineEvent, tab?: SessionTab) => void;
}

const SPEEDS = [1, 2, 4, 8, 16];
const TICK_MS = 100;

const clock = (ms: number) => {
  const t = Math.floor(Math.max(0, ms) / 100) / 10;
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${(t % 60).toFixed(1).padStart(4, '0')}`;
};

type Status = 'idle' | 'loading' | 'ready' | 'empty' | 'error';

/**
 * Replay stage, transport and swimlanes sharing one clock. With a replay the rrweb player is the clock; without one
 * (or without detail access) a virtual clock walks the event range so the timeline stays fully interactive.
 */
export function PlayerConsole({ session, events, range, rage, selected, seek, onTime, onFollow, onJump }: PlayerConsoleProps) {
  const { api } = useAuth();
  const apps = replayApps(session.detailApps, session.apps);
  const [app, setApp] = useState(apps[0] ?? '');
  const [replay, setReplay] = useState<RrwebEvent[] | undefined>();
  const [status, setStatus] = useState<Status>('idle');
  const [message, setMessage] = useState('');
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [now, setNow] = useState(0); // ms since origin
  const [skipInactive, setSkipInactive] = useState(true);
  const [scale, setScale] = useState(1);
  const skipRef = useRef(true);
  skipRef.current = skipInactive;
  const rootRef = useRef<HTMLDivElement>(null);
  const replayerRef = useRef<Replayer | undefined>(undefined);
  const triedRef = useRef<Set<string>>(new Set());
  // The app whose replay came back empty. `status` alone is not enough: it still says 'empty' for one render after the app
  // changes, and acting on that skipped over the next app.
  const emptyForRef = useRef('');
  const onTimeRef = useRef(onTime);
  onTimeRef.current = onTime;

  // Time domain: the replay when there is one, otherwise the event range.
  const [replayMeta, setReplayMeta] = useState<{ start: number; total: number } | undefined>();
  const origin = replayMeta?.start ?? range.start;
  const duration = Math.max(1, replayMeta?.total ?? range.end - range.start);
  const virtual = useRef({ base: 0, wall: 0 });

  // ---- load the replay chunks for the selected app (falls through to the next app when one has none) ----
  useEffect(() => {
    if (!app) return;
    const ac = new AbortController();
    setStatus('loading');
    setReplay(undefined);
    api
      .listReplay(session.sessionId, app, ac.signal)
      .then(async (chunks) => {
        if (chunks.length === 0) return [];
        const parts = await Promise.all(chunks.map((c) => api.getReplayChunk(c, ac.signal)));
        return parts.flat().sort((a, b) => a.timestamp - b.timestamp);
      })
      .then((all) => {
        if (all.length < 2) {
          emptyForRef.current = app;
          return setStatus('empty');
        }
        setReplay(all);
        setStatus('ready');
      })
      .catch((e: unknown) => {
        if ((e as Error).name === 'AbortError') return;
        setMessage(e instanceof ApiError ? e.message : 'Could not load the replay.');
        setStatus('error');
      });
    return () => ac.abort();
  }, [api, session.sessionId, app]);

  useEffect(() => {
    triedRef.current.add(app);
    if (status !== 'empty' || emptyForRef.current !== app) return;
    const next = apps.find((a) => !triedRef.current.has(a));
    if (next) setApp(next);
  }, [status, app, apps]);

  // ---- create the rrweb player ----
  useEffect(() => {
    const root = rootRef.current;
    if (!replay || !root) {
      setReplayMeta(undefined);
      return;
    }
    root.replaceChildren();
    const r = new Replayer(replay, { root, speed: 1, skipInactive: skipRef.current, mouseTail: true });
    replayerRef.current = r;
    const meta = r.getMetaData();
    setReplayMeta({ start: meta.startTime, total: Math.max(1, meta.totalTime) });
    setNow(0);
    setPlaying(false);

    const fit = () => {
      const w = r.wrapper;
      const first = replay.find((e) => e.type === 4)?.data as { width?: number; height?: number } | undefined;
      const width = first?.width ?? 800;
      const height = first?.height ?? 600;
      const scale = Math.min(1, root.clientWidth / width, 460 / height);
      if (w && scale > 0) {
        w.style.transformOrigin = 'top left';
        w.style.transform = `scale(${scale})`;
        root.style.height = `${Math.max(120, height * scale)}px`;
        setScale(scale);
      }
    };
    fit();
    r.on('resize', fit);
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(fit) : undefined;
    ro?.observe(root);
    r.on('finish', () => setPlaying(false));
    return () => {
      ro?.disconnect();
      r.destroy();
      replayerRef.current = undefined;
    };
  }, [replay]);

  // ---- the clock ----
  const current = useCallback((): number => {
    const r = replayerRef.current;
    if (r) return Math.max(0, Math.min(duration, r.getCurrentTime()));
    return Math.max(0, Math.min(duration, virtual.current.base + (playingRef.current ? (performance.now() - virtual.current.wall) * speedRef.current : 0)));
  }, [duration]);
  const playingRef = useRef(false);
  const speedRef = useRef(1);
  playingRef.current = playing;
  speedRef.current = speed;

  useEffect(() => {
    const id = window.setInterval(() => {
      const cur = current();
      if (!replayerRef.current && playingRef.current && cur >= duration) {
        virtual.current.base = duration;
        setPlaying(false);
      }
      setNow(cur);
      onTimeRef.current(origin + cur);
    }, TICK_MS);
    return () => window.clearInterval(id);
  }, [current, duration, origin]);

  const seekTo = useCallback(
    (ms: number, keepPlaying = playingRef.current) => {
      const t = Math.max(0, Math.min(duration, ms));
      const r = replayerRef.current;
      if (r) {
        if (keepPlaying) r.play(t);
        else r.pause(t);
      } else virtual.current = { base: t, wall: performance.now() };
      setNow(t);
      onTimeRef.current(origin + t);
    },
    [duration, origin],
  );

  // seek requests from the page (clicking an event or a waterfall row)
  useEffect(() => {
    if (seek) seekTo(seek.ts - origin);
    // only react to a new request
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seek?.n]);

  useEffect(() => {
    replayerRef.current?.setConfig({ skipInactive });
  }, [skipInactive, replay]);

  useEffect(() => {
    replayerRef.current?.setConfig({ speed });
    if (!replayerRef.current) virtual.current = { base: current(), wall: performance.now() };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [speed, replay]);

  const toggle = () => {
    const cur = current();
    if (playing) {
      const r = replayerRef.current;
      if (r) r.pause();
      else virtual.current = { base: cur, wall: performance.now() };
      setPlaying(false);
      return;
    }
    onFollow();
    const start = cur >= duration - 50 ? 0 : cur;
    const r = replayerRef.current;
    if (r) r.play(start);
    else virtual.current = { base: start, wall: performance.now() };
    setPlaying(true);
  };

  const step = (dir: -1 | 1) => {
    const abs = origin + current();
    const target = dir < 0 ? [...events].reverse().find((e) => e.ts < abs - 50) : events.find((e) => e.ts > abs + 50);
    if (target) onJump(target);
  };

  const activeTs = origin + now;
  const onScrub = useCallback(
    (ts: number) => {
      onFollow();
      seekTo(ts - origin);
    },
    [onFollow, seekTo, origin],
  );
  const noAccess = apps.length === 0;
  const stageVisible = status === 'ready';
  const note = useMemo(() => {
    if (noAccess) return 'Replay needs detail access to at least one app in this journey. You can still explore the timeline below.';
    if (status === 'empty') return 'No replay data was received for this session; the timeline is driven by the recorded events.';
    if (status === 'error') return message;
    if (status === 'loading') return 'Loading replay…';
    return '';
  }, [noAccess, status, message]);

  const liveRage = rage.find((r) => activeTs >= r.start - 300 && activeTs <= r.end + 2000);

  return (
    <section className="player" aria-label="Session player">
      <div className="frame">
        <div className="stage-wrap">
          <div ref={rootRef} className="replay-stage" aria-label="Session replay" hidden={!stageVisible} />
          {stageVisible && liveRage && (
            <span
              className="rage-badge"
              role="status"
              style={liveRage.x !== undefined && liveRage.y !== undefined ? { left: `${liveRage.x * scale}px`, top: `${liveRage.y * scale}px` } : undefined}
            >
              <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M9 1 3 9h4l-1 6 7-9H9z" /></svg>
              Rage click ×{liveRage.count}
            </span>
          )}
          {note && (
            <p className={`note-box${status === 'error' ? ' error' : ''}`} role={status === 'error' ? 'alert' : 'status'}>
              {noAccess && <span aria-hidden="true">🔒 </span>}
              {note}
            </p>
          )}
        </div>
      </div>

      <TickBar events={events} rage={rage} range={range} activeTs={activeTs} onSeek={onScrub} onPick={(e) => onJump(e, 'events')} />
      <LayerTracks events={events} range={range} activeTs={activeTs} selected={selected} onSelect={(e) => onJump(e, tabForLane(laneOf(e)))} onSeek={onScrub} />

      <div className="playbar">
        <div className="transport">
          <button type="button" className={`play-btn${playing ? ' playing' : ''}`} onClick={toggle} aria-pressed={playing} aria-label={playing ? 'Pause' : 'Play'}>
            <svg width="14" height="14" viewBox="0 0 14 14" fill="currentColor" aria-hidden="true">{playing ? <path d="M2 1h4v12H2zM8 1h4v12H8z" /> : <path d="M2 1v12l10-6z" />}</svg>
          </button>
          <span className="clock" aria-label="Playback time">
            {clock(now)} <i>/ {clock(duration)}</i>
          </span>
          <button type="button" className="icon-btn" aria-label="Previous event" onClick={() => step(-1)}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="2" y="2" width="2" height="12" /><path d="M14 2v12L5 8z" /></svg>
          </button>
          <button type="button" className="icon-btn" aria-label="Next event" onClick={() => step(1)}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="12" y="2" width="2" height="12" /><path d="M2 2v12l9-6z" /></svg>
          </button>
          <select value={speed} onChange={(e) => setSpeed(Number(e.target.value))} aria-label="Playback speed">
            {SPEEDS.map((s) => (
              <option key={s} value={s}>
                {s}×
              </option>
            ))}
          </select>
          <label className="switch">
            <input type="checkbox" checked={skipInactive} onChange={(e) => setSkipInactive(e.target.checked)} />
            <span className="switch-ui" aria-hidden="true" />
            Skip inactivity
          </label>
          {apps.length > 1 && (
            <select value={app} onChange={(e) => setApp(e.target.value)} aria-label="Replay app">
              {apps.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>
          )}
        </div>
      </div>
    </section>
  );
}
