import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { SessionDetail, TimelineEvent } from '../api/types';
import { canSeeDetail } from '../lib/access';
import { consoleEntries, type ActivityItem } from '../lib/activity';
import { SLOW_API_MS } from '../lib/analytics';
import type { CatalogIndex } from '../lib/catalog';
import { buildEnvelope, type SessionTab, indexAtOrBefore, isClientCall, isServerSpan, laneOf, relSeconds, type TimeRange } from '../lib/lanes';
import { ActivityFeed } from './ActivityFeed';
import { ApiWaterfall, buildRows } from './ApiWaterfall';
import { Drawer } from './Drawer';
import { NetworkDrawer } from './NetworkDrawer';
import { serviceInfo } from '../lib/serviceinfo';
import { BackendPanel } from './BackendPanel';
import { ConsolePanel } from './ConsolePanel';

type TabId = SessionTab;
const TABS: Array<{ id: TabId; label: string }> = [
  { id: 'events', label: 'Breadcrumbs' },
  { id: 'console', label: 'Console' },
  { id: 'network', label: 'Network' },
  { id: 'backend', label: 'Backend' },
];

function Chip({ label, value, tone }: { label: string; value: ReactNode; tone: 'good' | 'poor' }) {
  return (
    <span className={`pill-stat ${tone}`}>
      <small>{label}</small>
      <b>{value}</b>
    </span>
  );
}

export interface BottomTabsProps {
  session: SessionDetail;
  events: TimelineEvent[];
  /** The activity feed (see lib/activity), built once by the page. */
  activity: ActivityItem[];
  range: TimeRange;
  /** Absolute player position. */
  activeTs?: number;
  /** An explicit pick (clicked row, marker or item). Without one the selection follows the playhead. */
  picked?: TimelineEvent;
  onPick: (e: TimelineEvent) => void;
  /** The API catalog (apps, teams, categories per backend service); undefined while loading or when it failed. */
  catalog?: CatalogIndex;
  catalogFailed?: boolean;
  /** Admins get links to the API catalog page. */
  canEdit?: boolean;
  /** Switch to this tab (a timeline marker was clicked). `n` changes on every request, so the same tab can be asked for twice. */
  requestedTab?: { tab: SessionTab; n: number };
}

/** The granular details: breadcrumbs (the activity feed), console, network (browser and server side by side) and backend spans. */
export function BottomTabs({ session, events, activity, range, activeTs, picked, onPick: pickEvent, catalog, catalogFailed = false, canEdit = false, requestedTab }: BottomTabsProps) {
  const consoleLog = useMemo(() => consoleEntries(events), [events]);
  const [tab, setTab] = useState<TabId>('events');
  const [netFilter, setNetFilter] = useState<'all' | 'failed' | 'slow'>('all');

  const backend = useMemo(() => events.filter((e) => laneOf(e) === 'backend'), [events]);
  const st = session.stats;
  const calls = events.filter(isClientCall).length;
  const errorsInConsole = consoleLog.filter((c) => c.level === 'error').length;

  // The selection follows the playhead until the user picks something.
  const feedCurrent = useMemo(() => {
    if (activeTs === undefined) return undefined;
    let ev: TimelineEvent | undefined;
    for (const i of activity) {
      if (i.ts > activeTs) break;
      ev = i.event;
    }
    return ev;
  }, [activity, activeTs]);
  const backendCurrent = activeTs === undefined ? undefined : backend[indexAtOrBefore(backend, activeTs)];
  const selected = picked ?? (tab === 'backend' ? backendCurrent : feedCurrent);
  const envelope = useMemo(() => (selected ? buildEnvelope(selected, Math.max(0, events.indexOf(selected)), session) : undefined), [selected, events, session]);

  // Details slide in over the list when the user picks an event, and stay shut after Close until the next pick.
  const [closedFor, setClosedFor] = useState<TimelineEvent | undefined>();
  useEffect(() => {
    if (!requestedTab) return;
    setTab(requestedTab.tab);
    setClosedFor(undefined); // a marker click always opens the event's details
  }, [requestedTab]);
  // Every explicit pick reopens the flyout, even for the event that was just closed.
  const onPick = useCallback((e: TimelineEvent) => { setClosedFor(undefined); pickEvent(e); }, [pickEvent]);
  const closeDrawer = useCallback(() => setClosedFor(picked), [picked]);
  const [tall, setTall] = useState(false); // the panel has the height of the screen
  const section = useRef<HTMLElement>(null);
  const toggleTall = useCallback(() => setTall((t) => !t), []);
  useEffect(() => { if (tall) section.current?.scrollIntoView?.({ block: 'start', behavior: 'smooth' }); }, [tall]);
  const open = !!picked && closedFor !== picked;
  const netRow = useMemo(
    () => (picked && tab === 'network' ? buildRows(events).find((r) => r.event === picked || r.client === picked || r.server === picked) : undefined),
    [events, picked, tab],
  );

  // The browser call that started the selected backend span (same trace id), for the way back.
  const fromBrowser = useMemo(
    () => (selected?.traceId && laneOf(selected) === 'backend' ? events.find((c) => isClientCall(c) && c.traceId === selected.traceId) : undefined),
    [events, selected],
  );

  const drawer =
    open && tab === 'network' && netRow ? (
      <NetworkDrawer
        row={netRow}
        session={session}
        events={events}
        trace={netRow.client?.traceId ? backend.filter((b) => b.traceId === netRow.client!.traceId) : []}
        onOpenBackend={(sp) => { setTab('backend'); onPick(sp); }}
        onClose={closeDrawer}
      />
    ) : open && selected && envelope && (tab === 'events' || tab === 'backend') ? (
      <Drawer label="Event envelope" onClose={closeDrawer} title={<>Event envelope <span className="env-name mono">{isServerSpan(selected) ? 'trace' : selected.name}</span></>}>
        {canSeeDetail(session.detailApps, selected.app) && serviceInfo(selected).length > 0 && (
          <section className="service-info" aria-label="Service">
            <h4>Service</h4>
            <dl className="kv">
              {serviceInfo(selected).map(([k, v]) => (
                <div key={k}>
                  <dt>{k}</dt>
                  <dd className="mono">{v}</dd>
                </div>
              ))}
            </dl>
          </section>
        )}
        <pre className="envelope" aria-label="Event envelope JSON">{JSON.stringify(envelope, null, 2)}</pre>
        {!canSeeDetail(session.detailApps, selected.app) && <p className="notice small"><span aria-hidden="true">🔒</span> Detail for {selected.app} needs access to that app.</p>}
        {tab === 'backend' && fromBrowser && (
          <div className="trace-link">
            <button type="button" className="ghost" onClick={() => { setTab('network'); onPick(fromBrowser); }}>← View the browser request</button>
          </div>
        )}
      </Drawer>
    ) : null;

  return (
    <section ref={section} className={`panel bottom-tabs${tall ? ' tall' : ''}`} aria-label="Session details">
      <div className="tab-row">
        <div className="tabs" role="tablist" aria-label="Event source">
          {TABS.map((t) => (
            <button key={t.id} type="button" role="tab" aria-selected={t.id === tab} className={t.id === tab ? 'on' : ''} onClick={() => setTab(t.id)}>
              {t.label}
              {t.id === 'console' && errorsInConsole > 0 && <span className="count count-error">{errorsInConsole}</span>}
            </button>
          ))}
        </div>
        <div className="tab-end">
          <p className="tab-hint">@ {relSeconds((activeTs ?? range.start) - range.start)}</p>
          <button type="button" className="ghost drawer-close tall-btn" onClick={toggleTall} aria-pressed={tall} aria-label={tall ? 'Make the session details shorter' : 'Make the session details taller'} title={tall ? 'Shorter' : 'Taller: use the height of the screen'}>
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
              {tall ? (
                <path d="M3 6.5h10M3 9.5h10M8 6.5V2.5M5.8 4.7 8 6.9l2.2-2.2M8 9.5v4M5.8 11.3 8 9.1l2.2 2.2" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              ) : (
                <path d="M8 6.5V2M5.8 4.2 8 2l2.2 2.2M8 9.5V14M5.8 11.8 8 14l2.2-2.2M3 8h10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              )}
            </svg>
          </button>
        </div>
      </div>

      {tab === 'events' && (
        <div className="inspect-grid">
          <ActivityFeed items={activity} originTs={range.start} activeTs={activeTs} picked={picked} onJump={onPick} />
        </div>
      )}

      {tab === 'console' && <ConsolePanel entries={consoleLog} originTs={range.start} detailApps={session.detailApps} activeTs={activeTs} onJump={onPick} />}

      {tab === 'network' && (
        <>
          <div className="stats">
            <Chip label="Calls" value={calls} tone="good" />
            <Chip label="API p95 (browser)" value={st?.apiCalls ? `${st.apiP95Ms} ms` : '—'} tone={(st?.apiP95Ms ?? 0) > SLOW_API_MS ? 'poor' : 'good'} />
            <Chip label="Failed calls" value={st?.apiErrors ?? '—'} tone={st?.apiErrors ? 'poor' : 'good'} />
            <div className="pills" role="group" aria-label="Network filter">
              {(['all', 'failed', 'slow'] as const).map((f) => (
                <button key={f} type="button" className={netFilter === f ? 'on' : ''} aria-pressed={netFilter === f} onClick={() => setNetFilter(f)}>
                  {f === 'all' ? 'All' : f === 'failed' ? 'Failed' : 'Slow'}
                </button>
              ))}
            </div>
          </div>
          <ApiWaterfall events={events} range={range} selected={selected} activeTs={activeTs} onSelect={onPick} filter={netFilter} catalog={catalog} embedded />
        </>
      )}

      {tab === 'backend' && (
        <BackendPanel
          session={session}
          events={backend}
          originTs={range.start}
          range={range}
          activeTs={activeTs}
          navs={events.filter((e) => e.type === 'nav')}
          catalog={catalog}
          catalogFailed={catalogFailed}
          canEdit={canEdit}
          selected={selected}
          followSelection={picked === undefined}
          onPick={onPick}
          envelope={null}
        />
      )}
      {drawer}
    </section>
  );
}
