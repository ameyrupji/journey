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

	"journeyaws/services/internal/auth"
	"journeyaws/services/internal/environment"
	"journeyaws/services/internal/flags"
)

type fakeFlagStore struct {
	fl  map[string]flags.Flag
	ls  map[string]flags.Layer
	ex  map[string]flags.Experiment
	err error
}

// fkey is where the fake keeps a flag: production under app/key (as a test that fills the map by hand writes it), another environment under app/env/key.
func fkey(app, env, key string) string {
	if environment.Norm(env) == environment.Production {
		return app + "/" + key
	}
	return app + "/" + env + "/" + key
}

func (f *fakeFlagStore) flags(_ context.Context, app, env string) ([]flags.Flag, error) {
	var out []flags.Flag
	for _, x := range f.fl {
		if (app == "" || x.App == app) && environment.Norm(x.Env) == env {
			out = append(out, x)
		}
	}
	return out, f.err
}
func (f *fakeFlagStore) allFlags(_ context.Context, app string) ([]flags.Flag, error) {
	var out []flags.Flag
	for _, x := range f.fl {
		if app == "" || x.App == app {
			out = append(out, x)
		}
	}
	return out, f.err
}
func (f *fakeFlagStore) putFlag(_ context.Context, x flags.Flag) error {
	f.fl[fkey(x.App, x.Env, x.Key)] = x
	return nil
}
func (f *fakeFlagStore) deleteFlag(_ context.Context, app, env, key string) error {
	delete(f.fl, fkey(app, env, key))
	return nil
}
func (f *fakeFlagStore) layers(_ context.Context, app string) ([]flags.Layer, error) {
	var out []flags.Layer
	for _, x := range f.ls {
		if app == "" || x.App == app {
			out = append(out, x)
		}
	}
	return out, nil
}
func (f *fakeFlagStore) putLayer(_ context.Context, x flags.Layer) error {
	f.ls[x.App+"/"+x.ID] = x
	return nil
}
func (f *fakeFlagStore) deleteLayer(_ context.Context, app, id string) error {
	delete(f.ls, app+"/"+id)
	return nil
}
func (f *fakeFlagStore) experiments(_ context.Context, app string) ([]flags.Experiment, error) {
	var out []flags.Experiment
	for _, x := range f.ex {
		if app == "" || x.App == app {
			out = append(out, x)
		}
	}
	return out, nil
}
func (f *fakeFlagStore) experiment(_ context.Context, id string) (flags.Experiment, bool, error) {
	e, ok := f.ex[id]
	return e, ok, nil
}
func (f *fakeFlagStore) putExperiment(_ context.Context, e flags.Experiment) error {
	f.ex[e.ID] = e
	return nil
}
func (f *fakeFlagStore) deleteExperiment(_ context.Context, id string) error {
	delete(f.ex, id)
	return nil
}

type fakeFlagScan struct {
	counts []flags.Counts
}

func (f *fakeFlagScan) exposures(context.Context, string, string, int64, int64) (map[string][]flags.Counts, error) {
	return map[string][]flags.Counts{"buy-button": {{Key: "control", N: 7}, {Key: "green", N: 5}}}, nil
}
func (f *fakeFlagScan) results(_ context.Context, _ flags.Experiment, variants []string, _ int64) ([]flags.Counts, []dayCounts, error) {
	if f.counts != nil {
		return f.counts, []dayCounts{{Day: 1, Arms: f.counts}}, nil
	}
	var out []flags.Counts
	for _, v := range variants {
		out = append(out, flags.Counts{Key: v})
	}
	return out, nil, nil
}

type flagHarness struct {
	srv       *Server
	store     *fakeFlagStore
	scan      *fakeFlagScan
	audits    []string
	auditErr  error
	published []*flags.Config
	pubErr    error
}

func newFlagHarness(t *testing.T) (*flagHarness, http.Handler) {
	t.Helper()
	v, _ := auth.New("secret", "", "", "")
	h := &flagHarness{store: &fakeFlagStore{fl: map[string]flags.Flag{}, ls: map[string]flags.Layer{}, ex: map[string]flags.Experiment{}}, scan: &fakeFlagScan{}}
	h.srv = &Server{verifier: v, log: slog.New(slog.NewTextHandler(io.Discard, nil)), fl: h.store, flScan: h.scan}
	h.srv.auditWrite = func(_ context.Context, actor, action, _, app, detail string) error {
		if h.auditErr != nil {
			return h.auditErr
		}
		h.audits = append(h.audits, actor+"|"+action+"|"+app+"|"+detail)
		return nil
	}
	h.srv.publishFlags = func(_ context.Context, c *flags.Config) error {
		if h.pubErr != nil {
			return h.pubErr
		}
		h.published = append(h.published, c)
		return nil
	}
	return h, h.srv.Routes()
}

const flagBody = `{"name":"Buy button","enabled":true,"rollout":100,"default":"control","variants":[{"key":"control","weight":50},{"key":"green","weight":50}]}`

func expBody(id, layer string, traffic float64, flag string) string {
	return `{"app":"catalog","name":"` + id + `","flag":"` + flag + `","goal":{"event":"conversion","direction":"up"},"layer":"` + layer + `","traffic":` + strings_f(traffic) + `}`
}
func strings_f(f float64) string { b, _ := json.Marshal(f); return string(b) }

func mustOK(t *testing.T, routes http.Handler, method, path, tok, body string) {
	t.Helper()
	if w := call(routes, method, path, tok, body); w.Code != 200 {
		t.Fatalf("%s %s: %d %s", method, path, w.Code, w.Body)
	}
}

func TestOnlyAdminsChangeFlagsExperimentsAndLayersButEveryoneReads(t *testing.T) {
	_, routes := newFlagHarness(t)
	for _, c := range [][3]string{
		{"PUT", "/v1/flags/catalog/buy-button", flagBody}, {"DELETE", "/v1/flags/catalog/buy-button", ""},
		{"PUT", "/v1/layers/catalog/checkout", `{"name":"Checkout"}`}, {"DELETE", "/v1/layers/catalog/checkout", ""},
		{"PUT", "/v1/experiments/e1", expBody("e1", "", 50, "buy-button")}, {"POST", "/v1/experiments/e1/start", ""}, {"POST", "/v1/experiments/e1/end", ""}, {"DELETE", "/v1/experiments/e1", ""},
	} {
		if w := call(routes, c[0], c[1], token(false), c[2]); w.Code != 403 {
			t.Errorf("%s %s: %d", c[0], c[1], w.Code)
		}
		if w := call(routes, c[0], c[1], "", c[2]); w.Code != 401 {
			t.Errorf("%s %s anonymous: %d", c[0], c[1], w.Code)
		}
	}
	for _, p := range []string{"/v1/flags?app=catalog", "/v1/layers?app=catalog", "/v1/experiments"} {
		if w := call(routes, "GET", p, token(false), ""); w.Code != 200 {
			t.Errorf("%s: %d", p, w.Code)
		}
	}
	if w := call(routes, "GET", "/v1/flags", token(false), ""); w.Code != 400 {
		t.Errorf("a flag list needs an app: %d", w.Code)
	}
}

func TestSavingAFlagIsAuditedFirstValidatedAndPublished(t *testing.T) {
	h, routes := newFlagHarness(t)
	if w := call(routes, "PUT", "/v1/flags/catalog/Buy%20Button", token(true), flagBody); w.Code == 200 {
		t.Error("a bad key is refused")
	}
	if w := call(routes, "PUT", "/v1/flags/catalog/buy-button", token(true), `{"name":"x","default":"nope","variants":[{"key":"a","weight":1},{"key":"b","weight":1}]}`); w.Code != 400 {
		t.Errorf("a bad flag: %d", w.Code)
	}
	if w := call(routes, "PUT", "/v1/flags/catalog/buy-button", token(true), `{"name":"x","bogus":1}`); w.Code != 400 {
		t.Errorf("unknown fields are refused: %d", w.Code)
	}
	h.auditErr = errors.New("down")
	if w := call(routes, "PUT", "/v1/flags/catalog/buy-button", token(true), flagBody); w.Code != 503 || len(h.store.fl) != 0 {
		t.Errorf("no audit, no change: %d", w.Code)
	}
	h.auditErr = nil
	mustOK(t, routes, "PUT", "/v1/flags/catalog/buy-button", token(true), flagBody)
	if f := h.store.fl["catalog/buy-button"]; f.App != "catalog" || f.Key != "buy-button" || f.UpdatedBy != "ada" {
		t.Errorf("%+v", f)
	}
	if len(h.audits) != 1 || !strings.HasPrefix(h.audits[0], "ada|flag.save|catalog|env=production flag=buy-button") || len(h.published) != 1 || len(h.published[0].Apps["catalog"]) != 1 {
		t.Errorf("%v %d", h.audits, len(h.published))
	}
	h.pubErr = errors.New("s3 down")
	w := call(routes, "PUT", "/v1/flags/catalog/buy-button", token(true), flagBody)
	if w.Code != 502 || !strings.Contains(w.Body.String(), "saved, but not yet sent to ingest") {
		t.Errorf("a failed publish says so: %d %s", w.Code, w.Body)
	}
}

func TestFlagListHasTheExposuresAndTheExperimentOnEachFlag(t *testing.T) {
	_, routes := newFlagHarness(t)
	mustOK(t, routes, "PUT", "/v1/flags/catalog/buy-button", token(true), flagBody)
	mustOK(t, routes, "PUT", "/v1/experiments/e1", token(true), expBody("e1", "", 50, "buy-button"))
	w := call(routes, "GET", "/v1/flags?app=catalog", token(false), "")
	var got struct {
		Flags []struct {
			Key        string
			Exposures  []flags.Counts
			Experiment *flagExp
		}
		CanEdit bool
	}
	_ = json.Unmarshal(w.Body.Bytes(), &got)
	if len(got.Flags) != 1 || len(got.Flags[0].Exposures) != 2 || got.Flags[0].Exposures[0].N != 7 || got.Flags[0].Experiment == nil || got.Flags[0].Experiment.ID != "e1" || got.CanEdit {
		t.Errorf("%s", w.Body)
	}
}

func TestExperimentLifecycleAndTheFlagItMeasuresIsProtected(t *testing.T) {
	h, routes := newFlagHarness(t)
	adm := token(true)
	if w := call(routes, "PUT", "/v1/experiments/e1", adm, expBody("e1", "", 50, "buy-button")); w.Code != 400 {
		t.Errorf("the flag must exist first: %d", w.Code)
	}
	mustOK(t, routes, "PUT", "/v1/flags/catalog/buy-button", adm, flagBody)
	if w := call(routes, "PUT", "/v1/experiments/e1", adm, expBody("e1", "nope", 50, "buy-button")); w.Code != 400 {
		t.Errorf("the layer must exist: %d", w.Code)
	}
	mustOK(t, routes, "PUT", "/v1/experiments/e1", adm, expBody("e1", "", 50, "buy-button"))
	if e := h.store.ex["e1"]; e.Status != flags.StatusDraft || e.CreatedBy != "ada" || len(h.published) != 1 {
		t.Errorf("a draft is saved but not published: %+v %d", e, len(h.published))
	}
	mustOK(t, routes, "POST", "/v1/experiments/e1/start", adm, "")
	e := h.store.ex["e1"]
	last := h.published[len(h.published)-1].Apps["catalog"][0]
	if e.Status != flags.StatusRun || e.StartedAt == 0 || last.Experiment == nil || last.Experiment.ID != "e1" || last.Experiment.Width != 5000 {
		t.Errorf("running and published: %+v %+v", e, last)
	}
	if w := call(routes, "POST", "/v1/experiments/e1/start", adm, ""); w.Code != 409 {
		t.Errorf("a running experiment cannot be started again: %d", w.Code)
	}
	mustOK(t, routes, "PUT", "/v1/experiments/e2", adm, expBody("e2", "", 30, "buy-button"))
	if w := call(routes, "POST", "/v1/experiments/e2/start", adm, ""); w.Code != 409 || !strings.Contains(w.Body.String(), "already running on this flag") {
		t.Errorf("one running experiment per flag: %d %s", w.Code, w.Body)
	}
	// the variants of a flag under test cannot change; its rollout can
	changed := strings.Replace(flagBody, `"weight":50},{"key":"green","weight":50`, `"weight":10},{"key":"green","weight":90`, 1)
	if w := call(routes, "PUT", "/v1/flags/catalog/buy-button", adm, changed); w.Code != 409 {
		t.Errorf("weights are locked while the test runs: %d", w.Code)
	}
	mustOK(t, routes, "PUT", "/v1/flags/catalog/buy-button", adm, strings.Replace(flagBody, `"rollout":100`, `"rollout":60`, 1))
	if w := call(routes, "DELETE", "/v1/flags/catalog/buy-button", adm, ""); w.Code != 409 {
		t.Errorf("a flag under test cannot be deleted: %d", w.Code)
	}
	// once started, only the name changes
	mustOK(t, routes, "PUT", "/v1/experiments/e1", adm, `{"name":"Renamed","hypothesis":"green wins","traffic":5}`)
	if e := h.store.ex["e1"]; e.Name != "Renamed" || e.Traffic != 50 || e.Status != flags.StatusRun {
		t.Errorf("only the name and hypothesis: %+v", e)
	}
	if w := call(routes, "DELETE", "/v1/experiments/e1", adm, ""); w.Code != 409 {
		t.Errorf("an experiment that ran keeps its results: %d", w.Code)
	}
	mustOK(t, routes, "POST", "/v1/experiments/e1/end", adm, "")
	if h.store.ex["e1"].Status != flags.StatusEnded || h.published[len(h.published)-1].Apps["catalog"][0].Experiment != nil {
		t.Error("ended, and no longer published as running")
	}
	if w := call(routes, "POST", "/v1/experiments/e1/end", adm, ""); w.Code != 409 {
		t.Errorf("%d", w.Code)
	}
	mustOK(t, routes, "DELETE", "/v1/experiments/e2", adm, "")
	if _, ok := h.store.ex["e2"]; ok {
		t.Error("a draft can be deleted")
	}
	if w := call(routes, "POST", "/v1/experiments/nope/start", adm, ""); w.Code != 404 {
		t.Errorf("%d", w.Code)
	}
}

func TestExperimentsInALayerGetSeparateSlicesAndTheLayerCanBeFull(t *testing.T) {
	h, routes := newFlagHarness(t)
	adm := token(true)
	for _, k := range []string{"a", "b", "c"} {
		mustOK(t, routes, "PUT", "/v1/flags/catalog/"+k, adm, flagBody)
	}
	mustOK(t, routes, "PUT", "/v1/layers/catalog/checkout", adm, `{"name":"Checkout page"}`)
	mustOK(t, routes, "PUT", "/v1/experiments/ea", adm, expBody("ea", "checkout", 40, "a"))
	mustOK(t, routes, "PUT", "/v1/experiments/eb", adm, expBody("eb", "checkout", 30, "b"))
	mustOK(t, routes, "PUT", "/v1/experiments/ec", adm, expBody("ec", "checkout", 50, "c"))
	mustOK(t, routes, "POST", "/v1/experiments/ea/start", adm, "")
	mustOK(t, routes, "POST", "/v1/experiments/eb/start", adm, "")
	if a, b := h.store.ex["ea"], h.store.ex["eb"]; a.LayerStart != 0 || b.LayerStart != 4000 {
		t.Errorf("slices: %d %d", a.LayerStart, b.LayerStart)
	}
	if w := call(routes, "POST", "/v1/experiments/ec/start", adm, ""); w.Code != 409 || !strings.Contains(w.Body.String(), "no room") {
		t.Errorf("the layer is 70%% taken: %d %s", w.Code, w.Body)
	}
	w := call(routes, "GET", "/v1/layers?app=catalog", token(false), "")
	var got struct{ Layers []layerView }
	_ = json.Unmarshal(w.Body.Bytes(), &got)
	if len(got.Layers) != 1 || got.Layers[0].Used != 70 || len(got.Layers[0].Experiments) != 3 {
		t.Errorf("%s", w.Body)
	}
	if w := call(routes, "DELETE", "/v1/layers/catalog/checkout", adm, ""); w.Code != 409 {
		t.Errorf("a layer with live experiments stays: %d", w.Code)
	}
	mustOK(t, routes, "POST", "/v1/experiments/ea/end", adm, "")
	if w := call(routes, "POST", "/v1/experiments/ec/start", adm, ""); w.Code != 409 {
		t.Errorf("40%% and 30%% free are two gaps, and 50%% fits in neither: %d", w.Code)
	}
	mustOK(t, routes, "PUT", "/v1/experiments/ed", adm, expBody("ed", "checkout", 35, "c"))
	mustOK(t, routes, "POST", "/v1/experiments/ed/start", adm, "")
	if h.store.ex["ed"].LayerStart != 0 || h.store.ex["eb"].LayerStart != 4000 {
		t.Errorf("the room an ended experiment left is reused, and eb did not move: %d %d", h.store.ex["ed"].LayerStart, h.store.ex["eb"].LayerStart)
	}
}

func TestExperimentResultsHaveTheAnalysisAndADraftHasNone(t *testing.T) {
	h, routes := newFlagHarness(t)
	adm := token(true)
	mustOK(t, routes, "PUT", "/v1/flags/catalog/buy-button", adm, flagBody)
	mustOK(t, routes, "PUT", "/v1/experiments/e1", adm, expBody("e1", "", 100, "buy-button"))
	if w := call(routes, "GET", "/v1/experiments/e1", token(false), ""); strings.Contains(w.Body.String(), `"results"`) {
		t.Error("a draft has no results")
	}
	mustOK(t, routes, "POST", "/v1/experiments/e1/start", adm, "")
	h.scan.counts = []flags.Counts{{Key: "control", N: 2000, X: 200}, {Key: "green", N: 2000, X: 280}}
	w := call(routes, "GET", "/v1/experiments/e1", token(false), "")
	var got struct {
		Results flags.Analysis
		Daily   []dayCounts
		Flag    flags.Flag
	}
	_ = json.Unmarshal(w.Body.Bytes(), &got)
	if w.Code != 200 || got.Results.Winner != "green" || got.Results.Baseline != "control" || got.Flag.Key != "buy-button" || len(got.Daily) != 1 {
		t.Errorf("%d %s", w.Code, w.Body)
	}
	if w := call(routes, "GET", "/v1/experiments/nope", token(false), ""); w.Code != 404 {
		t.Errorf("%d", w.Code)
	}
	if w := call(routes, "GET", "/v1/experiments", token(false), ""); !strings.Contains(w.Body.String(), `"sessions":4000`) {
		t.Errorf("the list counts the exposed sessions: %s", w.Body)
	}
}

func TestAnExperimentAlreadyRunningElsewhereCanBeStartedAndEndedInThePast(t *testing.T) {
	h, routes := newFlagHarness(t)
	adm := token(true)
	mustOK(t, routes, "PUT", "/v1/flags/catalog/buy-button", adm, flagBody)
	mustOK(t, routes, "PUT", "/v1/experiments/e1", adm, expBody("e1", "", 50, "buy-button"))
	day := int64(24 * 3600 * 1000)
	now := time.Now().UnixMilli()
	for _, bad := range []string{`{"at":` + strconv.FormatInt(now+day, 10) + `}`, `{"at":` + strconv.FormatInt(now-100*day, 10) + `}`, `{"at":"x"}`} {
		if w := call(routes, "POST", "/v1/experiments/e1/start", adm, bad); w.Code != 400 {
			t.Errorf("%s: %d", bad, w.Code)
		}
	}
	start := now - 12*day
	mustOK(t, routes, "POST", "/v1/experiments/e1/start", adm, `{"at":`+strconv.FormatInt(start, 10)+`}`)
	if h.store.ex["e1"].StartedAt != start {
		t.Errorf("%d", h.store.ex["e1"].StartedAt)
	}
	if w := call(routes, "POST", "/v1/experiments/e1/end", adm, `{"at":`+strconv.FormatInt(start-day, 10)+`}`); w.Code != 400 {
		t.Errorf("it cannot end before it started: %d", w.Code)
	}
	mustOK(t, routes, "POST", "/v1/experiments/e1/end", adm, `{"at":`+strconv.FormatInt(start+5*day, 10)+`}`)
	if h.store.ex["e1"].EndedAt != start+5*day {
		t.Errorf("%d", h.store.ex["e1"].EndedAt)
	}
}
