package main

import (
	"context"
	"math"
	"net/http"
	"strconv"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
)

// The Overview page compares one period with another (this week with the last). Both numbers must cover every session in
// the period, so they are counted here rather than from the capped session list. Skeleton fields only (type, name,
// severity, duration), so every signed-in user may see them, like the other statistics.

const maxOverviewDays = 31

// overviewBucket is the sessions that started in one hour or one UTC day (`at` is when it starts, epoch ms).
type overviewBucket struct {
	At       int64  `json:"at"`
	Sessions uint64 `json:"sessions"`
}

type overviewTotals struct {
	Sessions   uint64  `json:"sessions"`
	Converted  uint64  `json:"converted"`  // sessions with at least one conversion
	WithErrors uint64  `json:"withErrors"` // sessions with at least one JavaScript error
	APICalls   uint64  `json:"apiCalls"`
	APIErrors  uint64  `json:"apiErrors"`
	APIP95Ms   float64 `json:"apiP95Ms"`
}

const overviewTotalsSQL = `SELECT uniqExact(session_id), uniqExactIf(session_id, name = '` + evConversion + `'),
  uniqExactIf(session_id, type = 'error'),
  uniqExactIf(event_id, name = '` + evAPICall + `'), uniqExactIf(event_id, name = '` + evAPICall + `' AND severity = 'error'),
  toFloat64(quantileTDigestIf(0.95)(toFloat64(ifNull(duration_ms, 0)), name = '` + evAPICall + `'))
FROM events WHERE ts >= fromUnixTimestamp64Milli(?) AND ts < fromUnixTimestamp64Milli(?)`

func (s *Server) overviewTotals(ctx context.Context, fromMs, toMs int64) (overviewTotals, error) {
	var t overviewTotals
	var p95 float64
	if err := s.ch.QueryRow(ctx, overviewTotalsSQL, fromMs, toMs).Scan(&t.Sessions, &t.Converted, &t.WithErrors, &t.APICalls, &t.APIErrors, &p95); err != nil {
		return t, err
	}
	if math.IsNaN(p95) || math.IsInf(p95, 0) {
		p95 = 0
	}
	t.APIP95Ms = math.Round(p95)
	return t, nil
}

// bucketUnit is how a period is divided for the chart: by the hour, for a day or two, or by UTC day.
type bucketUnit struct {
	name   string
	every  time.Duration
	mongo  string // the $dateToString format that names a bucket
	layout string // the same name as a Go time layout
	max    time.Duration
}

var (
	unitHour = bucketUnit{"hour", time.Hour, "%Y-%m-%dT%H", "2006-01-02T15", 72 * time.Hour}
	unitDay  = bucketUnit{"day", 24 * time.Hour, "%Y-%m-%d", "2006-01-02", maxOverviewDays * 24 * time.Hour}
)

func unitOf(name string) (bucketUnit, bool) {
	switch name {
	case "", "day":
		return unitDay, true
	case "hour":
		return unitHour, true
	}
	return bucketUnit{}, false
}

// overviewBuckets counts sessions by the hour or UTC day they started, with a bucket for every one in the period (0 when none).
func (s *Server) overviewBuckets(ctx context.Context, fromMs, toMs int64, u bucketUnit, picks []envPick) ([]overviewBucket, error) {
	match := bson.M{"startedAt": bson.M{"$gte": fromMs, "$lt": toMs}}
	if f := envSessionFilter(picks); f != nil {
		match["$or"] = f["$or"]
	}
	cur, err := s.db.Collection("sessions").Aggregate(ctx, []bson.M{
		{"$match": match},
		{"$group": bson.M{"_id": bson.M{"$dateToString": bson.M{"format": u.mongo, "date": bson.M{"$toDate": "$startedAt"}, "timezone": "UTC"}}, "n": bson.M{"$sum": 1}}},
	})
	if err != nil {
		return nil, err
	}
	var rows []struct {
		Key string `bson:"_id"`
		N   int64  `bson:"n"`
	}
	if err := cur.All(ctx, &rows); err != nil {
		return nil, err
	}
	counts := map[string]uint64{}
	for _, r := range rows {
		counts[r.Key] = uint64(r.N)
	}
	return fillBuckets(fromMs, toMs, u, counts), nil
}

// fillBuckets returns one entry for each hour or UTC day from `from` up to (not including) `to`, so a quiet one shows as 0.
// The first starts at the beginning of the hour or day that `from` falls in.
func fillBuckets(fromMs, toMs int64, u bucketUnit, counts map[string]uint64) []overviewBucket {
	out := []overviewBucket{}
	if toMs <= fromMs {
		return out
	}
	t := time.UnixMilli(fromMs).UTC().Truncate(u.every)
	for end := time.UnixMilli(toMs).UTC(); t.Before(end); t = t.Add(u.every) {
		out = append(out, overviewBucket{At: t.UnixMilli(), Sessions: counts[t.Format(u.layout)]})
	}
	return out
}

// GET /v1/overview?from=&to=&bucket=hour|day (epoch ms, to exclusive): totals and sessions per hour or per day for the period.
func (s *Server) overview(w http.ResponseWriter, r *http.Request, _ principal) {
	q := r.URL.Query()
	from, err1 := strconv.ParseInt(q.Get("from"), 10, 64)
	to, err2 := strconv.ParseInt(q.Get("to"), 10, 64)
	if err1 != nil || err2 != nil || from <= 0 || to <= from {
		writeErr(w, 400, "from and to are required (epoch ms), and to must be after from")
		return
	}
	u, ok := unitOf(r.URL.Query().Get("bucket"))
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
	totals, err := s.overviewTotals(r.Context(), from, to)
	if err != nil {
		s.log.Error("overview totals", "err", err)
		writeErr(w, 500, "query failed")
		return
	}
	buckets, err := s.overviewBuckets(r.Context(), from, to, u, parseEnvSel(q.Get("env")))
	if err != nil {
		s.log.Error("overview buckets", "err", err)
		writeErr(w, 500, "query failed")
		return
	}
	writeJSON(w, 200, map[string]any{"from": from, "to": to, "bucket": u.name, "totals": totals, "buckets": buckets})
}
