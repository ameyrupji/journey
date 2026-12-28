package main

import (
	"context"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"strings"
)

// Heat maps: where people click on a page, how far down they scroll, which elements get the clicks, and where they rage
// click or click and nothing happens. The numbers come from the SDK's click events (`click`, `click.rage`, `click.dead`) and
// `scroll.depth` events, whose element, position and scroll depth are attrs, so they are detail data: only people with
// access to the page's app may see them.

const (
	heatCols        = 40  // the page is divided into 40 columns; each cell is a square, one fortieth of the page's width, and counts the clicks that landed in it
	heatMaxRows     = 480 // rows run from the top of the page down, so a page up to twelve widths tall fits; below that is dropped
	maxHeatElements = 25
	maxHeatSessions = 10
	maxFilterLen    = 60
)

// heatKinds maps what the caller asks to see onto the SDK's event names.
var heatKinds = map[string]string{"click": "click", "rage": "click.rage", "dead": "click.dead"}

type heatCell struct {
	X int    `json:"x"`
	Y int    `json:"y"`
	N uint64 `json:"n"`
}

type heatElement struct {
	Element  string  `json:"element"`
	Tag      string  `json:"tag"`
	Clicks   uint64  `json:"clicks"`
	Rage     uint64  `json:"rage"`
	Dead     uint64  `json:"dead"`
	Sessions uint64  `json:"sessions"`
	CX       float64 `json:"cx"` // where its clicks cluster: across as a share of the page width (0 to 1)...
	CY       float64 `json:"cy"` // ...and down from the top in page widths (0.5 is half a page width down)
}

type heatSession struct {
	SessionID string `json:"sessionId"`
	Clicks    uint64 `json:"clicks"`
	Rage      uint64 `json:"rage"`
	Dead      uint64 `json:"dead"`
	LastAt    int64  `json:"lastAt"`
}

type heatScroll struct {
	Views uint64 `json:"views"` // page views that reported a scroll depth
	// Reach[k-1] is how many of those got at least k*10% of the way down the page.
	Reach   []uint64 `json:"reach"`
	FoldPct float64  `json:"foldPct"` // the median first screen, as a share of the page height
}

type heatFacet struct {
	Name     string `json:"name"`
	Sessions uint64 `json:"sessions"`
}

type heatFilter struct {
	App, Route      string
	From, To        int64
	Kind            string
	Device, Browser string
}

// parseHeatFilter reads the query. It returns a message for anything that is not allowed.
func parseHeatFilter(q url.Values) (heatFilter, string) {
	from, to, msg := pagesRange(q)
	if msg != "" {
		return heatFilter{}, msg
	}
	f := heatFilter{App: q.Get("app"), Route: q.Get("route"), From: from, To: to, Kind: q.Get("kind"), Device: q.Get("device"), Browser: q.Get("browser")}
	if f.App == "" || len(f.App) > 64 || !validPageRoute(f.Route) {
		return f, "app and route are required, and route must be a plain path"
	}
	if f.Kind == "" {
		f.Kind = "click"
	}
	if _, ok := heatKinds[f.Kind]; !ok {
		return f, "kind must be click, rage or dead"
	}
	for _, v := range []string{f.Device, f.Browser} {
		if len(v) > maxFilterLen || strings.ContainsAny(v, "\x00\r\n") {
			return f, "device and browser are short names"
		}
	}
	return f, ""
}

// sessionsSQL are the sessions that viewed the page, narrowed by device or browser when asked, and their arguments.
func (f heatFilter) sessionsSQL(withFacts bool) (string, []any) {
	sql := pageSessionsSQL
	args := []any{f.App, f.Route, f.From, f.To}
	if withFacts {
		for _, c := range [][2]string{{"device", f.Device}, {"browser", f.Browser}} {
			if c[1] != "" {
				sql += ` AND session_id IN (SELECT session_id FROM events WHERE type = 'ui' AND name = 'session.start' AND JSONExtractString(attrs, '` + c[0] + `') = ?)`
				args = append(args, c[1])
			}
		}
	}
	return sql, args
}

// clicksSQL is one row per click event (repeats of an event id collapsed) of the page's sessions, with the fields read out of attrs.
func (f heatFilter) clicksSQL() (string, []any) {
	sessions, sargs := f.sessionsSQL(true)
	sql := `SELECT session_id, n, t, JSONExtractString(a, 'selector') AS el, JSONExtractString(a, 'tag') AS tag,
  toInt64(JSONExtractInt(a, 'px')) AS px, toInt64(JSONExtractInt(a, 'py')) AS py, toInt64(JSONExtractInt(a, 'vw')) AS vw, toInt64(JSONExtractInt(a, 'vh')) AS vh, toInt64(JSONExtractInt(a, 'dh')) AS dh
FROM (
  SELECT session_id, event_id, any(name) AS n, any(attrs) AS a, any(ts) AS t FROM events
  WHERE type = 'ui' AND name IN ('click', 'click.rage', 'click.dead') AND route = ? AND ts >= fromUnixTimestamp64Milli(?) AND ts < fromUnixTimestamp64Milli(?) AND session_id IN (` + sessions + `)
  GROUP BY session_id, event_id
)`
	return sql, append([]any{f.Route, f.From, f.To}, sargs...)
}

func (s *Server) heatTotals(ctx context.Context, f heatFilter) (views, sessions, clicks, rage, dead uint64, vp [3]float64, err error) {
	sess, sargs := f.sessionsSQL(true)
	if err = s.ch.QueryRow(ctx, `SELECT uniqExact(event_id), uniqExact(session_id) FROM events WHERE type = 'nav' AND app = ? AND route = ? AND ts >= fromUnixTimestamp64Milli(?) AND ts < fromUnixTimestamp64Milli(?) AND session_id IN (`+sess+`)`,
		append([]any{f.App, f.Route, f.From, f.To}, sargs...)...).Scan(&views, &sessions); err != nil {
		return
	}
	cs, cargs := f.clicksSQL()
	err = s.ch.QueryRow(ctx, `SELECT countIf(n = 'click'), countIf(n = 'click.rage'), countIf(n = 'click.dead'),
  toFloat64(quantileTDigestIf(0.5)(vw, vw > 0)), toFloat64(quantileTDigestIf(0.5)(dh, dh > 0)), toFloat64(quantileTDigestIf(0.5)(vh, vh > 0)) FROM (`+cs+`)`, cargs...).Scan(&clicks, &rage, &dead, &vp[0], &vp[1], &vp[2])
	for i := range vp {
		vp[i] = clean2(vp[i])
	}
	return
}

func (s *Server) heatCells(ctx context.Context, f heatFilter) ([]heatCell, error) {
	cs, cargs := f.clicksSQL()
	// Down the page the distance from the top is counted in page widths, not as a share of the page's height: a copy of the page
	// that renders a little taller or shorter (another screen, another state) still lines up, because the top of the page is fixed.
	rows, err := s.ch.Query(ctx, fmt.Sprintf(`SELECT least(%[1]d - 1, greatest(0, intDiv(px * %[1]d, vw))) AS gx, least(%[2]d - 1, greatest(0, intDiv(py * %[1]d, vw))) AS gy, count()
FROM (`+cs+`) WHERE n = ? AND vw > 0 AND px >= 0 AND py >= 0 GROUP BY gx, gy ORDER BY gy, gx`, heatCols, heatMaxRows), append(cargs, heatKinds[f.Kind])...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []heatCell{}
	for rows.Next() {
		var gx, gy int64
		var n uint64
		if err := rows.Scan(&gx, &gy, &n); err != nil {
			return nil, err
		}
		out = append(out, heatCell{X: int(gx), Y: int(gy), N: n})
	}
	return out, rows.Err()
}

func (s *Server) heatElements(ctx context.Context, f heatFilter) ([]heatElement, error) {
	cs, cargs := f.clicksSQL()
	order := map[string]string{"click": "countIf(n = 'click')", "rage": "countIf(n = 'click.rage')", "dead": "countIf(n = 'click.dead')"}[f.Kind]
	kind := heatKinds[f.Kind]
	rows, err := s.ch.Query(ctx, `SELECT el, any(tag), countIf(n = 'click'), countIf(n = 'click.rage'), countIf(n = 'click.dead'), uniqExact(session_id),
  toFloat64(avgIf(px / vw, n = ? AND vw > 0 AND px >= 0)), toFloat64(avgIf(py / vw, n = ? AND vw > 0 AND py >= 0))
FROM (`+cs+`) WHERE el != '' GROUP BY el HAVING `+order+` > 0 ORDER BY `+order+` DESC, el LIMIT `+fmt.Sprint(maxHeatElements), append([]any{kind, kind}, cargs...)...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []heatElement{}
	for rows.Next() {
		var e heatElement
		if err := rows.Scan(&e.Element, &e.Tag, &e.Clicks, &e.Rage, &e.Dead, &e.Sessions, &e.CX, &e.CY); err != nil {
			return nil, err
		}
		e.CX, e.CY = clamp01(clean2(e.CX)), math.Max(0, math.Min(heatMaxRows/heatCols, clean2(e.CY)))
		out = append(out, e)
	}
	return out, rows.Err()
}

func clamp01(v float64) float64 {
	if v < 0 {
		return 0
	}
	if v > 1 {
		return 1
	}
	return v
}

func (s *Server) heatSessions(ctx context.Context, f heatFilter) ([]heatSession, error) {
	cs, cargs := f.clicksSQL()
	rows, err := s.ch.Query(ctx, `SELECT session_id, countIf(n = 'click'), countIf(n = 'click.rage'), countIf(n = 'click.dead'), toInt64(max(toUnixTimestamp64Milli(t)))
FROM (`+cs+`) GROUP BY session_id ORDER BY countIf(n = 'click.rage') DESC, countIf(n = 'click.dead') DESC, max(t) DESC LIMIT `+fmt.Sprint(maxHeatSessions), cargs...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []heatSession{}
	for rows.Next() {
		var h heatSession
		if err := rows.Scan(&h.SessionID, &h.Clicks, &h.Rage, &h.Dead, &h.LastAt); err != nil {
			return nil, err
		}
		out = append(out, h)
	}
	return out, rows.Err()
}

func (s *Server) heatScroll(ctx context.Context, f heatFilter) (heatScroll, error) {
	sess, sargs := f.sessionsSQL(true)
	cols := make([]string, 10)
	for k := range cols {
		cols[k] = fmt.Sprintf("countIf(p >= %d)", (k+1)*10)
	}
	out := heatScroll{Reach: make([]uint64, 10)}
	dest := []any{&out.Views}
	for k := range out.Reach {
		dest = append(dest, &out.Reach[k])
	}
	var fold float64
	dest = append(dest, &fold)
	err := s.ch.QueryRow(ctx, `SELECT count(), `+strings.Join(cols, ", ")+`, toFloat64(quantileTDigestIf(0.5)(vh * 100 / dh, dh > 0))
FROM (
  SELECT JSONExtractInt(a, 'maxPct') AS p, JSONExtractInt(a, 'vh') AS vh, JSONExtractInt(a, 'dh') AS dh FROM (
    SELECT event_id, any(attrs) AS a FROM events
    WHERE type = 'ui' AND name = 'scroll.depth' AND route = ? AND ts >= fromUnixTimestamp64Milli(?) AND ts < fromUnixTimestamp64Milli(?) AND session_id IN (`+sess+`)
    GROUP BY event_id
  )
)`, append([]any{f.Route, f.From, f.To}, sargs...)...).Scan(dest...)
	out.FoldPct = clean(clean2(fold))
	return out, err
}

// heatFacets lists the devices or browsers seen on the page (whatever the current filter is), to fill the filter menus.
func (s *Server) heatFacets(ctx context.Context, f heatFilter, key string) ([]heatFacet, error) {
	sess, sargs := f.sessionsSQL(false)
	rows, err := s.ch.Query(ctx, `SELECT JSONExtractString(attrs, '`+key+`') AS v, uniqExact(session_id) AS n FROM events
WHERE type = 'ui' AND name = 'session.start' AND session_id IN (`+sess+`) GROUP BY v HAVING v != '' ORDER BY n DESC, v LIMIT 12`, sargs...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []heatFacet{}
	for rows.Next() {
		var x heatFacet
		if err := rows.Scan(&x.Name, &x.Sessions); err != nil {
			return nil, err
		}
		out = append(out, x)
	}
	return out, rows.Err()
}

// GET /v1/heatmap?app=&route=&from=&to=&kind=click|rage|dead&device=&browser=
func (s *Server) heatmap(w http.ResponseWriter, r *http.Request, p principal) {
	f, msg := parseHeatFilter(r.URL.Query())
	if msg != "" {
		writeErr(w, 400, msg)
		return
	}
	if !p.access.Allows(f.App) {
		writeErr(w, 403, "heat maps need access to this app")
		return
	}
	ctx := r.Context()
	fail := func(what string, err error) {
		s.log.Error("heatmap "+what, "err", err)
		writeErr(w, 500, "query failed")
	}
	views, sessions, clicks, rage, dead, vp, err := s.heatTotals(ctx, f)
	if err != nil {
		fail("totals", err)
		return
	}
	cells, err := s.heatCells(ctx, f)
	if err != nil {
		fail("cells", err)
		return
	}
	elements, err := s.heatElements(ctx, f)
	if err != nil {
		fail("elements", err)
		return
	}
	list, err := s.heatSessions(ctx, f)
	if err != nil {
		fail("sessions", err)
		return
	}
	scroll, err := s.heatScroll(ctx, f)
	if err != nil {
		fail("scroll", err)
		return
	}
	devices, err := s.heatFacets(ctx, f, "device")
	if err != nil {
		fail("devices", err)
		return
	}
	browsers, err := s.heatFacets(ctx, f, "browser")
	if err != nil {
		fail("browsers", err)
		return
	}
	writeJSON(w, 200, map[string]any{
		"from": f.From, "to": f.To, "app": f.App, "route": f.Route, "kind": f.Kind, "cols": heatCols, "rows": heatMaxRows,
		"totals":   map[string]uint64{"views": views, "sessions": sessions, "clicks": clicks, "rage": rage, "dead": dead},
		"viewport": map[string]float64{"vw": vp[0], "dh": vp[1], "vh": vp[2]},
		"cells":    cells, "elements": elements, "sessions": list, "scroll": scroll, "devices": devices, "browsers": browsers,
		"filters": map[string]string{"device": f.Device, "browser": f.Browser},
	})
}
