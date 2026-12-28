package main

import (
	"context"
	"sort"

	"journeyaws/services/internal/model"
)

// sessionStats are per-session analytics computed from skeleton fields only (type, name, severity, duration),
// so every authenticated user may see them. The UI turns them into an outcome and an experience score.
type sessionStats struct {
	APICalls    uint64  `json:"apiCalls"`
	APIErrors   uint64  `json:"apiErrors"`
	APIP95Ms    uint64  `json:"apiP95Ms"`
	JSErrors    uint64  `json:"jsErrors"`
	LCPMs       *uint64 `json:"lcpMs,omitempty"`
	Conversions uint64  `json:"conversions"`
	// Clicks and RageClicks come from click times only (skeleton data), so every signed-in user may see them.
	Clicks     uint64 `json:"clicks"`
	RageClicks uint64 `json:"rageClicks"`
}

type aggregates struct {
	APICalls  uint64 `json:"apiCalls"`
	APIErrors uint64 `json:"apiErrors"`
	APIP95Ms  uint64 `json:"apiP95Ms"`
}

// Event names the analytics rely on. The SDK emits http.request for browser fetches; apps emit the others.
const (
	evAPICall    = "http.request"
	evLCP        = "web.lcp"
	evConversion = "conversion"
	evClick      = "click"
)

// Rage clicks, counted without the element (which is detail data): bursts of at least rageMin clicks where each click
// is within rageGapMs of the one before. The session page, which may see the element, is stricter (same element).
const (
	rageMin   = 3
	rageGapMs = 1000
)

// rageBursts counts the rage-click bursts in click times (milliseconds, ascending).
func rageBursts(ts []int64) uint64 {
	var n uint64
	run := 0
	for i, t := range ts {
		if i > 0 && t-ts[i-1] <= rageGapMs {
			run++
		} else {
			run = 1
		}
		if run == rageMin {
			n++ // count a burst once, when it reaches the minimum
		}
	}
	return n
}

// pathOf is the ordered list of micro apps a session visited, from its navigation steps (consecutive repeats collapsed).
func pathOf(steps []model.Step) []string {
	sorted := append([]model.Step(nil), steps...)
	sort.SliceStable(sorted, func(i, j int) bool { return sorted[i].TS < sorted[j].TS })
	path := []string{}
	for _, s := range sorted {
		if s.App != "" && (len(path) == 0 || path[len(path)-1] != s.App) {
			path = append(path, s.App)
		}
	}
	return path
}

const statsSQL = `SELECT session_id,
  uniqExactIf(event_id, name = '` + evAPICall + `'),
  uniqExactIf(event_id, name = '` + evAPICall + `' AND severity = 'error'),
  toUInt64(ifNotFinite(round(quantileIf(0.95)(ifNull(duration_ms, 0), name = '` + evAPICall + `')), 0)),
  uniqExactIf(event_id, type = 'error'),
  toUInt64(maxIf(ifNull(duration_ms, 0), name = '` + evLCP + `')),
  uniqExactIf(event_id, name = '` + evLCP + `'),
  uniqExactIf(event_id, name = '` + evConversion + `'),
  uniqExactIf(event_id, type = 'ui' AND name = '` + evClick + `')
FROM events WHERE session_id IN ? GROUP BY session_id`

// One row per click (event_id repeats are collapsed), in time order within each session.
const clickTimesSQL = `SELECT session_id, toInt64(min(toUnixTimestamp64Milli(ts))) AS t
FROM events WHERE session_id IN ? AND type = 'ui' AND name = '` + evClick + `'
GROUP BY session_id, event_id ORDER BY session_id, t`

const overallP95SQL = `SELECT toUInt64(ifNotFinite(round(quantileIf(0.95)(ifNull(duration_ms, 0), name = '` + evAPICall + `')), 0))
FROM events WHERE session_id IN ?`

// statsFor loads analytics for the given sessions (one grouped query) and the overall API p95 across all of them.
func (s *Server) statsFor(ctx context.Context, ids []string) (map[string]sessionStats, aggregates, error) {
	out, agg, err := s.sessionStatsOf(ctx, ids)
	if err != nil {
		return nil, agg, err
	}
	if len(ids) == 0 {
		return out, agg, nil
	}
	if err := s.ch.QueryRow(ctx, overallP95SQL, ids).Scan(&agg.APIP95Ms); err != nil {
		return nil, agg, err
	}
	return out, agg, nil
}

// sessionStatsOf is the numbers of each session, without the overall p95 of the group (which only a page of results needs).
func (s *Server) sessionStatsOf(ctx context.Context, ids []string) (map[string]sessionStats, aggregates, error) {
	out := map[string]sessionStats{}
	var agg aggregates
	if len(ids) == 0 {
		return out, agg, nil
	}
	rows, err := s.ch.Query(ctx, statsSQL, ids)
	if err != nil {
		return nil, agg, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var st sessionStats
		var lcp, lcpN uint64
		if err := rows.Scan(&id, &st.APICalls, &st.APIErrors, &st.APIP95Ms, &st.JSErrors, &lcp, &lcpN, &st.Conversions, &st.Clicks); err != nil {
			return nil, agg, err
		}
		if lcpN > 0 {
			st.LCPMs = &lcp
		}
		out[id] = st
		agg.APICalls += st.APICalls
		agg.APIErrors += st.APIErrors
	}
	if err := rows.Err(); err != nil {
		return nil, agg, err
	}
	if err := s.addRageClicks(ctx, ids, out); err != nil {
		return nil, agg, err
	}
	return out, agg, nil
}

// addRageClicks fills RageClicks for each session from its click times.
func (s *Server) addRageClicks(ctx context.Context, ids []string, out map[string]sessionStats) error {
	rows, err := s.ch.Query(ctx, clickTimesSQL, ids)
	if err != nil {
		return err
	}
	defer rows.Close()
	times := map[string][]int64{}
	for rows.Next() {
		var id string
		var t int64
		if err := rows.Scan(&id, &t); err != nil {
			return err
		}
		times[id] = append(times[id], t)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for id, ts := range times {
		if st, ok := out[id]; ok {
			st.RageClicks = rageBursts(ts)
			out[id] = st
		}
	}
	return nil
}
