package main

import (
	"net/http"
	"strconv"
	"strings"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	"journeyaws/services/internal/model"
	"journeyaws/services/internal/userhash"
)

// The session list is read a page at a time, newest first, so a long history is never loaded (or computed) all at once. A page can be
// narrowed to the sessions that have errors, page clicks, rage clicks or a feedback answer: a session must have every one asked for.

const (
	defaultSessionLimit = 50
	maxSessionLimit     = 100
	// With a filter that needs ClickHouse the sessions are read in batches and checked, until a page is full. This is the most that one request
	// looks through, so a rare filter on a long history cannot make one request read it all: the answer then says where to go on from.
	maxSessionScan = 2000
)

// sessionHas is what a session must have to be listed. Everything switched on must be true of a session (AND).
type sessionHas struct{ errors, clicks, rage, feedback bool }

// parseHas reads `has=errors,clicks,rage,feedback` (any of them, any order). It reports false for a name it does not know.
func parseHas(v string) (sessionHas, bool) {
	var h sessionHas
	if strings.TrimSpace(v) == "" {
		return h, true
	}
	for _, name := range strings.Split(v, ",") {
		switch strings.TrimSpace(name) {
		case "errors":
			h.errors = true
		case "clicks":
			h.clicks = true
		case "rage":
			h.rage = true
		case "feedback":
			h.feedback = true
		default:
			return h, false
		}
	}
	return h, true
}

// needsAnalytics: errors are counted on the session itself (Mongo); the rest are read from the events in ClickHouse.
func (h sessionHas) needsAnalytics() bool { return h.clicks || h.rage || h.feedback }

// sessionAfter is where the next page starts: just after this session in newest-first order.
type sessionAfter struct {
	ts int64
	id string
}

func afterOf(d sessionDoc) *sessionAfter { return &sessionAfter{ts: d.StartedAt, id: d.SessionID} }

// collectSessions gathers one page of up to `limit` sessions that `keep` accepts (nil keeps all), newest first, reading from `fetch` in
// batches. It returns the page and, when there may be more, where the next page starts. It reads one session more than the page to know that.
func collectSessions(limit int, after *sessionAfter, batch int, fetch func(after *sessionAfter, n int) ([]sessionDoc, error), keep func([]sessionDoc) ([]bool, error)) ([]sessionDoc, *sessionAfter, error) {
	want := limit + 1
	if keep == nil {
		batch = want
	}
	page := []sessionDoc{}
	scanned := 0
	for {
		docs, err := fetch(after, batch)
		if err != nil {
			return nil, nil, err
		}
		ok := make([]bool, len(docs))
		for i := range ok {
			ok[i] = true
		}
		if keep != nil && len(docs) > 0 {
			if ok, err = keep(docs); err != nil {
				return nil, nil, err
			}
		}
		for i, d := range docs {
			scanned++
			if !ok[i] {
				continue
			}
			page = append(page, d)
			if len(page) == want {
				return page[:limit], afterOf(page[limit-1]), nil // one more exists: the next page starts after the last one shown
			}
		}
		if len(docs) < batch {
			return page, nil, nil // everything was read
		}
		after = afterOf(docs[len(docs)-1])
		if scanned >= maxSessionScan {
			return page, after, nil // not read to the end: ask again from here
		}
	}
}

type sessionItem struct {
	model.SessionSummary
	Path     []string      `json:"path"`
	Stats    *sessionStats `json:"stats,omitempty"`
	Feedback *fbAnswer     `json:"feedback,omitempty"` // the NPS answer, only of an app the caller has detail access to
}

// GET /v1/sessions?limit=&cursor=&has=&username=&sessionId=&from=&to=: one page of sessions, newest first.
// `limit` is 50 unless given (at most 100). `has` is a list of errors, clicks, rage and feedback: a session must have all of them. `nextCursor`
// is in the answer when there may be more: pass it back as `cursor` to get the next page.
func (s *Server) listSessions(w http.ResponseWriter, r *http.Request, p principal) {
	q := r.URL.Query()
	filter := bson.M{}
	switch {
	case q.Get("sessionId") != "":
		filter["_id"] = q.Get("sessionId")
	case q.Get("username") != "":
		filter["userHash"] = userhash.Hash(s.userKey, q.Get("username"))
	case q.Get("userHash") != "":
		filter["userHash"] = q.Get("userHash")
	}
	tr := bson.M{}
	if v, err := strconv.ParseInt(q.Get("from"), 10, 64); err == nil {
		tr["$gte"] = v
	}
	if v, err := strconv.ParseInt(q.Get("to"), 10, 64); err == nil {
		tr["$lte"] = v
	}
	limit := defaultSessionLimit
	if v, err := strconv.Atoi(q.Get("limit")); err == nil && v > 0 {
		limit = min(v, maxSessionLimit)
	}
	has, ok := parseHas(q.Get("has"))
	if !ok {
		writeErr(w, 400, "has is a list of errors, clicks, rage and feedback")
		return
	}
	var after *sessionAfter
	if c := q.Get("cursor"); c != "" {
		ts, id, ok := decodeCursor(c)
		if !ok {
			writeErr(w, 400, "invalid cursor")
			return
		}
		after = &sessionAfter{ts: ts, id: id}
	}
	if has.errors {
		filter["errorCount"] = bson.M{"$gt": 0}
	}
	if f := envSessionFilter(parseEnvSel(q.Get("env"))); f != nil {
		filter["$or"] = f["$or"] // a session is in when one of its apps ran in the environment picked for it
	}

	ctx := r.Context()
	fetch := func(after *sessionAfter, n int) ([]sessionDoc, error) {
		conds := []bson.M{filter}
		if len(tr) > 0 {
			conds = append(conds, bson.M{"startedAt": tr})
		}
		if after != nil {
			conds = append(conds, bson.M{"$or": bson.A{
				bson.M{"startedAt": bson.M{"$lt": after.ts}},
				bson.M{"startedAt": after.ts, "_id": bson.M{"$lt": after.id}},
			}})
		}
		cur, err := s.db.Collection("sessions").Find(ctx, bson.M{"$and": conds},
			options.Find().SetSort(bson.D{{Key: "startedAt", Value: -1}, {Key: "_id", Value: -1}}).SetLimit(int64(n)).SetProjection(bson.M{"steps.route": 0}))
		if err != nil {
			return nil, err
		}
		docs := []sessionDoc{}
		return docs, cur.All(ctx, &docs)
	}
	var keep func([]sessionDoc) ([]bool, error)
	if has.needsAnalytics() {
		keep = func(docs []sessionDoc) ([]bool, error) {
			ids := idsOf(docs)
			stats, _, err := s.sessionStatsOf(ctx, ids)
			if err != nil {
				return nil, err
			}
			var answers map[string]fbAnswer
			if has.feedback {
				if answers, err = s.feedbackFor(ctx, ids, p.access, false); err != nil {
					return nil, err
				}
			}
			return matchSessions(docs, stats, answers, has), nil
		}
	}
	docs, next, err := collectSessions(limit, after, min(max(limit*5, 50), 200), fetch, keep)
	if err != nil {
		s.log.Error("list sessions", "err", err)
		writeErr(w, 500, "query failed")
		return
	}
	ids := idsOf(docs)
	// The numbers beside each session are best effort when nothing was filtered by them: if ClickHouse is unavailable the list still works.
	stats, agg, statsErr := s.statsFor(ctx, ids)
	if statsErr != nil {
		s.log.Error("session stats", "err", statsErr)
	}
	answers, ansErr := s.feedbackFor(ctx, ids, p.access, false)
	if ansErr != nil {
		s.log.Error("session feedback", "err", ansErr)
	}
	out := make([]sessionItem, len(docs))
	for i := range docs {
		if docs[i].Apps == nil {
			docs[i].Apps = []string{}
		}
		out[i] = sessionItem{SessionSummary: docs[i].SessionSummary, Path: pathOf(docs[i].Steps)}
		if st, ok := stats[docs[i].SessionID]; ok {
			out[i].Stats = &st
		}
		if f, ok := answers[docs[i].SessionID]; ok {
			out[i].Feedback = &f
		}
	}
	resp := map[string]any{"sessions": out}
	if statsErr == nil {
		resp["aggregates"] = agg
	}
	if next != nil {
		resp["nextCursor"] = encodeCursor(next.ts, next.id)
	}
	writeJSON(w, 200, resp)
}

func idsOf(docs []sessionDoc) []string {
	ids := make([]string, len(docs))
	for i := range docs {
		ids[i] = docs[i].SessionID
	}
	return ids
}

// matchSessions says, for each session, whether it has everything asked for (a session with no stats has no clicks).
func matchSessions(docs []sessionDoc, stats map[string]sessionStats, answers map[string]fbAnswer, has sessionHas) []bool {
	out := make([]bool, len(docs))
	for i, d := range docs {
		st := stats[d.SessionID]
		_, answered := answers[d.SessionID]
		out[i] = (!has.errors || d.ErrorCount > 0) && (!has.clicks || st.Clicks > 0) && (!has.rage || st.RageClicks > 0) && (!has.feedback || answered)
	}
	return out
}
