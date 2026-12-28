package main

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"journeyaws/services/internal/auth"
	"journeyaws/services/internal/rollout"
)

type fakeRollout struct{ m map[string]rollout.Record }

func (f *fakeRollout) get(_ context.Context, app, env string) (rollout.Record, bool, error) {
	r, ok := f.m[rollout.RuleKey(app, env)]
	return r, ok, nil
}
func (f *fakeRollout) put(_ context.Context, rec rollout.Record, prevRev int) error {
	k := rollout.RuleKey(rec.App, rec.Env)
	if cur, ok := f.m[k]; (ok && cur.Rev != prevRev) || (!ok && prevRev != 0) {
		return errRolloutConflict
	}
	rec.Rev = prevRev + 1
	f.m[k] = rec
	return nil
}
func (f *fakeRollout) all(context.Context) ([]rollout.Record, error) {
	var out []rollout.Record
	for _, r := range f.m {
		out = append(out, r)
	}
	return out, nil
}

type rolloutHarness struct {
	store     *fakeRollout
	audits    []string
	auditErr  error
	published []*rollout.Config
}

func newRolloutHarness(t *testing.T) (*rolloutHarness, http.Handler) {
	t.Helper()
	v, _ := auth.New("secret", "", "", "")
	h := &rolloutHarness{store: &fakeRollout{m: map[string]rollout.Record{}}}
	s := &Server{verifier: v, log: slog.New(slog.NewTextHandler(io.Discard, nil)), ro: h.store, hist: &fakeHistory{}}
	s.auditWrite = func(_ context.Context, actor, action, _, app, detail string) error {
		if h.auditErr != nil {
			return h.auditErr
		}
		h.audits = append(h.audits, actor+"|"+action+"|"+app+"|"+detail)
		return nil
	}
	s.publishRollout = func(_ context.Context, c *rollout.Config) error { h.published = append(h.published, c); return nil }
	return h, s.Routes()
}

func subToken(sub string, admin bool) string {
	c := jwt.MapClaims{"sub": sub, "preferred_username": sub, "exp": time.Now().Add(time.Hour).Unix()}
	if admin {
		c["journey_admin"] = true
	}
	t, _ := jwt.NewWithClaims(jwt.SigningMethodHS256, c).SignedString([]byte("secret"))
	return t
}

func put(routes http.Handler, path, tok, body string) (int, map[string]any) {
	w := call(routes, "PUT", path, tok, body)
	var m map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &m)
	return w.Code, m
}

const widen = `{"rules":{"default":{"version":"1.1.0"},"users":{"Jane.Doe":{"version":"1.2.0","channel":"green"}}},"note":"try the new catalog"}`

func TestRolloutIsForAdminsOnly(t *testing.T) {
	_, routes := newRolloutHarness(t)
	user := subToken("ada", false)
	for _, c := range [][2]string{{"GET", "/v1/rollouts/catalog/production"}, {"PUT", "/v1/rollouts/catalog/production"}, {"POST", "/v1/rollouts/catalog/production/approve"}, {"POST", "/v1/rollouts/catalog/production/rollback"}, {"GET", "/v1/rollouts?app=catalog"}, {"GET", "/v1/rollouts/catalog/production/history"}} {
		if w := call(routes, c[0], c[1], user, widen); w.Code != 403 {
			t.Errorf("%s %s as a normal user: %d", c[0], c[1], w.Code)
		}
		if w := call(routes, c[0], c[1], "", widen); w.Code != 401 {
			t.Errorf("%s %s anonymous: %d", c[0], c[1], w.Code)
		}
	}
}

func TestProposeThenApproveWithOneApprover(t *testing.T) {
	h, routes := newRolloutHarness(t)
	adm := subToken("ada", true)
	code, m := put(routes, "/v1/rollouts/catalog/production", adm, widen)
	if code != 200 || m["activated"] != false {
		t.Fatalf("a widening waits: %d %v", code, m)
	}
	if len(h.published) != 0 {
		t.Error("something was published before approval")
	}
	rec := h.store.m["catalog|production"]
	if rec.Pending == nil || rec.Pending.By != "ada" || len(rec.Active.Users) != 0 || rec.Pending.Rules.Users["jane.doe"].Channel != "green" {
		t.Fatalf("pending: %+v", rec)
	}
	// the proposer approves herself while one person is enough (testing)
	code, m = post(routes, "/v1/rollouts/catalog/production/approve", adm, "")
	if code != 200 || m["activated"] != true {
		t.Fatalf("approve: %d %v", code, m)
	}
	pub := h.published[len(h.published)-1]
	if pub.Rules["catalog|production"].Users["jane.doe"].Version != "1.2.0" {
		t.Errorf("published: %+v", pub.Rules)
	}
	if _, err := rollout.ParseConfig(pub.Encode()); err != nil {
		t.Errorf("what is published must read back: %v", err)
	}
	if len(h.audits) != 2 || !strings.HasPrefix(h.audits[0], "ada|rollout.propose|catalog|env=production default=1.1.0@stable users(1)=jane.doe:1.2.0@green") || !strings.Contains(h.audits[1], "rollout.activate") {
		t.Errorf("audits: %v", h.audits)
	}
	if code, _ := post(routes, "/v1/rollouts/catalog/production/approve", adm, ""); code != 409 {
		t.Errorf("approving nothing: %d", code)
	}
}

func TestNarrowingAndRollbackTakeEffectAtOnce(t *testing.T) {
	h, routes := newRolloutHarness(t)
	adm := subToken("ada", true)
	put(routes, "/v1/rollouts/catalog/production", adm, widen)
	post(routes, "/v1/rollouts/catalog/production/approve", adm, "")
	n := len(h.published)
	code, m := put(routes, "/v1/rollouts/catalog/production", adm, `{"rules":{"default":{"version":"1.1.0"}}}`)
	if code != 200 || m["activated"] != true || len(h.published) != n+1 || len(h.store.m["catalog|production"].Active.Users) != 0 {
		t.Fatalf("a narrowing is not held up: %d %v", code, m)
	}
	if code, _ := put(routes, "/v1/rollouts/catalog/production", adm, `{"rules":{"default":{"version":"1.1.0"}}}`); code != 400 {
		t.Errorf("proposing what is already in force: %d", code)
	}
	// roll forward again, then back
	put(routes, "/v1/rollouts/catalog/production", adm, widen)
	post(routes, "/v1/rollouts/catalog/production/approve", adm, "")
	code, m = post(routes, "/v1/rollouts/catalog/production/rollback", adm, "")
	if code != 200 || m["activated"] != true || len(h.store.m["catalog|production"].Active.Users) != 0 {
		t.Fatalf("rollback: %d %v", code, m)
	}
}

func TestTwoPeopleAreNeededWhenThePolicySaysSo(t *testing.T) {
	h, routes := newRolloutHarness(t)
	ann, bob := subToken("ann", true), subToken("bob", true)
	if code, _ := put(routes, "/v1/rollouts/catalog/production/policy", ann, `{"required":2}`); code != 200 {
		t.Fatalf("policy: %d", code)
	}
	if code, _ := put(routes, "/v1/rollouts/catalog/production/policy", ann, `{"required":9}`); code != 400 {
		t.Errorf("policy out of range: %d", code)
	}
	put(routes, "/v1/rollouts/catalog/production", ann, widen)
	if _, m := post(routes, "/v1/rollouts/catalog/production/approve", ann, ""); m["activated"] != false {
		t.Fatal("the proposer alone was enough for two people")
	}
	if code, _ := post(routes, "/v1/rollouts/catalog/production/approve", ann, ""); code != 409 {
		t.Errorf("the same person twice: %d", code)
	}
	if _, m := post(routes, "/v1/rollouts/catalog/production/approve", bob, ""); m["activated"] != true || len(h.published) == 0 {
		t.Fatalf("a second person should complete it: %v", m)
	}
	if rec := h.store.m["catalog|production"]; rec.Required != 2 || rec.ActiveBy != "ann" {
		t.Errorf("record: %+v", rec)
	}
}

func TestRejectAndValidation(t *testing.T) {
	h, routes := newRolloutHarness(t)
	adm := subToken("ada", true)
	put(routes, "/v1/rollouts/catalog/production", adm, widen)
	if code, _ := post(routes, "/v1/rollouts/catalog/production/reject", adm, ""); code != 200 || h.store.m["catalog|production"].Pending != nil {
		t.Errorf("reject: %d", code)
	}
	for name, body := range map[string]string{
		"bad json":    `{`,
		"bad user":    `{"rules":{"users":{"bad name":{"version":"1"}}}}`,
		"bad version": `{"rules":{"default":{"version":"<x>"}}}`,
		"bad channel": `{"rules":{"default":{"channel":"GREEN"}}}`,
		"bad percent": `{"rules":{"percent":{"value":120}}}`,
		"long note":   `{"rules":{"default":{}},"note":"` + strings.Repeat("x", 301) + `"}`,
		"unknown key": `{"rules":{"default":{}},"extra":1}`,
	} {
		if code, _ := put(routes, "/v1/rollouts/catalog/production", adm, body); code != 400 {
			t.Errorf("%s: %d", name, code)
		}
	}
	for _, p := range []string{"/v1/rollouts/Catalog/production", "/v1/rollouts/catalog/Prod!"} {
		if w := call(routes, "GET", p, adm, ""); w.Code != 400 {
			t.Errorf("%s: %d", p, w.Code)
		}
	}
}

func TestAnAuditFailureStopsTheChangeAndAClashIsAConflict(t *testing.T) {
	h, routes := newRolloutHarness(t)
	adm := subToken("ada", true)
	h.auditErr = io.ErrUnexpectedEOF
	if code, _ := put(routes, "/v1/rollouts/catalog/production", adm, widen); code != 503 || len(h.store.m) != 0 {
		t.Errorf("with no audit there is no change: %d %v", code, h.store.m)
	}
	h.auditErr = nil
	put(routes, "/v1/rollouts/catalog/production", adm, widen)
	// someone else saves between our read and write
	s := h.store
	stale := s.m["catalog|production"]
	stale.Rev--
	if err := s.put(context.Background(), stale, stale.Rev); err != errRolloutConflict {
		t.Errorf("a stale save must clash: %v", err)
	}
}

func TestListAndHistory(t *testing.T) {
	_, routes := newRolloutHarness(t)
	adm := subToken("ada", true)
	put(routes, "/v1/rollouts/catalog/production", adm, widen)
	put(routes, "/v1/rollouts/catalog/staging", adm, `{"rules":{"percent":{"value":10,"version":"1.2.0","channel":"green"}}}`)
	w := call(routes, "GET", "/v1/rollouts?app=catalog", adm, "")
	var list struct {
		Environments []struct {
			Env     string
			Waiting bool
		}
	}
	_ = json.Unmarshal(w.Body.Bytes(), &list)
	if w.Code != 200 || len(list.Environments) != 2 || list.Environments[0].Env != "production" || !list.Environments[0].Waiting {
		t.Errorf("list: %s", w.Body)
	}
	if w := call(routes, "GET", "/v1/rollouts/catalog/production/history", adm, ""); w.Code != 200 {
		t.Errorf("history: %d", w.Code)
	}
}

func TestTheRecordKeepsItsVersionsAndAnEarlierOneCanBePutBack(t *testing.T) {
	h, routes := newRolloutHarness(t)
	adm := subToken("ada", true)
	get := func() rollout.Record {
		w := call(routes, "GET", "/v1/rollouts/catalog/production", adm, "")
		var out struct{ Record rollout.Record }
		_ = json.Unmarshal(w.Body.Bytes(), &out)
		return out.Record
	}
	if rec := get(); rec.Version != 0 || rec.Versions == nil || len(rec.Versions) != 0 {
		t.Errorf("a new record has an empty list, not null: %+v", rec)
	}
	put(routes, "/v1/rollouts/catalog/production", adm, `{"rules":{"default":{"version":"1.1.0"}},"note":"one"}`)
	post(routes, "/v1/rollouts/catalog/production/approve", adm, "")
	put(routes, "/v1/rollouts/catalog/production", adm, widen)
	post(routes, "/v1/rollouts/catalog/production/approve", adm, "")
	rec := get()
	if rec.Version != 2 || len(rec.Versions) != 2 || rec.Versions[0].Version != 2 || rec.Versions[0].Note != "try the new catalog" || rec.Versions[1].Note != "one" {
		t.Fatalf("versions: %+v", rec.Versions)
	}
	// putting version 1 back only narrows (jane is out): at once
	code, m := post(routes, "/v1/rollouts/catalog/production/versions/1/use", adm, `{"note":"back to the start"}`)
	if code != 200 || m["activated"] != true || get().Version != 3 || len(get().Active.Users) != 0 {
		t.Fatalf("use version 1: %d %v", code, m)
	}
	if v := get().Versions[0]; v.Again != 1 || v.Via != rollout.ViaNarrowed || v.Note != "back to the start" {
		t.Errorf("the new version says what it put back: %+v", v)
	}
	last := h.audits[len(h.audits)-1]
	if !strings.Contains(last, "rollout.activate") || !strings.Contains(last, "version 1 put back") {
		t.Errorf("audit: %s", last)
	}
	// putting version 2 back widens: it waits
	code, m = post(routes, "/v1/rollouts/catalog/production/versions/2/use", adm, "")
	if code != 200 || m["activated"] != false || get().Pending == nil || get().Pending.Again != 2 {
		t.Fatalf("use version 2: %d %v", code, m)
	}
	if code, _ := post(routes, "/v1/rollouts/catalog/production/versions/9/use", adm, ""); code != 404 {
		t.Errorf("an unknown version: %d", code)
	}
	if code, _ := post(routes, "/v1/rollouts/catalog/production/versions/3/use", adm, ""); code != 400 {
		t.Errorf("the version in force: %d", code)
	}
	if code, _ := post(routes, "/v1/rollouts/catalog/production/versions/x/use", adm, ""); code != 400 {
		t.Errorf("not a number: %d", code)
	}
	if code, _ := post(routes, "/v1/rollouts/catalog/production/versions/1/use", subToken("ada", false), ""); code != 403 {
		t.Errorf("a normal user: %d", code)
	}
}

func TestARecordFromBeforeVersionsIsReadWithAFirstVersion(t *testing.T) {
	h, routes := newRolloutHarness(t)
	h.store.m["catalog|production"] = rollout.Record{App: "catalog", Env: "production", Active: rollout.Rules{Default: rollout.Release{Version: "1.1.0"}}, ActiveAt: 5, ActiveBy: "old", Required: 1, Rev: 3}
	w := call(routes, "GET", "/v1/rollouts/catalog/production", subToken("ada", true), "")
	var out struct{ Record rollout.Record }
	_ = json.Unmarshal(w.Body.Bytes(), &out)
	if out.Record.Version != 1 || len(out.Record.Versions) != 1 || out.Record.Versions[0].By != "old" {
		t.Errorf("%s", w.Body)
	}
}
