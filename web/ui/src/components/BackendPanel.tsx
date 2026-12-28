import { useMemo, useState, type ReactNode } from 'react';
import type { SessionDetail, TimelineEvent } from '../api/types';
import { SLOW_API_MS } from '../lib/analytics';
import { catalogBadge, groupBackend, serviceKey, type AppGroup, type CatalogIndex } from '../lib/catalog';
import { callInfo, isServerSpan, percentile, type TimeRange } from '../lib/lanes';
import { hasNesting, nestSpans } from '../lib/spans';
import { AppPill } from './AppPill';
import { EventList } from './EventList';
import { BackendWaterfall } from './BackendWaterfall';

function Chip({ label, value, tone }: { label: string; value: ReactNode; tone: 'good' | 'poor' | 'warn' }) {
  return (
    <span className={`pill-stat ${tone === 'warn' ? 'poor' : tone}`}>
      <small>{label}</small>
      <b>{value}</b>
    </span>
  );
}

export interface BackendPanelProps {
  session: SessionDetail;
  /** Backend events (server spans, child spans, backend logs) in time order. */
  events: TimelineEvent[];
  originTs: number;
  /** The session's time range and the playhead, for the waterfall. */
  range: TimeRange;
  activeTs?: number;
  /** Navigation events, drawn on the waterfall as page lines. */
  navs?: TimelineEvent[];
  /** The API catalog; undefined while loading or when it could not be loaded. */
  catalog?: CatalogIndex;
  catalogFailed: boolean;
  /** Admins get a link to the API catalog page to map services. */
  canEdit?: boolean;
  selected?: TimelineEvent;
  followSelection: boolean;
  onPick: (e: TimelineEvent) => void;
  /** The event envelope, shown next to the list. */
  envelope: ReactNode;
}

const ALL = '';

/**
 * Backend spans with the app, team and category the API catalog assigns to each service. Group them by app or list them
 * flat, filter by app, team or category, and see at a glance which services the catalog does not know yet.
 * The catalog is display only: it never changes who can see a span.
 */
export function BackendPanel({ session, events, originTs, range, activeTs, navs, catalog, catalogFailed, canEdit = false, selected, followSelection, onPick, envelope }: BackendPanelProps) {
  const [view, setView] = useState<'waterfall' | 'list'>('waterfall');
  const [grouped, setGrouped] = useState(false);
  const [nest, setNest] = useState(true);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [app, setApp] = useState(ALL);
  const [team, setTeam] = useState(ALL);
  const [category, setCategory] = useState(ALL);

  const canNest = useMemo(() => hasNesting(events), [events]); // only viewers with detail see span ids and parents
  const servers = useMemo(() => events.filter(isServerSpan), [events]);
  const p95 = useMemo(() => percentile(servers.map((e) => e.durationMs ?? 0).sort((a, b) => a - b), 95), [servers]);
  const fivexx = servers.filter((e) => (callInfo(e).status ?? 0) >= 500 || e.severity === 'error').length;

  // Everything the filters can offer comes from the services in this session.
  const all = useMemo(() => groupBackend(events, catalog), [events, catalog]);
  const options = useMemo(() => {
    const uniq = (xs: Array<string | undefined>) => [...new Set(xs.filter((x): x is string => !!x))].sort((a, b) => a.localeCompare(b));
    return { teams: uniq(all.map((g) => g.team)), categories: uniq(all.map((g) => g.category)) };
  }, [all]);
  const unmapped = all.find((g) => g.unmapped);

  const visible = useMemo(
    () =>
      all.filter((g) => (app === ALL || g.key === app) && (team === ALL || g.team === team) && (category === ALL || g.category === category)),
    [all, app, team, category],
  );
  const flat = useMemo(() => {
    const keep = new Set(visible.flatMap((g) => g.events));
    return events.filter((e) => keep.has(e));
  }, [visible, events]);
  const filtered = app !== ALL || team !== ALL || category !== ALL;
  const badge = (e: TimelineEvent) => catalogBadge(e, catalog);

  const nested = nest && canNest;
  const toggle = (e: TimelineEvent) =>
    setCollapsed((c) => {
      const n = new Set(c);
      if (e.spanId) n.has(e.spanId) ? n.delete(e.spanId) : n.add(e.spanId);
      return n;
    });
  /** Lists size to their rows (up to `fit` pixels tall) when `fit` is given, so a collapsed group shrinks. */
  const list = (items: TimelineEvent[], fit?: number) => {
    const rows = nested ? nestSpans(items, collapsed) : undefined;
    const shown = rows ? rows.map((r) => r.event) : items;
    const info = rows ? new Map(rows.map((r) => [r.event, r])) : undefined;
    return (
      <EventList
        events={shown}
        originTs={originTs}
        detailApps={session.detailApps}
        sessionId={session.sessionId}
        username={session.username}
        selected={selected}
        followSelection={followSelection}
        empty="No backend spans match."
        onSelect={onPick}
        badge={badge}
        height={fit ? Math.min(fit, 62 * shown.length + 4) : undefined}
        hideSession
        icons
        nest={info ? { info: (e) => info.get(e), onToggle: toggle } : undefined}
      />
    );
  };

  return (
    <>
      <div className="stats">
        <Chip label="Server spans" value={servers.length} tone="good" />
        <Chip label="Server p95" value={servers.length ? `${Math.round(p95)} ms` : '—'} tone={p95 > SLOW_API_MS ? 'poor' : 'good'} />
        <Chip label="5xx" value={fivexx} tone={fivexx ? 'poor' : 'good'} />
        {catalog && <Chip label="Unmapped services" value={unmapped?.services.length ?? 0} tone={unmapped ? 'warn' : 'good'} />}
      </div>

      {catalogFailed && <p className="notice small">The API catalog could not be loaded, so apps and teams are not shown. Spans still work as before.</p>}

      <div className="backend-toolbar">
        <div className="seg" role="group" aria-label="Backend view">
          <button type="button" className={view === 'waterfall' ? 'on' : ''} aria-pressed={view === 'waterfall'} onClick={() => setView('waterfall')}>Waterfall</button>
          <button type="button" className={view === 'list' ? 'on' : ''} aria-pressed={view === 'list'} onClick={() => setView('list')}>List</button>
        </div>
        {view === 'list' && (
        <label className="switch">
          <input type="checkbox" checked={grouped} onChange={(e) => setGrouped(e.target.checked)} />
          <span className="switch-ui" aria-hidden="true" />
          Group by app
        </label>
        )}
        {canNest && (
          <>
            <label className="switch">
              <input type="checkbox" checked={nest} onChange={(e) => setNest(e.target.checked)} />
              <span className="switch-ui" aria-hidden="true" />
              Nest spans
            </label>
            {nest && (
              <>
                <button type="button" className="ghost" onClick={() => setCollapsed(new Set())}>Expand all</button>
                <button type="button" className="ghost" onClick={() => setCollapsed(new Set(nestSpans(events).filter((r) => r.children > 0 && r.event.spanId).map((r) => r.event.spanId!)))}>Collapse all</button>
              </>
            )}
          </>
        )}
        <label>
          App
          <select value={app} onChange={(e) => setApp(e.target.value)} aria-label="Filter by app">
            <option value={ALL}>All apps</option>
            {all.map((g) => (
              <option key={g.key} value={g.key}>
                {g.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Team
          <select value={team} onChange={(e) => setTeam(e.target.value)} aria-label="Filter by team" disabled={options.teams.length === 0}>
            <option value={ALL}>All teams</option>
            {options.teams.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
        </label>
        <label>
          Category
          <select value={category} onChange={(e) => setCategory(e.target.value)} aria-label="Filter by category" disabled={options.categories.length === 0}>
            <option value={ALL}>All categories</option>
            {options.categories.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </label>
        {filtered && (
          <button type="button" className="ghost" onClick={() => { setApp(ALL); setTeam(ALL); setCategory(ALL); }}>
            Clear filters
          </button>
        )}
      </div>

      <div className="inspect-grid">
        <div>
          {events.length === 0 ? (
            <p className="muted">No backend spans were captured for this session.</p>
          ) : visible.length === 0 ? (
            <p className="muted">Nothing matches these filters.</p>
          ) : view === 'waterfall' ? (
            <BackendWaterfall events={flat} range={range} selected={selected} activeTs={activeTs} navs={navs} nest={nested} collapsed={collapsed} onToggle={toggle} catalog={catalog} onSelect={onPick} />
          ) : grouped ? (
            <div className="app-groups">
              {visible.map((g, i) => (
                <AppGroupCard
                  key={g.key}
                  group={g}
                  defaultOpen={g.unmapped || i < 3}
                  count={g.events.length}
                  catalog={catalog}
                  canEdit={canEdit}
                >
                  {list(g.events, 280)}
                </AppGroupCard>
              ))}
            </div>
          ) : (
            list(flat)
          )}
        </div>
        {envelope}
      </div>
    </>
  );
}

interface CardProps {
  group: AppGroup;
  defaultOpen: boolean;
  count: number;
  catalog?: CatalogIndex;
  canEdit: boolean;
  children: ReactNode;
}

function AppGroupCard({ group: g, defaultOpen, count, catalog, canEdit, children }: CardProps) {
  return (
    <details className={`app-group${g.unmapped ? ' is-unmapped' : ''}`} open={defaultOpen}>
      <summary>
        {g.entry ? <AppPill entry={g.entry} className="app-name app-pill" stopClick={false} /> : <span className="app-name">{g.name}</span>}
        {g.appId && <span className="mono app-id">{g.appId}</span>}
        <span className="app-counts">
          {count} {count === 1 ? 'span' : 'spans'}
          {g.errors > 0 && <b className="bad"> · {g.errors} failed</b>}
        </span>
      </summary>
      <p className="app-services small muted">
        {g.unmapped ? 'No app in the catalog for: ' : 'Services: '}
        {g.services.map((s) => (
          <span key={s} className="svc-item">
            <span className="mono svc">{s}</span>
            {catalog?.get(serviceKey(s))?.apiUrl && <span className="mono svc-url" title="API URL, from the API catalog">{catalog.get(serviceKey(s))!.apiUrl}</span>}
            {canEdit && (
              <a className="link-btn" href={`#${g.unmapped ? '/catalog/new' : '/catalog/edit'}?service=${encodeURIComponent(s)}`} aria-label={`${g.unmapped ? 'Map' : 'Edit'} ${s} in the API catalog`}>
                {g.unmapped ? 'Map' : 'Edit'}
              </a>
            )}
          </span>
        ))}
      </p>
      {children}
    </details>
  );
}

