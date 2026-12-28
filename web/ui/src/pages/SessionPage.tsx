import { useCallback, useEffect, useMemo, useState } from 'react';
import { ApiError } from '../api/client';
import type { SessionDetail, TimelineEvent } from '../api/types';
import { BottomTabs } from '../components/BottomTabs';
import { PerformancePanel } from '../components/PerformancePanel';
import { PlayerConsole } from '../components/PlayerConsole';
import { SessionHeader } from '../components/SessionHeader';
import { useAuth } from '../auth';
import { CHECKOUT_APP } from '../config';
import { buildActivity, detectRageClicks, sessionInfo } from '../lib/activity';
import { canSeeDetail } from '../lib/access';
import { experienceScore, isLive, outcomeOf } from '../lib/analytics';
import { rangeOf, type SessionTab } from '../lib/lanes';
import { useAllEvents } from '../lib/useAllEvents';
import { useCatalog } from '../lib/useCatalog';

/**
 * One session: who and on what (header), the replay with its scrubber, layers and playback bar, and the tabs below it:
 * Events (the activity feed), Console, Network, Performance and Backend.
 */
export function SessionPage({ id }: { id: string }) {
  const { api, claims } = useAuth();
  const [session, setSession] = useState<SessionDetail | undefined>();
  const [error, setError] = useState('');
  const [activeTs, setActiveTs] = useState<number | undefined>();
  const [seek, setSeek] = useState<{ ts: number; n: number } | undefined>();
  // An explicit pick wins until the user plays or scrubs; then the selection follows the playhead again.
  const [picked, setPicked] = useState<TimelineEvent | undefined>();
  const [requestedTab, setRequestedTab] = useState<{ tab: SessionTab; n: number } | undefined>();
  const all = useAllEvents(api, id);
  const catalog = useCatalog(api);

  useEffect(() => {
    const ac = new AbortController();
    setSession(undefined);
    setError('');
    setPicked(undefined);
    api
      .getSession(id, ac.signal)
      .then(setSession)
      .catch((e: unknown) => {
        if ((e as Error).name !== 'AbortError') setError(e instanceof ApiError ? e.message : 'Could not load the session.');
      });
    return () => ac.abort();
  }, [api, id]);

  const jump = useCallback((e: TimelineEvent, tab?: SessionTab) => {
    setPicked(e);
    if (tab) setRequestedTab((p) => ({ tab, n: (p?.n ?? 0) + 1 }));
    setSeek((p) => ({ ts: e.ts, n: (p?.n ?? 0) + 1 }));
  }, []);
  const follow = useCallback(() => setPicked(undefined), []);

  const range = useMemo(() => rangeOf(all.events, session), [all.events, session]);
  const detailApps = session?.detailApps;
  // Rage clicks and the click trail need each click's selector, which is detail-tier.
  const rage = useMemo(() => detectRageClicks(all.events.filter((e) => canSeeDetail(detailApps ?? [], e.app))), [all.events, detailApps]);
  const activity = useMemo(() => buildActivity(all.events, detailApps ?? []), [all.events, detailApps]);
  const info = useMemo(() => sessionInfo(all.events.filter((e) => canSeeDetail(detailApps ?? [], e.app))), [all.events, detailApps]);

  if (error)
    return (
      <div>
        <p role="alert" className="error">{error}</p>
        <a href="#/sessions">Back to sessions</a>
      </div>
    );
  if (!session) return <p className="muted" aria-live="polite">Loading session…</p>;

  const outcome = outcomeOf(session, CHECKOUT_APP);

  return (
    <div>
      <a href="#/sessions" className="back-link">← All sessions</a>
      <SessionHeader session={session} outcome={outcome} score={experienceScore(session.stats)} info={info} live={isLive(session)} />

      {all.error && <p role="alert" className="error">{all.error}</p>}
      {all.loading ? (
        <p className="muted" aria-live="polite">Loading timeline…</p>
      ) : (
        <div className="session-main">
          <details className="panel perf-section" open>
            <summary>Performance</summary>
            <PerformancePanel events={all.events} originTs={range.start} onJump={jump} />
          </details>
          <PlayerConsole session={session} events={all.events} range={range} rage={rage} selected={picked} seek={seek} onTime={setActiveTs} onFollow={follow} onJump={jump} />
          <BottomTabs session={session} events={all.events} activity={activity} range={range} activeTs={activeTs} picked={picked} onPick={jump} requestedTab={requestedTab} catalog={catalog.index} catalogFailed={catalog.failed} canEdit={!!claims?.journey_admin} />
          {all.truncated && <p className="muted small">Showing the first part of a very long session.</p>}
        </div>
      )}
    </div>
  );
}
