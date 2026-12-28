package main

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"reflect"
	"strings"
	"testing"

	"journeyaws/services/internal/auth"
	"journeyaws/services/internal/model"
)

func TestParseEnvSelKeepsOnlyPlainNames(t *testing.T) {
	got := parseEnvSel("checkout:Staging, shell:production,catalog:dev;drop,bad name:x,checkout:prod,:x,shell")
	want := []envPick{{"checkout", "staging"}, {"shell", "production"}} // the second pick for checkout, the unsafe and the incomplete ones are dropped
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	if parseEnvSel("") != nil {
		t.Fatal("an empty list is no pick")
	}
}

func TestEnvFilterNarrowsOnlyTheAppsPickedAndKeepsUnlabelledEvents(t *testing.T) {
	if envFilterExpr(nil) != "" {
		t.Fatal("no picks, no filter")
	}
	got := envFilterExpr([]envPick{{"checkout", "staging"}, {"shell", "production"}})
	for _, w := range []string{"(app = 'checkout' AND (environment = 'staging' OR environment = ''))", "(app = 'shell' AND (environment = 'production' OR environment = ''))", "app NOT IN ('checkout','shell')"} {
		if !strings.Contains(got, w) {
			t.Errorf("missing %q in %s", w, got)
		}
	}
}

func TestNormalizeEnvironment(t *testing.T) {
	for in, want := range map[string]string{"Production": "production", " staging ": "staging", "qa-2": "qa-2", "us.east_1": "us.east_1", "": "", "-x": "", "a b": "", "x'; DROP": "", strings.Repeat("a", 33): ""} {
		if got := model.NormalizeEnvironment(in); got != want {
			t.Errorf("%q: got %q, want %q", in, got, want)
		}
	}
}

func TestOrderEnvsPutsTheSavedOrderFirstThenTheRestFromProductionDown(t *testing.T) {
	got := orderEnvs([]string{"staging", "production"}, []string{"dev", "production", "qa", "prod-eu", "staging", "sandbox"})
	want := []string{"staging", "production", "prod-eu", "qa", "dev", "sandbox"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	if got := orderEnvs(nil, []string{"dev", "staging", "production", "test"}); !reflect.DeepEqual(got, []string{"production", "staging", "test", "dev"}) {
		t.Fatalf("unranked: %v", got)
	}
}

type fakeEnvs struct {
	savedM map[string][]string
	seenM  map[string][]string
}

func (f *fakeEnvs) saved(context.Context) (map[string][]string, error) { return f.savedM, nil }
func (f *fakeEnvs) seen(context.Context) (map[string][]string, error)  { return f.seenM, nil }
func (f *fakeEnvs) save(_ context.Context, app string, list []string, _ string) error {
	f.savedM[app] = list
	return nil
}

func TestEnvironmentsAreReadByAnyoneAndChangedOnlyByAdmins(t *testing.T) {
	v, _ := auth.New("secret", "", "", "")
	f := &fakeEnvs{savedM: map[string][]string{}, seenM: map[string][]string{"checkout": {"dev", "production", "staging"}}}
	s := &Server{verifier: v, log: slog.New(slog.NewTextHandler(io.Discard, nil)), envs: f,
		auditWrite: func(context.Context, string, string, string, string, string) error { return nil }}
	routes := s.Routes()
	w := call(routes, "GET", "/v1/settings/environments", token(false), "")
	var got struct {
		Apps    map[string]envApp
		CanEdit bool
	}
	_ = json.Unmarshal(w.Body.Bytes(), &got)
	if w.Code != 200 || got.CanEdit || !reflect.DeepEqual(got.Apps["checkout"].Environments, []string{"production", "staging", "dev"}) || len(got.Apps["checkout"].Saved) != 0 {
		t.Fatalf("read: %d %s", w.Code, w.Body.String())
	}
	put := func(tok, app, body string) int {
		return call(routes, "PUT", "/v1/settings/environments/"+app, tok, body).Code
	}
	if c := put(token(false), "checkout", `{"environments":["staging","production"]}`); c != 403 {
		t.Fatalf("not an admin: %d", c)
	}
	for _, bad := range []string{`{}`, `{"environments":["Prod uction"]}`, `{"environments":["a","a"]}`, `{"environments":["a"],"x":1}`} {
		if c := put(token(true), "checkout", bad); c != 400 {
			t.Errorf("%s: %d", bad, c)
		}
	}
	if c := put(token(true), "Bad_App", `{"environments":[]}`); c != 404 {
		t.Fatalf("bad app: %d", c)
	}
	if c := put(token(true), "checkout", `{"environments":["staging","production"]}`); c != 200 {
		t.Fatalf("admin: %d", c)
	}
	if !reflect.DeepEqual(f.savedM["checkout"], []string{"staging", "production"}) {
		t.Fatalf("saved: %v", f.savedM)
	}
	w = call(routes, "GET", "/v1/settings/environments", token(false), "")
	_ = json.Unmarshal(w.Body.Bytes(), &got)
	if !reflect.DeepEqual(got.Apps["checkout"].Environments, []string{"staging", "production", "dev"}) {
		t.Fatalf("after save: %s", w.Body.String())
	}
}
