package main

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"reflect"
	"testing"

	"journeyaws/services/internal/auth"
)

func TestDeploysByAppKeepsTheVersionsDeployedInThePeriodAndDropsTheOneAlreadyRunning(t *testing.T) {
	rows := []appRelRow{
		{"checkout", "3.2.0", 100}, {"checkout", "3.3.0", 500}, {"checkout", "3.4.0", 900}, // 3.2.0 was running before capture began
		{"catalog", "1.9.0", 50}, {"catalog", "1.9.1", 950},
		{"shell", "5.0.0", 10},    // one version only: nothing deployed
		{"checkout", "3.1.0", 20}, // an older one reported later in the list: the oldest is the baseline, whatever the order
	}
	got := deploysByApp(rows, 400, 1000)
	want := map[string][]appDeploy{
		"checkout": {{"3.3.0", 500}, {"3.4.0", 900}}, // 3.1.0 is the baseline; 3.2.0 began before the period
		"catalog":  {{"1.9.1", 950}},
		"shell":    {},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	if end := deploysByApp(rows, 400, 900)["checkout"]; len(end) != 1 || end[0].Release != "3.3.0" { // the end of the period is not in it
		t.Fatalf("a version first seen at the end of the period must not be in it: %v", end)
	}
}

type srcFunc func(context.Context, int64) ([]appRelRow, error)

func (f srcFunc) rows(ctx context.Context, to int64) ([]appRelRow, error) { return f(ctx, to) }

func TestAppReleasesNeedsASignedInUserAndAValidPeriod(t *testing.T) {
	v, _ := auth.New("secret", "", "", "")
	s := &Server{verifier: v, log: slog.New(slog.NewTextHandler(io.Discard, nil)), appRel: srcFunc(func(context.Context, int64) ([]appRelRow, error) {
		return []appRelRow{{"checkout", "3.2.0", 10}, {"checkout", "3.3.0", 500}}, nil
	})}
	routes := s.Routes()
	if w := call(routes, "GET", "/v1/app-releases?from=1&to=2", "", ""); w.Code != 401 {
		t.Fatalf("no token: %d", w.Code)
	}
	token := token(false)
	for _, p := range []string{"/v1/app-releases", "/v1/app-releases?from=2000&to=1000", "/v1/app-releases?from=1&to=" + itoa(1+401*86400000)} {
		if w := call(routes, "GET", p, token, ""); w.Code != 400 {
			t.Fatalf("%s: %d", p, w.Code)
		}
	}
	w := call(routes, "GET", "/v1/app-releases?from=100&to=1000", token, "")
	if w.Code != 200 {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
	var m struct{ Apps map[string][]appDeploy }
	_ = json.Unmarshal(w.Body.Bytes(), &m)
	if len(m.Apps["checkout"]) != 1 || m.Apps["checkout"][0].Release != "3.3.0" {
		t.Fatalf("%s", w.Body.String())
	}
}
