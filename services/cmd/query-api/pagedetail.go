package main

import (
	"context"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

// One page, in depth: its numbers, the sessions that viewed it, where the time goes (load phases, slow API calls, long
// tasks) and how it does by browser, device type and operating system. The page's own numbers, its sessions and the
// long-task count come from skeleton fields, so everyone signed in sees them. The API calls and the browser, device and OS
// breakdowns and the slow-rendering elements read attrs (the request path, the session.start facts, the element), which are detail data, so they need access to the page's app.

const (
	defaultSessionsPage = 10 // sessions shown first; the rest load on request, so a page with many errors stays quick to open
	maxSessionsPage     = 50
	maxSessionsOffset   = 100000
	maxDetailAPIs       = 15
)

type pageSession struct {
	SessionID string `json:"sessionId"`
	ViewedAt  int64  `json:"viewedAt"`
	// LoadMs is the longest load time recorded on the page in this session (0 when none was); LoadN says whether there was one.
	LoadMs    float64 `json:"loadMs"`
	LoadN     uint64  `json:"loadN"`
	JSErrors  uint64  `json:"jsErrors"`
	APIFailed uint64  `json:"apiFailed"`
	Browser   string  `json:"browser,omitempty"`
	Device    string  `json:"device,omitempty"`
}

type dimRow struct {
	Name          string `json:"name"`
	Sessions      uint64 `json:"sessions"`
	Views         uint64 `json:"views"`
	Load          dist   `json:"load"`
	LCP           dist   `json:"lcp"`
	ErrorSessions uint64 `json:"errorSessions"`
	APICalls      uint64 `json:"apiCalls"`
	APIErrors     uint64 `json:"apiErrors"`
}

type apiRow struct {
	Method  string  `json:"method"`
	Path    string  `json:"path"`
	Calls   uint64  `json:"calls"`
	Errors  uint64  `json:"errors"`
	P50Ms   float64 `json:"p50Ms"`
	P95Ms   float64 `json:"p95Ms"`
	TotalMs float64 `json:"totalMs"` // all the time spent in the call on this page: how much it matters overall
}

// elementRow is a DOM element that was the largest paint (LCP) on the page: the thing the page was waiting to draw.
type elementRow struct {
	Element string  `json:"element"` // a short path such as "main#app > section.hero > img.banner"
	Tag     string  `json:"tag"`
	URL     string  `json:"url,omitempty"` // the image it showed, without its query string
	Count   uint64  `json:"count"`         // times it was the largest paint
	Slow    uint64  `json:"slow"`          // of those, how many took longer than 2.5 s (Google: needs work)
	P50Ms   float64 `json:"p50Ms"`
	P75Ms   float64 `json:"p75Ms"`
	P95Ms   float64 `json:"p95Ms"`
}

// shiftRow is an element that moved and so caused the page's biggest layout shift.
type shiftRow struct {
	Element string  `json:"element"`
	Count   uint64  `json:"count"`
	P75     float64 `json:"p75"`   // shift score, not milliseconds
	Worst   float64 `json:"worst"` // the biggest shift it caused
}

type longTasks struct {
	Count    uint64  `json:"count"`
	Sessions uint64  `json:"sessions"`
	TotalMs  float64 `json:"totalMs"`
	P95Ms    float64 `json:"p95Ms"`
}

// pageSessionsSQL are the sessions that viewed the page (by their navigation events) in the range.
const pageSessionsSQL = `SELECT session_id FROM events WHERE type = 'nav' AND app = ? AND route = ? AND ts >= fromUnixTimestamp64Milli(?) AND ts < fromUnixTimestamp64Milli(?)`

// sessionsFrom joins each session that viewed the page to what happened on the page in it. Its placeholders: app, route, from, to, route, from, to.
const sessionsFrom = `FROM (
  SELECT session_id, toInt64(min(toUnixTimestamp64Milli(ts))) AS viewed FROM events
  WHERE type = 'nav' AND app = ? AND route = ? AND ts >= fromUnixTimestamp64Milli(?) AND ts < fromUnixTimestamp64Milli(?)
  GROUP BY session_id
) AS v
LEFT JOIN (
  SELECT session_id,
    toFloat64(maxIf(ifNull(duration_ms, 0), name IN ('` + evPageLoad + `', '` + evRouteLoad + `'))) AS load_ms,
    uniqExactIf(event_id, name IN ('` + evPageLoad + `', '` + evRouteLoad + `') AND duration_ms IS NOT NULL) AS load_n,
    uniqExactIf(event_id, type = 'error') AS js_errors,
    uniqExactIf(event_id, name = '` + evAPICall + `' AND severity = 'error') AS api_failed
  FROM events WHERE route = ? AND type != 'nav' AND ts >= fromUnixTimestamp64Milli(?) AND ts < fromUnixTimestamp64Milli(?)
  GROUP BY session_id
) AS m ON v.session_id = m.session_id`

const hasErrors = `(ifNull(m.js_errors, 0) + ifNull(m.api_failed, 0) > 0)`

// The sessions with errors come first, then the newest. The extra args are: errors only (0 or 1), limit, offset.
const detailSessionsSQL = `SELECT v.session_id, v.viewed, ifNull(m.load_ms, 0), ifNull(m.load_n, 0), ifNull(m.js_errors, 0), ifNull(m.api_failed, 0) ` + sessionsFrom + `
WHERE (? = 0 OR ` + hasErrors + `)
ORDER BY ` + hasErrors + ` DESC, v.viewed DESC, v.session_id
LIMIT ? OFFSET ?`

const detailSessionCountsSQL = `SELECT count(), countIf(` + hasErrors + `) ` + sessionsFrom

const sessionFactsSQL = `SELECT session_id, any(JSONExtractString(attrs, 'browser')), any(JSONExtractString(attrs, 'device'))
FROM events WHERE type = 'ui' AND name = 'session.start' AND session_id IN ? GROUP BY session_id`

// dimSQL groups the page's events by a session fact (browser, device or os, from session.start). %s is the fact's JSON key.
const dimSQL = `SELECT dim, uniqExact(session_id) AS sessions, uniqExactIf(event_id, type = 'nav' AND app = ?) AS views,
  arrayMap(x -> toFloat64(x), quantilesTDigestIf(0.5, 0.75, 0.95, 0.99)(toFloat64(duration_ms), name IN ('` + evPageLoad + `', '` + evRouteLoad + `') AND duration_ms IS NOT NULL)) AS load_q,
  countIf(name IN ('` + evPageLoad + `', '` + evRouteLoad + `') AND duration_ms IS NOT NULL) AS load_n,
  arrayMap(x -> toFloat64(x), quantilesTDigestIf(0.5, 0.75, 0.95, 0.99)(toFloat64(duration_ms), name = '` + evLCP + `' AND duration_ms IS NOT NULL)) AS lcp_q,
  countIf(name = '` + evLCP + `' AND duration_ms IS NOT NULL) AS lcp_n,
  uniqExactIf(session_id, type = 'error') AS error_sessions,
  countIf(name = '` + evAPICall + `') AS api_calls, countIf(name = '` + evAPICall + `' AND severity = 'error') AS api_errors
FROM (
  SELECT e.session_id AS session_id, e.event_id AS event_id, e.type AS type, e.name AS name, e.severity AS severity, e.duration_ms AS duration_ms, e.app AS app,
    if(s.fact != '', s.fact, 'Unknown') AS dim
  FROM (
    SELECT session_id, event_id, any(type) AS type, any(name) AS name, any(severity) AS severity, any(duration_ms) AS duration_ms, any(app) AS app
    FROM (
      SELECT session_id, event_id, type, name, severity, duration_ms, app FROM events
      WHERE route = ? AND ts >= fromUnixTimestamp64Milli(?) AND ts < fromUnixTimestamp64Milli(?) AND session_id IN (` + pageSessionsSQL + `)
    )
    GROUP BY session_id, event_id
  ) AS e
  LEFT JOIN (
    SELECT session_id, any(JSONExtractString(attrs, '%s')) AS fact FROM events
    WHERE type = 'ui' AND name = 'session.start' AND session_id IN (` + pageSessionsSQL + `)
    GROUP BY session_id
  ) AS s ON e.session_id = s.session_id
)
GROUP BY dim ORDER BY sessions DESC, dim LIMIT 12`

const detailAPIsSQL = `SELECT JSONExtractString(attrs, 'method') AS m, JSONExtractString(attrs, 'path') AS p, count() AS calls, countIf(severity = 'error') AS errs,
  toFloat64(quantileTDigest(0.5)(toFloat64(ifNull(duration_ms, 0)))) AS p50, toFloat64(quantileTDigest(0.95)(toFloat64(ifNull(duration_ms, 0)))) AS p95,
  toFloat64(sum(ifNull(duration_ms, 0))) AS total
FROM (
  SELECT event_id, any(attrs) AS attrs, any(severity) AS severity, any(duration_ms) AS duration_ms FROM (
    SELECT event_id, attrs, severity, duration_ms FROM events
    WHERE name = '` + evAPICall + `' AND route = ? AND ts >= fromUnixTimestamp64Milli(?) AND ts < fromUnixTimestamp64Milli(?) AND session_id IN (` + pageSessionsSQL + `)
  ) GROUP BY event_id
)
GROUP BY m, p ORDER BY p95 DESC, calls DESC LIMIT ` + "15"

// slowLCPMs is where Google rates LCP "needs work".
const slowLCPMs = "2500"

const detailElementsSQL = `SELECT el, any(tag), any(img), count(), countIf(d > ` + slowLCPMs + `),
  toFloat64(quantileTDigest(0.5)(d)), toFloat64(quantileTDigest(0.75)(d)), toFloat64(quantileTDigest(0.95)(d))
FROM (
  SELECT event_id, any(JSONExtractString(attrs, 'element')) AS el, any(JSONExtractString(attrs, 'elementTag')) AS tag, any(JSONExtractString(attrs, 'lcpUrl')) AS img,
    toFloat64(any(ifNull(duration_ms, 0))) AS d
  FROM (
    SELECT event_id, attrs, duration_ms FROM events
    WHERE name = '` + evLCP + `' AND route = ? AND ts >= fromUnixTimestamp64Milli(?) AND ts < fromUnixTimestamp64Milli(?) AND session_id IN (` + pageSessionsSQL + `)
  ) GROUP BY event_id
)
WHERE el != '' GROUP BY el ORDER BY countIf(d > ` + slowLCPMs + `) DESC, count() DESC, el LIMIT 10`

const detailShiftsSQL = `SELECT el, count(), toFloat64(quantileTDigest(0.75)(score)), toFloat64(max(score))
FROM (
  SELECT event_id, any(JSONExtractString(attrs, 'shiftElement')) AS el, toFloat64(any(ifNull(duration_ms, 0))) / 1000 AS score
  FROM (
    SELECT event_id, attrs, duration_ms FROM events
    WHERE name = '` + evCLS + `' AND route = ? AND ts >= fromUnixTimestamp64Milli(?) AND ts < fromUnixTimestamp64Milli(?) AND session_id IN (` + pageSessionsSQL + `)
  ) GROUP BY event_id
)
WHERE el != '' GROUP BY el ORDER BY max(score) DESC, count() DESC, el LIMIT 10`

const detailLongTasksSQL = `SELECT count(), uniqExact(session_id), toFloat64(sum(ifNull(duration_ms, 0))), toFloat64(quantileTDigest(0.95)(toFloat64(ifNull(duration_ms, 0))))
FROM (
  SELECT event_id, any(session_id) AS session_id, any(duration_ms) AS duration_ms FROM (
    SELECT event_id, session_id, duration_ms FROM events
    WHERE name = 'web.longtask' AND route = ? AND ts >= fromUnixTimestamp64Milli(?) AND ts < fromUnixTimestamp64Milli(?) AND session_id IN (` + pageSessionsSQL + `)
  ) GROUP BY event_id
)`

func clean(f float64) float64 {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return 0
	}
	return math.Round(f*10) / 10
}

// validPageRoute accepts a plain path: it starts with "/", has no query, fragment or space, and is short.
func validPageRoute(r string) bool {
	return r != "" && len(r) <= 200 && r[0] == '/' && !strings.HasPrefix(r, "//") && !strings.ContainsAny(r, "?# \t\r\n")
}

// sessionPaging is which slice of a page's sessions to return.
type sessionPaging struct {
	Limit      int
	Offset     int
	ErrorsOnly bool
}

// parseSessionPaging reads limit (default 10, at most 50), offset and errors=1 from the query.
func parseSessionPaging(q url.Values) sessionPaging {
	p := sessionPaging{Limit: defaultSessionsPage}
	if v, err := strconv.Atoi(q.Get("limit")); err == nil && v > 0 {
		p.Limit = min(v, maxSessionsPage)
	}
	if v, err := strconv.Atoi(q.Get("offset")); err == nil && v > 0 {
		p.Offset = min(v, maxSessionsOffset)
	}
	p.ErrorsOnly = q.Get("errors") == "1"
	return p
}

// sessionCounts is how many sessions viewed the page, and how many of them had an error or a failed call on it.
func (s *Server) sessionCounts(ctx context.Context, app, route string, from, to int64) (total, withErrors uint64, err error) {
	err = s.ch.QueryRow(ctx, detailSessionCountsSQL, app, route, from, to, route, from, to).Scan(&total, &withErrors)
	return
}

func (s *Server) detailSessions(ctx context.Context, app, route string, from, to int64, pg sessionPaging, withFacts bool) ([]pageSession, error) {
	errorsOnly := 0
	if pg.ErrorsOnly {
		errorsOnly = 1
	}
	rows, err := s.ch.Query(ctx, detailSessionsSQL, app, route, from, to, route, from, to, errorsOnly, pg.Limit, pg.Offset)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []pageSession{}
	ids := []string{}
	for rows.Next() {
		var ps pageSession
		if err := rows.Scan(&ps.SessionID, &ps.ViewedAt, &ps.LoadMs, &ps.LoadN, &ps.JSErrors, &ps.APIFailed); err != nil {
			return nil, err
		}
		ps.LoadMs = clean(ps.LoadMs)
		out = append(out, ps)
		ids = append(ids, ps.SessionID)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if !withFacts || len(ids) == 0 {
		return out, nil
	}
	fr, err := s.ch.Query(ctx, sessionFactsSQL, ids)
	if err != nil {
		return nil, err
	}
	defer fr.Close()
	facts := map[string][2]string{}
	for fr.Next() {
		var id, browser, device string
		if err := fr.Scan(&id, &browser, &device); err != nil {
			return nil, err
		}
		facts[id] = [2]string{browser, device}
	}
	if err := fr.Err(); err != nil {
		return nil, err
	}
	for i := range out {
		f := facts[out[i].SessionID]
		out[i].Browser, out[i].Device = f[0], f[1]
	}
	return out, nil
}

// detailDim groups the page by one session fact ("browser", "device" or "os").
func (s *Server) detailDim(ctx context.Context, app, route string, from, to int64, key string) ([]dimRow, error) {
	args := []any{app, route, from, to, app, route, from, to, app, route, from, to}
	rows, err := s.ch.Query(ctx, fmt.Sprintf(dimSQL, key), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []dimRow{}
	for rows.Next() {
		var d dimRow
		var loadQ, lcpQ []float64
		var loadN, lcpN uint64
		if err := rows.Scan(&d.Name, &d.Sessions, &d.Views, &loadQ, &loadN, &lcpQ, &lcpN, &d.ErrorSessions, &d.APICalls, &d.APIErrors); err != nil {
			return nil, err
		}
		d.Load, d.LCP = toDist(loadN, loadQ), toDist(lcpN, lcpQ)
		out = append(out, d)
	}
	return out, rows.Err()
}

func (s *Server) detailAPIs(ctx context.Context, app, route string, from, to int64) ([]apiRow, error) {
	rows, err := s.ch.Query(ctx, detailAPIsSQL, route, from, to, app, route, from, to)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []apiRow{}
	for rows.Next() {
		var a apiRow
		if err := rows.Scan(&a.Method, &a.Path, &a.Calls, &a.Errors, &a.P50Ms, &a.P95Ms, &a.TotalMs); err != nil {
			return nil, err
		}
		a.P50Ms, a.P95Ms, a.TotalMs = clean(a.P50Ms), clean(a.P95Ms), clean(a.TotalMs)
		out = append(out, a)
	}
	return out, rows.Err()
}

func (s *Server) detailElements(ctx context.Context, app, route string, from, to int64) ([]elementRow, error) {
	rows, err := s.ch.Query(ctx, detailElementsSQL, route, from, to, app, route, from, to)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []elementRow{}
	for rows.Next() {
		var e elementRow
		if err := rows.Scan(&e.Element, &e.Tag, &e.URL, &e.Count, &e.Slow, &e.P50Ms, &e.P75Ms, &e.P95Ms); err != nil {
			return nil, err
		}
		e.P50Ms, e.P75Ms, e.P95Ms = clean(e.P50Ms), clean(e.P75Ms), clean(e.P95Ms)
		out = append(out, e)
	}
	return out, rows.Err()
}

func (s *Server) detailShifts(ctx context.Context, app, route string, from, to int64) ([]shiftRow, error) {
	rows, err := s.ch.Query(ctx, detailShiftsSQL, route, from, to, app, route, from, to)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []shiftRow{}
	for rows.Next() {
		var x shiftRow
		if err := rows.Scan(&x.Element, &x.Count, &x.P75, &x.Worst); err != nil {
			return nil, err
		}
		x.P75, x.Worst = math.Round(clean2(x.P75)*1000)/1000, math.Round(clean2(x.Worst)*1000)/1000
		out = append(out, x)
	}
	return out, rows.Err()
}

// clean2 zeroes NaN and Inf without rounding (a layout-shift score needs three places, not one).
func clean2(f float64) float64 {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return 0
	}
	return f
}

// GET /v1/pages/detail?app=&route=&from=&to=
func (s *Server) pageDetail(w http.ResponseWriter, r *http.Request, p principal) {
	q := r.URL.Query()
	from, to, msg := pagesRange(q)
	if msg != "" {
		writeErr(w, 400, msg)
		return
	}
	app, route := q.Get("app"), q.Get("route")
	if app == "" || len(app) > 64 || !validPageRoute(route) {
		writeErr(w, 400, "app and route are required, and route must be a plain path")
		return
	}
	ctx := r.Context()
	fail := func(what string, err error) {
		s.log.Error("page detail "+what, "err", err)
		writeErr(w, 500, "query failed")
	}

	rows, err := s.pageStatsFor(ctx, from, to, app, route, levelPage)
	if err != nil {
		fail("stats", err)
		return
	}
	var page *pageStats
	for i := range rows {
		if rows[i].App == app && rows[i].Route == route {
			page = &rows[i]
		}
	}
	if page == nil {
		writeErr(w, 404, "no views of this page in these dates")
		return
	}
	detail := p.access.Allows(app)
	sessions, err := s.detailSessions(ctx, app, route, from, to, sessionPaging{Limit: defaultSessionsPage}, detail)
	if err != nil {
		fail("sessions", err)
		return
	}
	total, withErrors, err := s.sessionCounts(ctx, app, route, from, to)
	if err != nil {
		fail("session counts", err)
		return
	}
	var lt longTasks
	var ltP95 float64
	var ltTotal float64
	if err := s.ch.QueryRow(ctx, detailLongTasksSQL, route, from, to, app, route, from, to).Scan(&lt.Count, &lt.Sessions, &ltTotal, &ltP95); err != nil {
		fail("long tasks", err)
		return
	}
	lt.TotalMs, lt.P95Ms = clean(ltTotal), clean(ltP95)

	resp := map[string]any{"from": from, "to": to, "app": app, "route": route, "page": page, "sessions": sessions, "sessionsTotal": total, "sessionsWithErrors": withErrors, "longTasks": lt, "detail": detail}
	if detail {
		apis, err := s.detailAPIs(ctx, app, route, from, to)
		if err != nil {
			fail("apis", err)
			return
		}
		resp["apis"] = apis
		elements, err := s.detailElements(ctx, app, route, from, to)
		if err != nil {
			fail("elements", err)
			return
		}
		shifts, err := s.detailShifts(ctx, app, route, from, to)
		if err != nil {
			fail("shifts", err)
			return
		}
		resp["elements"], resp["shifts"] = elements, shifts
		for _, d := range [][2]string{{"browsers", "browser"}, {"devices", "device"}, {"oses", "os"}} {
			rowsDim, err := s.detailDim(ctx, app, route, from, to, d[1])
			if err != nil {
				fail(d[0], err)
				return
			}
			resp[d[0]] = rowsDim
		}
	}
	writeJSON(w, 200, resp)
}

// GET /v1/pages/sessions?app=&route=&from=&to=&limit=&offset=&errors=1: the next sessions of a page, ten at a time, errors first.
// Browser and device come with them only for people with access to the page's app, as on the page detail.
func (s *Server) pageSessions(w http.ResponseWriter, r *http.Request, p principal) {
	q := r.URL.Query()
	from, to, msg := pagesRange(q)
	if msg != "" {
		writeErr(w, 400, msg)
		return
	}
	app, route := q.Get("app"), q.Get("route")
	if app == "" || len(app) > 64 || !validPageRoute(route) {
		writeErr(w, 400, "app and route are required, and route must be a plain path")
		return
	}
	pg := parseSessionPaging(q)
	list, err := s.detailSessions(r.Context(), app, route, from, to, pg, p.access.Allows(app))
	if err != nil {
		s.log.Error("page sessions", "err", err)
		writeErr(w, 500, "query failed")
		return
	}
	total, withErrors, err := s.sessionCounts(r.Context(), app, route, from, to)
	if err != nil {
		s.log.Error("page session counts", "err", err)
		writeErr(w, 500, "query failed")
		return
	}
	writeJSON(w, 200, map[string]any{"sessions": list, "total": total, "withErrors": withErrors, "offset": pg.Offset})
}
