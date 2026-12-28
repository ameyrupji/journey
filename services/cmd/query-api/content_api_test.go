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

	"journeyaws/services/internal/auth"
	"journeyaws/services/internal/content"
	"journeyaws/services/internal/environment"
)

type fakeContent struct{ m map[string]content.Item }

// ckey is where the fake keeps an item: production under app/id (as a test that fills the map by hand writes it), another environment under app/env/id.
func ckey(app, env, id string) string {
	if environment.Norm(env) == environment.Production {
		return app + "/" + id
	}
	return app + "/" + env + "/" + id
}

func (f *fakeContent) items(_ context.Context, app, env string) ([]content.Item, error) {
	var out []content.Item
	for _, i := range f.m {
		if (app == "" || i.App == app) && environment.Norm(i.Env) == env {
			out = append(out, i)
		}
	}
	return out, nil
}
func (f *fakeContent) allItems(_ context.Context, app string) ([]content.Item, error) {
	var out []content.Item
	for _, i := range f.m {
		if app == "" || i.App == app {
			out = append(out, i)
		}
	}
	return out, nil
}
func (f *fakeContent) put(_ context.Context, i content.Item) error {
	f.m[ckey(i.App, i.Env, i.ID())] = i
	return nil
}
func (f *fakeContent) remove(_ context.Context, app, env, id string) error {
	delete(f.m, ckey(app, env, id))
	return nil
}

type fakeHistory struct{ rows []auditRow }

func (f *fakeHistory) recent(context.Context, string, []string, int) ([]auditRow, error) {
	return f.rows, nil
}

type contentHarness struct {
	store     *fakeContent
	hist      *fakeHistory
	audits    []string
	auditErr  error
	published []*content.Config
	pubErr    error
}

func newContentHarness(t *testing.T) (*contentHarness, http.Handler) {
	t.Helper()
	v, _ := auth.New("secret", "", "", "")
	h := &contentHarness{store: &fakeContent{m: map[string]content.Item{}}, hist: &fakeHistory{}}
	s := &Server{verifier: v, log: slog.New(slog.NewTextHandler(io.Discard, nil)), cont: h.store, hist: h.hist}
	s.auditWrite = func(_ context.Context, actor, action, _, app, detail string) error {
		if h.auditErr != nil {
			return h.auditErr
		}
		h.audits = append(h.audits, actor+"|"+action+"|"+app+"|"+detail)
		return nil
	}
	s.publishContent = func(_ context.Context, c *content.Config) error {
		if h.pubErr != nil {
			return h.pubErr
		}
		h.published = append(h.published, c)
		return nil
	}
	return h, s.Routes()
}

const bannerBody = `{"key":"promo","type":"banner","value":"  Spring sale  ","enabled":true}`

func TestOnlyAdminsChangeContentButEveryoneReadsIt(t *testing.T) {
	h, routes := newContentHarness(t)
	h.store.m["catalog/promo"] = content.Item{App: "catalog", Key: "promo", Type: "banner", Value: "Hello", Enabled: true}
	for _, c := range [][3]string{{"PUT", "/v1/content/catalog/promo", bannerBody}, {"DELETE", "/v1/content/catalog/promo", ""}} {
		if w := call(routes, c[0], c[1], token(false), c[2]); w.Code != 403 {
			t.Errorf("%s: %d", c[0], w.Code)
		}
		if w := call(routes, c[0], c[1], "", c[2]); w.Code != 401 {
			t.Errorf("%s anonymous: %d", c[0], w.Code)
		}
	}
	w := call(routes, "GET", "/v1/content?app=catalog", token(false), "")
	var got struct {
		Items   []contentView `json:"items"`
		CanEdit bool          `json:"canEdit"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &got)
	if w.Code != 200 || len(got.Items) != 1 || got.Items[0].ID != "promo" || got.Items[0].Status != "live" || got.CanEdit {
		t.Errorf("%d %s", w.Code, w.Body)
	}
	if w := call(routes, "GET", "/v1/content", token(false), ""); w.Code != 400 {
		t.Errorf("an app is needed: %d", w.Code)
	}
}

func TestSavingContentIsValidatedAuditedFirstTrimmedAndPublished(t *testing.T) {
	h, routes := newContentHarness(t)
	adm := token(true)
	for name, body := range map[string]string{
		"type":     `{"key":"promo","type":"html","value":"x","enabled":true}`,
		"empty":    `{"key":"promo","type":"text","value":" ","enabled":true}`,
		"long":     `{"key":"promo","type":"text","value":"` + strings.Repeat("a", 1001) + `","enabled":true}`,
		"schedule": `{"key":"promo","type":"text","value":"x","enabled":true,"startsAt":200,"endsAt":100}`,
		"unknown":  `{"key":"promo","type":"text","value":"x","extra":1}`,
	} {
		if w := call(routes, "PUT", "/v1/content/catalog/promo", adm, body); w.Code != 400 {
			t.Errorf("%s: %d", name, w.Code)
		}
	}
	if w := call(routes, "PUT", "/v1/content/catalog/other", adm, bannerBody); w.Code != 400 || !strings.Contains(w.Body.String(), "the id in the address") {
		t.Errorf("the id must match the key: %d %s", w.Code, w.Body)
	}
	if w := call(routes, "PUT", "/v1/content/catalog/promo", adm, `{"key":"promo","locale":"fr","type":"text","value":"x","enabled":true}`); w.Code != 400 {
		t.Errorf("a locale makes the id promo@fr: %d", w.Code)
	}
	h.auditErr = errors.New("down")
	if w := call(routes, "PUT", "/v1/content/catalog/promo", adm, bannerBody); w.Code != 503 || len(h.store.m) != 0 {
		t.Errorf("no audit, no change: %d", w.Code)
	}
	h.auditErr = nil
	if w := call(routes, "PUT", "/v1/content/catalog/promo", adm, bannerBody); w.Code != 200 {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	i := h.store.m["catalog/promo"]
	if i.Value != "Spring sale" || i.Severity != "info" || i.UpdatedBy != "ada" || i.UpdatedAt == 0 {
		t.Errorf("trimmed, a banner defaults to info: %+v", i)
	}
	if len(h.audits) != 1 || h.audits[0] != "ada|content.save|catalog|env=production item=promo type=banner enabled=on" || strings.Contains(h.audits[0], "Spring") {
		t.Errorf("the audit says what changed, not the text: %v", h.audits)
	}
	if len(h.published) != 1 || len(h.published[0].Apps["catalog"]) != 1 {
		t.Errorf("published: %d", len(h.published))
	}
	// a plain text has no severity, and a locale makes another item
	call(routes, "PUT", "/v1/content/catalog/greeting@fr", adm, `{"key":"greeting","locale":"fr","type":"text","value":"Bonjour","severity":"error","enabled":true}`)
	if g := h.store.m["catalog/greeting@fr"]; g.Severity != "" || g.Locale != "fr" {
		t.Errorf("%+v", g)
	}
	h.pubErr = errors.New("s3 down")
	if w := call(routes, "PUT", "/v1/content/catalog/promo", adm, bannerBody); w.Code != 502 || !strings.Contains(w.Body.String(), "saved, but not yet sent to ingest") {
		t.Errorf("%d %s", w.Code, w.Body)
	}
}

func TestPublishedContentLeavesOutWhatIsOffAndDeletingRemovesIt(t *testing.T) {
	h, routes := newContentHarness(t)
	adm := token(true)
	call(routes, "PUT", "/v1/content/catalog/promo", adm, bannerBody)
	call(routes, "PUT", "/v1/content/catalog/hidden", adm, `{"key":"hidden","type":"text","value":"x","enabled":false}`)
	last := h.published[len(h.published)-1]
	if len(last.Apps["catalog"]) != 1 || last.Apps["catalog"][0].Key != "promo" {
		t.Errorf("an item that is off is not sent: %+v", last.Apps)
	}
	if w := call(routes, "DELETE", "/v1/content/catalog/promo", adm, ""); w.Code != 200 || len(h.store.m) != 1 {
		t.Errorf("%d", w.Code)
	}
	if h.audits[len(h.audits)-1] != "ada|content.delete|catalog|env=production item=promo" || len(h.published[len(h.published)-1].Apps["catalog"]) != 0 {
		t.Errorf("%v", h.audits)
	}
}

func TestChangeHistoryIsForAdminsAndOnlyAboutTheThingAsked(t *testing.T) {
	h, routes := newContentHarness(t)
	h.hist.rows = []auditRow{
		{At: 3, Actor: "ada", Action: "content.save", Detail: "item=promo type=banner enabled=on"},
		{At: 2, Actor: "bo", Action: "content.save", Detail: "item=promo-2 type=text enabled=on"}, // a different item with the same start
		{At: 1, Actor: "ada", Action: "content.delete", Detail: "item=promo"},
	}
	if w := call(routes, "GET", "/v1/content/catalog/promo/history", token(false), ""); w.Code != 403 {
		t.Errorf("names are for admins: %d", w.Code)
	}
	w := call(routes, "GET", "/v1/content/catalog/promo/history", token(true), "")
	var got struct{ History []auditRow }
	_ = json.Unmarshal(w.Body.Bytes(), &got)
	if w.Code != 200 || len(got.History) != 2 || got.History[0].At != 3 || got.History[1].Action != "content.delete" {
		t.Errorf("only promo, newest first: %s", w.Body)
	}
}

func TestFlagHistoryReadsTheAuditTrailOfOneFlag(t *testing.T) {
	v, _ := auth.New("secret", "", "", "")
	s := &Server{verifier: v, log: slog.New(slog.NewTextHandler(io.Discard, nil)), hist: &fakeHistory{rows: []auditRow{
		{At: 2, Actor: "ada", Action: "flag.save", Detail: "flag=buy-button enabled=true rollout=25 default=control variants=control:50,green:50"},
		{At: 1, Actor: "ada", Action: "flag.save", Detail: "flag=buy-button-2 enabled=true rollout=5"},
	}}}
	w := call(s.Routes(), "GET", "/v1/flags/catalog/buy-button/history", token(true), "")
	var got struct{ History []auditRow }
	_ = json.Unmarshal(w.Body.Bytes(), &got)
	if w.Code != 200 || len(got.History) != 1 || !strings.Contains(got.History[0].Detail, "rollout=25") {
		t.Errorf("%s", w.Body)
	}
	if w := call(s.Routes(), "GET", "/v1/flags/catalog/buy-button/history", token(false), ""); w.Code != 403 {
		t.Errorf("%d", w.Code)
	}
}
