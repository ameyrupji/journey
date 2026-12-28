package main

import (
	"context"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"time"
)

// Page analytics: what Google Analytics (Pages and screens: views, users, views per user, engagement time) and Adobe
// Analytics (page views, visits, entries, exits, bounce rate, time spent) report, plus the speed numbers developers
// want (load time p50 to p99, Core Web Vitals at p75). Everything is computed from skeleton fields only (type, name,
// severity, duration, route), so every signed-in user may see it, like the other session statistics.

// Event names the page numbers rely on.
const (
	evPageLoad  = "web.page_load"  // a full page load (the browser's load event)
	evRouteLoad = "web.route_load" // a client-side navigation, until the new view is ready
	evTTFB      = "web.ttfb"
	evFCP       = "web.fcp"
	evCLS       = "web.cls" // duration_ms holds the shift score times 1000
)

const (
	defaultPagesDay = 7
	maxPagesDay     = 90
	maxPageRows     = 500
)

// dist is the spread of one timing across many page views. N is the number of samples; the rest are 0 when N is 0.
type dist struct {
	N   uint64  `json:"n"`
	P50 float64 `json:"p50"`
	P75 float64 `json:"p75"`
	P95 float64 `json:"p95"`
	P99 float64 `json:"p99"`
}

// pageStats is one row: a page of an app, or (route empty) the whole app.
type pageStats struct {
	App   string `json:"app"`
	Route string `json:"route,omitempty"`
	Views uint64 `json:"views"`
	// Sessions with at least one view of the page (Adobe "visits", GA "sessions").
	Sessions      uint64  `json:"sessions"`
	Entries       uint64  `json:"entries"`  // sessions that started on the page
	Exits         uint64  `json:"exits"`    // sessions that ended on the page
	Bounces       uint64  `json:"bounces"`  // sessions that saw only this one page
	AvgTimeN      uint64  `json:"avgTimeN"` // views that had a next page, so a time on page
	AvgTimeMs     float64 `json:"avgTimeMs"`
	Load          dist    `json:"load"` // full loads and client-side navigations together
	TTFB          dist    `json:"ttfb"`
	FCP           dist    `json:"fcp"`
	LCP           dist    `json:"lcp"`
	CLS           dist    `json:"cls"`
	JSErrors      uint64  `json:"jsErrors"`
	ErrorSessions uint64  `json:"errorSessions"`
	APICalls      uint64  `json:"apiCalls"`
	APIErrors     uint64  `json:"apiErrors"`
	APIP95Ms      float64 `json:"apiP95Ms"`
	Clicks        uint64  `json:"clicks"`
}

// A gap of more than 30 minutes (1800000 ms) between two pages is not time on the page: analytics tools end a session
// after that much inactivity.
//
// flowSQL gives views, sessions, entries, exits, bounces and time on the page from the navigation events. The window
// functions look at the whole session (all apps), so an exit is the end of the session, not of one micro app.
const flowSQL = `SELECT %s, count() AS views, uniqExact(session_id) AS sessions,
  countIf(rn = 1) AS entries, countIf(rn = total) AS exits, countIf(total = 1) AS bounces,
  countIf(rn < total AND dwell >= 0 AND dwell <= ` + "1800000" + `) AS dwell_n,
  sumIf(dwell, rn < total AND dwell >= 0 AND dwell <= ` + "1800000" + `) AS dwell_sum
FROM (
  SELECT session_id, app, route,
    row_number() OVER (PARTITION BY session_id ORDER BY ts, event_id) AS rn,
    count() OVER (PARTITION BY session_id) AS total,
    toInt64(toUnixTimestamp64Milli(leadInFrame(ts) OVER (PARTITION BY session_id ORDER BY ts, event_id ROWS BETWEEN CURRENT ROW AND 1 FOLLOWING))) - toInt64(toUnixTimestamp64Milli(ts)) AS dwell
  FROM (
    SELECT session_id, event_id, any(app) AS app, any(route) AS route, min(ts) AS ts
    FROM (
      SELECT session_id, event_id, app, route, ts FROM events
      WHERE type = 'nav' AND route != '' AND ts >= fromUnixTimestamp64Milli(?) AND ts < fromUnixTimestamp64Milli(?)
    )
    GROUP BY session_id, event_id
  )
)
WHERE (? = '' OR app = ?) AND (? = '' OR route = ?)
%s
ORDER BY views DESC LIMIT ` + "500"

// metricsSQL gives the load times, vitals, errors and API calls attributed to a page (events carry the page route).
const metricsSQL = `SELECT %s,
  arrayMap(x -> toFloat64(x), quantilesTDigestIf(0.5, 0.75, 0.95, 0.99)(toFloat64(duration_ms), name IN ('` + evPageLoad + `', '` + evRouteLoad + `') AND duration_ms IS NOT NULL)) AS load_q,
  countIf(name IN ('` + evPageLoad + `', '` + evRouteLoad + `') AND duration_ms IS NOT NULL) AS load_n,
  arrayMap(x -> toFloat64(x), quantilesTDigestIf(0.5, 0.75, 0.95, 0.99)(toFloat64(duration_ms), name = '` + evTTFB + `' AND duration_ms IS NOT NULL)) AS ttfb_q,
  countIf(name = '` + evTTFB + `' AND duration_ms IS NOT NULL) AS ttfb_n,
  arrayMap(x -> toFloat64(x), quantilesTDigestIf(0.5, 0.75, 0.95, 0.99)(toFloat64(duration_ms), name = '` + evFCP + `' AND duration_ms IS NOT NULL)) AS fcp_q,
  countIf(name = '` + evFCP + `' AND duration_ms IS NOT NULL) AS fcp_n,
  arrayMap(x -> toFloat64(x), quantilesTDigestIf(0.5, 0.75, 0.95, 0.99)(toFloat64(duration_ms), name = '` + evLCP + `' AND duration_ms IS NOT NULL)) AS lcp_q,
  countIf(name = '` + evLCP + `' AND duration_ms IS NOT NULL) AS lcp_n,
  arrayMap(x -> toFloat64(x), quantilesTDigestIf(0.5, 0.75, 0.95, 0.99)(toFloat64(duration_ms) / 1000, name = '` + evCLS + `' AND duration_ms IS NOT NULL)) AS cls_q,
  countIf(name = '` + evCLS + `' AND duration_ms IS NOT NULL) AS cls_n,
  countIf(type = 'error') AS js_errors, uniqExactIf(session_id, type = 'error') AS error_sessions,
  countIf(name = '` + evAPICall + `') AS api_calls, countIf(name = '` + evAPICall + `' AND severity = 'error') AS api_errors,
  toFloat64(quantileTDigestIf(0.95)(toFloat64(ifNull(duration_ms, 0)), name = '` + evAPICall + `')) AS api_p95,
  countIf(type = 'ui' AND name = '` + evClick + `') AS clicks
FROM (
  SELECT d.session_id AS session_id, d.type AS type, d.name AS name, d.severity AS severity, d.duration_ms AS duration_ms,
    d.route AS route, if(pa.page_app != '', pa.page_app, d.app) AS app
  FROM (
    SELECT session_id, event_id, any(app) AS app, any(route) AS route, any(type) AS type, any(name) AS name, any(severity) AS severity, any(duration_ms) AS duration_ms
    FROM (
      SELECT session_id, event_id, app, route, type, name, severity, duration_ms FROM events
      WHERE route != '' AND type != 'nav' AND ts >= fromUnixTimestamp64Milli(?) AND ts < fromUnixTimestamp64Milli(?)
    )
    GROUP BY session_id, event_id
  ) AS d
  -- A page belongs to the app whose navigation shows it. An event's own app can differ (a request to another app's API is
  -- keyed to that app), so the page's app comes from its navigation events.
  LEFT JOIN (
    SELECT route, argMax(app, c) AS page_app FROM (
      SELECT route, app, count() AS c FROM events
      WHERE type = 'nav' AND route != '' AND ts >= fromUnixTimestamp64Milli(?) AND ts < fromUnixTimestamp64Milli(?)
      GROUP BY route, app
    ) GROUP BY route
  ) AS pa ON d.route = pa.route
)
WHERE (? = '' OR app = ?) AND (? = '' OR route = ?)
%s`

func finite(f float64) float64 {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return 0
	}
	return math.Round(f*1000) / 1000
}

func toDist(n uint64, q []float64) dist {
	if n == 0 || len(q) < 4 {
		return dist{}
	}
	return dist{N: n, P50: finite(q[0]), P75: finite(q[1]), P95: finite(q[2]), P99: finite(q[3])}
}

type pageKey struct{ app, route string }

// pageLevel is how rows are grouped: one per page of an app, one per app, or one for everything.
type pageLevel int

const (
	levelPage pageLevel = iota
	levelApp
	levelAll
)

// parts gives the SELECT keys and the GROUP BY clause. The keys are aliased (a_key, r_key) so the app filter in WHERE
// still means the app column, not a constant.
func (l pageLevel) parts() (keys, group string) {
	switch l {
	case levelPage:
		return "app AS a_key, route AS r_key", "GROUP BY app, route"
	case levelApp:
		return "app AS a_key, '' AS r_key", "GROUP BY app"
	}
	return "'' AS a_key, '' AS r_key", "" // no GROUP BY: one row over everything
}

// pageStatsFor loads the rows for a level, for the time range and an optional app.
func (s *Server) pageStatsFor(ctx context.Context, fromMs, toMs int64, app, route string, level pageLevel) ([]pageStats, error) {
	keys, group := level.parts()
	rows := map[pageKey]*pageStats{}
	order := []pageKey{}
	get := func(app, route string) *pageStats {
		k := pageKey{app, route}
		if r, ok := rows[k]; ok {
			return r
		}
		r := &pageStats{App: app, Route: route}
		rows[k] = r
		order = append(order, k)
		return r
	}

	fr, err := s.ch.Query(ctx, fmt.Sprintf(flowSQL, keys, group), fromMs, toMs, app, app, route, route)
	if err != nil {
		return nil, err
	}
	defer fr.Close()
	for fr.Next() {
		var a, route string
		var views, sessions, entries, exits, bounces, dwellN uint64
		var dwellSum int64
		if err := fr.Scan(&a, &route, &views, &sessions, &entries, &exits, &bounces, &dwellN, &dwellSum); err != nil {
			return nil, err
		}
		p := get(a, route)
		p.Views, p.Sessions, p.Entries, p.Exits, p.Bounces, p.AvgTimeN = views, sessions, entries, exits, bounces, dwellN
		if dwellN > 0 {
			p.AvgTimeMs = finite(float64(dwellSum) / float64(dwellN))
		}
	}
	if err := fr.Err(); err != nil {
		return nil, err
	}

	mr, err := s.ch.Query(ctx, fmt.Sprintf(metricsSQL, keys, group), fromMs, toMs, fromMs, toMs, app, app, route, route)
	if err != nil {
		return nil, err
	}
	defer mr.Close()
	for mr.Next() {
		var a, route string
		var loadQ, ttfbQ, fcpQ, lcpQ, clsQ []float64
		var loadN, ttfbN, fcpN, lcpN, clsN, jsErrors, errSessions, apiCalls, apiErrors, clicks uint64
		var apiP95 float64
		if err := mr.Scan(&a, &route, &loadQ, &loadN, &ttfbQ, &ttfbN, &fcpQ, &fcpN, &lcpQ, &lcpN, &clsQ, &clsN, &jsErrors, &errSessions, &apiCalls, &apiErrors, &apiP95, &clicks); err != nil {
			return nil, err
		}
		p := get(a, route)
		p.Load, p.TTFB, p.FCP, p.LCP, p.CLS = toDist(loadN, loadQ), toDist(ttfbN, ttfbQ), toDist(fcpN, fcpQ), toDist(lcpN, lcpQ), toDist(clsN, clsQ)
		p.JSErrors, p.ErrorSessions, p.APICalls, p.APIErrors, p.APIP95Ms, p.Clicks = jsErrors, errSessions, apiCalls, apiErrors, finite(apiP95), clicks
	}
	if err := mr.Err(); err != nil {
		return nil, err
	}

	out := make([]pageStats, 0, len(order))
	for _, k := range order {
		out = append(out, *rows[k])
	}
	sortPages(out)
	if len(out) > maxPageRows {
		out = out[:maxPageRows]
	}
	return out, nil
}

// pagesRange reads from and to (epoch ms) from the query: the last 7 days by default, at most 90 days. It returns a message
// for a range that is not allowed.
func pagesRange(q url.Values) (from, to int64, msg string) {
	const day = 24 * int64(time.Hour/time.Millisecond)
	now := time.Now().UnixMilli()
	to, from = now, now-defaultPagesDay*day
	if v, err := strconv.ParseInt(q.Get("to"), 10, 64); err == nil && v > 0 {
		to = v
	}
	if v, err := strconv.ParseInt(q.Get("from"), 10, 64); err == nil && v > 0 {
		from = v
	} else if q.Get("to") != "" {
		from = to - defaultPagesDay*day
	}
	if to <= from {
		return 0, 0, "to must be after from"
	}
	if to-from > maxPagesDay*day {
		return 0, 0, "the range is at most 90 days"
	}
	return from, to, ""
}

func (s *Server) listPages(w http.ResponseWriter, r *http.Request, _ principal) {
	q := r.URL.Query()
	from, to, msg := pagesRange(q)
	if msg != "" {
		writeErr(w, 400, msg)
		return
	}
	app := q.Get("app")
	if len(app) > 64 {
		writeErr(w, 400, "app is too long")
		return
	}
	pages, err := s.pageStatsFor(r.Context(), from, to, app, "", levelPage)
	if err != nil {
		s.log.Error("page stats", "err", err)
		writeErr(w, 500, "query failed")
		return
	}
	apps, err := s.pageStatsFor(r.Context(), from, to, app, "", levelApp)
	if err != nil {
		s.log.Error("app page stats", "err", err)
		writeErr(w, 500, "query failed")
		return
	}
	total, err := s.pageStatsFor(r.Context(), from, to, app, "", levelAll)
	if err != nil {
		s.log.Error("total page stats", "err", err)
		writeErr(w, 500, "query failed")
		return
	}
	resp := map[string]any{"from": from, "to": to, "pages": pages, "apps": apps}
	if len(total) > 0 {
		resp["total"] = total[0]
	}
	writeJSON(w, 200, resp)
}

// sortPages puts the busiest pages first; ties break by app and route so the order is stable.
func sortPages(p []pageStats) {
	sort.SliceStable(p, func(i, j int) bool {
		if p[i].Views != p[j].Views {
			return p[i].Views > p[j].Views
		}
		if p[i].App != p[j].App {
			return p[i].App < p[j].App
		}
		return p[i].Route < p[j].Route
	})
}
