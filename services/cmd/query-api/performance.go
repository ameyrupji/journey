package main

import (
	"context"
	"net/http"
	"sort"
	"strconv"
	"time"
)

// The Performance page: how fast and how reliable the app is over time, and how that changed when each release went out.
// Everything comes from skeleton fields (type, name, severity, duration) plus the release name, so every signed-in user may
// see it, like the other statistics. The release is a deployment fact (a version number such as 2.4.1), not user data: it comes
// from the `release` attribute of each session's session.start event and is only ever used to group numbers, never shown per
// session without detail access.

const serverSpanRe = `^[A-Z]+ /` // a backend request span is named after the request: "POST /api/checkout"

// perfStats are the numbers of one hour, one day or one release. Times are milliseconds; p75 is what Google's Core Web Vitals use.
type perfStats struct {
	Sessions      uint64  `json:"sessions"`
	LoadP50       float64 `json:"loadP50"` // full page loads
	LoadP95       float64 `json:"loadP95"`
	LCPP75        float64 `json:"lcpP75"`
	FCPP75        float64 `json:"fcpP75"`
	TTFBP75       float64 `json:"ttfbP75"`
	APICalls      uint64  `json:"apiCalls"` // calls the browser made to the backend
	APIErrors     uint64  `json:"apiErrors"`
	APIP95        float64 `json:"apiP95"`
	ServerP95     float64 `json:"serverP95"` // how long the backend took to answer, from its own request spans
	ErrorSessions uint64  `json:"errorSessions"`
}

type perfPoint struct {
	At int64 `json:"at"`
	perfStats
}

type perfRelease struct {
	Release   string `json:"release"`
	FirstSeen int64  `json:"firstSeen"` // when a session first ran it: when it was deployed
	perfStats
}

// perfSelect is the same list of numbers for every grouping. The tDigest functions answer in 32-bit floats, hence toFloat64.
const perfSelect = `uniqExact(e.session_id),
  toFloat64(quantileTDigestIf(0.5)(toFloat64(ifNull(e.duration_ms, 0)), e.name = '` + evPageLoad + `')),
  toFloat64(quantileTDigestIf(0.95)(toFloat64(ifNull(e.duration_ms, 0)), e.name = '` + evPageLoad + `')),
  toFloat64(quantileTDigestIf(0.75)(toFloat64(ifNull(e.duration_ms, 0)), e.name = '` + evLCP + `')),
  toFloat64(quantileTDigestIf(0.75)(toFloat64(ifNull(e.duration_ms, 0)), e.name = '` + evFCP + `')),
  toFloat64(quantileTDigestIf(0.75)(toFloat64(ifNull(e.duration_ms, 0)), e.name = '` + evTTFB + `')),
  countIf(e.name = '` + evAPICall + `'), countIf(e.name = '` + evAPICall + `' AND e.severity = 'error'),
  toFloat64(quantileTDigestIf(0.95)(toFloat64(ifNull(e.duration_ms, 0)), e.name = '` + evAPICall + `')),
  toFloat64(quantileTDigestIf(0.95)(toFloat64(ifNull(e.duration_ms, 0)), e.type = 'trace' AND match(e.name, '` + serverSpanRe + `'))),
  uniqExactIf(e.session_id, e.type = 'error')`

// The extra args of every query below are: from, to, app, app (an empty app is all of them).
const perfWhere = `e.ts >= fromUnixTimestamp64Milli(?) AND e.ts < fromUnixTimestamp64Milli(?) AND (? = '' OR e.app = ?)`

// perfTotalSQL is the whole period at once (the numbers are not the sum of the buckets: a percentile of the whole is not a sum).
var perfTotalSQL = `SELECT ` + perfSelect + ` FROM events AS e WHERE ` + perfWhere

func perfSeriesSQL(u bucketUnit) string {
	interval := "INTERVAL 1 HOUR"
	if u.name == "day" {
		interval = "INTERVAL 1 DAY"
	}
	return `SELECT toInt64(toUnixTimestamp(toStartOfInterval(e.ts, ` + interval + `, 'UTC'))) * 1000 AS at, ` + perfSelect + `
FROM events AS e WHERE ` + perfWhere + ` GROUP BY at ORDER BY at`
}

// A session's release is the one on its session.start event. The look-back of two days covers a session that began just before the period.
const releaseOfSession = `(SELECT session_id, anyLast(JSONExtractString(attrs, 'release')) AS rel FROM events
  WHERE name = 'session.start' AND ts >= fromUnixTimestamp64Milli(?) - 172800000 AND ts < fromUnixTimestamp64Milli(?)
  GROUP BY session_id HAVING rel != '')`

// perfReleaseSQL's args: the range twice for the release map (from, to), then the common ones.
var perfReleaseSQL = `SELECT r.rel, ` + perfSelect + `
FROM events AS e INNER JOIN ` + releaseOfSession + ` AS r ON e.session_id = r.session_id
WHERE ` + perfWhere + ` GROUP BY r.rel`

// When each release first showed up, over everything kept (not only the period), so a release that began before the period still has its deploy time.
// It is not narrowed by micro app: a release is a deployment of the whole site, and its session.start event is recorded under the micro app a session
// starts in (the shell), so a filter by another micro app would find no deploy at all and the charts would lose their release lines.
const releaseFirstSeenSQL = `SELECT JSONExtractString(attrs, 'release') AS rel, toInt64(min(toUnixTimestamp64Milli(ts))) FROM events
WHERE name = 'session.start' AND ts < fromUnixTimestamp64Milli(?) AND rel != '' GROUP BY rel`

func scanStats(sc interface{ Scan(...any) error }, lead ...any) (perfStats, error) {
	var s perfStats
	dest := append(lead, &s.Sessions, &s.LoadP50, &s.LoadP95, &s.LCPP75, &s.FCPP75, &s.TTFBP75, &s.APICalls, &s.APIErrors, &s.APIP95, &s.ServerP95, &s.ErrorSessions)
	if err := sc.Scan(dest...); err != nil {
		return s, err
	}
	for _, f := range []*float64{&s.LoadP50, &s.LoadP95, &s.LCPP75, &s.FCPP75, &s.TTFBP75, &s.APIP95, &s.ServerP95} {
		*f = finiteRound(*f)
	}
	return s, nil
}

// finiteRound drops NaN and infinity (an empty digest) and rounds to a whole millisecond.
func finiteRound(v float64) float64 {
	v = finite(v)
	return float64(int64(v + 0.5))
}

// fillPerf gives one point for every hour or day of the period, an empty one where nothing happened, so a chart has no holes.
func fillPerf(fromMs, toMs int64, u bucketUnit, got map[int64]perfStats) []perfPoint {
	out := []perfPoint{}
	for _, b := range fillBuckets(fromMs, toMs, u, nil) {
		out = append(out, perfPoint{At: b.At, perfStats: got[b.At]})
	}
	return out
}

// releaseMarkers keeps the releases first seen inside the period, oldest first; those are the deploys to draw on the charts. The
// baseline (the oldest release there is) is left out: its first session is only where the data starts, not a deploy.
func releaseMarkers(all []perfRelease, fromMs, toMs int64, baseline string) []perfRelease {
	out := []perfRelease{}
	for _, r := range all {
		if r.Release != baseline && r.FirstSeen >= fromMs && r.FirstSeen < toMs {
			out = append(out, r)
		}
	}
	return out
}

// perfApp is the numbers of one micro app over the whole period. A session that used two micro apps counts in both.
type perfApp struct {
	App string `json:"app"`
	perfStats
}

// perfAppSQL is every micro app side by side, so it ignores the app filter: it is the table to compare them in. Its args are from, to.
const perfAppSQL = `SELECT e.app, ` + perfSelect + `
FROM events AS e WHERE e.ts >= fromUnixTimestamp64Milli(?) AND e.ts < fromUnixTimestamp64Milli(?) AND e.app != '' GROUP BY e.app ORDER BY e.app`

type perfData struct {
	baseline string // the oldest release ever seen: it was already running when capture began, so it was not deployed in the period
	totals   perfStats
	series   []perfPoint
	releases []perfRelease
	byApp    []perfApp
}

// perfSource is where the numbers come from (ClickHouse; a fake in the tests).
type perfSource interface {
	load(ctx context.Context, fromMs, toMs int64, u bucketUnit, app string) (perfData, error)
}

type chPerf struct{ s *Server }

func (c chPerf) load(ctx context.Context, fromMs, toMs int64, u bucketUnit, app string) (perfData, error) {
	var d perfData
	var err error
	if d.totals, err = scanStats(c.s.ch.QueryRow(ctx, perfTotalSQL, fromMs, toMs, app, app)); err != nil {
		return d, err
	}
	rows, err := c.s.ch.Query(ctx, perfSeriesSQL(u), fromMs, toMs, app, app)
	if err != nil {
		return d, err
	}
	got := map[int64]perfStats{}
	for rows.Next() {
		var at int64
		st, err := scanStats(rows, &at)
		if err != nil {
			rows.Close()
			return d, err
		}
		got[at] = st
	}
	if err := rows.Err(); err != nil {
		return d, err
	}
	rows.Close()
	d.series = fillPerf(fromMs, toMs, u, got)

	rows, err = c.s.ch.Query(ctx, perfReleaseSQL, fromMs, toMs, fromMs, toMs, app, app)
	if err != nil {
		return d, err
	}
	byRel := map[string]perfStats{}
	for rows.Next() {
		var rel string
		st, err := scanStats(rows, &rel)
		if err != nil {
			rows.Close()
			return d, err
		}
		byRel[rel] = st
	}
	if err := rows.Err(); err != nil {
		return d, err
	}
	rows.Close()

	rows, err = c.s.ch.Query(ctx, perfAppSQL, fromMs, toMs)
	if err != nil {
		return d, err
	}
	d.byApp = []perfApp{}
	for rows.Next() {
		var a string
		st, err := scanStats(rows, &a)
		if err != nil {
			rows.Close()
			return d, err
		}
		d.byApp = append(d.byApp, perfApp{App: a, perfStats: st})
	}
	if err := rows.Err(); err != nil {
		return d, err
	}
	rows.Close()

	// first seen: before the end of the period, so a release that began earlier still has its date
	first, err := c.s.releaseFirstSeen(ctx, toMs)
	if err != nil {
		return d, err
	}
	d.releases = joinReleases(byRel, first)
	d.baseline = oldestRelease(first)
	return d, nil
}

// releaseFirstSeen is when each release was first seen before `toMs`, so the date of a deploy that began before a period is still known.
func (s *Server) releaseFirstSeen(ctx context.Context, toMs int64) (map[string]int64, error) {
	rows, err := s.ch.Query(ctx, releaseFirstSeenSQL, toMs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	first := map[string]int64{}
	for rows.Next() {
		var rel string
		var at int64
		if err := rows.Scan(&rel, &at); err != nil {
			return nil, err
		}
		first[rel] = at
	}
	return first, rows.Err()
}

// oldestRelease is the release seen first of all: it was already running when capture began, so it was not deployed in any period.
func oldestRelease(first map[string]int64) string {
	base := ""
	for rel, at := range first {
		if base == "" || at < first[base] || (at == first[base] && rel < base) {
			base = rel
		}
	}
	return base
}

// joinReleases lists the releases that had sessions in the period, oldest deploy first.
func joinReleases(byRel map[string]perfStats, first map[string]int64) []perfRelease {
	out := make([]perfRelease, 0, len(byRel))
	for rel, st := range byRel {
		out = append(out, perfRelease{Release: rel, FirstSeen: first[rel], perfStats: st})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].FirstSeen != out[j].FirstSeen {
			return out[i].FirstSeen < out[j].FirstSeen
		}
		return out[i].Release < out[j].Release
	})
	return out
}

// GET /v1/performance?from=&to=&bucket=hour|day&app=: the numbers over time, and for each release that ran in the period.
// `releases` are the deploys inside the period (to mark on the charts); `byRelease` is every release that had sessions in it.
func (s *Server) performance(w http.ResponseWriter, r *http.Request, _ principal) {
	q := r.URL.Query()
	from, err1 := strconv.ParseInt(q.Get("from"), 10, 64)
	to, err2 := strconv.ParseInt(q.Get("to"), 10, 64)
	if err1 != nil || err2 != nil || from <= 0 || to <= from {
		writeErr(w, 400, "from and to are required (epoch ms), and to must be after from")
		return
	}
	u, ok := unitOf(q.Get("bucket"))
	if !ok {
		writeErr(w, 400, "bucket must be hour or day")
		return
	}
	if time.Duration(to-from)*time.Millisecond > u.max {
		if u.name == "hour" {
			writeErr(w, 400, "an hourly period is at most 72 hours")
		} else {
			writeErr(w, 400, "the period is at most 31 days")
		}
		return
	}
	app := q.Get("app")
	if len(app) > 64 {
		writeErr(w, 400, "app is too long")
		return
	}
	d, err := s.perf.load(r.Context(), from, to, u, app)
	if err != nil {
		s.log.Error("performance", "err", err)
		writeErr(w, 500, "query failed")
		return
	}
	writeJSON(w, 200, map[string]any{"from": from, "to": to, "bucket": u.name, "totals": d.totals, "series": d.series, "releases": releaseMarkers(d.releases, from, to, d.baseline), "byRelease": d.releases, "byApp": nonNilApps(d.byApp)})
}

// nonNilApps makes sure the JSON has a list (`[]`), not `null`, when no micro app sent anything.
func nonNilApps(a []perfApp) []perfApp {
	if a == nil {
		return []perfApp{}
	}
	return a
}
