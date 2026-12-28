package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"strconv"
	"strings"
	"testing"
	"time"

	"journeyaws/services/internal/auth"
	"journeyaws/services/internal/redact"
)

type fakeFeedback struct {
	data     fbData
	resp     []fbResponse
	err      error
	gotAp    []string
	asked    bool
	gotLimit int
	gotAfter *fbCursor
	unit     string
}

func (f *fakeFeedback) load(_ context.Context, _, _ int64, u feedbackUnit, _ string) (fbData, error) {
	f.unit = u.name
	return f.data, f.err
}
func (f *fakeFeedback) responses(_ context.Context, _, _ int64, _ string, apps []string, limit int, after *fbCursor) ([]fbResponse, error) {
	f.asked, f.gotAp, f.gotLimit, f.gotAfter = true, apps, limit, after
	return f.resp, f.err
}

func fbRoutes(f *fakeFeedback) func(path, tok string) (int, map[string]any) {
	v, _ := auth.New("secret", "", "", "")
	s := &Server{verifier: v, log: slog.New(slog.NewTextHandler(io.Discard, nil)), fb: f}
	routes := s.Routes()
	return func(path, tok string) (int, map[string]any) {
		w := call(routes, "GET", path, tok, "")
		var m map[string]any
		_ = json.Unmarshal(w.Body.Bytes(), &m)
		return w.Code, m
	}
}

func TestNPSIsPercentPromotersMinusPercentDetractors(t *testing.T) {
	if got := npsOf(50, 20, 100); got != 30 {
		t.Errorf("%v", got)
	}
	if got := npsOf(1, 2, 3); got != -33.3 {
		t.Errorf("%v", got)
	}
	if npsOf(0, 0, 0) != 0 {
		t.Error("no answers has no score")
	}
}

func TestFeedbackNeedsASignedInUserAndAValidPeriod(t *testing.T) {
	get := fbRoutes(&fakeFeedback{})
	day := int64(24 * time.Hour / time.Millisecond)
	for _, c := range []struct {
		path, tok string
		want      int
	}{
		{"/v1/feedback?from=1000&to=2000", "", 401},
		{"/v1/feedback", token(false), 400},
		{"/v1/feedback?from=2000&to=1000", token(false), 400},
		{"/v1/feedback?from=1000&to=2000&bucket=hour", token(false), 400},
		{"/v1/feedback?from=1000&to=" + itoa(1000+93*day), token(false), 400},
		{"/v1/feedback?from=1000&to=" + itoa(1000+92*day), token(false), 200},
		{"/v1/feedback?from=1000&to=" + itoa(1000+800*day) + "&bucket=month", token(false), 400},
		{"/v1/feedback?from=1000&to=" + itoa(1000+700*day) + "&bucket=month", token(false), 200},
		{"/v1/feedback?from=1000&to=2000&app=" + strings.Repeat("a", 65), token(false), 400},
		{"/v1/feedback/responses?from=1000&to=2000", "", 401},
	} {
		if code, _ := get(c.path, c.tok); code != c.want {
			t.Errorf("%s: %d, want %d", c.path, code, c.want)
		}
	}
}

func TestFeedbackMarksEveryDeployInThePeriodRatedOrNotButNotTheBaseline(t *testing.T) {
	f := &fakeFeedback{data: fbData{
		baseline: "2.4.0",
		deploys:  []perfRelease{{Release: "2.4.0", FirstSeen: 1500}, {Release: "2.4.1", FirstSeen: 5000}, {Release: "2.4.2", FirstSeen: 90000}},
		releases: []fbRelease{{Release: "2.4.0", fbStats: fbStats{Responses: 3}}},
	}}
	code, body := fbRoutes(f)("/v1/feedback?from=1000&to=10000&bucket=month", token(false))
	marks, _ := body["releases"].([]any)
	if code != 200 || f.unit != "month" || len(marks) != 1 || marks[0].(map[string]any)["release"] != "2.4.1" {
		t.Errorf("%d %v %v", code, f.unit, body["releases"])
	}
	if len(body["byRelease"].([]any)) != 1 || len(body["scores"].([]any)) != 11 {
		t.Errorf("%v", body)
	}
}

func TestFeedbackQueryFailureIsA500WithoutDetails(t *testing.T) {
	code, body := fbRoutes(&fakeFeedback{err: errors.New("clickhouse: secret table")})("/v1/feedback?from=1000&to=2000", token(false))
	if code != 500 || strings.Contains(body["error"].(string), "clickhouse") {
		t.Errorf("%d %v", code, body)
	}
}

func TestFillFeedbackGivesEveryDayAndMonthAPoint(t *testing.T) {
	from := time.Date(2026, 10, 30, 5, 0, 0, 0, time.UTC).UnixMilli()
	to := time.Date(2026, 12, 2, 0, 0, 0, 0, time.UTC).UnixMilli()
	nov := time.Date(2026, 11, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	m := fillFeedback(from, to, fbMonth, map[int64]fbStats{nov: {Responses: 4, NPS: 25}})
	if len(m) != 3 || m[0].At != time.Date(2026, 10, 1, 0, 0, 0, 0, time.UTC).UnixMilli() || m[1].Responses != 4 || m[2].At != time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC).UnixMilli() {
		t.Errorf("%+v", m)
	}
	d := fillFeedback(from, to, fbDay, nil)
	if len(d) != 33 || d[0].At != time.Date(2026, 10, 30, 0, 0, 0, 0, time.UTC).UnixMilli() {
		t.Errorf("%d %+v", len(d), d[0])
	}
}

func TestCommentsOnlyForAppsWithDetailAccess(t *testing.T) {
	f := &fakeFeedback{resp: []fbResponse{{Score: 3, Comment: "slow"}}}
	get := fbRoutes(f)
	// all apps
	code, body := get("/v1/feedback/responses?from=1000&to=2000", token(true))
	if code != 200 || body["canSeeComments"] != true || f.gotAp != nil {
		t.Errorf("an admin sees every app: %d %v %v", code, body, f.gotAp)
	}
	// only some apps
	f.asked = false
	_, body = get("/v1/feedback/responses?from=1000&to=2000", tokenFor("checkout", "catalog"))
	if body["canSeeComments"] != true || strings.Join(f.gotAp, ",") != "catalog,checkout" {
		t.Errorf("the apps are limited: %v %v", body, f.gotAp)
	}
	// asking for an app they cannot open, or having no app: nothing is even queried
	f.asked = false
	_, body = get("/v1/feedback/responses?from=1000&to=2000&app=shell", tokenFor("checkout"))
	if f.asked || body["canSeeComments"] != false || len(body["responses"].([]any)) != 0 {
		t.Errorf("%v", body)
	}
	_, body = get("/v1/feedback/responses?from=1000&to=2000", token(false))
	if f.asked || body["canSeeComments"] != false {
		t.Errorf("a user with no detail access gets no comments: %v", body)
	}
}

func TestAnAnswerOfASessionIsShownOnlyFromAppsTheCallerMayOpen(t *testing.T) {
	rows := []fbRow{
		{"s1", fbAnswer{Score: 9, Comment: "great", At: 100, App: "catalog"}},
		{"s1", fbAnswer{Score: 4, Comment: "bad", At: 200, App: "checkout"}}, // the latest
		{"s2", fbAnswer{Score: 2, Comment: "secret", At: 50, App: "shell"}},
	}
	only := redact.Access{Apps: map[string]bool{"catalog": true, "checkout": true}}
	got := answersVisibleTo(rows, only, false)
	if len(got) != 1 || got["s1"].Score != 4 || got["s1"].Comment != "" {
		t.Errorf("latest answer, no comment, no shell: %+v", got)
	}
	if got := answersVisibleTo(rows, only, true); got["s1"].Comment != "bad" {
		t.Errorf("comment for the detail view: %+v", got)
	}
	if got := answersVisibleTo(rows, redact.Access{Apps: map[string]bool{"catalog": true}}, false); got["s1"].Score != 9 {
		t.Errorf("only the app it may open: %+v", got)
	}
	if len(answersVisibleTo(rows, redact.Access{}, true)) != 0 {
		t.Error("no detail access, no answers")
	}
	if len(answersVisibleTo(rows, redact.Access{All: true}, false)) != 2 {
		t.Error("an admin sees every answer")
	}
}

func TestCommentsComePagedAndNeverAllAtOnce(t *testing.T) {
	var all []fbResponse
	for i := 0; i < 12; i++ {
		all = append(all, fbResponse{At: int64(1000 - i), SessionID: "s" + strconv.Itoa(i), Comment: "c"})
	}
	f := &fakeFeedback{resp: all[:11]} // the page and one more
	get := fbRoutes(f)
	code, body := get("/v1/feedback/responses?from=1000&to=2000", token(true))
	list := body["responses"].([]any)
	if code != 200 || f.gotLimit != 11 || len(list) != 10 || body["nextCursor"] == nil || f.gotAfter != nil {
		t.Fatalf("a page of 10 and a next cursor: %d %d %d %v", code, f.gotLimit, len(list), body["nextCursor"])
	}
	// the cursor names the last answer shown, and comes back as the start of the next page
	f.resp = all[10:]
	_, body = get("/v1/feedback/responses?from=1000&to=2000&limit=5&cursor="+body["nextCursor"].(string), token(true))
	if f.gotLimit != 6 || f.gotAfter == nil || f.gotAfter.session != "s9" || f.gotAfter.ts != 991 || body["nextCursor"] != nil || len(body["responses"].([]any)) != 2 {
		t.Errorf("%d %+v %v", f.gotLimit, f.gotAfter, body)
	}
	for _, bad := range []string{"limit=0", "limit=51", "limit=x", "cursor=!!!"} {
		if code, _ := get("/v1/feedback/responses?from=1000&to=2000&"+bad, token(true)); code != 400 {
			t.Errorf("%s: %d", bad, code)
		}
	}
}
