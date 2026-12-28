package main

import (
	"context"
	"crypto/sha1"
	"encoding/hex"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

// Issues: the errors of an app, grouped the way GitHub groups work, as numbered items that are open or closed. An issue is one
// kind of error: the same JavaScript message, the same failing API call (method, path and status), or the same failing backend
// request. Events are grouped by a fingerprint of (app, source, normalised text); the numbers and the open/closed state are kept in
// Mongo. What is an issue is worked out from the events themselves, so nothing is lost if the issue list is rebuilt, and a number is
// given the first time an error is seen in the list (oldest first), then stays.
//
// The text of an error (its message) is detail data, so every issue is limited to the apps the caller has detail access to.
// Which kinds of error become issues is set per app suite in Administration > Journey configuration (see settings.go).

const (
	srcJS      = "javascript" // the page's own code threw: js.error events
	srcAPI     = "api"        // a call from the browser to the backend failed
	srcBackend = "backend"    // the backend's own request span failed
	// An issue's first and last time are looked up over this long, so one that went quiet is still found when it comes back.
	issueLookback = 90 * 24 * time.Hour
	maxIssueRows  = 500
	recentIssues  = 10 // events shown on an issue at first; "load more" gets the next ones
	maxRecentPage = 50
)

var issueKinds = []string{srcJS, srcAPI, srcBackend}

// issueGroup is one kind of error as the events say it, before it has a number.
type issueGroup struct {
	App         string
	Source      string
	Key         string // the normalised text, also the title
	FirstSeen   int64
	LastSeen    int64
	Occurrences uint64 // in the period asked for
	Sessions    uint64
}

func fingerprint(app, source, key string) string {
	h := sha1.Sum([]byte(app + "\x00" + source + "\x00" + key))
	return hex.EncodeToString(h[:10])
}

// issueDoc is what Mongo keeps: the number and the state. Everything else about an issue comes from the events.
type issueDoc struct {
	ID        string `bson:"_id"` // the fingerprint
	Number    int64  `bson:"number"`
	App       string `bson:"app"`
	Source    string `bson:"source"`
	Key       string `bson:"key"`
	State     string `bson:"state"` // open, closed or ignored
	ClosedAt  int64  `bson:"closedAt"`
	ClosedBy  string `bson:"closedBy"`
	IgnoredAt int64  `bson:"ignoredAt"`
	IgnoredBy string `bson:"ignoredBy"`
	CreatedAt int64  `bson:"createdAt"`
}

// issueStore is the persistence the issue handlers need.
type issueStore interface {
	// ensure gives every group a number (in the order given for the new ones) and returns the saved document of each, by fingerprint.
	ensure(ctx context.Context, groups []issueGroup, now int64) (map[string]issueDoc, error)
	byNumber(ctx context.Context, n int64) (issueDoc, bool, error)
	setState(ctx context.Context, n int64, state, by string, now int64) (issueDoc, bool, error)
}

type mongoIssues struct{ db *mongo.Database }

func (m *mongoIssues) ensure(ctx context.Context, groups []issueGroup, now int64) (map[string]issueDoc, error) {
	col := m.db.Collection("issues")
	ids := make([]string, len(groups))
	for i, g := range groups {
		ids[i] = fingerprint(g.App, g.Source, g.Key)
	}
	have, err := m.find(ctx, bson.M{"_id": bson.M{"$in": ids}})
	if err != nil {
		return nil, err
	}
	for i, g := range groups {
		if _, ok := have[ids[i]]; ok {
			continue
		}
		// Take the next number, then insert only if nobody else did meanwhile. Losing the race leaves a gap in the numbers (never a repeat).
		var c struct {
			N int64 `bson:"n"`
		}
		if err := m.db.Collection("counters").FindOneAndUpdate(ctx, bson.M{"_id": "issues"}, bson.M{"$inc": bson.M{"n": 1}},
			options.FindOneAndUpdate().SetUpsert(true).SetReturnDocument(options.After)).Decode(&c); err != nil {
			return nil, err
		}
		doc := issueDoc{ID: ids[i], Number: c.N, App: g.App, Source: g.Source, Key: g.Key, State: "open", CreatedAt: now}
		if _, err := col.UpdateOne(ctx, bson.M{"_id": doc.ID}, bson.M{"$setOnInsert": doc}, options.UpdateOne().SetUpsert(true)); err != nil {
			return nil, err
		}
	}
	return m.find(ctx, bson.M{"_id": bson.M{"$in": ids}})
}

func (m *mongoIssues) find(ctx context.Context, filter bson.M) (map[string]issueDoc, error) {
	cur, err := m.db.Collection("issues").Find(ctx, filter, options.Find().SetLimit(2*maxIssueRows))
	if err != nil {
		return nil, err
	}
	var docs []issueDoc
	if err := cur.All(ctx, &docs); err != nil {
		return nil, err
	}
	out := make(map[string]issueDoc, len(docs))
	for _, d := range docs {
		out[d.ID] = d
	}
	return out, nil
}

func (m *mongoIssues) byNumber(ctx context.Context, n int64) (issueDoc, bool, error) {
	var d issueDoc
	err := m.db.Collection("issues").FindOne(ctx, bson.M{"number": n}).Decode(&d)
	if err == mongo.ErrNoDocuments {
		return d, false, nil
	}
	return d, err == nil, err
}

func (m *mongoIssues) setState(ctx context.Context, n int64, state, by string, now int64) (issueDoc, bool, error) {
	set := bson.M{"state": state}
	switch state {
	case "closed":
		set["closedAt"], set["closedBy"] = now, by
	case "ignored":
		set["ignoredAt"], set["ignoredBy"] = now, by
	}
	var d issueDoc
	err := m.db.Collection("issues").FindOneAndUpdate(ctx, bson.M{"number": n}, bson.M{"$set": set},
		options.FindOneAndUpdate().SetReturnDocument(options.After)).Decode(&d)
	if err == mongo.ErrNoDocuments {
		return d, false, nil
	}
	return d, err == nil, err
}

// issueView is one issue as the API returns it.
type issueView struct {
	Number      int64  `json:"number"`
	Title       string `json:"title"`
	Source      string `json:"source"`
	App         string `json:"app"`
	State       string `json:"state"`     // open, closed or ignored
	Regressed   bool   `json:"regressed"` // it was closed, and it happened again afterwards: shown as open (an ignored issue never comes back by itself)
	FirstSeen   int64  `json:"firstSeen"`
	LastSeen    int64  `json:"lastSeen"`
	Occurrences uint64 `json:"occurrences"` // in the period
	Sessions    uint64 `json:"sessions"`
	ClosedAt    int64  `json:"closedAt,omitempty"`
	ClosedBy    string `json:"closedBy,omitempty"`
	IgnoredAt   int64  `json:"ignoredAt,omitempty"`
	IgnoredBy   string `json:"ignoredBy,omitempty"`
}

// viewOf joins what the events say with what is saved. A closed issue that happened again after it was closed counts as open again; an ignored one stays ignored.
func viewOf(g issueGroup, d issueDoc) issueView {
	v := issueView{Number: d.Number, Title: g.Key, Source: g.Source, App: g.App, State: d.State, FirstSeen: g.FirstSeen, LastSeen: g.LastSeen, Occurrences: g.Occurrences, Sessions: g.Sessions}
	if d.State == "closed" {
		v.ClosedAt, v.ClosedBy = d.ClosedAt, d.ClosedBy
		if g.LastSeen > d.ClosedAt {
			v.State, v.Regressed = "open", true
		}
	} else if d.State == "ignored" {
		v.State, v.IgnoredAt, v.IgnoredBy = "ignored", d.IgnoredAt, d.IgnoredBy // it stays ignored however often it happens
	} else {
		v.State = "open"
	}
	return v
}

// issueScan is where the errors are counted (ClickHouse; a fake in the tests).
type issueScan interface {
	// groups: every kind of error with occurrences in the period, for these apps only (nil is every app).
	groups(ctx context.Context, fromMs, toMs int64, apps []string) ([]issueGroup, error)
	occurrences(ctx context.Context, d issueDoc, fromMs, toMs int64, u bucketUnit) (issueDetail, error)
	// recent: one page of the latest events, newest first, and whether there are more after it.
	recent(ctx context.Context, d issueDoc, fromMs, toMs int64, limit, offset int) ([]issueOccurrence, bool, error)
}

type issueOccurrence struct {
	At        int64  `json:"at"`
	SessionID string `json:"sessionId"`
	Route     string `json:"route,omitempty"`
	Release   string `json:"release,omitempty"`
	Browser   string `json:"browser,omitempty"`
	Device    string `json:"device,omitempty"`
}

type issueRelease struct {
	Release     string `json:"release"`
	FirstSeen   int64  `json:"firstSeen"` // of the release itself, so the list reads oldest to newest
	Occurrences uint64 `json:"occurrences"`
	Sessions    uint64 `json:"sessions"`
}

type issueDetail struct {
	FirstSeen   int64             `json:"firstSeen"`
	LastSeen    int64             `json:"lastSeen"`
	Occurrences uint64            `json:"occurrences"`
	Sessions    uint64            `json:"sessions"`
	Buckets     []overviewBucket  `json:"buckets"` // occurrences per hour or day (the Sessions field holds the count)
	Recent      []issueOccurrence `json:"recent"`
	RecentMore  bool              `json:"recentMore"` // there are more events than the ones in `recent`
	Deploys     []issueRelease    `json:"deploys"`    // the releases first seen in the period (only release and firstSeen), to mark on the chart
	Releases    []issueRelease    `json:"releases"`
}

// sourceOn says whether errors of this kind become issues for the app: the suite of the app decides, and an app with no
// suite, or a suite nobody has configured, has every kind on.
func (s *Server) sourceOn(sources map[string]issueSources, app, source string) bool {
	cfg, ok := sources[s.suiteOf[app]]
	if !ok {
		return true
	}
	return cfg.on(source)
}

// appsFor is the apps the caller has detail access to: nil for all of them, or the list (possibly empty).
func appsFor(p principal) []string {
	if p.access.All {
		return nil
	}
	apps := make([]string, 0, len(p.access.Apps))
	for a, ok := range p.access.Apps {
		if ok {
			apps = append(apps, a)
		}
	}
	sort.Strings(apps)
	return apps
}

// GET /v1/issues?state=open|closed|ignored|all&source=&app=&q=&sort=recent|frequent|newest&from=&to=
// The issues that happened in the period (the past 7 days when no period is given), for the apps the caller may see in detail.
func (s *Server) listIssues(w http.ResponseWriter, r *http.Request, p principal) {
	q := r.URL.Query()
	from, to, msg := pagesRange(q)
	if msg != "" {
		writeErr(w, 400, msg)
		return
	}
	state, source, app, sortBy := q.Get("state"), q.Get("source"), q.Get("app"), q.Get("sort")
	if state == "" {
		state = "open"
	}
	if state != "open" && state != "closed" && state != "ignored" && state != "all" {
		writeErr(w, 400, "state must be open, closed, ignored or all")
		return
	}
	if source != "" && !validSource(source) {
		writeErr(w, 400, "source must be javascript, api or backend")
		return
	}
	if sortBy != "" && sortBy != "recent" && sortBy != "frequent" && sortBy != "newest" {
		writeErr(w, 400, "sort must be recent, frequent or newest")
		return
	}
	if len(app) > 64 || len(q.Get("q")) > 200 {
		writeErr(w, 400, "app or q is too long")
		return
	}
	apps := appsFor(p)
	if apps != nil && len(apps) == 0 {
		writeJSON(w, 200, map[string]any{"from": from, "to": to, "issues": []issueView{}, "counts": map[string]int{"open": 0, "closed": 0, "ignored": 0}})
		return
	}
	groups, err := s.issueScan.groups(r.Context(), from, to, apps)
	if err != nil {
		s.log.Error("issues scan", "err", err)
		writeErr(w, 500, "query failed")
		return
	}
	sources, err := s.issueSourceMap(r.Context())
	if err != nil {
		s.log.Error("issues settings", "err", err)
		writeErr(w, 500, "could not read the settings")
		return
	}
	needle := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(q.Get("q")), "#"))
	kept := groups[:0:0]
	for _, g := range groups {
		if (app != "" && g.App != app) || (source != "" && g.Source != source) || !s.sourceOn(sources, g.App, g.Source) {
			continue
		}
		kept = append(kept, g)
	}
	sort.Slice(kept, func(i, j int) bool { return kept[i].FirstSeen < kept[j].FirstSeen }) // new ones are numbered oldest first
	if len(kept) > maxIssueRows {
		sort.Slice(kept, func(i, j int) bool { return kept[i].Occurrences > kept[j].Occurrences })
		kept = kept[:maxIssueRows]
		sort.Slice(kept, func(i, j int) bool { return kept[i].FirstSeen < kept[j].FirstSeen })
	}
	docs, err := s.issues.ensure(r.Context(), kept, time.Now().UnixMilli())
	if err != nil {
		s.log.Error("issues save", "err", err)
		writeErr(w, 500, "could not read the issues")
		return
	}
	out := make([]issueView, 0, len(kept))
	counts := map[string]int{"open": 0, "closed": 0, "ignored": 0}
	for _, g := range kept {
		v := viewOf(g, docs[fingerprint(g.App, g.Source, g.Key)])
		if needle != "" && !strings.Contains(strings.ToLower(v.Title), needle) && strconv.FormatInt(v.Number, 10) != needle {
			continue
		}
		counts[v.State]++
		if state == "all" || state == v.State {
			out = append(out, v)
		}
	}
	switch sortBy {
	case "frequent":
		sort.Slice(out, func(i, j int) bool {
			return out[i].Occurrences > out[j].Occurrences || (out[i].Occurrences == out[j].Occurrences && out[i].Number < out[j].Number)
		})
	case "newest":
		sort.Slice(out, func(i, j int) bool { return out[i].Number > out[j].Number })
	default:
		sort.Slice(out, func(i, j int) bool {
			return out[i].LastSeen > out[j].LastSeen || (out[i].LastSeen == out[j].LastSeen && out[i].Number < out[j].Number)
		})
	}
	writeJSON(w, 200, map[string]any{"from": from, "to": to, "issues": out, "counts": counts})
}

func validSource(s string) bool {
	for _, x := range issueKinds {
		if x == s {
			return true
		}
	}
	return false
}

// issueFor loads the issue by the number in the path, or answers for the caller: 404 when it does not exist or is in an app they may not see in detail
// (the same answer for both, so a number reveals nothing).
func (s *Server) issueFor(w http.ResponseWriter, r *http.Request, p principal) (issueDoc, bool) {
	n, err := strconv.ParseInt(r.PathValue("number"), 10, 64)
	if err != nil || n <= 0 {
		writeErr(w, 404, "no such issue")
		return issueDoc{}, false
	}
	d, ok, err := s.issues.byNumber(r.Context(), n)
	if err != nil {
		s.log.Error("issue read", "err", err)
		writeErr(w, 500, "could not read the issue")
		return d, false
	}
	if !ok || !p.access.Allows(d.App) {
		writeErr(w, 404, "no such issue")
		return d, false
	}
	return d, true
}

// GET /v1/issues/{number}?from=&to=: one issue, with how often it happened, the latest occurrences and which releases it happened in.
func (s *Server) getIssue(w http.ResponseWriter, r *http.Request, p principal) {
	d, ok := s.issueFor(w, r, p)
	if !ok {
		return
	}
	q := r.URL.Query()
	from, to, msg := pagesRange(q)
	if msg != "" {
		writeErr(w, 400, msg)
		return
	}
	if q.Get("from") == "" && q.Get("to") == "" {
		from = to - 14*24*int64(time.Hour/time.Millisecond)
	}
	u := unitDay
	if time.Duration(to-from)*time.Millisecond <= unitHour.max {
		u = unitHour
	}
	if time.Duration(to-from)*time.Millisecond > u.max {
		writeErr(w, 400, "the period is at most 31 days")
		return
	}
	det, err := s.issueScan.occurrences(r.Context(), d, from, to, u)
	if err != nil {
		s.log.Error("issue occurrences", "err", err)
		writeErr(w, 500, "query failed")
		return
	}
	if det.Recent, det.RecentMore, err = s.issueScan.recent(r.Context(), d, from, to, recentIssues, 0); err != nil {
		s.log.Error("issue recent", "err", err)
		writeErr(w, 500, "query failed")
		return
	}
	if det.Deploys == nil {
		det.Deploys = []issueRelease{}
	}
	g := issueGroup{App: d.App, Source: d.Source, Key: d.Key, FirstSeen: det.FirstSeen, LastSeen: det.LastSeen, Occurrences: det.Occurrences, Sessions: det.Sessions}
	writeJSON(w, 200, map[string]any{"from": from, "to": to, "bucket": u.name, "issue": viewOf(g, d), "buckets": det.Buckets, "recent": det.Recent, "recentMore": det.RecentMore, "deploys": det.Deploys, "releases": det.Releases})
}

// PUT /v1/issues/{number}/state with {"state": "open"|"closed"|"ignored"}: close, ignore or reopen an issue. Anyone with detail access to the app may.
func (s *Server) putIssueState(w http.ResponseWriter, r *http.Request, p principal) {
	d, ok := s.issueFor(w, r, p)
	if !ok {
		return
	}
	var in struct {
		State string `json:"state"`
	}
	if err := decodeSmall(w, r, &in); err != nil || (in.State != "open" && in.State != "closed" && in.State != "ignored") {
		writeErr(w, 400, `the body is {"state": "open"}, {"state": "closed"} or {"state": "ignored"}`)
		return
	}
	action := map[string]string{"open": "issue.reopen", "closed": "issue.close", "ignored": "issue.ignore"}[in.State]
	// Audit first: if the record cannot be written, the change is not made.
	if err := s.auditErr(r.Context(), p.sub, action, "", d.App, "issue=#"+strconv.FormatInt(d.Number, 10)); err != nil {
		s.log.Error("issue audit", "err", err)
		writeErr(w, 503, "could not record the change; try again")
		return
	}
	now := time.Now().UnixMilli()
	nd, found, err := s.issues.setState(r.Context(), d.Number, in.State, p.sub, now)
	if err != nil || !found {
		s.log.Error("issue save", "err", err)
		writeErr(w, 500, "could not save")
		return
	}
	writeJSON(w, 200, map[string]any{"number": nd.Number, "state": nd.State, "closedAt": nd.ClosedAt, "closedBy": nd.ClosedBy, "ignoredAt": nd.IgnoredAt, "ignoredBy": nd.IgnoredBy})
}

// GET /v1/issues/{number}/events?from=&to=&limit=&offset=: more of the latest events of an issue (10 by default, at most 50), newest first.
func (s *Server) getIssueEvents(w http.ResponseWriter, r *http.Request, p principal) {
	d, ok := s.issueFor(w, r, p)
	if !ok {
		return
	}
	q := r.URL.Query()
	from, to, msg := pagesRange(q)
	if msg != "" {
		writeErr(w, 400, msg)
		return
	}
	limit, offset := recentIssues, 0
	if v, err := strconv.Atoi(q.Get("limit")); err == nil && v > 0 {
		limit = min(v, maxRecentPage)
	}
	if v, err := strconv.Atoi(q.Get("offset")); err == nil && v > 0 {
		offset = min(v, 10_000)
	}
	list, more, err := s.issueScan.recent(r.Context(), d, from, to, limit, offset)
	if err != nil {
		s.log.Error("issue events", "err", err)
		writeErr(w, 500, "query failed")
		return
	}
	if list == nil {
		list = []issueOccurrence{}
	}
	writeJSON(w, 200, map[string]any{"events": list, "more": more, "offset": offset})
}
