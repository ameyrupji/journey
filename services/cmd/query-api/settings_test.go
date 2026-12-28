package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"testing"

	"go.mongodb.org/mongo-driver/v2/bson"

	"journeyaws/services/internal/auth"
	"journeyaws/services/internal/capture"
)

type fakeSettings struct {
	docs      map[string]captureDoc
	issueDocs map[string]issueSourcesDoc
	errorDocs map[string]errorCaptureDoc
	saveErr   error
	readErr   error
}

func (f *fakeSettings) captureAll(context.Context) ([]captureDoc, error) {
	if f.readErr != nil {
		return nil, f.readErr
	}
	var out []captureDoc
	for _, d := range f.docs {
		out = append(out, d)
	}
	return out, nil
}
func (f *fakeSettings) setCapture(_ context.Context, d captureDoc) error {
	if f.saveErr != nil {
		return f.saveErr
	}
	f.docs[d.ID] = d
	return nil
}

func (f *fakeSettings) issueSourcesAll(context.Context) ([]issueSourcesDoc, error) {
	if f.readErr != nil {
		return nil, f.readErr
	}
	var out []issueSourcesDoc
	for _, d := range f.issueDocs {
		out = append(out, d)
	}
	return out, nil
}
func (f *fakeSettings) setIssueSources(_ context.Context, d issueSourcesDoc) error {
	if f.saveErr != nil {
		return f.saveErr
	}
	if f.issueDocs == nil {
		f.issueDocs = map[string]issueSourcesDoc{}
	}
	f.issueDocs[d.Suite] = d
	return nil
}

func (f *fakeSettings) errorCaptureAll(context.Context) ([]errorCaptureDoc, error) {
	if f.readErr != nil {
		return nil, f.readErr
	}
	var out []errorCaptureDoc
	for _, d := range f.errorDocs {
		out = append(out, d)
	}
	return out, nil
}
func (f *fakeSettings) setErrorCapture(_ context.Context, d errorCaptureDoc) error {
	if f.saveErr != nil {
		return f.saveErr
	}
	if f.errorDocs == nil {
		f.errorDocs = map[string]errorCaptureDoc{}
	}
	f.errorDocs[d.Suite] = d
	return nil
}

type settingsHarness struct {
	srv       *Server
	store     *fakeSettings
	audits    []string
	auditErr  error
	published []*capture.Config
	pubErr    error
}

func newSettingsHarness(t *testing.T) (*settingsHarness, http.Handler) {
	t.Helper()
	v, _ := auth.New("secret", "", "", "")
	h := &settingsHarness{store: &fakeSettings{docs: map[string]captureDoc{}}}
	h.srv = &Server{verifier: v, log: slog.New(slog.NewTextHandler(io.Discard, nil)), settings: h.store, suites: []string{"maple-market", "northwind"}}
	h.srv.auditWrite = func(_ context.Context, actor, action, _, _, detail string) error {
		if h.auditErr != nil {
			return h.auditErr
		}
		h.audits = append(h.audits, actor+"|"+action+"|"+detail)
		return nil
	}
	h.srv.publish = func(_ context.Context, c *capture.Config) error {
		if h.pubErr != nil {
			return h.pubErr
		}
		h.published = append(h.published, c)
		return nil
	}
	return h, h.srv.Routes()
}

func TestCaptureSettingsDefaultToOnForEveryConfiguredSuite(t *testing.T) {
	got := captureSettings([]string{"maple-market", "northwind"}, []captureDoc{{ID: "capture:northwind", Suite: "northwind", Enabled: false, UpdatedBy: "ada", UpdatedAt: 5}, {ID: "capture:stray", Suite: "stray", Enabled: false}})
	if len(got) != 2 || got[0].Suite != "maple-market" || !got[0].Enabled || got[0].UpdatedBy != "" {
		t.Fatalf("an unconfigured suite is on, in the configured order: %+v", got)
	}
	if got[1].Enabled || got[1].UpdatedBy != "ada" || got[1].UpdatedAt != 5 {
		t.Errorf("a saved one is shown as saved: %+v", got[1])
	}
}

func TestPublishedConfigHasNoNamesInIt(t *testing.T) {
	c := captureConfig([]captureSetting{{Suite: "maple-market", Enabled: false, UpdatedBy: "ada.lovelace", UpdatedAt: 7}}, nil, 99)
	b := c.Encode()
	if strings.Contains(string(b), "ada") {
		t.Errorf("who made the change stays in Mongo and the audit trail: %s", b)
	}
	back, err := capture.Parse(b)
	if err != nil || back.Version != 99 || back.Suites["maple-market"].Enabled || back.Suites["maple-market"].UpdatedAt != 7 {
		t.Errorf("%+v %v", back, err)
	}
}

func TestAnyoneSignedInCanReadTheSettingsButNotAnonymous(t *testing.T) {
	h, routes := newSettingsHarness(t)
	if w := call(routes, "GET", "/v1/settings/capture", "", ""); w.Code != 401 {
		t.Errorf("anonymous: %d", w.Code)
	}
	var body struct {
		Suites  []captureSetting `json:"suites"`
		CanEdit bool             `json:"canEdit"`
	}
	w := call(routes, "GET", "/v1/settings/capture", token(false), "")
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &body) != nil || len(body.Suites) != 2 || !body.Suites[0].Enabled || body.CanEdit {
		t.Fatalf("a normal user reads but cannot edit: %d %s", w.Code, w.Body)
	}
	w = call(routes, "GET", "/v1/settings/capture", token(true), "")
	json.Unmarshal(w.Body.Bytes(), &body)
	if !body.CanEdit {
		t.Error("an admin can edit")
	}
	h.store.readErr = errors.New("mongo down")
	if w := call(routes, "GET", "/v1/settings/capture", token(true), ""); w.Code != 500 {
		t.Errorf("a failed read is an error, not an empty list: %d", w.Code)
	}
}

func TestOnlyAdminsSwitchCaptureAndEverySwitchIsAuditedAndPublished(t *testing.T) {
	h, routes := newSettingsHarness(t)
	if w := call(routes, "PUT", "/v1/settings/capture/maple-market", token(false), `{"enabled":false}`); w.Code != 403 {
		t.Fatalf("a normal user: %d", w.Code)
	}
	if len(h.store.docs) != 0 || len(h.published) != 0 || len(h.audits) != 0 {
		t.Fatal("a refused change must leave no trace")
	}
	w := call(routes, "PUT", "/v1/settings/capture/maple-market", token(true), `{"enabled":false}`)
	var got captureSetting
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &got) != nil || got.Enabled || got.Suite != "maple-market" || got.UpdatedBy != "ada" || got.UpdatedAt == 0 {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	if len(h.audits) != 1 || h.audits[0] != "ada|settings.capture.off|suite=maple-market" {
		t.Errorf("audit: %v", h.audits)
	}
	if d := h.store.docs["capture:maple-market"]; d.Enabled || d.Suite != "maple-market" {
		t.Errorf("saved: %+v", d)
	}
	if len(h.published) != 1 || h.published[0].Suites["maple-market"].Enabled || !h.published[0].Suites["northwind"].Enabled {
		t.Errorf("published: %+v", h.published)
	}
	call(routes, "PUT", "/v1/settings/capture/maple-market", token(true), `{"enabled":true}`)
	if len(h.audits) != 2 || !strings.HasSuffix(h.audits[1], "settings.capture.on|suite=maple-market") || !h.published[1].Suites["maple-market"].Enabled {
		t.Errorf("switching back on: %v", h.audits)
	}
}

func TestSettingValidation(t *testing.T) {
	_, routes := newSettingsHarness(t)
	for name, c := range map[string]struct {
		path, body string
		want       int
	}{
		"unknown suite":    {"/v1/settings/capture/nope", `{"enabled":false}`, 404},
		"bad suite id":     {"/v1/settings/capture/Bad_Id", `{"enabled":false}`, 404},
		"missing enabled":  {"/v1/settings/capture/maple-market", `{}`, 400},
		"not a boolean":    {"/v1/settings/capture/maple-market", `{"enabled":"no"}`, 400},
		"not json":         {"/v1/settings/capture/maple-market", `nope`, 400},
		"an unknown field": {"/v1/settings/capture/maple-market", `{"enabled":false,"suite":"x"}`, 400},
		"too large":        {"/v1/settings/capture/maple-market", `{"enabled":false,"pad":"` + strings.Repeat("a", 2048) + `"}`, 400},
	} {
		if w := call(routes, "PUT", c.path, token(true), c.body); w.Code != c.want {
			t.Errorf("%s: got %d, want %d", name, w.Code, c.want)
		}
	}
}

func TestNothingIsChangedWhenTheAuditRecordCannotBeWrittenForASetting(t *testing.T) {
	h, routes := newSettingsHarness(t)
	h.auditErr = errors.New("clickhouse down")
	if w := call(routes, "PUT", "/v1/settings/capture/maple-market", token(true), `{"enabled":false}`); w.Code != 503 {
		t.Errorf("%d", w.Code)
	}
	if len(h.store.docs) != 0 || len(h.published) != 0 {
		t.Error("the setting changed without an audit record")
	}
}

func TestASaveThatCannotBePublishedSaysSoInsteadOfClaimingSuccess(t *testing.T) {
	h, routes := newSettingsHarness(t)
	h.pubErr = errors.New("s3 down")
	w := call(routes, "PUT", "/v1/settings/capture/maple-market", token(true), `{"enabled":false}`)
	if w.Code != 502 || !strings.Contains(w.Body.String(), "not yet sent to ingest") || !strings.Contains(w.Body.String(), `"enabled":false`) {
		t.Fatalf("an admin must not believe capture has stopped: %d %s", w.Code, w.Body)
	}
	if h.store.docs["capture:maple-market"].Enabled {
		t.Error("it is saved as off, so trying again publishes it")
	}
	h.pubErr = nil
	if w := call(routes, "PUT", "/v1/settings/capture/maple-market", token(true), `{"enabled":false}`); w.Code != 200 || len(h.published) != 1 {
		t.Errorf("the retry publishes: %d %d", w.Code, len(h.published))
	}
	h.store.saveErr = errors.New("mongo down")
	if w := call(routes, "PUT", "/v1/settings/capture/maple-market", token(true), `{"enabled":true}`); w.Code != 500 {
		t.Errorf("a failed save: %d", w.Code)
	}
}

// The fake store never touches BSON; this proves the setting survives a trip through Mongo.
func TestCaptureDocRoundTripsThroughBSON(t *testing.T) {
	in := captureDoc{ID: "capture:maple-market", Suite: "maple-market", Enabled: false, UpdatedBy: "ada", UpdatedAt: 42}
	b, err := bson.Marshal(in)
	if err != nil {
		t.Fatal(err)
	}
	var out captureDoc
	if err := bson.Unmarshal(b, &out); err != nil || out != in {
		t.Fatalf("%+v %v", out, err)
	}
	var raw bson.M
	bson.Unmarshal(b, &raw)
	if raw["_id"] != "capture:maple-market" || raw["enabled"] != false {
		t.Errorf("stored under its own id with its own field names: %v", raw)
	}
}

func TestErrorCaptureDefaultsToEveryKindOnAndAdminsChangeOne(t *testing.T) {
	h, routes := newSettingsHarness(t)
	w := call(routes, "GET", "/v1/settings/errors", token(false), "")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"canEdit":false`) || strings.Contains(w.Body.String(), `"api":false`) {
		t.Fatalf("every kind is on by default, and a normal user cannot edit: %d %s", w.Code, w.Body)
	}
	if w := call(routes, "PUT", "/v1/settings/errors/maple-market", token(false), `{"api":false}`); w.Code != 403 {
		t.Errorf("only admins: %d", w.Code)
	}
	for _, c := range []struct {
		path, body string
		want       int
	}{
		{"/v1/settings/errors/nowhere", `{"api":false}`, 404},
		{"/v1/settings/errors/maple-market", `{}`, 400},
		{"/v1/settings/errors/maple-market", `{"api":"no"}`, 400},
		{"/v1/settings/errors/maple-market", `{"everything":false}`, 400},
	} {
		if w := call(routes, "PUT", c.path, token(true), c.body); w.Code != c.want {
			t.Errorf("%s %s: %d, want %d", c.path, c.body, w.Code, c.want)
		}
	}
	w = call(routes, "PUT", "/v1/settings/errors/maple-market", token(true), `{"api":false}`)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"api":false`) || !strings.Contains(w.Body.String(), `"javascript":true`) {
		t.Fatalf("one kind off, the others untouched: %d %s", w.Code, w.Body)
	}
	if len(h.audits) != 1 || !strings.Contains(h.audits[0], "settings.errors") || !strings.Contains(h.audits[0], "api=off") {
		t.Errorf("the change is audited: %v", h.audits)
	}
	if len(h.published) != 1 {
		t.Fatalf("ingest is told: %d", len(h.published))
	}
	got := h.published[0].Suites["maple-market"]
	if !got.Enabled || len(got.ErrorsOff) != 1 || got.ErrorsOff[0] != capture.KindAPI {
		t.Errorf("published: %+v", got)
	}
	if other := h.published[0].Suites["northwind"]; len(other.ErrorsOff) != 0 {
		t.Errorf("another suite is not affected: %+v", other)
	}
	// a second kind adds to the first; switching the first back on takes it out
	call(routes, "PUT", "/v1/settings/errors/maple-market", token(true), `{"backend":false}`)
	if got := h.published[len(h.published)-1].Suites["maple-market"].ErrorsOff; len(got) != 2 || got[0] != capture.KindAPI || got[1] != capture.KindBackend {
		t.Errorf("both are off: %v", got)
	}
	call(routes, "PUT", "/v1/settings/errors/maple-market", token(true), `{"api":true}`)
	if got := h.published[len(h.published)-1].Suites["maple-market"].ErrorsOff; len(got) != 1 || got[0] != capture.KindBackend {
		t.Errorf("only backend is off: %v", got)
	}
	// the session switch publishes the error switches too, so changing one never undoes the other
	call(routes, "PUT", "/v1/settings/capture/maple-market", token(true), `{"enabled":false}`)
	if got := h.published[len(h.published)-1].Suites["maple-market"]; got.Enabled || len(got.ErrorsOff) != 1 {
		t.Errorf("capture off keeps the error switches: %+v", got)
	}
}

func TestAnErrorCaptureChangeThatCannotBeAuditedOrPublishedSaysSo(t *testing.T) {
	h, routes := newSettingsHarness(t)
	h.auditErr = errors.New("audit down")
	if w := call(routes, "PUT", "/v1/settings/errors/maple-market", token(true), `{"api":false}`); w.Code != 503 || len(h.store.errorDocs) != 0 {
		t.Errorf("no audit, no change: %d", w.Code)
	}
	h.auditErr = nil
	h.pubErr = errors.New("s3 down")
	if w := call(routes, "PUT", "/v1/settings/errors/maple-market", token(true), `{"api":false}`); w.Code != 502 || !strings.Contains(w.Body.String(), "not yet sent to ingest") {
		t.Errorf("an admin must not believe the errors have stopped: %d", w.Code)
	}
}
