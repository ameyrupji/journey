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

	"journeyaws/services/internal/appconfig"
	"journeyaws/services/internal/auth"
)

type fakeConfig struct {
	vs     map[string][]appconfig.Version
	act    map[string]activeRef
	clash  bool
	failOn string
}

func (f *fakeConfig) versions(_ context.Context, app string) ([]appconfig.Version, error) {
	return append([]appconfig.Version(nil), f.vs[app]...), nil
}
func (f *fakeConfig) addVersion(_ context.Context, v appconfig.Version) error {
	if f.clash {
		return errVersionExists
	}
	v.Activations = []appconfig.Activation{}
	f.vs[v.App] = append(f.vs[v.App], v)
	return nil
}
func (f *fakeConfig) recordActivation(_ context.Context, app string, n int, a appconfig.Activation) error {
	for i := range f.vs[app] {
		if f.vs[app][i].Version == n {
			f.vs[app][i].Activations = append(f.vs[app][i].Activations, a)
		}
	}
	return nil
}
func (f *fakeConfig) active(_ context.Context, app string) (activeRef, bool, error) {
	r, ok := f.act[app]
	return r, ok, nil
}
func (f *fakeConfig) setActive(_ context.Context, r activeRef) error { f.act[r.App] = r; return nil }
func (f *fakeConfig) summaries(_ context.Context, scopes []string) (map[string]scopeSummary, error) {
	out := map[string]scopeSummary{}
	for _, sc := range scopes {
		if vs := f.vs[sc]; len(vs) > 0 {
			last := vs[len(vs)-1]
			out[sc] = scopeSummary{Latest: last.Version, SavedAt: last.CreatedAt, SavedBy: last.CreatedBy, Versions: len(vs)}
		}
	}
	return out, nil
}
func (f *fakeConfig) scopes(context.Context) ([]string, error) {
	var out []string
	for sc, vs := range f.vs {
		if len(vs) > 0 {
			out = append(out, sc)
		}
	}
	return out, nil
}
func (f *fakeConfig) actives(context.Context) ([]activeRef, error) {
	var out []activeRef
	for _, r := range f.act {
		out = append(out, r)
	}
	return out, nil
}

type configHarness struct {
	store     *fakeConfig
	hist      *fakeHistory
	audits    []string
	auditErr  error
	published []*appconfig.Config
	pubErr    error
}

func newConfigHarness(t *testing.T) (*configHarness, http.Handler) {
	t.Helper()
	v, _ := auth.New("secret", "", "", "")
	h := &configHarness{store: &fakeConfig{vs: map[string][]appconfig.Version{}, act: map[string]activeRef{}}, hist: &fakeHistory{}}
	s := &Server{verifier: v, log: slog.New(slog.NewTextHandler(io.Discard, nil)), cfg: h.store, hist: h.hist}
	s.auditWrite = func(_ context.Context, actor, action, _, app, detail string) error {
		if h.auditErr != nil {
			return h.auditErr
		}
		h.audits = append(h.audits, actor+"|"+action+"|"+app+"|"+detail)
		return nil
	}
	s.publishCfg = func(_ context.Context, c *appconfig.Config) error {
		if h.pubErr != nil {
			return h.pubErr
		}
		h.published = append(h.published, c)
		return nil
	}
	return h, s.Routes()
}

const (
	v1 = `{"doc":{"cart":{"maxItems":10},"theme":"blue"},"note":"first"}`
	v2 = `{"doc":{"cart":{"maxItems":12},"theme":"blue","ship":{"free":50}},"note":"more items and shipping","base":1}`
)

func post(routes http.Handler, path, tok, body string) (int, map[string]any) {
	w := call(routes, "POST", path, tok, body)
	var m map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &m)
	return w.Code, m
}

func TestOnlyAdminsSaveOrActivateVersionsAndNonAdminsReadOnlyTheActiveOne(t *testing.T) {
	h, routes := newConfigHarness(t)
	adm := token(true)
	if code, _ := post(routes, "/v1/app-config/catalog/versions", token(false), v1); code != 403 {
		t.Errorf("save: %d", code)
	}
	if code, _ := post(routes, "/v1/app-config/catalog/versions", "", v1); code != 401 {
		t.Errorf("anonymous: %d", code)
	}
	if code, _ := post(routes, "/v1/app-config/catalog/versions", adm, v1); code != 200 {
		t.Fatal(code)
	}
	if code, _ := post(routes, "/v1/app-config/catalog/versions/1/activate", token(false), ""); code != 403 {
		t.Errorf("activate: %d", code)
	}
	post(routes, "/v1/app-config/catalog/versions/1/activate", adm, "")
	post(routes, "/v1/app-config/catalog/versions", adm, v2)
	w := call(routes, "GET", "/v1/app-config?app=catalog", token(false), "")
	var got map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &got)
	active := got["active"].(map[string]any)
	if w.Code != 200 || active["version"].(float64) != 1 || got["canEdit"] != false || got["versions"] != nil || strings.Contains(w.Body.String(), "ada") || strings.Contains(w.Body.String(), "createdBy") {
		t.Errorf("a normal user gets the active version only, and no names: %s", w.Body)
	}
	if string(h.published[len(h.published)-1].Encode()) == "" {
		t.Error("published")
	}
	for _, p := range []string{"/v1/app-config/catalog/versions/1", "/v1/app-config/catalog/audit"} {
		if w := call(routes, "GET", p, token(false), ""); w.Code != 403 {
			t.Errorf("%s: %d", p, w.Code)
		}
	}
	if call(routes, "GET", "/v1/app-config", token(false), "").Code != 400 {
		t.Error("an app is needed")
	}
}

func TestANewVersionIsADraftUntilItIsMadeActive(t *testing.T) {
	h, routes := newConfigHarness(t)
	adm := token(true)
	code, m := post(routes, "/v1/app-config/catalog/versions", adm, v1)
	if code != 200 || m["version"].(float64) != 1 || m["status"] != "draft" || m["createdBy"] != "ada" {
		t.Fatalf("%d %v", code, m)
	}
	if len(h.published) != 0 {
		t.Error("saving a version does not change what browsers get")
	}
	code, m = post(routes, "/v1/app-config/catalog/versions", adm, v2)
	if code != 200 || m["version"].(float64) != 2 || m["counts"].(map[string]any)["added"].(float64) != 2 || m["counts"].(map[string]any)["changed"].(float64) != 1 {
		t.Errorf("version 2 added the ship group (2 elements) and changed the cart: %d %v", code, m)
	}
	if code, m := post(routes, "/v1/app-config/catalog/versions/2/activate", adm, ""); code != 200 || m["active"].(float64) != 2 {
		t.Errorf("%d %v", code, m)
	}
	last := h.published[len(h.published)-1].Apps["catalog"]
	if last.Version != 2 || !strings.Contains(string(last.Config), `"free": 50`) {
		t.Errorf("version 2 is what browsers get now: %+v", last)
	}
	if code, m := post(routes, "/v1/app-config/catalog/versions/2/activate", adm, ""); code != 409 || !strings.Contains(m["error"].(string), "already the active") {
		t.Errorf("%d %v", code, m)
	}
	if code, _ := post(routes, "/v1/app-config/catalog/versions/9/activate", adm, ""); code != 404 {
		t.Errorf("%d", code)
	}
	// roll back: an earlier version is made active again
	post(routes, "/v1/app-config/catalog/versions/1/activate", adm, "")
	if h.published[len(h.published)-1].Apps["catalog"].Version != 1 {
		t.Error("rolled back to version 1")
	}
	w := call(routes, "GET", "/v1/app-config?app=catalog", adm, "")
	var got struct {
		Versions []versionView `json:"versions"`
		Latest   int           `json:"latest"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &got)
	if got.Latest != 2 || len(got.Versions) != 2 || got.Versions[0].Version.Version != 2 || got.Versions[0].Status != "inactive" || got.Versions[1].Status != "active" || len(got.Versions[1].Activations) != 1 {
		t.Errorf("newest first; 2 was active and is not now; 1 is active again: %s", w.Body)
	}
}

func TestSavingAndActivatingInOneStepAndTheValidationOfADocument(t *testing.T) {
	h, routes := newConfigHarness(t)
	adm := token(true)
	for name, body := range map[string]string{
		"not an object": `{"doc":[1,2]}`, "a dotted key": `{"doc":{"a.b":1}}`, "a secret": `{"doc":{"db":{"password":"x"}}}`, "no doc": `{"note":"x"}`, "unknown field": `{"doc":{},"extra":1}`,
		"long note": `{"doc":{"a":1},"note":"` + strings.Repeat("n", 301) + `"}`,
	} {
		if code, _ := post(routes, "/v1/app-config/catalog/versions", adm, body); code != 400 {
			t.Errorf("%s: %d", name, code)
		}
	}
	if code, m := post(routes, "/v1/app-config/catalog/versions", adm, `{"doc":{"db":{"password":"x"}}}`); code != 400 || !strings.Contains(m["error"].(string), "looks like a secret") {
		t.Errorf("%d %v", code, m)
	}
	if code, m := post(routes, "/v1/app-config/catalog/versions", adm, `{"doc":{"cart":{"maxItems":10}},"activate":true}`); code != 200 || m["status"] != "active" || len(h.published) != 1 {
		t.Errorf("save and activate: %d %v", code, m)
	}
	if code, m := post(routes, "/v1/app-config/catalog/versions", adm, `{"doc":{ "cart" : {"maxItems": 10} }}`); code != 409 || !strings.Contains(m["error"].(string), "no changes from version 1") {
		t.Errorf("the same content again is not a new version: %d %v", code, m)
	}
	if code, _ := post(routes, "/v1/app-config/Bad%20App/versions", adm, v1); code != 400 {
		t.Errorf("%d", code)
	}
}

func TestEverySaveAndActivationIsAuditedFirstWithoutTheContent(t *testing.T) {
	h, routes := newConfigHarness(t)
	adm := token(true)
	h.auditErr = errors.New("down")
	if code, _ := post(routes, "/v1/app-config/catalog/versions", adm, v1); code != 503 || len(h.store.vs["catalog"]) != 0 {
		t.Errorf("no audit, no version: %d", code)
	}
	h.auditErr = nil
	post(routes, "/v1/app-config/catalog/versions", adm, v1)
	h.auditErr = errors.New("down")
	if code, _ := post(routes, "/v1/app-config/catalog/versions/1/activate", adm, ""); code != 503 || len(h.store.act) != 0 || len(h.published) != 0 {
		t.Errorf("no audit, no activation: %d", code)
	}
	h.auditErr = nil
	post(routes, "/v1/app-config/catalog/versions/1/activate", adm, "")
	post(routes, "/v1/app-config/catalog/versions", adm, v2)
	post(routes, "/v1/app-config/catalog/versions/2/activate", adm, "")
	want := []string{
		"ada|config.version|catalog|env=production version=1 base=0 added=3 changed=0 removed=0",
		"ada|config.activate|catalog|env=production version=1 previous=0",
		"ada|config.version|catalog|env=production version=2 base=1 added=2 changed=1 removed=0",
		"ada|config.activate|catalog|env=production version=2 previous=1",
	}
	if len(h.audits) != len(want) {
		t.Fatalf("%v", h.audits)
	}
	for i := range want {
		if h.audits[i] != want[i] {
			t.Errorf("%d: %s want %s", i, h.audits[i], want[i])
		}
	}
	for _, a := range h.audits {
		if strings.Contains(a, "maxItems") || strings.Contains(a, "first") {
			t.Errorf("the content and the note are in the version, not the audit trail: %s", a)
		}
	}
}

func TestAFailedPublishIsSaidAndANumberClashIsAConflict(t *testing.T) {
	h, routes := newConfigHarness(t)
	adm := token(true)
	post(routes, "/v1/app-config/catalog/versions", adm, v1)
	h.pubErr = errors.New("s3 down")
	code, m := post(routes, "/v1/app-config/catalog/versions/1/activate", adm, "")
	if code != 502 || !strings.Contains(m["error"].(string), "it is active, but not yet sent to ingest") || h.store.act["catalog"].Version != 1 {
		t.Errorf("%d %v", code, m)
	}
	h.store.clash = true
	if code, m := post(routes, "/v1/app-config/catalog/versions", adm, v2); code != 409 || !strings.Contains(m["error"].(string), "at the same moment") {
		t.Errorf("%d %v", code, m)
	}
}

func TestAVersionShowsItsDocumentWhatItChangedAndWhereEveryElementCameFrom(t *testing.T) {
	_, routes := newConfigHarness(t)
	adm := token(true)
	post(routes, "/v1/app-config/catalog/versions", adm, v1)
	post(routes, "/v1/app-config/catalog/versions", tokenAs("bo"), v2)
	post(routes, "/v1/app-config/catalog/versions", adm, `{"doc":{"cart":{"maxItems":12},"ship":{"free":60}},"note":"drop the theme, raise free shipping"}`)
	w := call(routes, "GET", "/v1/app-config/catalog/versions/3?against=1", adm, "")
	var got struct {
		Version    versionView               `json:"version"`
		Doc        map[string]any            `json:"doc"`
		Changes    []appconfig.Change        `json:"changes"`
		Provenance map[string]appconfig.Prov `json:"provenance"`
		Compare    struct {
			Against int                `json:"against"`
			Changes []appconfig.Change `json:"changes"`
		} `json:"compare"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &got)
	if w.Code != 200 || got.Version.Version.Version != 3 || got.Version.Version.Note != "drop the theme, raise free shipping" || got.Doc["ship"] == nil {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	if len(got.Changes) != 2 {
		t.Errorf("version 3 changed ship.free and removed theme: %+v", got.Changes)
	}
	p := got.Provenance
	if p["cart.maxItems"].IntroducedIn != 1 || p["cart.maxItems"].IntroducedBy != "ada" || p["cart.maxItems"].UpdatedIn != 2 || p["cart.maxItems"].UpdatedBy != "bo" {
		t.Errorf("cart.maxItems: %+v", p["cart.maxItems"])
	}
	if p["ship.free"].IntroducedIn != 2 || p["ship.free"].IntroducedBy != "bo" || p["ship.free"].UpdatedIn != 3 || p["ship.free"].UpdatedBy != "ada" {
		t.Errorf("ship.free: %+v", p["ship.free"])
	}
	if _, ok := p["theme"]; ok {
		t.Error("theme is not in version 3")
	}
	if got.Compare.Against != 1 || len(got.Compare.Changes) != 4 {
		t.Errorf("version 3 against version 1: maxItems changed, ship added with free, theme removed: %+v", got.Compare)
	}
	// as of version 2 the theme is still there
	w = call(routes, "GET", "/v1/app-config/catalog/versions/2", adm, "")
	var v2got struct{ Provenance map[string]appconfig.Prov }
	_ = json.Unmarshal(w.Body.Bytes(), &v2got)
	if v2got.Provenance["theme"].IntroducedIn != 1 {
		t.Errorf("%+v", v2got.Provenance["theme"])
	}
	for _, path := range []string{"/v1/app-config/catalog/versions/9", "/v1/app-config/catalog/versions/x", "/v1/app-config/catalog/versions/1?against=9"} {
		if w := call(routes, "GET", path, adm, ""); w.Code != 404 {
			t.Errorf("%s: %d", path, w.Code)
		}
	}
}

func TestTheAuditLogOfAnAppListsVersionsAndActivationsForAdmins(t *testing.T) {
	h, routes := newConfigHarness(t)
	h.hist.rows = []auditRow{
		{At: 3, Actor: "ada", Action: "config.activate", Detail: "version=2 previous=1"},
		{At: 2, Actor: "bo", Action: "config.version", Detail: "version=2 base=1 added=2 changed=1 removed=0"},
		{At: 1, Actor: "ada", Action: "config.version", Detail: "version=1 base=0 added=3 changed=0 removed=0"},
	}
	w := call(routes, "GET", "/v1/app-config/catalog/audit", token(true), "")
	var got struct{ History []auditRow }
	_ = json.Unmarshal(w.Body.Bytes(), &got)
	if w.Code != 200 || len(got.History) != 3 || got.History[0].Action != "config.activate" {
		t.Errorf("%s", w.Body)
	}
}

// tokenAs is an admin token for another person.
func tokenAs(name string) string {
	return tokenWithName(name)
}

// ---- a micro app with several backends: a document for each of them

func newBackendHarness(t *testing.T) (*configHarness, http.Handler) {
	t.Helper()
	h, routes := newConfigHarness(t)
	// the harness's server is behind routes: reach it through a fresh one with the same store, so the mapping can be set
	v, _ := auth.New("secret", "", "", "")
	s := &Server{verifier: v, log: slog.New(slog.NewTextHandler(io.Discard, nil)), cfg: h.store, hist: h.hist,
		serviceApps: map[string]string{"checkout-api": "checkout", "payments-api": "checkout", "catalog-api": "catalog"}}
	s.auditWrite = func(_ context.Context, actor, action, _, app, detail string) error {
		h.audits = append(h.audits, actor+"|"+action+"|"+app+"|"+detail)
		return nil
	}
	s.publishCfg = func(_ context.Context, c *appconfig.Config) error {
		h.published = append(h.published, c)
		return nil
	}
	_ = routes
	return h, s.Routes()
}

func TestABackendHasItsOwnDocumentVersionsAndActiveVersionApartFromTheBrowser(t *testing.T) {
	h, routes := newBackendHarness(t)
	adm := token(true)
	browser := `{"doc":{"cart":{"maxItems":10}},"note":"browser"}`
	pay := `{"doc":{"timeoutMs":2000,"retries":3},"note":"payments timeouts"}`
	pay2 := `{"doc":{"timeoutMs":3000,"retries":3},"note":"slower provider","base":1}`
	if code, _ := post(routes, "/v1/app-config/checkout/versions", adm, browser); code != 200 {
		t.Fatal(code)
	}
	if code, body := post(routes, "/v1/app-config/checkout/versions?service=payments-api", adm, pay); code != 200 || body["version"].(float64) != 1 {
		t.Fatalf("the backend starts at its own version 1, whatever the browser document has: %d %v", code, body)
	}
	post(routes, "/v1/app-config/checkout/versions/1/activate?service=payments-api", adm, "")
	post(routes, "/v1/app-config/checkout/versions?service=payments-api", adm, pay2)
	if code, body := post(routes, "/v1/app-config/checkout/versions?service=checkout-api", adm, `{"doc":{"poolSize":20}}`); code != 200 || body["version"].(float64) != 1 {
		t.Fatalf("another backend of the same app is separate again: %d %v", code, body)
	}
	// the browser document is untouched and has no active version; the backend's is version 1
	w := call(routes, "GET", "/v1/app-config?app=checkout", adm, "")
	var got map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &got)
	if got["active"] != nil || got["service"] != "" || len(got["versions"].([]any)) != 1 {
		t.Errorf("the browser document: %s", w.Body)
	}
	w = call(routes, "GET", "/v1/app-config?app=checkout&service=payments-api", adm, "")
	got = nil
	_ = json.Unmarshal(w.Body.Bytes(), &got)
	if w.Code != 200 || got["service"] != "payments-api" || got["active"].(map[string]any)["version"].(float64) != 1 || len(got["versions"].([]any)) != 2 || got["latest"].(float64) != 2 {
		t.Errorf("the backend's own document, with its two versions: %s", w.Body)
	}
	// what is published is keyed by scope: the browser's and each backend's
	last := h.published[len(h.published)-1]
	if a, ok := last.Apps["checkout/payments-api"]; !ok || a.Version != 1 {
		t.Errorf("published by scope: %+v", last.Apps)
	}
	if _, ok := last.Apps["checkout"]; ok {
		t.Errorf("the browser document was never made active, so it is not published: %+v", last.Apps)
	}
	if _, err := appconfig.ParseConfig(last.Encode()); err != nil {
		t.Errorf("what is published must be readable by ingest: %v", err)
	}
	// the audit trail says which backend
	found := false
	for _, a := range h.audits {
		if strings.Contains(a, "config.version|checkout/payments-api|") {
			found = true
		}
	}
	if !found {
		t.Errorf("the history is kept per backend: %v", h.audits)
	}
}

func TestTheTargetsOfAnAppAreItsBrowserAndItsBackendsWithTheirActiveAndNewestVersions(t *testing.T) {
	_, routes := newBackendHarness(t)
	adm := token(true)
	post(routes, "/v1/app-config/checkout/versions?service=payments-api", adm, `{"doc":{"a":1}}`)
	post(routes, "/v1/app-config/checkout/versions/1/activate?service=payments-api", adm, "")
	post(routes, "/v1/app-config/checkout/versions?service=payments-api", adm, `{"doc":{"a":2}}`) // a draft after the active one
	post(routes, "/v1/app-config/checkout/versions", adm, `{"doc":{"cart":1}}`)                   // a browser document nobody has made active
	w := call(routes, "GET", "/v1/app-config/targets?app=checkout", adm, "")
	var got struct {
		App     string `json:"app"`
		Targets []struct {
			Service  string  `json:"service"`
			Version  float64 `json:"version"`
			Latest   float64 `json:"latest"`
			Versions float64 `json:"versions"`
			SavedBy  string  `json:"savedBy"`
			SavedAt  float64 `json:"savedAt"`
		} `json:"targets"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &got)
	if w.Code != 200 || got.App != "checkout" || len(got.Targets) != 3 {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	b, c, pay := got.Targets[0], got.Targets[1], got.Targets[2]
	if b.Service != "" || b.Version != 0 || b.Latest != 1 {
		t.Errorf("the browser comes first: nothing active, one version saved: %+v", b)
	}
	if c.Service != "checkout-api" || c.Version != 0 || c.Latest != 0 || c.Versions != 0 || c.SavedAt != 0 {
		t.Errorf("a backend with no configuration yet: %+v", c)
	}
	if pay.Service != "payments-api" || pay.Version != 1 || pay.Latest != 2 || pay.Versions != 2 || pay.SavedBy != "ada" || pay.SavedAt == 0 {
		t.Errorf("version 1 is active and version 2 is waiting; who saved the newest and when: %+v", pay)
	}
	if strings.Contains(w.Body.String(), "catalog-api") {
		t.Error("only the backends of this app")
	}
	// admins only, and the app is needed
	if w := call(routes, "GET", "/v1/app-config/targets?app=checkout", token(false), ""); w.Code != 403 || strings.Contains(w.Body.String(), "payments-api") {
		t.Errorf("a normal user is not told what backends there are: %d %s", w.Code, w.Body)
	}
	if w := call(routes, "GET", "/v1/app-config/targets", adm, ""); w.Code != 400 {
		t.Errorf("no app: %d", w.Code)
	}
	if w := call(routes, "GET", "/v1/app-config/targets?app=checkout", "", ""); w.Code != 401 {
		t.Errorf("anonymous: %d", w.Code)
	}
	// and the configuration itself no longer carries the list
	if w := call(routes, "GET", "/v1/app-config?app=checkout", adm, ""); strings.Contains(w.Body.String(), "targets") {
		t.Errorf("the list is its own endpoint: %s", w.Body)
	}
}

func TestABackendsConfigurationIsForAdminsAndOnlyForABackendOfThatApp(t *testing.T) {
	_, routes := newBackendHarness(t)
	adm := token(true)
	post(routes, "/v1/app-config/checkout/versions?service=payments-api", adm, `{"doc":{"a":1}}`)
	for _, c := range []struct {
		method, path, tok string
		want              int
	}{
		{"GET", "/v1/app-config?app=checkout&service=payments-api", token(false), 403}, // a browser never gets a backend's document, nor can a normal user read it
		{"GET", "/v1/app-config?app=checkout&service=payments-api", "", 401},
		{"GET", "/v1/app-config?app=checkout&service=catalog-api", adm, 404}, // a backend of another app
		{"GET", "/v1/app-config?app=checkout&service=nowhere-api", adm, 404},
		{"GET", "/v1/app-config?app=checkout&service=bad%2Fname", adm, 400},
		{"GET", "/v1/app-config/checkout/versions/1?service=payments-api", token(false), 403},
		{"GET", "/v1/app-config/checkout/versions/1?service=payments-api", adm, 200},
		{"GET", "/v1/app-config/checkout/versions/1?service=catalog-api", adm, 404},
		{"GET", "/v1/app-config/checkout/audit?service=payments-api", adm, 200},
		{"GET", "/v1/app-config/checkout/audit?service=catalog-api", adm, 404},
	} {
		if w := call(routes, c.method, c.path, c.tok, ""); w.Code != c.want {
			t.Errorf("%s %s: %d, want %d", c.method, c.path, w.Code, c.want)
		}
	}
	if code, _ := post(routes, "/v1/app-config/checkout/versions?service=catalog-api", adm, `{"doc":{"a":1}}`); code != 404 {
		t.Errorf("a version for another app's backend: %d", code)
	}
	if code, _ := post(routes, "/v1/app-config/checkout/versions?service=payments-api", token(false), `{"doc":{"a":1}}`); code != 403 {
		t.Errorf("save as a normal user: %d", code)
	}
}

func TestWithNoBackendsConfiguredAServiceIsRefusedAndTheBrowserDocumentStillWorks(t *testing.T) {
	_, routes := newConfigHarness(t) // no SERVICE_APPS
	adm := token(true)
	if code, _ := post(routes, "/v1/app-config/checkout/versions?service=payments-api", adm, `{"doc":{"a":1}}`); code != 404 {
		t.Errorf("%d", code)
	}
	if code, _ := post(routes, "/v1/app-config/checkout/versions", adm, `{"doc":{"a":1}}`); code != 200 {
		t.Errorf("%d", code)
	}
}

func TestChannelsKeepTheirOwnVersionsAndActiveDocument(t *testing.T) {
	h, routes := newConfigHarness(t)
	adm := token(true)
	green := `{"doc":{"cart":{"maxItems":10},"journey":{"requestHeaders":{"X-Release":"green"},"apiBaseUrl":"https://green.api.example.com"}},"note":"green backend","activate":true}`
	post(routes, "/v1/app-config/catalog/versions", adm, v1)
	post(routes, "/v1/app-config/catalog/versions/1/activate", adm, "")
	if code, m := post(routes, "/v1/app-config/catalog/versions?channel=green", adm, green); code != 200 || m["version"] != float64(1) {
		t.Fatalf("saving in a channel: %d %v", code, m)
	}
	// the stable document is untouched, and each has its own version 1
	var stable, gr map[string]any
	_ = json.Unmarshal(call(routes, "GET", "/v1/app-config?app=catalog", token(false), "").Body.Bytes(), &stable)
	_ = json.Unmarshal(call(routes, "GET", "/v1/app-config?app=catalog&channel=green", token(false), "").Body.Bytes(), &gr)
	if stable["channel"] != "stable" || gr["channel"] != "green" || strings.Contains(string(mustJSON(stable)), "green.api") || !strings.Contains(string(mustJSON(gr)), "green.api") {
		t.Errorf("stable %v, green %v", stable, gr)
	}
	// published under its own scope, in the same file as the others
	last := h.published[len(h.published)-1]
	if _, ok := last.Apps["catalog@green"]; !ok || last.Apps["catalog"].Version != 1 {
		t.Errorf("published scopes: %v", last.Apps)
	}
	if _, err := appconfig.ParseConfig(last.Encode()); err != nil {
		t.Errorf("what is published must read back: %v", err)
	}
	// the list of channels, stable first
	var ch struct{ Channels []string }
	_ = json.Unmarshal(call(routes, "GET", "/v1/app-config/channels?app=catalog", token(false), "").Body.Bytes(), &ch)
	if len(ch.Channels) != 2 || ch.Channels[0] != "stable" || ch.Channels[1] != "green" {
		t.Errorf("channels: %v", ch.Channels)
	}
	var none struct{ Channels []string }
	_ = json.Unmarshal(call(routes, "GET", "/v1/app-config/channels?app=checkout", token(false), "").Body.Bytes(), &none)
	if len(none.Channels) != 1 || none.Channels[0] != "stable" {
		t.Errorf("an app with nothing has stable only: %v", none.Channels)
	}
	// bad channel names and a bad journey section are refused
	if w := call(routes, "GET", "/v1/app-config?app=catalog&channel=Green!", token(false), ""); w.Code != 400 {
		t.Errorf("bad channel: %d", w.Code)
	}
	if code, _ := post(routes, "/v1/app-config/catalog/versions?channel=green", adm, `{"doc":{"journey":{"requestHeaders":{"Authorization":"x"}}}}`); code != 400 {
		t.Errorf("a header Journey must not let an app send: %d", code)
	}
	if code, _ := post(routes, "/v1/app-config/catalog/versions?channel=green", token(false), green); code != 403 {
		t.Errorf("only admins save in a channel: %d", code)
	}
}

func mustJSON(v any) []byte { b, _ := json.Marshal(v); return b }

// ---- named configurations: several documents for one app, each with its own versions

func getJSONAs(routes http.Handler, path, tok string) (int, map[string]any) {
	w := call(routes, "GET", path, tok, "")
	var m map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &m)
	return w.Code, m
}

func TestANamedConfigurationHasItsOwnVersionsAndIsCreatedByItsFirstVersion(t *testing.T) {
	h, routes := newConfigHarness(t)
	adm := token(true)
	post(routes, "/v1/app-config/checkout/versions", adm, `{"doc":{"cart":{"max":10}},"activate":true}`)
	// the first version under a name creates the configuration, and it is version 1 of its own
	code, m := post(routes, "/v1/app-config/checkout/versions?name=limits", adm, `{"doc":{"max":5},"note":"starter","activate":true}`)
	if code != 200 || m["version"] != float64(1) || m["name"] != "limits" || m["status"] != "active" || m["app"] != "checkout:limits" {
		t.Fatalf("creating limits: %d %v", code, m)
	}
	// the default one is untouched, and each answers for itself
	if code, d := getJSONAs(routes, "/v1/app-config?app=checkout", adm); code != 200 || d["name"] != "default" || d["latest"] != float64(1) || d["active"].(map[string]any)["config"].(map[string]any)["cart"] == nil {
		t.Errorf("default: %d %v", code, d)
	}
	code, l := getJSONAs(routes, "/v1/app-config?app=checkout&name=limits", token(false))
	if code != 200 || l["name"] != "limits" || l["active"].(map[string]any)["config"].(map[string]any)["max"] != float64(5) || l["versions"] != nil {
		t.Errorf("limits, read by a normal user (the active document only): %d %v", code, l)
	}
	// a later version is a version of that configuration only, and the same document again is "no changes"
	if code, m := post(routes, "/v1/app-config/checkout/versions?name=limits", adm, `{"doc":{"max":6}}`); code != 200 || m["version"] != float64(2) || m["status"] != "draft" {
		t.Errorf("limits v2: %d %v", code, m)
	}
	if code, _ := post(routes, "/v1/app-config/checkout/versions?name=limits", adm, `{"doc":{"max":6}}`); code != 409 {
		t.Errorf("no changes: %d", code)
	}
	if code, d := getJSONAs(routes, "/v1/app-config?app=checkout", adm); code != 200 || d["latest"] != float64(1) {
		t.Errorf("the default still has one version: %v", d)
	}
	// the version page and the activation are about the named configuration, and say so
	if code, v := getJSONAs(routes, "/v1/app-config/checkout/versions/2?name=limits", adm); code != 200 || v["version"].(map[string]any)["name"] != "limits" || v["doc"].(map[string]any)["max"] != float64(6) {
		t.Errorf("version 2 of limits: %d %v", code, v)
	}
	if code, a := post(routes, "/v1/app-config/checkout/versions/2/activate?name=limits", adm, ""); code != 200 || a["name"] != "limits" || a["active"] != float64(2) || a["previous"] != float64(1) {
		t.Errorf("activate: %d %v", code, a)
	}
	// published under its own scope, next to the default's, and readable by ingest
	last := h.published[len(h.published)-1]
	if last.Apps["checkout:limits"].Version != 2 || last.Apps["checkout"].Version != 1 {
		t.Errorf("published: %+v", last.Apps)
	}
	if _, err := appconfig.ParseConfig(last.Encode()); err != nil {
		t.Errorf("what is published must read back: %v", err)
	}
	// the audit trail and the history are of that configuration: the name is in the detail, and the rows are filed under its scope
	var saw bool
	for _, a := range h.audits {
		if strings.Contains(a, "config.version|checkout:limits|env=production name=limits version=2") {
			saw = true
		}
		if strings.Contains(a, "|checkout|") && strings.Contains(a, "name=") {
			t.Errorf("a default row names a configuration: %s", a)
		}
	}
	if !saw {
		t.Errorf("audits: %v", h.audits)
	}
	// a named configuration in another channel and in another environment is its own again
	if code, m := post(routes, "/v1/app-config/checkout/versions?name=limits&channel=preview&environment=staging", adm, `{"doc":{"max":50}}`); code != 200 || m["app"] != "checkout:limits@preview~staging" || m["name"] != "limits" {
		t.Errorf("limits in preview in staging: %d %v", code, m)
	}
	if code, d := getJSONAs(routes, "/v1/app-config?app=checkout&name=limits", adm); code != 200 || d["latest"] != float64(2) {
		t.Errorf("production's limits has not moved: %v", d)
	}
}

func TestNamesAndTargetsListEveryConfigurationInOrder(t *testing.T) {
	h, routes := newBackendHarness(t)
	_ = h
	adm := token(true)
	for _, q := range []string{"", "&name=ui-theme", "&name=limits", "&service=payments-api", "&name=limits&channel=preview", "&name=other-env&environment=staging"} {
		if code, m := post(routes, "/v1/app-config/checkout/versions?x=1"+q, adm, `{"doc":{"a":1},"activate":true}`); code != 200 {
			t.Fatalf("seeding %q: %d %v", q, code, m)
		}
	}
	// names: any signed-in user, the default first (always), then the others by name; per environment and per channel
	code, n := getJSONAs(routes, "/v1/app-config/names?app=checkout", token(false))
	if code != 200 || strings.Join(strs(n["names"]), ",") != "default,limits,ui-theme" || n["channel"] != "stable" || n["environment"] != "production" {
		t.Errorf("names: %d %v", code, n)
	}
	if _, n := getJSONAs(routes, "/v1/app-config/names?app=checkout&channel=preview", token(false)); strings.Join(strs(n["names"]), ",") != "default,limits" {
		t.Errorf("names in preview: %v", n)
	}
	if _, n := getJSONAs(routes, "/v1/app-config/names?app=checkout&environment=staging", token(false)); strings.Join(strs(n["names"]), ",") != "default,other-env" {
		t.Errorf("names in staging: %v", n)
	}
	if _, n := getJSONAs(routes, "/v1/app-config/names?app=catalog", token(false)); strings.Join(strs(n["names"]), ",") != "default" {
		t.Errorf("an app with nothing: %v", n)
	}
	if code, _ := getJSONAs(routes, "/v1/app-config/names?app=checkout&channel=Bad!", token(false)); code != 400 {
		t.Errorf("bad channel: %d", code)
	}
	if code, _ := getJSONAs(routes, "/v1/app-config/names", token(false)); code != 400 {
		t.Errorf("no app: %d", code)
	}
	// targets: the default first, then the named ones by name, then the backends by name, each row with its name
	code, tg := getJSONAs(routes, "/v1/app-config/targets?app=checkout", adm)
	rows := tg["targets"].([]any)
	var order []string
	for _, r := range rows {
		row := r.(map[string]any)
		order = append(order, row["name"].(string)+"/"+row["service"].(string))
	}
	if code != 200 || strings.Join(order, ",") != "default/,limits/,ui-theme/,default/checkout-api,default/payments-api" {
		t.Fatalf("targets: %d %v", code, order)
	}
	limits := rows[1].(map[string]any)
	if limits["version"] != float64(1) || limits["latest"] != float64(1) || limits["versions"] != float64(1) || limits["savedBy"] != "ada" {
		t.Errorf("a named row has its own numbers: %v", limits)
	}
	if rows[3].(map[string]any)["versions"] != float64(0) || rows[4].(map[string]any)["versions"] != float64(1) {
		t.Errorf("backend rows: %v %v", rows[3], rows[4])
	}
	_, tp := getJSONAs(routes, "/v1/app-config/targets?app=checkout&channel=preview", adm)
	if len(tp["targets"].([]any)) != 4 { // default, limits (it has a preview version), checkout-api, payments-api
		t.Errorf("targets in preview: %v", tp["targets"])
	}
}

func strs(v any) []string {
	var out []string
	for _, x := range v.([]any) {
		out = append(out, x.(string))
	}
	return out
}

func TestNamesAreValidatedAndABackendHasNoNames(t *testing.T) {
	_, routes := newBackendHarness(t)
	adm := token(true)
	for _, q := range []string{"name=Limits", "name=a%20b", "name=-x", "name=limits:more", "name=" + strings.Repeat("a", 41)} {
		if code, _ := getJSONAs(routes, "/v1/app-config?app=checkout&"+q, adm); code != 400 {
			t.Errorf("%s: %d", q, code)
		}
	}
	// "default" is the default configuration, never a second one
	if code, d := getJSONAs(routes, "/v1/app-config?app=checkout&name=default", adm); code != 200 || d["name"] != "default" {
		t.Errorf("name=default: %d %v", code, d)
	}
	if code, m := post(routes, "/v1/app-config/checkout/versions?name=default", adm, `{"doc":{"a":1}}`); code != 200 || m["app"] != "checkout" {
		t.Errorf("saving to default is the app's own scope: %d %v", code, m)
	}
	code, e := getJSONAs(routes, "/v1/app-config?app=checkout&service=payments-api&name=limits", adm)
	if code != 400 || !strings.Contains(e["error"].(string), "a backend service has one configuration") {
		t.Errorf("name with service: %d %v", code, e)
	}
	if code, _ := post(routes, "/v1/app-config/checkout/versions?service=payments-api&name=limits", adm, `{"doc":{"a":1}}`); code != 400 {
		t.Errorf("a backend with a name on save: %d", code)
	}
	if code, _ := post(routes, "/v1/app-config/checkout/versions?name=limits", token(false), `{"doc":{"a":1}}`); code != 403 {
		t.Errorf("only admins create: %d", code)
	}
}

func TestAnAppHasAtMostTwentyNamedConfigurationsPerEnvironment(t *testing.T) {
	_, routes := newConfigHarness(t)
	adm := token(true)
	for i := 0; i < appconfig.MaxNames; i++ {
		if code, m := post(routes, "/v1/app-config/checkout/versions?name=cfg-"+strconv.Itoa(i), adm, `{"doc":{"n":1}}`); code != 200 {
			t.Fatalf("configuration %d: %d %v", i, code, m)
		}
	}
	code, m := post(routes, "/v1/app-config/checkout/versions?name=one-too-many", adm, `{"doc":{"n":1}}`)
	if code != 409 || !strings.Contains(m["error"].(string), "at most 20 named configurations") {
		t.Errorf("the 21st: %d %v", code, m)
	}
	// a new version of one that exists is fine, and so is the same name in another channel, and another environment has its own twenty
	if code, _ := post(routes, "/v1/app-config/checkout/versions?name=cfg-3", adm, `{"doc":{"n":2}}`); code != 200 {
		t.Errorf("a second version of an existing one: %d", code)
	}
	if code, _ := post(routes, "/v1/app-config/checkout/versions?name=cfg-3&channel=preview", adm, `{"doc":{"n":2}}`); code != 200 {
		t.Errorf("an existing name in another channel: %d", code)
	}
	if code, _ := post(routes, "/v1/app-config/checkout/versions?name=one-too-many&environment=staging", adm, `{"doc":{"n":1}}`); code != 200 {
		t.Errorf("another environment has its own limit: %d", code)
	}
	// the default configuration does not count towards the twenty
	if code, _ := post(routes, "/v1/app-config/checkout/versions", adm, `{"doc":{"n":1}}`); code != 200 {
		t.Errorf("the default: %d", code)
	}
}
