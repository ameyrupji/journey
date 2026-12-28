import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ApiError } from '../api/client';
import type { HeatKind, Heatmap, PageStats } from '../api/types';
import { RangePicker } from '../components/RangePicker';
import { PageSnapshot, type SnapshotState } from '../components/PageSnapshot';
import { useAuth } from '../auth';
import { formatDateTime } from '../lib/format';
import { clickShare, downPct, foldHeight, heatColor, intensities, pageAspect, reachPct, spread } from '../lib/heatmap';
import { rangeParams, readRange } from '../lib/range';
import { useMicroAppState } from '../lib/microapp';
import { navigate } from '../lib/route';

const num = (n: number) => n.toLocaleString('en-US');
const KINDS: Array<{ id: HeatKind; label: string; hint: string }> = [
  { id: 'click', label: 'All clicks', hint: 'Every click on a link, button or other control' },
  { id: 'rage', label: 'Rage clicks', hint: 'The same element clicked three times or more in quick succession: people who are stuck or frustrated' },
  { id: 'dead', label: 'Dead clicks', hint: 'Clicks after which nothing happened: no change to the page, no new page, no request' },
];
type View = 'click' | 'scroll' | 'elements';
const VIEWS: Array<{ id: View; label: string }> = [
  { id: 'click', label: 'Click map' },
  { id: 'scroll', label: 'Scroll map' },
  { id: 'elements', label: 'Elements' },
];
const KIND_NOUN: Record<HeatKind, string> = { click: 'clicks', rage: 'rage clicks', dead: 'dead clicks' };

function Tile({ label, value, hint, tone }: { label: string; value: ReactNode; hint?: string; tone?: 'bad' }) {
  return (
    <article className="kpi">
      <small>{label}</small>
      <strong className={tone ? `tone-text-${tone}` : ''}>{value}</strong>
      {hint && <em>{hint}</em>}
    </article>
  );
}

/**
 * The map: the page behind (a recorded picture of it, if there is one) with the busiest spots coloured on top and the most-clicked
 * elements numbered, or each tenth of the page coloured by how many views reached it. One component for both, so switching between
 * them keeps the picture instead of loading it again.
 */
function HeatStage({ data, mode, showPage, snap, onSnap, active, onActive }: { data: Heatmap; mode: 'click' | 'scroll'; showPage: boolean; snap: SnapshotState; onSnap: (s: SnapshotState) => void; active?: string; onActive: (el?: string) => void }) {
  const { scroll } = data;
  // The stage is `aspect` page widths tall: the recorded page's own shape when there is a picture, else a typical visit's.
  const aspect = showPage && snap.status === 'ready' && snap.aspect ? snap.aspect : pageAspect(data.viewport);
  const rows = Math.max(1, Math.round(aspect * data.cols)); // square cells, so the grid is `cols` across and about aspect x cols down
  const cells = useMemo(() => intensities(spread(data.cells.filter((c) => c.y < rows), data.cols, rows)), [data.cells, data.cols, rows]);
  const screen = foldHeight(data.viewport); // where each following screen starts, in page widths from the top
  const folds = screen ? Array.from({ length: Math.min(12, Math.max(0, Math.ceil(aspect / screen) - 1)) }, (_, i) => screen * (i + 1)) : [];
  if (mode === 'click' && cells.length === 0) {
    return <p className="muted pad">No {KIND_NOUN[data.kind]} with a position were recorded for this page in these dates. Positions come from the Journey SDK with heat map support; older sessions have none.</p>;
  }
  if (mode === 'scroll' && scroll.views === 0) {
    return <p className="muted pad">No scroll depth has been recorded for this page yet. The Journey SDK reports it when someone leaves a page, so sessions recorded before it have none.</p>;
  }
  return (
    <div>
      {/* The frame sets the width. A percentage padding is worked out from the width of the box's parent, so the stage must be as wide as its parent or it comes out taller than its shape and everything placed on it by percent drifts. */}
      <div className="hm-frame">
      <div className="hm-stage" style={{ paddingBottom: `${aspect * 100}%` }} role="group" aria-label={mode === 'click' ? `${KIND_NOUN[data.kind]} map of ${data.route}` : `Scroll map of ${data.route}`}>
        {showPage && <PageSnapshot app={data.app} sessions={data.sessions} onState={onSnap} />}
        {mode === 'click' ? (
          <>
            <svg className="hm-svg" viewBox={`0 0 ${data.cols} ${rows}`} preserveAspectRatio="none" aria-hidden="true">
              <defs>
                <filter id="hm-blur" x="-10%" y="-10%" width="120%" height="120%">
                  <feGaussianBlur stdDeviation="0.7" />
                </filter>
              </defs>
              <g filter="url(#hm-blur)">
                {cells.map((c) => {
                  const col = heatColor(c.t);
                  return <rect key={`${c.x},${c.y}`} className="hm-cell" x={c.x} y={c.y} width={1} height={1} fill={col.fill} opacity={col.opacity} data-n={Math.round(c.n * 100) / 100} />;
                })}
              </g>
            </svg>
            {folds.map((f, i) => (
              <span key={i} className="hm-fold" style={{ top: `${downPct(f, aspect)}%` }}>
                screen {i + 2}
              </span>
            ))}
            {data.elements.slice(0, 10).map((e, i) => (
              <button
                key={e.element}
                type="button"
                className={`hm-bubble${active === e.element ? ' is-active' : ''}`}
                style={{ left: `${e.cx * 100}%`, top: `${downPct(e.cy, aspect)}%` }}
                aria-label={`${i + 1}: ${e.element}, ${num(data.kind === 'click' ? e.clicks : data.kind === 'rage' ? e.rage : e.dead)} ${KIND_NOUN[data.kind]}`}
                title={`${e.element}\n${num(e.clicks)} clicks · ${num(e.rage)} rage · ${num(e.dead)} dead`}
                onMouseEnter={() => onActive(e.element)}
                onMouseLeave={() => onActive(undefined)}
                onFocus={() => onActive(e.element)}
                onBlur={() => onActive(undefined)}
              >
                {i + 1}
              </button>
            ))}
          </>
        ) : (
          <>
            <svg className="hm-svg" viewBox="0 0 1 10" preserveAspectRatio="none" aria-hidden="true">
              {scroll.reach.map((n, i) => {
                const col = heatColor(n / scroll.views);
                return <rect key={i} x={0} y={i} width={1} height={1} fill={col.fill} opacity={col.opacity} />;
              })}
            </svg>
            {scroll.reach.map((_, i) => (
              <span key={i} className="hm-band-label" style={{ top: `${i * 10 + 5}%` }}>
                {reachPct(scroll, (i + 1) * 10)}% reach {(i + 1) * 10 === 100 ? 'the bottom' : `${(i + 1) * 10}%`}
              </span>
            ))}
            {scroll.foldPct > 0 && scroll.foldPct < 100 && (
              <span className="hm-fold hm-fold-main" style={{ top: `${scroll.foldPct}%` }}>
                typical fold
              </span>
            )}
          </>
        )}
      </div>
      </div>
      {mode === 'click' && (
        <div className="hm-legend" aria-hidden="true">
          <span>Fewer {KIND_NOUN[data.kind]}</span>
          <i className="hm-ramp" />
          <span>More</span>
        </div>
      )}
      {mode === 'scroll' && <p className="muted small hm-note">Based on {num(scroll.views)} page {scroll.views === 1 ? 'view' : 'views'}. Red is where almost everyone gets to, blue where almost no one does.</p>}
    </div>
  );
}

/** One line about where the picture behind the map came from. */
function SnapshotNote({ snap, showPage }: { snap: SnapshotState; showPage: boolean }) {
  if (!showPage) return <>Spots are placed on a blank page.</>;
  if (snap.status === 'loading') return <>Loading the page…</>;
  if (snap.status === 'ready') return <>The page behind the map is from a recording of session <span className="mono">{snap.sessionId?.slice(0, 8)}</span>, with text and inputs masked as in every replay. Its layout may differ a little from other visits.</>;
  return <>No recording of this page was available, so spots are placed on a blank page the shape of a typical visit.</>;
}

/** Adobe Activity Map style: each element ranked by its clicks and its share of all the clicks on the page. */
function Elements({ data, active, onActive }: { data: Heatmap; active?: string; onActive: (el?: string) => void }) {
  if (data.elements.length === 0) return <p className="muted pad">No {KIND_NOUN[data.kind]} on a named element in these dates.</p>;
  const top = Math.max(1, ...data.elements.map((e) => e.clicks));
  return (
    <div className="table-wrap">
      <table className="results pages-table" aria-label="Most clicked elements">
        <thead>
          <tr>
            <th scope="col">Rank</th>
            <th scope="col">Element</th>
            <th scope="col">Clicks</th>
            <th scope="col" title="Share of all the clicks on the page">Share of clicks</th>
            <th scope="col">Sessions</th>
            <th scope="col" title="Times it was clicked three or more times in quick succession">Rage clicks</th>
            <th scope="col" title="Times it was clicked and nothing happened">Dead clicks</th>
          </tr>
        </thead>
        <tbody>
          {data.elements.map((e, i) => (
            <tr key={e.element} className={active === e.element ? 'is-active' : undefined} onMouseEnter={() => onActive(e.element)} onMouseLeave={() => onActive(undefined)}>
              <td>{i + 1}</td>
              <th scope="row"><code className="mono el-path">{e.element}</code></th>
              <td>
                <span className="share"><span className="share-track" aria-hidden="true"><i style={{ width: `${(100 * e.clicks) / top}%` }} /></span> {num(e.clicks)}</span>
              </td>
              <td>{clickShare(e, data.totals.clicks) === undefined ? '—' : `${clickShare(e, data.totals.clicks)}%`}</td>
              <td>{num(e.sessions)}</td>
              <td className={e.rage ? 'error-text' : undefined}>{num(e.rage)}</td>
              <td className={e.dead ? 'error-text' : undefined}>{num(e.dead)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Heat maps: where people click and how far they scroll on one page, which elements get the clicks, and where they rage click or
 * click and nothing happens. Pick a page, a time range, a device or a browser, then open the sessions behind the map.
 * Needs access to the page's app, because elements and positions are detail data.
 */
export function HeatmapsPage({ params }: { params: URLSearchParams }) {
  const { api } = useAuth();
  const choice = readRange(params);
  const { range: rangeId, from, to } = choice;
  const kind: HeatKind = params.get('kind') === 'rage' ? 'rage' : params.get('kind') === 'dead' ? 'dead' : 'click';
  const view: View = params.get('view') === 'scroll' ? 'scroll' : params.get('view') === 'elements' ? 'elements' : 'click';
  const device = params.get('device') ?? '';
  const browser = params.get('browser') ?? '';
  const dates = useMemo(() => rangeParams(rangeId, from, to), [rangeId, from, to]);

  const [pages, setPages] = useState<PageStats[]>([]);
  const [pagesLoading, setPagesLoading] = useState(true);
  const [data, setData] = useState<Heatmap | undefined>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [locked, setLocked] = useState(false);
  const [active, setActive] = useState<string | undefined>();
  const [showPage, setShowPage] = useState(true);
  const [snap, setSnap] = useState<SnapshotState>({ status: 'loading' });

  const setParam = (patch: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) (v ? next.set(k, v) : next.delete(k));
    navigate(`/heatmaps?${next}`);
  };

  const menuApp = useMicroAppState().app; // the micro app picked in the left menu: only its pages are offered
  // The pages to pick from: the busiest ones in the range.
  useEffect(() => {
    const ac = new AbortController();
    setPagesLoading(true);
    api
      .getPages({ ...dates, ...(menuApp ? { app: menuApp } : {}) }, ac.signal)
      .then((r) => setPages(r.pages.slice(0, 100)))
      .catch((e: unknown) => {
        if ((e as Error).name !== 'AbortError') setError(e instanceof ApiError ? e.message : 'Could not load the pages.');
      })
      .finally(() => {
        if (!ac.signal.aborted) setPagesLoading(false);
      });
    return () => ac.abort();
  }, [api, dates, menuApp]);

  const app = params.get('app') ?? pages[0]?.app ?? '';
  const route = params.get('route') ?? pages[0]?.route ?? '';

  useEffect(() => {
    if (!app || !route) {
      setData(undefined);
      return;
    }
    const ac = new AbortController();
    setLoading(true);
    setError('');
    setLocked(false);
    api
      .getHeatmap({ app, route, ...dates, kind, ...(device ? { device } : {}), ...(browser ? { browser } : {}) }, ac.signal)
      .then(setData)
      .catch((e: unknown) => {
        if ((e as Error).name === 'AbortError') return;
        setData(undefined);
        if (e instanceof ApiError && e.status === 403) setLocked(true);
        else setError(e instanceof ApiError ? e.message : 'Could not load the heat map.');
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false);
      });
    return () => ac.abort();
  }, [api, app, route, dates, kind, device, browser]);

  const pageValue = `${app}\u0000${route}`;
  const options = useMemo(() => {
    // with a micro app picked in the menu every page is one of its own, so the name of the micro app would only repeat
    const name = (r: string, a: string) => (menuApp ? r : `${r} · ${a}`);
    const list = pages.map((p) => ({ value: `${p.app}\u0000${p.route}`, label: name(p.route ?? '', p.app) }));
    return app && route && !list.some((o) => o.value === pageValue) ? [{ value: pageValue, label: name(route, app) }, ...list] : list;
  }, [pages, app, route, pageValue, menuApp]);
  const kindInfo = KINDS.find((k) => k.id === kind)!;
  const t = data?.totals;
  const reach50 = data ? reachPct(data.scroll, 50) : undefined;

  return (
    <div>
      <div className="catalog-head">
        <div>
          <h1>Heat Maps</h1>
          <p className="muted small">Where people click and how far they scroll on a page, which elements get the clicks, and where they get stuck. Pick a page, then open the sessions behind it.</p>
        </div>
        <div className="hm-controls"><RangePicker value={choice} onChange={setParam} /></div>
      </div>

      <form className="filters-bar" role="search" aria-label="Heat map filters" onSubmit={(e) => e.preventDefault()}>
        <label className="grow">
          Page
          <select
            value={pageValue}
            aria-label="Page"
            disabled={pagesLoading && options.length === 0}
            onChange={(e) => {
              const [a, r] = e.target.value.split('\u0000');
              setParam({ app: a ?? '', route: r ?? '', device: '', browser: '' }); // a device or browser of one page may not exist on another
            }}
          >
            {options.length === 0 && <option value="">{pagesLoading ? 'Loading pages…' : 'No pages in these dates'}</option>}
            {options.map((o) => (
              <option key={o.value} value={o.value}>{o.label}</option>
            ))}
          </select>
        </label>
        <label>
          Device
          <select value={device} aria-label="Device" onChange={(e) => setParam({ device: e.target.value })}>
            <option value="">All devices</option>
            {[...(data?.devices ?? []).map((d) => d.name), ...(device && !(data?.devices ?? []).some((d) => d.name === device) ? [device] : [])].map((n) => (
              <option key={n} value={n}>{n}</option>
            ))}
          </select>
        </label>
        <label>
          Browser
          <select value={browser} aria-label="Browser" onChange={(e) => setParam({ browser: e.target.value })}>
            <option value="">All browsers</option>
            {[...(data?.browsers ?? []).map((d) => d.name), ...(browser && !(data?.browsers ?? []).some((d) => d.name === browser) ? [browser] : [])].map((n) => (
              <option key={n} value={n}>{n}</option>
            ))}
          </select>
        </label>
      </form>

      <div aria-live="polite">{error && <p role="alert" className="error">{error}</p>}</div>
      {locked && (
        <p className="notice small" role="status">
          <span aria-hidden="true">🔒</span> Heat maps show elements and click positions, which need access to the {app} app.
        </p>
      )}
      {!pagesLoading && options.length === 0 && !error && <p className="muted">No pages were viewed in these dates, so there is nothing to map.</p>}

      {data && t && (
        <>
          <section className="kpis" aria-label="Heat map totals">
            <Tile label="Page views" value={num(t.views)} hint={`${num(t.sessions)} ${t.sessions === 1 ? 'session' : 'sessions'}`} />
            <Tile label="Clicks" value={num(t.clicks)} hint="on this page" />
            <Tile label="Rage clicks" value={num(t.rage)} tone={t.rage ? 'bad' : undefined} hint="stuck or frustrated" />
            <Tile label="Dead clicks" value={num(t.dead)} tone={t.dead ? 'bad' : undefined} hint="nothing happened" />
            <Tile label="Scrolled past halfway" value={reach50 === undefined ? '—' : `${reach50}%`} hint={reach50 === undefined ? 'no scroll data yet' : `of ${num(data.scroll.views)} ${data.scroll.views === 1 ? 'view' : 'views'}`} />
          </section>

          <section className="panel table-card">
            <div className="hm-head">
              <div className="tabs" role="tablist" aria-label="Heat map view">
                {VIEWS.map((v) => (
                  <button key={v.id} type="button" role="tab" aria-selected={view === v.id} className={view === v.id ? 'on' : ''} onClick={() => setParam({ view: v.id === 'click' ? '' : v.id })}>
                    {v.label}
                  </button>
                ))}
              </div>
              {view !== 'elements' && (
                <label className="switch">
                  <input type="checkbox" checked={showPage} onChange={(e) => setShowPage(e.target.checked)} />
                  <span className="switch-ui" aria-hidden="true" />
                  Show the page behind the map
                </label>
              )}
              {view !== 'scroll' && (
                <div className="seg" role="group" aria-label="Show">
                  {KINDS.map((k) => (
                    <button key={k.id} type="button" className={kind === k.id ? 'on' : ''} aria-pressed={kind === k.id} title={k.hint} onClick={() => setParam({ kind: k.id === 'click' ? '' : k.id })}>
                      {k.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
            {loading && <p className="muted small" aria-live="polite">Updating…</p>}
            {view !== 'elements' && (
              <>
                <HeatStage data={data} mode={view === 'scroll' ? 'scroll' : 'click'} showPage={showPage} snap={snap} onSnap={setSnap} active={active} onActive={setActive} />
                <p className="muted small hm-note">
                  {view === 'click' && <>{kindInfo.hint}. </>}
                  <SnapshotNote snap={snap} showPage={showPage} />
                  {view === 'click' && <> Spots are placed as shares of the page, so visits on different screens line up. Numbered circles are the most-clicked elements; the table has the full list.</>}
                </p>
              </>
            )}
            {view !== 'scroll' && (
              <>
                <h2 className="sub-h">{view === 'click' ? 'Most clicked elements' : 'Elements'}</h2>
                <Elements data={data} active={active} onActive={setActive} />
              </>
            )}
          </section>

          <section className="panel table-card">
            <h2>Sessions behind this map</h2>
            <p className="muted small">The latest sessions with clicks on this page, those with rage and dead clicks first. Open one to watch what happened.</p>
            {data.sessions.length === 0 ? (
              <p className="muted pad">No sessions with clicks on this page in these dates.</p>
            ) : (
              <div className="table-wrap">
                <table className="results" aria-label="Sessions behind this heat map">
                  <thead>
                    <tr><th scope="col">Session</th><th scope="col">Last click</th><th scope="col">Clicks</th><th scope="col">Rage clicks</th><th scope="col">Dead clicks</th><th scope="col">Playback</th></tr>
                  </thead>
                  <tbody>
                    {data.sessions.map((s) => (
                      <tr key={s.sessionId}>
                        <th scope="row"><a href={`#/sessions/${encodeURIComponent(s.sessionId)}`}>{s.sessionId}</a></th>
                        <td>{formatDateTime(s.lastAt)}</td>
                        <td>{num(s.clicks)}</td>
                        <td className={s.rage ? 'error-text' : undefined}>{num(s.rage)}</td>
                        <td className={s.dead ? 'error-text' : undefined}>{num(s.dead)}</td>
                        <td><a href={`#/sessions/${encodeURIComponent(s.sessionId)}`} aria-label={`Play session ${s.sessionId}`}>▶ Play</a></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
