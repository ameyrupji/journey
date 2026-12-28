package main

import (
	"math"
	"net/url"
	"reflect"
	"strings"
	"testing"
	"time"

	"journeyaws/services/internal/model"
)

func TestPathOf(t *testing.T) {
	steps := []model.Step{
		{TS: 30, App: "checkout", Route: "/checkout"},
		{TS: 10, App: "catalog", Route: "/catalog"},
		{TS: 20, App: "catalog", Route: "/catalog/p1"},
		{TS: 40, App: "checkout", Route: "/confirmation"},
		{TS: 50, App: "", Route: "/"},
	}
	got := pathOf(steps)
	if want := []string{"catalog", "checkout"}; !reflect.DeepEqual(got, want) {
		t.Errorf("path = %v, want %v", got, want)
	}
	if p := pathOf(nil); p == nil || len(p) != 0 {
		t.Errorf("empty path must be a non-nil empty slice, got %#v", p)
	}
}

func TestRageBursts(t *testing.T) {
	cases := []struct {
		name string
		ts   []int64
		want uint64
	}{
		{"none", nil, 0},
		{"two quick clicks are not enough", []int64{0, 400}, 0},
		{"three quick clicks are one burst", []int64{0, 400, 900}, 1},
		{"a long burst is still one", []int64{0, 300, 600, 900, 1200, 1500}, 1},
		{"a slow pace is not rage", []int64{0, 1500, 3000, 4500}, 0},
		{"two bursts apart", []int64{0, 200, 400, 5000, 5200, 5400, 5600}, 2},
		{"exactly one second apart still counts", []int64{0, 1000, 2000}, 1},
	}
	for _, c := range cases {
		if got := rageBursts(c.ts); got != c.want {
			t.Errorf("%s: got %d, want %d", c.name, got, c.want)
		}
	}
}

func TestToDistAndFinite(t *testing.T) {
	if d := toDist(0, []float64{1, 2, 3, 4}); d != (dist{}) {
		t.Errorf("no samples must give an empty dist, got %+v", d)
	}
	nan := math.NaN()
	if d := toDist(5, []float64{nan, 2, math.Inf(1), 4}); d.P50 != 0 || d.P75 != 2 || d.P95 != 0 || d.P99 != 4 || d.N != 5 {
		t.Errorf("NaN and Inf must become 0 so the JSON can be written: %+v", d)
	}
	if got := finite(1.23456); got != 1.235 {
		t.Errorf("finite rounds to 3 places: %v", got)
	}
	if d := toDist(3, []float64{1}); d != (dist{}) {
		t.Errorf("a short quantile list must not panic: %+v", d)
	}
}

func TestSortPages(t *testing.T) {
	p := []pageStats{{App: "b", Route: "/x", Views: 5}, {App: "a", Route: "/z", Views: 9}, {App: "a", Route: "/y", Views: 5}}
	sortPages(p)
	got := []string{p[0].Route, p[1].Route, p[2].Route}
	if want := []string{"/z", "/y", "/x"}; !reflect.DeepEqual(got, want) {
		t.Errorf("order = %v, want %v", got, want)
	}
}

func TestFillBuckets(t *testing.T) {
	day := int64(24 * 60 * 60 * 1000)
	start := int64(1_700_000_000_000) - int64(1_700_000_000_000)%day // a UTC midnight
	got := fillBuckets(start+3600_000, start+3*day, unitDay, map[string]uint64{"2023-11-14": 4})
	if len(got) != 3 {
		t.Fatalf("want 3 days (the first is partial, the end is exclusive), got %d: %+v", len(got), got)
	}
	if got[0].At != start {
		t.Errorf("a bucket starts at the beginning of its day: %d, want %d", got[0].At, start)
	}
	for _, d := range got {
		wantN := uint64(0)
		if d.At == start { // 2023-11-14
			wantN = 4
		}
		if d.Sessions != wantN {
			t.Errorf("%+v: sessions %d, want %d", d, d.Sessions, wantN)
		}
	}
	if len(fillBuckets(10, 5, unitDay, nil)) != 0 {
		t.Error("an empty or backwards range has no buckets")
	}
}

func TestFillBucketsByTheHour(t *testing.T) {
	hour := int64(60 * 60 * 1000)
	start := int64(1_700_000_000_000) - int64(1_700_000_000_000)%hour
	// 24 hours ending on an hour boundary: 24 buckets, one for each hour
	got := fillBuckets(start, start+24*hour, unitHour, map[string]uint64{time.UnixMilli(start + 5*hour).UTC().Format("2006-01-02T15"): 7})
	if len(got) != 24 || got[5].Sessions != 7 || got[4].Sessions != 0 || got[5].At != start+5*hour {
		t.Fatalf("%d buckets, %+v", len(got), got[5])
	}
	// the same length starting mid-hour covers one more, partial, hour at each end
	if n := len(fillBuckets(start+30*60*1000, start+30*60*1000+24*hour, unitHour, nil)); n != 25 {
		t.Errorf("a window that starts mid-hour touches 25 hours: %d", n)
	}
}

func TestBucketUnits(t *testing.T) {
	for in, want := range map[string]string{"": "day", "day": "day", "hour": "hour"} {
		if u, ok := unitOf(in); !ok || u.name != want {
			t.Errorf("%q: %+v %v", in, u, ok)
		}
	}
	if _, ok := unitOf("week"); ok {
		t.Error("only hour and day")
	}
	if unitHour.max != 72*time.Hour || unitDay.max != 31*24*time.Hour {
		t.Error("limits")
	}
}

func TestValidPageRoute(t *testing.T) {
	for route, want := range map[string]bool{
		"/": true, "/checkout": true, "/claims/42/documents": true,
		"": false, "checkout": false, "//evil.example": false, "/a?b=1": false, "/a#x": false, "/a b": false, "/\n": false,
	} {
		if got := validPageRoute(route); got != want {
			t.Errorf("%q: got %v, want %v", route, got, want)
		}
	}
	if validPageRoute("/" + string(make([]byte, 300))) {
		t.Error("a very long route is refused")
	}
}

func TestCleanRounds(t *testing.T) {
	if clean(math.NaN()) != 0 || clean(math.Inf(1)) != 0 || clean(12.345) != 12.3 {
		t.Error("clean must zero NaN and Inf and round to one place")
	}
}

func TestParseSessionPaging(t *testing.T) {
	q := func(s string) sessionPaging {
		v, _ := url.ParseQuery(s)
		return parseSessionPaging(v)
	}
	cases := []struct {
		in   string
		want sessionPaging
	}{
		{"", sessionPaging{Limit: 10}},
		{"limit=25&offset=10", sessionPaging{Limit: 25, Offset: 10}},
		{"limit=9999", sessionPaging{Limit: 50}},        // never more than 50 at once
		{"limit=0&offset=-5", sessionPaging{Limit: 10}}, // junk falls back to the defaults
		{"limit=abc&offset=x", sessionPaging{Limit: 10}},
		{"offset=99999999", sessionPaging{Limit: 10, Offset: 100000}},
		{"errors=1", sessionPaging{Limit: 10, ErrorsOnly: true}},
		{"errors=true", sessionPaging{Limit: 10}}, // only errors=1 turns it on
	}
	for _, c := range cases {
		if got := q(c.in); got != c.want {
			t.Errorf("%q: got %+v, want %+v", c.in, got, c.want)
		}
	}
}

func TestParseHeatFilter(t *testing.T) {
	parse := func(s string) (heatFilter, string) {
		v, _ := url.ParseQuery(s)
		return parseHeatFilter(v)
	}
	f, msg := parse("app=shop&route=/cart&device=Mobile&browser=Safari")
	if msg != "" || f.Kind != "click" || f.Device != "Mobile" || f.Browser != "Safari" {
		t.Errorf("a normal request: %+v %q", f, msg)
	}
	if f, msg := parse("app=shop&route=/cart&kind=rage"); msg != "" || f.Kind != "rage" {
		t.Errorf("rage: %+v %q", f, msg)
	}
	for _, bad := range []string{
		"route=/cart", "app=shop", "app=shop&route=cart", "app=shop&route=/a?b=1", "app=shop&route=//x",
		"app=shop&route=/cart&kind=scroll", "app=shop&route=/cart&device=" + strings.Repeat("x", 61), "app=shop&route=/cart&from=2&to=1",
	} {
		if _, msg := parse(bad); msg == "" {
			t.Errorf("%q must be refused", bad)
		}
	}
}

func TestHeatSessionsSQLNarrowsByDeviceAndBrowser(t *testing.T) {
	f := heatFilter{App: "shop", Route: "/cart", From: 1, To: 2, Device: "Mobile", Browser: "Safari"}
	sql, args := f.sessionsSQL(true)
	if strings.Count(sql, "JSONExtractString(attrs, 'device') = ?") != 1 || strings.Count(sql, "JSONExtractString(attrs, 'browser') = ?") != 1 {
		t.Errorf("both filters expected: %s", sql)
	}
	if want := []any{"shop", "/cart", int64(1), int64(2), "Mobile", "Safari"}; !reflect.DeepEqual(args, want) {
		t.Errorf("args = %v, want %v", args, want)
	}
	// The filter menus must show every device, so they are built without the current choice.
	if sql, args := f.sessionsSQL(false); strings.Contains(sql, "session.start") || len(args) != 4 {
		t.Errorf("facets must not be narrowed: %s %v", sql, args)
	}
	if clamp01(-1) != 0 || clamp01(2) != 1 || clamp01(0.5) != 0.5 {
		t.Error("clamp01")
	}
}
