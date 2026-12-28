package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"math"
	"strconv"
	"strings"
	"testing"
	"time"

	"journeyaws/services/internal/auth"
)

type fakePerf struct {
	data perfData
	err  error
	got  struct {
		from, to int64
		unit     string
		app      string
	}
}

func (f *fakePerf) load(_ context.Context, from, to int64, u bucketUnit, app string) (perfData, error) {
	f.got.from, f.got.to, f.got.unit, f.got.app = from, to, u.name, app
	return f.data, f.err
}

func perfRoutes(f *fakePerf) (*Server, func(path, tok string) (int, map[string]any)) {
	v, _ := auth.New("secret", "", "", "")
	s := &Server{verifier: v, log: slog.New(slog.NewTextHandler(io.Discard, nil)), perf: f}
	routes := s.Routes()
	return s, func(path, tok string) (int, map[string]any) {
		w := call(routes, "GET", path, tok, "")
		var m map[string]any
		_ = json.Unmarshal(w.Body.Bytes(), &m)
		return w.Code, m
	}
}

func TestPerformanceNeedsASignedInUserAndAValidPeriod(t *testing.T) {
	_, get := perfRoutes(&fakePerf{})
	day := int64(24 * time.Hour / time.Millisecond)
	for _, c := range []struct {
		path string
		tok  string
		want int
	}{
		{"/v1/performance?from=1000&to=2000", "", 401},
		{"/v1/performance", token(false), 400},
		{"/v1/performance?from=2000&to=1000", token(false), 400},
		{"/v1/performance?from=1000&to=2000&bucket=week", token(false), 400},
		{"/v1/performance?from=1000&to=" + itoa(1000+32*day), token(false), 400},
		{"/v1/performance?from=1000&to=" + itoa(1000+73*3600000) + "&bucket=hour", token(false), 400},
		{"/v1/performance?from=1000&to=2000&app=" + strings.Repeat("a", 65), token(false), 400},
		{"/v1/performance?from=1000&to=" + itoa(1000+31*day), token(false), 200},
	} {
		if code, _ := get(c.path, c.tok); code != c.want {
			t.Errorf("%s: %d, want %d", c.path, code, c.want)
		}
	}
}

func itoa(n int64) string { return strconv.FormatInt(n, 10) }

func TestPerformanceMarksOnlyReleasesDeployedInThePeriodAndListsAllThatRan(t *testing.T) {
	f := &fakePerf{data: perfData{
		baseline: "2.4.0",
		series:   []perfPoint{{At: 1000}},
		byApp:    []perfApp{{App: "catalog", perfStats: perfStats{Sessions: 40}}, {App: "checkout", perfStats: perfStats{Sessions: 30, LCPP75: 2100}}},
		releases: []perfRelease{
			{Release: "2.4.0", FirstSeen: 1500, perfStats: perfStats{Sessions: 50}},  // the baseline: first seen in the period only because the data starts there
			{Release: "2.4.1", FirstSeen: 5000, perfStats: perfStats{Sessions: 30}},  // inside
			{Release: "2.4.2", FirstSeen: 90000, perfStats: perfStats{Sessions: 10}}, // after it ends
		},
	}}
	_, get := perfRoutes(f)
	code, body := get("/v1/performance?from=1000&to=10000&bucket=hour&app=checkout", token(false))
	if code != 200 {
		t.Fatalf("%d", code)
	}
	if f.got.app != "checkout" || f.got.unit != "hour" || f.got.from != 1000 || f.got.to != 10000 {
		t.Errorf("the query was not passed on as asked: %+v", f.got)
	}
	marks := body["releases"].([]any)
	if len(marks) != 1 || marks[0].(map[string]any)["release"] != "2.4.1" {
		t.Errorf("only the deploy inside the period is marked, not the baseline release: %v", marks)
	}
	if all := body["byRelease"].([]any); len(all) != 3 {
		t.Errorf("every release is in the table: %v", all)
	}
	apps := body["byApp"].([]any)
	if len(apps) != 2 || apps[1].(map[string]any)["app"] != "checkout" || apps[1].(map[string]any)["lcpP75"] != float64(2100) {
		t.Errorf("every micro app has a row, whatever the app filter is: %v", apps)
	}
}

func TestPerformanceByAppIsAListEvenWhenNothingWasSent(t *testing.T) {
	_, get := perfRoutes(&fakePerf{})
	_, body := get("/v1/performance?from=1000&to=2000", token(false))
	if apps, ok := body["byApp"].([]any); !ok || len(apps) != 0 {
		t.Errorf("byApp should be an empty list, not null: %v", body["byApp"])
	}
}

func TestPerformanceQueryFailureIsA500WithoutDetails(t *testing.T) {
	_, get := perfRoutes(&fakePerf{err: errors.New("clickhouse: secret table name")})
	code, body := get("/v1/performance?from=1000&to=2000", token(false))
	if code != 500 || strings.Contains(body["error"].(string), "clickhouse") {
		t.Errorf("%d %v", code, body)
	}
}

func TestFillPerfGivesEveryBucketAnEmptyOneWhereNothingHappened(t *testing.T) {
	from := time.Date(2026, 11, 20, 0, 0, 0, 0, time.UTC).UnixMilli()
	to := from + 3*24*3600000
	pts := fillPerf(from, to, unitDay, map[int64]perfStats{from + 24*3600000: {Sessions: 4, LoadP95: 900}})
	if len(pts) != 3 || pts[0].Sessions != 0 || pts[1].Sessions != 4 || pts[1].LoadP95 != 900 || pts[2].At != from+2*24*3600000 {
		t.Errorf("%+v", pts)
	}
}

func TestJoinReleasesOrdersByDeployTimeAndFinishesNaN(t *testing.T) {
	got := joinReleases(map[string]perfStats{"2.4.2": {Sessions: 1}, "2.4.0": {Sessions: 2}, "2.4.1": {Sessions: 3}}, map[string]int64{"2.4.0": 10, "2.4.1": 20, "2.4.2": 30})
	if len(got) != 3 || got[0].Release != "2.4.0" || got[2].Release != "2.4.2" {
		t.Errorf("%+v", got)
	}
	if finiteRound(math.NaN()) != 0 || finiteRound(1234.6) != 1235 {
		t.Errorf("an empty digest is 0 and the rest is rounded")
	}
}
