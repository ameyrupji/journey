package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"journeyaws/services/internal/auth"
)

type fakeIssueStore struct {
	docs map[string]issueDoc
	next int64
	err  error
}

func (f *fakeIssueStore) ensure(_ context.Context, groups []issueGroup, now int64) (map[string]issueDoc, error) {
	if f.err != nil {
		return nil, f.err
	}
	out := map[string]issueDoc{}
	for _, g := range groups {
		id := fingerprint(g.App, g.Source, g.Key)
		if _, ok := f.docs[id]; !ok {
			f.next++
			f.docs[id] = issueDoc{ID: id, Number: f.next, App: g.App, Source: g.Source, Key: g.Key, State: "open", CreatedAt: now}
		}
		out[id] = f.docs[id]
	}
	return out, nil
}

func (f *fakeIssueStore) byNumber(_ context.Context, n int64) (issueDoc, bool, error) {
	for _, d := range f.docs {
		if d.Number == n {
			return d, true, nil
		}
	}
	return issueDoc{}, false, nil
}

func (f *fakeIssueStore) setState(_ context.Context, n int64, state, by string, now int64) (issueDoc, bool, error) {
	d, ok, _ := f.byNumber(context.Background(), n)
	if !ok {
		return d, false, nil
	}
	d.State = state
	if state == "closed" {
		d.ClosedAt, d.ClosedBy = now, by
	}
	if state == "ignored" {
		d.IgnoredAt, d.IgnoredBy = now, by
	}
	f.docs[d.ID] = d
	return d, true, nil
}

type fakeScan struct {
	list  []issueGroup
	apps  []string
	asked bool
	pages [][2]int // limit and offset of each page asked for
}

func (f *fakeScan) groups(_ context.Context, _, _ int64, apps []string) ([]issueGroup, error) {
	f.apps, f.asked = apps, true
	var out []issueGroup
	for _, g := range f.list {
		if apps == nil {
			out = append(out, g)
			continue
		}
		for _, a := range apps {
			if a == g.App {
				out = append(out, g)
			}
		}
	}
	return out, nil
}

func (f *fakeScan) occurrences(context.Context, issueDoc, int64, int64, bucketUnit) (issueDetail, error) {
	return issueDetail{Occurrences: 3, Sessions: 2, FirstSeen: 5, LastSeen: 9, Deploys: []issueRelease{{Release: "2.4.1", FirstSeen: 7}}}, nil
}

// recent serves 25 numbered events, newest first, a page at a time.
func (f *fakeScan) recent(_ context.Context, _ issueDoc, _, _ int64, limit, offset int) ([]issueOccurrence, bool, error) {
	f.pages = append(f.pages, [2]int{limit, offset})
	var out []issueOccurrence
	for i := offset; i < 25 && len(out) < limit; i++ {
		out = append(out, issueOccurrence{At: int64(1000 - i), SessionID: "s" + strconv.Itoa(i+1)})
	}
	return out, offset+limit < 25, nil
}

type issueHarness struct {
	srv      *Server
	store    *fakeIssueStore
	scan     *fakeScan
	sets     *fakeSettings
	audits   []string
	auditErr error
}

func newIssueHarness(t *testing.T) (*issueHarness, http.Handler) {
	t.Helper()
	v, _ := auth.New("secret", "", "", "")
	h := &issueHarness{store: &fakeIssueStore{docs: map[string]issueDoc{}}, sets: &fakeSettings{docs: map[string]captureDoc{}}}
	h.scan = &fakeScan{list: []issueGroup{
		{App: "catalog", Source: srcJS, Key: "TypeError: x is undefined", FirstSeen: 100, LastSeen: 900, Occurrences: 5, Sessions: 4},
		{App: "catalog", Source: srcAPI, Key: "GET /api/products failed with 503", FirstSeen: 200, LastSeen: 800, Occurrences: 9, Sessions: 8},
		{App: "checkout", Source: srcBackend, Key: "POST /api/checkout failed: internal error", FirstSeen: 300, LastSeen: 700, Occurrences: 2, Sessions: 2},
	}}
	h.srv = &Server{verifier: v, log: slog.New(slog.NewTextHandler(io.Discard, nil)), issues: h.store, issueScan: h.scan, settings: h.sets,
		suites: []string{"maple-market"}, suiteOf: map[string]string{"catalog": "maple-market", "checkout": "maple-market"}}
	h.srv.auditWrite = func(_ context.Context, actor, action, _, app, detail string) error {
		if h.auditErr != nil {
			return h.auditErr
		}
		h.audits = append(h.audits, actor+"|"+action+"|"+app+"|"+detail)
		return nil
	}
	return h, h.srv.Routes()
}

// tokenFor is a signed-in user with detail access to some apps (and not an admin).
func tokenFor(apps ...string) string {
	c := jwt.MapClaims{"sub": "bo", "preferred_username": "bo", "exp": time.Now().Add(time.Hour).Unix(), "journey_apps": apps}
	tok, _ := jwt.NewWithClaims(jwt.SigningMethodHS256, c).SignedString([]byte("secret"))
	return tok
}

type listOut struct {
	Issues []issueView    `json:"issues"`
	Counts map[string]int `json:"counts"`
}

func listIssuesAt(t *testing.T, routes http.Handler, query, tok string) listOut {
	t.Helper()
	w := call(routes, "GET", "/v1/issues"+query, tok, "")
	if w.Code != 200 {
		t.Fatalf("%s: %d %s", query, w.Code, w.Body)
	}
	var out listOut
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func titles(l listOut) []string {
	var out []string
	for _, i := range l.Issues {
		out = append(out, i.Title)
	}
	return out
}

func TestIssuesAreNumberedOldestFirstAndKeepTheirNumber(t *testing.T) {
	_, routes := newIssueHarness(t)
	l := listIssuesAt(t, routes, "?sort=newest", token(true))
	if len(l.Issues) != 3 || l.Issues[0].Number != 3 || l.Issues[2].Number != 1 || l.Issues[2].Source != srcJS {
		t.Fatalf("the oldest error is #1: %+v", l.Issues)
	}
	again := listIssuesAt(t, routes, "?sort=newest", token(true))
	if again.Issues[0].Number != 3 {
		t.Errorf("numbers do not change: %+v", again.Issues)
	}
}

func TestIssuesOnlyShowAppsTheCallerHasDetailAccessTo(t *testing.T) {
	h, routes := newIssueHarness(t)
	l := listIssuesAt(t, routes, "?state=all", tokenFor("catalog"))
	if len(l.Issues) != 2 || strings.Contains(strings.Join(titles(l), "|"), "checkout") {
		t.Errorf("the checkout error is not for this user: %v", titles(l))
	}
	if len(h.scan.apps) != 1 || h.scan.apps[0] != "catalog" {
		t.Errorf("the query is limited to their apps: %v", h.scan.apps)
	}
	if none := listIssuesAt(t, routes, "?state=all", tokenFor()); len(none.Issues) != 0 {
		t.Errorf("no apps, no issues: %v", titles(none))
	}
	h.scan.asked = false
	listIssuesAt(t, routes, "?state=all", tokenFor())
	if h.scan.asked {
		t.Errorf("a user with no apps does not even query")
	}
	if all := listIssuesAt(t, routes, "?state=all", token(true)); len(all.Issues) != 3 || h.scan.apps != nil {
		t.Errorf("an admin sees every app: %v", titles(all))
	}
}

func TestIssueDetailAndChangesAnswer404ForAnAppTheCallerCannotSee(t *testing.T) {
	h, routes := newIssueHarness(t)
	listIssuesAt(t, routes, "", token(true)) // number them: checkout's is #3
	for _, c := range [][2]string{{"GET", "/v1/issues/3"}, {"PUT", "/v1/issues/3/state"}, {"GET", "/v1/issues/99"}, {"GET", "/v1/issues/abc"}} {
		if w := call(routes, c[0], c[1], tokenFor("catalog"), `{"state":"closed"}`); w.Code != 404 {
			t.Errorf("%v: %d", c, w.Code)
		}
	}
	if len(h.audits) != 0 || h.store.docs[fingerprint("checkout", srcBackend, "POST /api/checkout failed: internal error")].State != "open" {
		t.Errorf("nothing was changed: %v", h.audits)
	}
	if w := call(routes, "GET", "/v1/issues/1", tokenFor("catalog"), ""); w.Code != 200 || !strings.Contains(w.Body.String(), `"sessionId":"s1"`) {
		t.Errorf("their own issue: %d %s", w.Code, w.Body)
	}
}

func TestClosingAnIssueIsAuditedFirstAndMovesItBetweenTheTabs(t *testing.T) {
	h, routes := newIssueHarness(t)
	listIssuesAt(t, routes, "", token(true))
	h.auditErr = errors.New("down")
	if w := call(routes, "PUT", "/v1/issues/2/state", tokenFor("catalog"), `{"state":"closed"}`); w.Code != 503 {
		t.Fatalf("no audit, no change: %d", w.Code)
	}
	if listIssuesAt(t, routes, "", token(true)).Counts["closed"] != 0 {
		t.Fatal("it was closed without an audit record")
	}
	h.auditErr = nil
	if w := call(routes, "PUT", "/v1/issues/2/state", tokenFor("catalog"), `{"state":"closed"}`); w.Code != 200 {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	if len(h.audits) != 1 || h.audits[0] != "bo|issue.close|catalog|issue=#2" {
		t.Errorf("%v", h.audits)
	}
	open, closed := listIssuesAt(t, routes, "?state=open", token(true)), listIssuesAt(t, routes, "?state=closed", token(true))
	if open.Counts["open"] != 2 || open.Counts["closed"] != 1 || len(open.Issues) != 2 || len(closed.Issues) != 1 || closed.Issues[0].Number != 2 || closed.Issues[0].ClosedBy != "bo" {
		t.Errorf("open %v closed %v counts %v", titles(open), titles(closed), open.Counts)
	}
	if w := call(routes, "PUT", "/v1/issues/2/state", tokenFor("catalog"), `{"state":"done"}`); w.Code != 400 {
		t.Errorf("only open and closed: %d", w.Code)
	}
}

func TestAClosedIssueThatHappensAgainIsOpenAndMarkedRegressed(t *testing.T) {
	d := issueDoc{Number: 4, State: "closed", ClosedAt: 500, ClosedBy: "bo"}
	if v := viewOf(issueGroup{LastSeen: 400}, d); v.State != "closed" || v.Regressed {
		t.Errorf("quiet since it was closed: %+v", v)
	}
	if v := viewOf(issueGroup{LastSeen: 600}, d); v.State != "open" || !v.Regressed {
		t.Errorf("it came back: %+v", v)
	}
}

func TestIssueListFiltersSortsAndSearches(t *testing.T) {
	_, routes := newIssueHarness(t)
	if l := listIssuesAt(t, routes, "?sort=frequent", token(true)); l.Issues[0].Occurrences != 9 {
		t.Errorf("most frequent first: %v", l.Issues)
	}
	if l := listIssuesAt(t, routes, "", token(true)); l.Issues[0].LastSeen != 900 {
		t.Errorf("latest first by default: %v", l.Issues)
	}
	if l := listIssuesAt(t, routes, "?source=api", token(true)); len(l.Issues) != 1 || l.Issues[0].Source != srcAPI {
		t.Errorf("by source: %v", titles(l))
	}
	if l := listIssuesAt(t, routes, "?app=checkout", token(true)); len(l.Issues) != 1 {
		t.Errorf("by app: %v", titles(l))
	}
	if l := listIssuesAt(t, routes, "?q=TYPEERROR", token(true)); len(l.Issues) != 1 {
		t.Errorf("search ignores case: %v", titles(l))
	}
	if l := listIssuesAt(t, routes, "?q=%232", token(true)); len(l.Issues) != 1 || l.Issues[0].Number != 2 {
		t.Errorf("search by #number: %v", l.Issues)
	}
	for _, q := range []string{"?state=maybe", "?source=sql", "?sort=random", "?from=5&to=1"} {
		if w := call(routes, "GET", "/v1/issues"+q, token(true), ""); w.Code != 400 {
			t.Errorf("%s: %d", q, w.Code)
		}
	}
}

func TestSwitchedOffKindsOfErrorDoNotBecomeIssues(t *testing.T) {
	h, routes := newIssueHarness(t)
	h.sets.issueDocs = map[string]issueSourcesDoc{"maple-market": {Suite: "maple-market", Javascript: true, API: false, Backend: false}}
	l := listIssuesAt(t, routes, "?state=all", token(true))
	if len(l.Issues) != 1 || l.Issues[0].Source != srcJS {
		t.Errorf("only JavaScript errors are on: %v", titles(l))
	}
}

func TestIssueSettingsAreForAdminsAndAreAudited(t *testing.T) {
	h, routes := newIssueHarness(t)
	w := call(routes, "GET", "/v1/settings/issues", token(false), "")
	var got struct {
		Suites  []issueSources `json:"suites"`
		CanEdit bool           `json:"canEdit"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &got)
	if w.Code != 200 || got.CanEdit || len(got.Suites) != 1 || !got.Suites[0].Javascript || !got.Suites[0].API || !got.Suites[0].Backend {
		t.Fatalf("every kind starts on: %d %s", w.Code, w.Body)
	}
	if w := call(routes, "PUT", "/v1/settings/issues/maple-market", token(false), `{"api":false}`); w.Code != 403 {
		t.Errorf("only admins: %d", w.Code)
	}
	if w := call(routes, "PUT", "/v1/settings/issues/nope", token(true), `{"api":false}`); w.Code != 404 {
		t.Errorf("unknown suite: %d", w.Code)
	}
	if w := call(routes, "PUT", "/v1/settings/issues/maple-market", token(true), `{}`); w.Code != 400 {
		t.Errorf("name something to change: %d", w.Code)
	}
	if w := call(routes, "PUT", "/v1/settings/issues/maple-market", token(true), `{"api":false,"x":1}`); w.Code != 400 {
		t.Errorf("unknown fields: %d", w.Code)
	}
	h.auditErr = errors.New("down")
	if w := call(routes, "PUT", "/v1/settings/issues/maple-market", token(true), `{"api":false}`); w.Code != 503 || len(h.sets.issueDocs) != 0 {
		t.Errorf("no audit, no change: %d", w.Code)
	}
	h.auditErr = nil
	if w := call(routes, "PUT", "/v1/settings/issues/maple-market", token(true), `{"api":false}`); w.Code != 200 {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	if d := h.sets.issueDocs["maple-market"]; d.API || !d.Javascript || !d.Backend || d.UpdatedBy != "ada" {
		t.Errorf("only the named kind changed: %+v", d)
	}
	if len(h.audits) != 1 || !strings.Contains(h.audits[0], "settings.issues") || !strings.Contains(h.audits[0], "api=off") || !strings.Contains(h.audits[0], "javascript=on") {
		t.Errorf("%v", h.audits)
	}
}

func TestFingerprintIsStableAndSeparatesAppsAndKinds(t *testing.T) {
	a := fingerprint("catalog", srcJS, "boom")
	if a != fingerprint("catalog", srcJS, "boom") || a == fingerprint("checkout", srcJS, "boom") || a == fingerprint("catalog", srcAPI, "boom") {
		t.Error("the same text in another app or kind is another issue")
	}
}

func TestIssueDetailShowsTenEventsFirstAndTheDeploysToMarkOnTheChart(t *testing.T) {
	_, routes := newIssueHarness(t)
	listIssuesAt(t, routes, "", token(true))
	w := call(routes, "GET", "/v1/issues/1", tokenFor("catalog"), "")
	var got struct {
		Recent     []issueOccurrence `json:"recent"`
		RecentMore bool              `json:"recentMore"`
		Deploys    []issueRelease    `json:"deploys"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &got)
	if w.Code != 200 || len(got.Recent) != 10 || !got.RecentMore || got.Recent[0].SessionID != "s1" {
		t.Errorf("ten events and a way to get more: %d %d %v", w.Code, len(got.Recent), got.RecentMore)
	}
	if len(got.Deploys) != 1 || got.Deploys[0].Release != "2.4.1" {
		t.Errorf("the deploys in the period: %v", got.Deploys)
	}
}

func TestLoadMoreEventsPagesThroughThemAndStopsAtTheEnd(t *testing.T) {
	h, routes := newIssueHarness(t)
	listIssuesAt(t, routes, "", token(true))
	type page struct {
		Events []issueOccurrence `json:"events"`
		More   bool              `json:"more"`
	}
	get := func(q string) (int, page) {
		w := call(routes, "GET", "/v1/issues/1/events"+q, tokenFor("catalog"), "")
		var p page
		_ = json.Unmarshal(w.Body.Bytes(), &p)
		return w.Code, p
	}
	if code, p := get("?offset=10"); code != 200 || len(p.Events) != 10 || p.Events[0].SessionID != "s11" || !p.More {
		t.Errorf("the second page: %d %+v", code, p)
	}
	if _, p := get("?offset=20"); len(p.Events) != 5 || p.More {
		t.Errorf("the last page is short and says there is no more: %+v", p)
	}
	if _, p := get("?offset=20&limit=500"); len(p.Events) != 5 || h.scan.pages[len(h.scan.pages)-1][0] != maxRecentPage {
		t.Errorf("a page is at most %d: %v", maxRecentPage, h.scan.pages)
	}
	if code, _ := get("?offset=-3&limit=abc"); code != 200 || h.scan.pages[len(h.scan.pages)-1] != [2]int{recentIssues, 0} {
		t.Errorf("bad paging falls back to the first ten: %v", h.scan.pages)
	}
	if w := call(routes, "GET", "/v1/issues/3/events", tokenFor("catalog"), ""); w.Code != 404 {
		t.Errorf("an issue of another app is not found: %d", w.Code)
	}
	if w := call(routes, "GET", "/v1/issues/1/events", "", ""); w.Code != 401 {
		t.Errorf("sign in first: %d", w.Code)
	}
}

func TestAnIgnoredIssueStaysIgnoredHowEverOftenItHappensAndHasItsOwnTab(t *testing.T) {
	d := issueDoc{Number: 4, State: "ignored", IgnoredAt: 500, IgnoredBy: "bo", ClosedAt: 100}
	if v := viewOf(issueGroup{LastSeen: 900}, d); v.State != "ignored" || v.Regressed || v.IgnoredBy != "bo" {
		t.Errorf("ignored issues do not come back by themselves: %+v", v)
	}
	h, routes := newIssueHarness(t)
	listIssuesAt(t, routes, "", token(true))
	if w := call(routes, "PUT", "/v1/issues/2/state", tokenFor("catalog"), `{"state":"ignored"}`); w.Code != 200 {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	if len(h.audits) != 1 || h.audits[0] != "bo|issue.ignore|catalog|issue=#2" {
		t.Errorf("audited as ignore: %v", h.audits)
	}
	open, ignored := listIssuesAt(t, routes, "?state=open", token(true)), listIssuesAt(t, routes, "?state=ignored", token(true))
	if open.Counts["open"] != 2 || open.Counts["ignored"] != 1 || open.Counts["closed"] != 0 || len(ignored.Issues) != 1 || ignored.Issues[0].Number != 2 || ignored.Issues[0].IgnoredBy != "bo" {
		t.Errorf("open %v ignored %v counts %v", titles(open), titles(ignored), open.Counts)
	}
	for _, i := range open.Issues {
		if i.Number == 2 {
			t.Error("an ignored issue is not in the open list")
		}
	}
	if w := call(routes, "PUT", "/v1/issues/2/state", tokenFor("catalog"), `{"state":"open"}`); w.Code != 200 || listIssuesAt(t, routes, "?state=ignored", token(true)).Counts["ignored"] != 0 {
		t.Errorf("an ignored issue can be reopened: %d", w.Code)
	}
}
