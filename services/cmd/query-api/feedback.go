package main

import (
	"context"
	"math"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"journeyaws/services/internal/redact"
)

// The Feedback page: what users say when they are asked "how likely are you to recommend us?" (0 to 10), over time and by release.
// The answer is an `feedback.nps` event (type ui) with `score` and an optional `comment`. Ingest only keeps a whole score from 0 to
// 10 and masks emails and long numbers in the comment (see scrub.Feedback).
//
// Who sees what: the score is a number with no person in it, so everyone signed in sees the counts and the NPS, like the other
// statistics. The comment is free text and may hold health information, so it is only returned for apps the caller has detail access to.

const evNPS = "feedback.nps"

// An answer of 9 or 10 is a promoter, 7 or 8 passive, 0 to 6 a detractor. NPS is % promoters minus % detractors (-100 to 100).
const (
	promoterMin = 9
	passiveMin  = 7
)

type fbStats struct {
	Responses  uint64  `json:"responses"`
	Promoters  uint64  `json:"promoters"`
	Passives   uint64  `json:"passives"`
	Detractors uint64  `json:"detractors"`
	NPS        float64 `json:"nps"`     // one decimal; 0 when there is no answer (see Responses)
	Average    float64 `json:"average"` // the mean score, one decimal
}

type fbPoint struct {
	At int64 `json:"at"`
	fbStats
}

type fbRelease struct {
	Release   string `json:"release"`
	FirstSeen int64  `json:"firstSeen"`
	fbStats
}

// npsOf is the score of a group: percent promoters minus percent detractors, to one decimal. With no answer there is no score.
func npsOf(promoters, detractors, responses uint64) float64 {
	if responses == 0 {
		return 0
	}
	return round1((float64(promoters) - float64(detractors)) * 100 / float64(responses))
}

func round1(v float64) float64 { return math.Round(finite(v)*10) / 10 }

// feedbackUnit is how the chart is divided: by UTC day or by UTC month.
type feedbackUnit struct {
	name string
	max  time.Duration
}

var (
	fbDay   = feedbackUnit{"day", 92 * 24 * time.Hour}
	fbMonth = feedbackUnit{"month", 25 * 31 * 24 * time.Hour}
)

func feedbackUnitOf(name string) (feedbackUnit, bool) {
	switch name {
	case "", "day":
		return fbDay, true
	case "month":
		return fbMonth, true
	}
	return feedbackUnit{}, false
}

// startOf is the start of the UTC day or month that t falls in.
func (u feedbackUnit) startOf(t time.Time) time.Time {
	t = t.UTC()
	if u.name == "month" {
		return time.Date(t.Year(), t.Month(), 1, 0, 0, 0, 0, time.UTC)
	}
	return t.Truncate(24 * time.Hour)
}

func (u feedbackUnit) next(t time.Time) time.Time {
	if u.name == "month" {
		return t.AddDate(0, 1, 0)
	}
	return t.Add(24 * time.Hour)
}

// fillFeedback gives one point for every day or month of the period (an empty one where nobody answered), so a chart has no holes.
func fillFeedback(fromMs, toMs int64, u feedbackUnit, got map[int64]fbStats) []fbPoint {
	out := []fbPoint{}
	for t, end := u.startOf(time.UnixMilli(fromMs)), time.UnixMilli(toMs).UTC(); t.Before(end); t = u.next(t) {
		out = append(out, fbPoint{At: t.UnixMilli(), fbStats: got[t.UnixMilli()]})
	}
	return out
}

type fbResponse struct {
	At        int64  `json:"at"`
	App       string `json:"app"`
	Score     int    `json:"score"`
	Comment   string `json:"comment,omitempty"`
	Release   string `json:"release,omitempty"`
	SessionID string `json:"sessionId"`
}

type fbData struct {
	baseline string
	deploys  []perfRelease // every release seen, with when it first ran: the deploys to mark on the chart, rated or not
	totals   fbStats
	scores   [11]uint64 // how many answered 0, 1, ... 10
	series   []fbPoint
	releases []fbRelease
}

// feedbackSource is where the numbers come from (ClickHouse; a fake in the tests).
type feedbackSource interface {
	load(ctx context.Context, fromMs, toMs int64, u feedbackUnit, app string) (fbData, error)
	// responses lists the newest answers that have a comment, only of the given apps (nil means every app).
	responses(ctx context.Context, fromMs, toMs int64, app string, apps []string, limit int, after *fbCursor) ([]fbResponse, error)
}

const fbWhere = `e.type = 'ui' AND e.name = '` + evNPS + `' AND e.ts >= fromUnixTimestamp64Milli(?) AND e.ts < fromUnixTimestamp64Milli(?) AND (? = '' OR e.app = ?) AND JSONHas(e.attrs, 'score')`
const fbScore = `JSONExtractInt(e.attrs, 'score')`
const fbSelect = `count(), countIf(` + fbScore + ` >= 9), countIf(` + fbScore + ` BETWEEN 7 AND 8), countIf(` + fbScore + ` <= 6), toFloat64(avg(` + fbScore + `))`

func fbBucketSQL(u feedbackUnit) string {
	if u.name == "month" {
		return `toInt64(toUnixTimestamp(toDateTime(toStartOfMonth(e.ts, 'UTC'), 'UTC'))) * 1000`
	}
	return `toInt64(toUnixTimestamp(toStartOfInterval(e.ts, INTERVAL 1 DAY, 'UTC'))) * 1000`
}

func scanFb(sc interface{ Scan(...any) error }, lead ...any) (fbStats, error) {
	var s fbStats
	var avg float64
	if err := sc.Scan(append(lead, &s.Responses, &s.Promoters, &s.Passives, &s.Detractors, &avg)...); err != nil {
		return s, err
	}
	s.NPS = npsOf(s.Promoters, s.Detractors, s.Responses)
	s.Average = round1(avg)
	return s, nil
}

type chFeedback struct{ s *Server }

func (c chFeedback) load(ctx context.Context, fromMs, toMs int64, u feedbackUnit, app string) (fbData, error) {
	var d fbData
	var err error
	if d.totals, err = scanFb(c.s.ch.QueryRow(ctx, `SELECT `+fbSelect+` FROM events AS e WHERE `+fbWhere, fromMs, toMs, app, app)); err != nil {
		return d, err
	}
	rows, err := c.s.ch.Query(ctx, `SELECT `+fbScore+` AS s, count() FROM events AS e WHERE `+fbWhere+` GROUP BY s`, fromMs, toMs, app, app)
	if err != nil {
		return d, err
	}
	for rows.Next() {
		var score int64
		var n uint64
		if err := rows.Scan(&score, &n); err != nil {
			rows.Close()
			return d, err
		}
		if score >= 0 && score <= 10 {
			d.scores[score] = n
		}
	}
	rows.Close()

	rows, err = c.s.ch.Query(ctx, `SELECT `+fbBucketSQL(u)+` AS at, `+fbSelect+` FROM events AS e WHERE `+fbWhere+` GROUP BY at ORDER BY at`, fromMs, toMs, app, app)
	if err != nil {
		return d, err
	}
	got := map[int64]fbStats{}
	for rows.Next() {
		var at int64
		st, err := scanFb(rows, &at)
		if err != nil {
			rows.Close()
			return d, err
		}
		got[at] = st
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return d, err
	}
	rows.Close()
	d.series = fillFeedback(fromMs, toMs, u, got)

	// by release: an answer belongs to the release of its session
	rows, err = c.s.ch.Query(ctx, `SELECT r.rel, `+fbSelect+` FROM events AS e INNER JOIN `+releaseOfSession+` AS r ON e.session_id = r.session_id WHERE `+fbWhere+` GROUP BY r.rel`, fromMs, toMs, fromMs, toMs, app, app)
	if err != nil {
		return d, err
	}
	byRel := map[string]fbStats{}
	for rows.Next() {
		var rel string
		st, err := scanFb(rows, &rel)
		if err != nil {
			rows.Close()
			return d, err
		}
		byRel[rel] = st
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return d, err
	}
	rows.Close()

	first, err := c.s.releaseFirstSeen(ctx, toMs)
	if err != nil {
		return d, err
	}
	d.releases = joinFeedbackReleases(byRel, first)
	d.baseline = oldestRelease(first)
	for rel, at := range first {
		d.deploys = append(d.deploys, perfRelease{Release: rel, FirstSeen: at})
	}
	// a map has no order: the markers are oldest deploy first, as on Performance
	sort.Slice(d.deploys, func(i, j int) bool {
		if d.deploys[i].FirstSeen != d.deploys[j].FirstSeen {
			return d.deploys[i].FirstSeen < d.deploys[j].FirstSeen
		}
		return d.deploys[i].Release < d.deploys[j].Release
	})
	return d, nil
}

func (c chFeedback) responses(ctx context.Context, fromMs, toMs int64, app string, apps []string, limit int, after *fbCursor) ([]fbResponse, error) {
	q := `SELECT toInt64(toUnixTimestamp64Milli(e.ts)), e.app, toInt32(` + fbScore + `), JSONExtractString(e.attrs, 'comment'), ifNull(r.rel, ''), e.session_id
FROM events AS e LEFT JOIN ` + releaseOfSession + ` AS r ON e.session_id = r.session_id
WHERE ` + fbWhere + ` AND JSONExtractString(e.attrs, 'comment') != ''`
	args := []any{fromMs, toMs, fromMs, toMs, app, app}
	if apps != nil {
		q += ` AND e.app IN ?`
		args = append(args, apps)
	}
	if after != nil { // the next page: everything older than the last one shown, by time and then session
		q += ` AND (toInt64(toUnixTimestamp64Milli(e.ts)), e.session_id) < (?, ?)`
		args = append(args, after.ts, after.session)
	}
	rows, err := c.s.ch.Query(ctx, q+` ORDER BY e.ts DESC, e.session_id DESC LIMIT ?`, append(args, limit)...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []fbResponse{}
	for rows.Next() {
		var r fbResponse
		var score int32
		if err := rows.Scan(&r.At, &r.App, &score, &r.Comment, &r.Release, &r.SessionID); err != nil {
			return nil, err
		}
		r.Score = int(score)
		out = append(out, r)
	}
	return out, rows.Err()
}

// joinFeedbackReleases lists the releases that had answers in the period, oldest deploy first.
func joinFeedbackReleases(byRel map[string]fbStats, first map[string]int64) []fbRelease {
	out := make([]fbRelease, 0, len(byRel))
	for rel, st := range byRel {
		out = append(out, fbRelease{Release: rel, FirstSeen: first[rel], fbStats: st})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].FirstSeen != out[j].FirstSeen {
			return out[i].FirstSeen < out[j].FirstSeen
		}
		return out[i].Release < out[j].Release
	})
	return out
}

// feedbackMarker is a deploy inside the period, to draw on the chart.
type feedbackMarker struct {
	Release   string `json:"release"`
	FirstSeen int64  `json:"firstSeen"`
}

func feedbackQuery(w http.ResponseWriter, r *http.Request) (from, to int64, app string, ok bool) {
	q := r.URL.Query()
	from, err1 := strconv.ParseInt(q.Get("from"), 10, 64)
	to, err2 := strconv.ParseInt(q.Get("to"), 10, 64)
	if err1 != nil || err2 != nil || from <= 0 || to <= from {
		writeErr(w, 400, "from and to are required (epoch ms), and to must be after from")
		return 0, 0, "", false
	}
	if app = q.Get("app"); len(app) > 64 {
		writeErr(w, 400, "app is too long")
		return 0, 0, "", false
	}
	return from, to, app, true
}

// feedbackPeriod reads and checks the period of a Feedback request: from and to (epoch ms), the app, and the bucket (day or month) with its longest period.
// It writes the 400 itself and reports false.
func feedbackPeriod(w http.ResponseWriter, r *http.Request) (from, to int64, app string, u feedbackUnit, ok bool) {
	from, to, app, ok = feedbackQuery(w, r)
	if !ok {
		return
	}
	u, ok = feedbackUnitOf(r.URL.Query().Get("bucket"))
	if !ok {
		writeErr(w, 400, "bucket must be day or month")
		return
	}
	if time.Duration(to-from)*time.Millisecond > u.max {
		if u.name == "day" {
			writeErr(w, 400, "a daily period is at most 92 days")
		} else {
			writeErr(w, 400, "a monthly period is at most 25 months")
		}
		return from, to, app, u, false
	}
	return from, to, app, u, true
}

// GET /v1/feedback?from=&to=&bucket=day|month&app=: the NPS over time and for each release, and how the scores are spread.
// `releases` are the deploys inside the period (to mark on the chart); `byRelease` is every release that had answers in it.
func (s *Server) feedback(w http.ResponseWriter, r *http.Request, _ principal) {
	from, to, app, u, ok := feedbackPeriod(w, r)
	if !ok {
		return
	}
	d, err := s.fb.load(r.Context(), from, to, u, app)
	if err != nil {
		s.log.Error("feedback", "err", err)
		writeErr(w, 500, "query failed")
		return
	}
	marks := []feedbackMarker{}
	for _, m := range releaseMarkers(d.deploys, from, to, d.baseline) {
		marks = append(marks, feedbackMarker{Release: m.Release, FirstSeen: m.FirstSeen})
	}
	writeJSON(w, 200, map[string]any{"from": from, "to": to, "bucket": u.name, "totals": d.totals, "scores": d.scores, "series": d.series, "releases": marks, "byRelease": d.releases})
}

const (
	maxFeedbackResponses     = 50
	defaultFeedbackResponses = 10
)

// fbCursor is where the next page of comments starts: after the answer at this time of this session.
type fbCursor struct {
	ts      int64
	session string
}

func encodeFbCursor(r fbResponse) string { return encodeCursor(r.At, r.SessionID) }

func decodeFbCursor(c string) (*fbCursor, bool) {
	if c == "" {
		return nil, true
	}
	ts, id, ok := decodeCursor(c)
	if !ok || id == "" {
		return nil, false
	}
	return &fbCursor{ts, id}, true
}

// GET /v1/feedback/responses?from=&to=&app=&limit=&cursor=: the newest answers that have a comment, one page at a time (`limit` 10 by default, 50 at most;
// `nextCursor` is there when there are more and is passed back as `cursor`, so the page never loads them all). Comments are free text, so only
// those of apps the caller has detail access to are returned; `canSeeComments` says whether there is any such app.
func (s *Server) feedbackResponses(w http.ResponseWriter, r *http.Request, p principal) {
	from, to, app, ok := feedbackQuery(w, r)
	if !ok {
		return
	}
	limit := defaultFeedbackResponses
	if v := r.URL.Query().Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > maxFeedbackResponses {
			writeErr(w, 400, "limit must be from 1 to "+strconv.Itoa(maxFeedbackResponses))
			return
		}
		limit = n
	}
	after, okCursor := decodeFbCursor(r.URL.Query().Get("cursor"))
	if !okCursor {
		writeErr(w, 400, "invalid cursor")
		return
	}
	var apps []string // nil: every app
	if !p.access.All {
		apps = []string{}
		for a := range p.access.Apps {
			apps = append(apps, a)
		}
		sort.Strings(apps)
		if app != "" && !p.access.Allows(app) {
			apps = []string{}
		}
		if len(apps) == 0 {
			writeJSON(w, 200, map[string]any{"canSeeComments": false, "responses": []fbResponse{}})
			return
		}
	}
	out, err := s.fb.responses(r.Context(), from, to, app, apps, limit+1, after) // one more than a page, to know whether there is a next
	if err != nil {
		s.log.Error("feedback responses", "err", err)
		writeErr(w, 500, "query failed")
		return
	}
	resp := map[string]any{"canSeeComments": true}
	if len(out) > limit {
		out = out[:limit]
		resp["nextCursor"] = encodeFbCursor(out[limit-1])
	}
	resp["responses"] = out
	writeJSON(w, 200, resp)
}

// fbAnswer is the answer a session gave, for the session list and the session page.
type fbAnswer struct {
	Score   int    `json:"score"`
	Comment string `json:"comment,omitempty"`
	At      int64  `json:"at"`
	App     string `json:"app"`
}

type fbRow struct {
	session string
	fbAnswer
}

// answersVisibleTo keeps the latest answer of each session, only from apps the caller has detail access to: unlike the totals, an answer
// that is tied to one session is detail data. The comment is left out unless `withComment`.
func answersVisibleTo(rows []fbRow, a redact.Access, withComment bool) map[string]fbAnswer {
	out := map[string]fbAnswer{}
	for _, r := range rows {
		if !a.Allows(r.App) {
			continue
		}
		if cur, ok := out[r.session]; ok && cur.At >= r.At {
			continue
		}
		if !withComment {
			r.Comment = ""
		}
		out[r.session] = r.fbAnswer
	}
	return out
}

// feedbackFor loads the answers of the given sessions and keeps those the caller may see.
func (s *Server) feedbackFor(ctx context.Context, ids []string, a redact.Access, withComment bool) (map[string]fbAnswer, error) {
	if len(ids) == 0 {
		return map[string]fbAnswer{}, nil
	}
	rows, err := s.ch.Query(ctx, `SELECT session_id, app, toInt32(argMax(`+strings.ReplaceAll(fbScore, "e.attrs", "attrs")+`, ts)), argMax(JSONExtractString(attrs, 'comment'), ts), toInt64(max(toUnixTimestamp64Milli(ts)))
FROM events WHERE type = 'ui' AND name = '`+evNPS+`' AND JSONHas(attrs, 'score') AND session_id IN ? GROUP BY session_id, app`, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var all []fbRow
	for rows.Next() {
		var r fbRow
		var score int32
		if err := rows.Scan(&r.session, &r.App, &score, &r.Comment, &r.At); err != nil {
			return nil, err
		}
		r.Score = int(score)
		all = append(all, r)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return answersVisibleTo(all, a, withComment), nil
}
