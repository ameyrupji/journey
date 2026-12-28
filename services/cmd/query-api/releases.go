package main

import (
	"context"
	"fmt"
	"net/http"
	"sort"
	"strconv"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

// The Releases page: which versions of the app are out there, how fast people moved to the newest, and who is still on an older one.
//
// In a single-page app a person who has the app open keeps running the version they loaded, however many releases go out, until they
// reload. So after a release the older versions do not go quiet at once: sessions that started before it keep sending events, and some
// that start after it are still served the old build (a cache, a service worker). This page makes both visible.
//
// The release of a session is the `release` attribute of its session.start event (a deployment fact, like a version number); counts
// are skeleton-level and open to every signed-in user. Which browser and device a straggler uses is detail data: only for apps the
// caller has detail access to. The session id and the pseudonymous user hash are what the session list already shows everyone.

const (
	activeWindow    = 30 * time.Minute // a session counts as "active now" if it sent an event this recently
	releaseLookback = 7 * 24 * time.Hour
	maxStragglers   = 200 // the most the query returns; the page shows them ten at a time
	// A session that starts this long after a release and still runs the old build was served it from a cache, not carried over a deploy.
	deployGrace = 10 * time.Minute
)

type releaseRow struct {
	Release   string `json:"release"`
	FirstSeen int64  `json:"firstSeen"` // when a session first ran it: when it was deployed
	LastSeen  int64  `json:"lastSeen"`  // the latest event of any session on it, in the period
	Sessions  uint64 `json:"sessions"`  // that started on it in the period
	Active    uint64 `json:"active"`    // with an event in the last 30 minutes
	Status    string `json:"status"`    // latest, or outdated (an older one than the latest)
}

type adoptionPoint struct {
	At        int64             `json:"at"`
	ByRelease map[string]uint64 `json:"byRelease"` // sessions with an event in that hour or day, by release
}

type straggler struct {
	SessionID string `json:"sessionId"`
	UserHash  string `json:"userHash"`
	Release   string `json:"release"`
	App       string `json:"app,omitempty"`
	StartedAt int64  `json:"startedAt"`
	LastSeen  int64  `json:"lastSeen"`
	Events    uint64 `json:"events"` // sent since the latest release went out
	// Kind is "carried" (the session began before the latest release and was never reloaded) or "served" (it began after, and was
	// still handed the old build).
	Kind    string `json:"kind"`
	Browser string `json:"browser,omitempty"`
	Device  string `json:"device,omitempty"`
}

type releaseData struct {
	rows       []releaseRow
	adoption   []adoptionPoint
	stragglers []straggler
}

// releaseSource is where the numbers come from (ClickHouse and Mongo; a fake in the tests).
type releaseSource interface {
	load(ctx context.Context, fromMs, toMs int64, u bucketUnit, app string, nowMs int64) (releaseData, error)
}

// markOutdated names the latest release (the one deployed most recently) and marks every other as outdated.
func markOutdated(rows []releaseRow) string {
	latest := ""
	var at int64 = -1
	for _, r := range rows {
		if r.FirstSeen > at {
			latest, at = r.Release, r.FirstSeen
		}
	}
	for i := range rows {
		rows[i].Status = "outdated"
		if rows[i].Release == latest {
			rows[i].Status = "latest"
		}
	}
	return latest
}

// stragglerKind says how a session came to run the old build: carried over the deploy, or served it afterwards.
func stragglerKind(startedAt, deployedAt int64) string {
	if startedAt < deployedAt+deployGrace.Milliseconds() {
		return "carried"
	}
	return "served"
}

// GET /v1/releases?from=&to=&bucket=hour|day&app=: the releases that ran in the period (newest first), how many sessions were on each over
// time, and the sessions still running an older release than the latest after it went out.
func (s *Server) releases(w http.ResponseWriter, r *http.Request, p principal) {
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
		writeErr(w, 400, "the period is too long for this bucket")
		return
	}
	app := q.Get("app")
	if len(app) > 64 {
		writeErr(w, 400, "app is too long")
		return
	}
	now := time.Now().UnixMilli()
	d, err := s.rels.load(r.Context(), from, to, u, app, now)
	if err != nil {
		s.log.Error("releases", "err", err)
		writeErr(w, 500, "query failed")
		return
	}
	if d.rows == nil {
		d.rows = []releaseRow{}
	}
	if d.adoption == nil {
		d.adoption = []adoptionPoint{}
	}
	latest := markOutdated(d.rows)
	sort.Slice(d.rows, func(i, j int) bool { return d.rows[i].FirstSeen > d.rows[j].FirstSeen })
	var deployed int64
	for _, r := range d.rows {
		if r.Release == latest {
			deployed = r.FirstSeen
		}
	}
	users := map[string]bool{}
	for i := range d.stragglers {
		st := &d.stragglers[i]
		st.Kind = stragglerKind(st.StartedAt, deployed)
		users[st.UserHash] = true
		if !p.access.Allows(st.App) { // browser and device are detail data
			st.Browser, st.Device = "", ""
		}
	}
	total := len(d.stragglers)
	if d.stragglers == nil {
		d.stragglers = []straggler{}
	}
	writeJSON(w, 200, map[string]any{
		"from": from, "to": to, "bucket": u.name, "latest": latest, "deployedAt": deployed,
		"releases": d.rows, "adoption": d.adoption,
		"stragglers": map[string]any{"sessions": total, "capped": total >= maxStragglers, "users": len(users), "list": d.stragglers},
	})
}

type chReleases struct{ s *Server }

// sessionRelease is each session's release, when it started and in which app, from its session.start event (looking back a week before the period, because a single-page app session can be open for days).
func sessionRelease(fromMs, toMs int64, appFilter bool) string {
	extra := ""
	if appFilter {
		extra = " AND app = @app"
	}
	return fmt.Sprintf(`(SELECT session_id, anyLast(JSONExtractString(attrs, 'release')) AS rel, toInt64(min(toUnixTimestamp64Milli(ts))) AS started, any(app) AS s_app,
  any(JSONExtractString(attrs, 'browser')) AS s_browser, any(JSONExtractString(attrs, 'device')) AS s_device FROM events
  WHERE name = 'session.start' AND ts >= fromUnixTimestamp64Milli(%d) AND ts < fromUnixTimestamp64Milli(%d)%s GROUP BY session_id HAVING rel != '')`,
		fromMs-releaseLookback.Milliseconds(), toMs, extra)
}

func (c chReleases) load(ctx context.Context, fromMs, toMs int64, u bucketUnit, app string, nowMs int64) (releaseData, error) {
	var d releaseData
	args := []any{}
	if app != "" {
		args = append(args, clickhouse.Named("app", app))
	}
	rm := sessionRelease(fromMs, toMs, app != "")
	inRange := fmt.Sprintf("e.ts >= fromUnixTimestamp64Milli(%d) AND e.ts < fromUnixTimestamp64Milli(%d)", fromMs, toMs)

	// the releases that ran in the period
	rows, err := c.s.ch.Query(ctx, fmt.Sprintf(`SELECT r.rel, uniqExactIf(e.session_id, r.started >= %d AND r.started < %d), toInt64(max(toUnixTimestamp64Milli(e.ts))),
  uniqExactIf(e.session_id, e.ts >= fromUnixTimestamp64Milli(%d))
FROM events AS e INNER JOIN %s AS r ON e.session_id = r.session_id WHERE %s GROUP BY r.rel`, fromMs, toMs, nowMs-activeWindow.Milliseconds(), rm, inRange), args...)
	if err != nil {
		return d, err
	}
	byRel := map[string]*releaseRow{}
	for rows.Next() {
		var rr releaseRow
		if err := rows.Scan(&rr.Release, &rr.Sessions, &rr.LastSeen, &rr.Active); err != nil {
			rows.Close()
			return d, err
		}
		byRel[rr.Release] = &rr
	}
	if err := rows.Err(); err != nil {
		return d, err
	}
	rows.Close()

	// when each was deployed, over everything kept
	rows, err = c.s.ch.Query(ctx, releaseFirstSeenSQL, toMs)
	if err != nil {
		return d, err
	}
	for rows.Next() {
		var rel string
		var at int64
		if err := rows.Scan(&rel, &at); err != nil {
			rows.Close()
			return d, err
		}
		if r, ok := byRel[rel]; ok {
			r.FirstSeen = at
		}
	}
	if err := rows.Err(); err != nil {
		return d, err
	}
	rows.Close()
	for _, r := range byRel {
		d.rows = append(d.rows, *r)
	}

	// sessions on each release, by hour or day
	interval := "INTERVAL 1 HOUR"
	if u.name == "day" {
		interval = "INTERVAL 1 DAY"
	}
	rows, err = c.s.ch.Query(ctx, `SELECT toInt64(toUnixTimestamp(toStartOfInterval(e.ts, `+interval+`, 'UTC'))) * 1000 AS at, r.rel, uniqExact(e.session_id)
FROM events AS e INNER JOIN `+rm+` AS r ON e.session_id = r.session_id WHERE `+inRange+` GROUP BY at, r.rel`, args...)
	if err != nil {
		return d, err
	}
	pts := map[int64]map[string]uint64{}
	for rows.Next() {
		var at int64
		var rel string
		var n uint64
		if err := rows.Scan(&at, &rel, &n); err != nil {
			rows.Close()
			return d, err
		}
		if pts[at] == nil {
			pts[at] = map[string]uint64{}
		}
		pts[at][rel] = n
	}
	if err := rows.Err(); err != nil {
		return d, err
	}
	rows.Close()
	for _, b := range fillBuckets(fromMs, toMs, u, nil) {
		by := pts[b.At]
		if by == nil {
			by = map[string]uint64{}
		}
		d.adoption = append(d.adoption, adoptionPoint{At: b.At, ByRelease: by})
	}

	// who is still on an older release after the latest went out
	var latest string
	var deployed int64 = -1
	for _, r := range d.rows {
		if r.FirstSeen > deployed {
			latest, deployed = r.Release, r.FirstSeen
		}
	}
	if latest == "" {
		return d, nil
	}
	srows, err := c.s.ch.Query(ctx, fmt.Sprintf(`SELECT e.session_id, r.rel, r.started, r.s_app, r.s_browser, r.s_device, toInt64(max(toUnixTimestamp64Milli(e.ts))), count()
FROM events AS e INNER JOIN %s AS r ON e.session_id = r.session_id
WHERE e.ts >= fromUnixTimestamp64Milli(%d) AND e.ts < fromUnixTimestamp64Milli(%d) AND r.rel != @latest
GROUP BY e.session_id, r.rel, r.started, r.s_app, r.s_browser, r.s_device ORDER BY max(e.ts) DESC LIMIT %d`, rm, deployed, toMs, maxStragglers),
		append(args, clickhouse.Named("latest", latest))...)
	if err != nil {
		return d, err
	}
	var ids []string
	for srows.Next() {
		var st straggler
		if err := srows.Scan(&st.SessionID, &st.Release, &st.StartedAt, &st.App, &st.Browser, &st.Device, &st.LastSeen, &st.Events); err != nil {
			srows.Close()
			return d, err
		}
		d.stragglers = append(d.stragglers, st)
		ids = append(ids, st.SessionID)
	}
	if err := srows.Err(); err != nil {
		return d, err
	}
	srows.Close()
	if len(ids) > 0 { // the pseudonymous user, as the session list shows it
		cur, err := c.s.db.Collection("sessions").Find(ctx, bson.M{"_id": bson.M{"$in": ids}}, options.Find().SetProjection(bson.M{"userHash": 1}))
		if err != nil {
			return d, err
		}
		var docs []struct {
			ID       string `bson:"_id"`
			UserHash string `bson:"userHash"`
		}
		if err := cur.All(ctx, &docs); err != nil {
			return d, err
		}
		hash := map[string]string{}
		for _, x := range docs {
			hash[x.ID] = x.UserHash
		}
		for i := range d.stragglers {
			d.stragglers[i].UserHash = hash[d.stragglers[i].SessionID]
		}
	}
	return d, nil
}
