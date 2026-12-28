package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"go.mongodb.org/mongo-driver/v2/bson"

	"journeyaws/services/internal/auth"
)

func imp(service string, f CatalogFields) importedDoc {
	return importedDoc{Key: serviceKey(service), Service: service, CatalogFields: f, ImportedAt: 1}
}
func ovr(service string, f CatalogFields) overrideDoc {
	return overrideDoc{Key: serviceKey(service), Service: service, CatalogFields: f, UpdatedBy: "ada", UpdatedAt: 2}
}

func TestMergeCatalog(t *testing.T) {
	got := mergeCatalog(
		[]importedDoc{
			imp("checkout-api", CatalogFields{AppID: "APP-1", AppName: "Checkout", Team: "Payments", Category: "billing"}),
			imp("Billing-API", CatalogFields{AppID: "APP-2"}),
		},
		[]overrideDoc{
			ovr("CHECKOUT-api", CatalogFields{Team: "Payments Platform", Contact: "#pay"}), // different case: same service
			ovr("legacy-api", CatalogFields{AppName: "Legacy"}),                            // never imported
		},
	)
	if len(got) != 3 {
		t.Fatalf("entries: %+v", got)
	}
	// sorted by name, ignoring case
	if got[0].Service != "Billing-API" || got[1].Service != "checkout-api" || got[2].Service != "legacy-api" {
		t.Errorf("order: %s %s %s", got[0].Service, got[1].Service, got[2].Service)
	}
	co := got[1]
	if co.AppID != "APP-1" || co.AppName != "Checkout" || co.Category != "billing" {
		t.Errorf("imported fields lost: %+v", co)
	}
	if co.Team != "Payments Platform" || co.Contact != "#pay" {
		t.Errorf("override did not win: %+v", co)
	}
	if !co.Imported || strings.Join(co.Overridden, ",") != "team,contact" || co.UpdatedBy != "ada" {
		t.Errorf("provenance: %+v", co)
	}
	if got[0].Overridden == nil || len(got[0].Overridden) != 0 || !got[0].Imported {
		t.Errorf("an untouched import has an empty (not null) overridden list: %+v", got[0])
	}
	if got[2].Imported || got[2].AppName != "Legacy" {
		t.Errorf("override-only service: %+v", got[2])
	}
}

func TestEmptyOverrideFieldsDoNotClearImportedOnes(t *testing.T) {
	got := mergeCatalog([]importedDoc{imp("a", CatalogFields{AppName: "A", Team: "T"})}, []overrideDoc{ovr("a", CatalogFields{Team: "T2"})})
	if got[0].AppName != "A" || got[0].Team != "T2" {
		t.Errorf("%+v", got[0])
	}
}

// ---- handlers, with a fake store and a fake audit log ----

type fakeCatalog struct {
	imports map[string]importedDoc
	edits   map[string]overrideDoc // the hand edits
	err     error
}

func (f *fakeCatalog) imported(context.Context) ([]importedDoc, error) {
	var out []importedDoc
	for _, d := range f.imports {
		out = append(out, d)
	}
	return out, f.err
}
func (f *fakeCatalog) overrides(context.Context) ([]overrideDoc, error) {
	var out []overrideDoc
	for _, d := range f.edits {
		out = append(out, d)
	}
	return out, f.err
}
func (f *fakeCatalog) importedOne(_ context.Context, key string) (*importedDoc, error) {
	if d, ok := f.imports[key]; ok {
		return &d, nil
	}
	return nil, nil
}
func (f *fakeCatalog) setOverride(_ context.Context, o overrideDoc) error {
	f.edits[o.Key] = o
	return nil
}
func (f *fakeCatalog) deleteOverride(_ context.Context, key string) (bool, error) {
	_, ok := f.edits[key]
	delete(f.edits, key)
	return ok, nil
}

type catalogHarness struct {
	srv      *Server
	store    *fakeCatalog
	audits   []string
	auditErr error
}

func newHarness(t *testing.T) (*catalogHarness, http.Handler) {
	t.Helper()
	v, _ := auth.New("secret", "", "", "")
	h := &catalogHarness{store: &fakeCatalog{imports: map[string]importedDoc{}, edits: map[string]overrideDoc{}}}
	h.srv = &Server{verifier: v, log: slog.New(slog.NewTextHandler(io.Discard, nil)), catalog: h.store}
	h.srv.auditWrite = func(_ context.Context, actor, action, _, _, detail string) error {
		if h.auditErr != nil {
			return h.auditErr
		}
		h.audits = append(h.audits, actor+"|"+action+"|"+detail)
		return nil
	}
	return h, h.srv.Routes()
}

func token(admin bool) string {
	c := jwt.MapClaims{"sub": "ada", "preferred_username": "ada", "exp": time.Now().Add(time.Hour).Unix()}
	if admin {
		c["journey_admin"] = true
	}
	tok, _ := jwt.NewWithClaims(jwt.SigningMethodHS256, c).SignedString([]byte("secret"))
	return tok
}

func call(h http.Handler, method, path, tok, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	if tok != "" {
		r.Header.Set("Authorization", "Bearer "+tok)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func TestCatalogReadIsOpenToEverySignedInUserButNotAnonymous(t *testing.T) {
	h, routes := newHarness(t)
	h.store.imports["checkout-api"] = imp("checkout-api", CatalogFields{AppID: "APP-1", AppName: "Checkout", Team: "Payments"})
	if w := call(routes, "GET", "/v1/catalog/services", "", ""); w.Code != 401 {
		t.Errorf("anonymous: %d", w.Code)
	}
	w := call(routes, "GET", "/v1/catalog/services", token(false), "")
	if w.Code != 200 {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	var body struct {
		Services []map[string]any `json:"services"`
	}
	json.Unmarshal(w.Body.Bytes(), &body)
	if len(body.Services) != 1 || body.Services[0]["appName"] != "Checkout" || body.Services[0]["team"] != "Payments" || body.Services[0]["imported"] != true {
		t.Errorf("body: %s", w.Body)
	}
}

func TestOnlyAdminsEditAndEveryEditIsAudited(t *testing.T) {
	h, routes := newHarness(t)
	put := func(tok, svc, body string) *httptest.ResponseRecorder {
		return call(routes, "PUT", "/v1/catalog/services/"+svc+"/override", tok, body)
	}
	if w := put(token(false), "checkout-api", `{"team":"X"}`); w.Code != 403 {
		t.Errorf("non-admin PUT: %d", w.Code)
	}
	if w := call(routes, "DELETE", "/v1/catalog/services/checkout-api/override", token(false), ""); w.Code != 403 {
		t.Errorf("non-admin DELETE: %d", w.Code)
	}
	if len(h.store.edits) != 0 || len(h.audits) != 0 {
		t.Fatalf("a refused request must change nothing: %v %v", h.store.edits, h.audits)
	}

	h.store.imports["checkout-api"] = imp("checkout-api", CatalogFields{AppID: "APP-1", Team: "Payments"})
	w := put(token(true), "Checkout-API", `{"team":" Payments Platform ","contact":"#pay-oncall"}`)
	if w.Code != 200 {
		t.Fatalf("admin PUT: %d %s", w.Code, w.Body)
	}
	var e map[string]any
	json.Unmarshal(w.Body.Bytes(), &e)
	if e["team"] != "Payments Platform" || e["appId"] != "APP-1" || e["imported"] != true {
		t.Errorf("response should be the effective entry: %s", w.Body)
	}
	if got := h.store.edits["checkout-api"]; got.Team != "Payments Platform" || got.UpdatedBy != "ada" {
		t.Errorf("stored: %+v", got)
	}
	if len(h.audits) != 1 || h.audits[0] != "ada|catalog.override.set|service=Checkout-API fields=team,contact" {
		t.Errorf("audit (field names only, never values): %v", h.audits)
	}

	if w := call(routes, "DELETE", "/v1/catalog/services/checkout-api/override", token(true), ""); w.Code != 204 {
		t.Errorf("DELETE: %d", w.Code)
	}
	if w := call(routes, "DELETE", "/v1/catalog/services/checkout-api/override", token(true), ""); w.Code != 404 {
		t.Errorf("second DELETE: %d", w.Code)
	}
	if len(h.audits) != 3 || !strings.Contains(h.audits[1], "catalog.override.delete") {
		t.Errorf("audits: %v", h.audits)
	}
}

func TestOverrideValidation(t *testing.T) {
	h, routes := newHarness(t)
	put := func(svc, body string) int {
		return call(routes, "PUT", "/v1/catalog/services/"+svc+"/override", token(true), body).Code
	}
	cases := map[string]struct{ svc, body string }{
		"empty object":          {"a-api", `{}`},
		"only blanks":           {"a-api", `{"team":"   "}`},
		"unknown field":         {"a-api", `{"team":"x","owner":"y"}`},
		"not json":              {"a-api", `team=x`},
		"too long":              {"a-api", `{"appId":"` + strings.Repeat("x", 65) + `"}`},
		"control character":     {"a-api", `{"team":"a\u0000b"}`},
		"url with a script":     {"a-api", `{"apiUrl":"javascript:alert(1)"}`},
		"url with no host":      {"a-api", `{"apiUrl":"//evil.example/x"}`},
		"bad service name":      {"a%20b", `{"team":"x"}`},
		"service name too long": {strings.Repeat("a", 129), `{"team":"x"}`},
		"huge body":             {"a-api", `{"team":"` + strings.Repeat("x", 9000) + `"}`},
	}
	for name, c := range cases {
		if code := put(c.svc, c.body); code != 400 {
			t.Errorf("%s: got %d, want 400", name, code)
		}
	}
	if len(h.store.edits) != 0 || len(h.audits) != 0 {
		t.Errorf("invalid requests must change nothing: %v %v", h.store.edits, h.audits)
	}
	if put("a-api", `{"appName":"`+strings.Repeat("é", 120)+`"}`) != 200 {
		t.Error("the limit counts characters, not bytes")
	}
}

func TestNothingIsChangedWhenTheAuditRecordCannotBeWritten(t *testing.T) {
	h, routes := newHarness(t)
	h.store.edits["a-api"] = ovr("a-api", CatalogFields{Team: "old"})
	h.auditErr = errors.New("clickhouse down")
	if w := call(routes, "PUT", "/v1/catalog/services/a-api/override", token(true), `{"team":"new"}`); w.Code != 503 {
		t.Errorf("PUT: %d", w.Code)
	}
	if w := call(routes, "DELETE", "/v1/catalog/services/a-api/override", token(true), ""); w.Code != 503 {
		t.Errorf("DELETE: %d", w.Code)
	}
	if got := h.store.edits["a-api"]; got.Team != "old" {
		t.Errorf("the override changed without an audit record: %+v", got)
	}
}

// The fake store above never touches BSON, so this is what proves the documents survive a trip through Mongo. (An embedded
// struct with an unexported type name is silently skipped by the BSON encoder: the fields were saved as nothing.)
func TestCatalogDocumentsRoundTripThroughBSON(t *testing.T) {
	f := CatalogFields{AppID: "APP-1", AppName: "Checkout", Team: "Payments", Contact: "#pay", Category: "billing", APIURL: "/api/checkout"}
	for name, doc := range map[string]any{"override": ovr("checkout-api", f), "imported": imp("checkout-api", f)} {
		raw, err := bson.Marshal(doc)
		if err != nil {
			t.Fatal(err)
		}
		var m bson.M
		if err := bson.Unmarshal(raw, &m); err != nil {
			t.Fatal(err)
		}
		for _, k := range []string{"_id", "service", "appId", "appName", "team", "contact", "category", "apiUrl"} {
			if _, ok := m[k]; !ok {
				t.Errorf("%s: stored document is missing %q: %v", name, k, m)
			}
		}
	}
	raw, _ := bson.Marshal(ovr("checkout-api", f))
	var back overrideDoc
	if err := bson.Unmarshal(raw, &back); err != nil {
		t.Fatal(err)
	}
	if back.CatalogFields != f || back.Key != "checkout-api" || back.UpdatedBy != "ada" || back.UpdatedAt != 2 {
		t.Errorf("round trip: %+v", back)
	}
	// Fields that are not set are left out, so an override only carries what a person changed.
	raw, _ = bson.Marshal(ovr("x", CatalogFields{Team: "T"}))
	var m bson.M
	bson.Unmarshal(raw, &m)
	if _, ok := m["appId"]; ok {
		t.Errorf("empty fields must not be stored: %v", m)
	}
}

func TestValidAPIURL(t *testing.T) {
	for v, want := range map[string]bool{
		"/api/checkout":                    true,
		"https://api.example.com/checkout": true,
		"http://localhost:8080":            true,
		"//evil.example/x":                 false,
		"javascript:alert(1)":              false,
		"api/checkout":                     false,
		"https://":                         false,
	} {
		if got := validAPIURL(v); got != want {
			t.Errorf("validAPIURL(%q) = %v, want %v", v, got, want)
		}
	}
}

func tokenWithName(name string) string {
	c := jwt.MapClaims{"sub": name, "preferred_username": name, "exp": time.Now().Add(time.Hour).Unix(), "journey_admin": true}
	tok, _ := jwt.NewWithClaims(jwt.SigningMethodHS256, c).SignedString([]byte("secret"))
	return tok
}
