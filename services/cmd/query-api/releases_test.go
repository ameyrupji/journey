package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"strings"
	"testing"
	"time"

	"journeyaws/services/internal/auth"
)

type fakeReleases struct {
	data releaseData
	err  error
}

func (f *fakeReleases) load(context.Context, int64, int64, bucketUnit, string, int64) (releaseData, error) {
	return f.data, f.err
}

func relGet(f *fakeReleases, path, tok string) (int, map[string]any) {
	v, _ := auth.New("secret", "", "", "")
	s := &Server{verifier: v, log: slog.New(slog.NewTextHandler(io.Discard, nil)), rels: f}
	w := call(s.Routes(), "GET", path, tok, "")
	var m map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &m)
	return w.Code, m
}

func sample() *fakeReleases {
	min := int64(time.Minute / time.Millisecond)
	return &fakeReleases{data: releaseData{
		rows: []releaseRow{{Release: "2.4.0", FirstSeen: 1000, Sessions: 5}, {Release: "2.4.2", FirstSeen: 9000000, Sessions: 7}, {Release: "2.4.1", FirstSeen: 5000000, Sessions: 6}},
		stragglers: []straggler{
			{SessionID: "a", UserHash: "u1", Release: "2.4.1", App: "checkout", StartedAt: 9000000 - 60*min, LastSeen: 9000000 + 120*min, Browser: "Safari", Device: "Mobile"},
			{SessionID: "b", UserHash: "u1", Release: "2.4.0", App: "catalog", StartedAt: 9000000 + 30*min, LastSeen: 9000000 + 90*min, Browser: "Chrome", Device: "Desktop"},
		},
	}}
}

func TestReleasesAreNewestFirstWithTheLatestNamedAndTheRestOutdated(t *testing.T) {
	code, body := relGet(sample(), "/v1/releases?from=1000&to=20000000", token(false))
	if code != 200 || body["latest"] != "2.4.2" || body["deployedAt"].(float64) != 9000000 {
		t.Fatalf("%d %v", code, body)
	}
	rows := body["releases"].([]any)
	var names, status []string
	for _, r := range rows {
		m := r.(map[string]any)
		names, status = append(names, m["release"].(string)), append(status, m["status"].(string))
	}
	if strings.Join(names, ",") != "2.4.2,2.4.1,2.4.0" || strings.Join(status, ",") != "latest,outdated,outdated" {
		t.Errorf("%v %v", names, status)
	}
}

func TestAStragglerIsCarriedOverADeployOrServedTheOldBuildAfterIt(t *testing.T) {
	if stragglerKind(100, 1_000_000) != "carried" || stragglerKind(1_000_000+5*60_000, 1_000_000) != "carried" {
		t.Error("a session that began before, or within the grace period of, the deploy was carried over it")
	}
	if stragglerKind(1_000_000+11*60_000, 1_000_000) != "served" {
		t.Error("a session that began well after it and still runs the old build was served it")
	}
	_, body := relGet(sample(), "/v1/releases?from=1000&to=20000000", token(true))
	st := body["stragglers"].(map[string]any)
	list := st["list"].([]any)
	if st["sessions"].(float64) != 2 || st["users"].(float64) != 1 || list[0].(map[string]any)["kind"] != "carried" || list[1].(map[string]any)["kind"] != "served" {
		t.Errorf("%v", st)
	}
}

func TestBrowserAndDeviceOfAStragglerAreOnlyForAppsTheCallerHasDetailAccessTo(t *testing.T) {
	_, body := relGet(sample(), "/v1/releases?from=1000&to=20000000", tokenFor("checkout"))
	list := body["stragglers"].(map[string]any)["list"].([]any)
	a, b := list[0].(map[string]any), list[1].(map[string]any)
	if a["browser"] != "Safari" || a["device"] != "Mobile" {
		t.Errorf("their own app: %v", a)
	}
	if _, has := b["browser"]; has || b["sessionId"] != "b" {
		t.Errorf("another app: the session is listed (as in the session list) but not its browser or device: %v", b)
	}
}

func TestReleasesReturnsEveryStragglerFoundAndSaysWhenThereAreMoreThanItLooks(t *testing.T) {
	f := sample()
	f.data.stragglers = nil
	for i := 0; i < 80; i++ {
		f.data.stragglers = append(f.data.stragglers, straggler{SessionID: "s", UserHash: "u", Release: "2.4.0", StartedAt: 1})
	}
	_, body := relGet(f, "/v1/releases?from=1000&to=20000000", token(false))
	st := body["stragglers"].(map[string]any)
	if len(st["list"].([]any)) != 80 || st["sessions"].(float64) != 80 || st["capped"].(bool) {
		t.Errorf("all 80 are returned, for the page to show ten at a time: %v", st["sessions"])
	}
	for i := 80; i < maxStragglers; i++ {
		f.data.stragglers = append(f.data.stragglers, straggler{SessionID: "s", UserHash: "u", Release: "2.4.0", StartedAt: 1})
	}
	_, body = relGet(f, "/v1/releases?from=1000&to=20000000", token(false))
	if st := body["stragglers"].(map[string]any); !st["capped"].(bool) || len(st["list"].([]any)) != maxStragglers {
		t.Errorf("at the cap the page is told there may be more: %v", st["sessions"])
	}
}

func TestReleasesValidatesThePeriodAndHidesQueryErrors(t *testing.T) {
	for _, c := range []struct {
		path string
		tok  string
		want int
	}{
		{"/v1/releases?from=1&to=2", "", 401},
		{"/v1/releases", token(false), 400},
		{"/v1/releases?from=5&to=2", token(false), 400},
		{"/v1/releases?from=1&to=2&bucket=week", token(false), 400},
		{"/v1/releases?from=1&to=" + itoa(1+73*3600000) + "&bucket=hour", token(false), 400},
	} {
		if code, _ := relGet(sample(), c.path, c.tok); code != c.want {
			t.Errorf("%s: %d want %d", c.path, code, c.want)
		}
	}
	code, body := relGet(&fakeReleases{err: errors.New("clickhouse secret")}, "/v1/releases?from=1&to=2", token(false))
	if code != 500 || strings.Contains(body["error"].(string), "clickhouse") {
		t.Errorf("%d %v", code, body)
	}
}

func TestNoReleasesIsAnEmptyListNotAnError(t *testing.T) {
	code, body := relGet(&fakeReleases{}, "/v1/releases?from=1&to=2", token(false))
	if code != 200 || body["latest"] != "" || len(body["stragglers"].(map[string]any)["list"].([]any)) != 0 {
		t.Errorf("%d %v", code, body)
	}
}
