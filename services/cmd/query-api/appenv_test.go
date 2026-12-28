package main

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"journeyaws/services/internal/appconfig"
	"journeyaws/services/internal/content"
	"journeyaws/services/internal/flags"
)

// Feature flags, dynamic content and application configuration are separate per environment (docs/contracts.md, "Environments in App Management").

func keysOf(t *testing.T, routes http.Handler, path, field, id string) (env string, out []string) {
	t.Helper()
	w := call(routes, "GET", path, token(false), "")
	if w.Code != 200 {
		t.Fatalf("GET %s: %d %s", path, w.Code, w.Body)
	}
	var got map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &got)
	env, _ = got["environment"].(string)
	items, _ := got[field].([]any)
	for _, i := range items {
		out = append(out, i.(map[string]any)[id].(string))
	}
	return env, out
}

func TestFlagsAreSeparatePerEnvironmentAndProductionIsTheDefault(t *testing.T) {
	h, routes := newFlagHarness(t)
	adm := token(true)
	h.store.fl["catalog/legacy"] = flags.Flag{App: "catalog", Key: "legacy", Name: "Legacy", Enabled: true, Rollout: 100, Default: "control", Variants: []flags.Variant{{Key: "control", Weight: 1}, {Key: "green", Weight: 1}}} // saved before environments existed
	mustOK(t, routes, "PUT", "/v1/flags/catalog/buy-button", adm, flagBody)
	mustOK(t, routes, "PUT", "/v1/flags/catalog/buy-button?environment=staging", adm, flagBody)
	mustOK(t, routes, "PUT", "/v1/flags/catalog/staging-only?environment=staging", adm, flagBody)

	if env, k := keysOf(t, routes, "/v1/flags?app=catalog", "flags", "key"); env != "production" || strings.Join(k, ",") != "buy-button,legacy" {
		t.Errorf("production is the default, and a flag with no environment is production's: %s %v", env, k)
	}
	if env, k := keysOf(t, routes, "/v1/flags?app=catalog&environment=production", "flags", "key"); env != "production" || len(k) != 2 {
		t.Errorf("production by name: %s %v", env, k)
	}
	if env, k := keysOf(t, routes, "/v1/flags?app=catalog&environment=staging", "flags", "key"); env != "staging" || strings.Join(k, ",") != "buy-button,staging-only" {
		t.Errorf("staging has its own: %s %v", env, k)
	}
	if _, k := keysOf(t, routes, "/v1/flags?app=catalog&environment=dev", "flags", "key"); len(k) != 0 {
		t.Errorf("an environment with nothing has nothing: %v", k)
	}
	last := h.published[len(h.published)-1]
	envs := map[string]int{}
	for _, l := range last.Apps["catalog"] {
		envs[l.Env]++
	}
	if envs["production"] != 2 || envs["staging"] != 2 || len(envs) != 2 {
		t.Errorf("published entries by environment: %v", envs)
	}
	mustOK(t, routes, "DELETE", "/v1/flags/catalog/buy-button?environment=staging", adm, "")
	if _, k := keysOf(t, routes, "/v1/flags?app=catalog&environment=staging", "flags", "key"); len(k) != 1 {
		t.Errorf("deleted in staging: %v", k)
	}
	if _, k := keysOf(t, routes, "/v1/flags?app=catalog", "flags", "key"); len(k) != 2 {
		t.Errorf("production untouched: %v", k)
	}
	if len(h.audits) < 4 || !strings.Contains(h.audits[1], "flag.save|catalog|env=staging flag=buy-button") || !strings.Contains(h.audits[len(h.audits)-1], "flag.delete|catalog|env=staging flag=buy-button") {
		t.Errorf("audits: %v", h.audits)
	}
}

func TestABadEnvironmentNameIsRefusedEverywhere(t *testing.T) {
	h, routes := newFlagHarness(t)
	adm := token(true)
	for _, c := range [][3]string{
		{"GET", "/v1/flags?app=catalog&environment=Bad%20Env", ""}, {"PUT", "/v1/flags/catalog/buy-button?environment=Staging", flagBody},
		{"DELETE", "/v1/flags/catalog/buy-button?environment=-x", ""}, {"GET", "/v1/flags/catalog/buy-button/history?environment=-x", ""},
	} {
		if w := call(routes, c[0], c[1], adm, c[2]); w.Code != 400 || !strings.Contains(w.Body.String(), "environment") {
			t.Errorf("%s %s: %d %s", c[0], c[1], w.Code, w.Body)
		}
	}
	if len(h.store.fl) != 0 || len(h.audits) != 0 {
		t.Error("nothing was saved or audited for a bad environment")
	}
	ch, croutes := newContentHarness(t)
	if w := call(croutes, "PUT", "/v1/content/catalog/promo?environment=NO", adm, bannerBody); w.Code != 400 {
		t.Errorf("content: %d", w.Code)
	}
	for _, p := range []string{"/v1/content?app=catalog&environment=a%20b", "/v1/content/catalog/promo/history?environment=NO"} {
		if w := call(croutes, "GET", p, adm, ""); w.Code != 400 {
			t.Errorf("%s: %d", p, w.Code)
		}
	}
	if len(ch.store.m) != 0 {
		t.Error("nothing saved")
	}
	_, kroutes := newConfigHarness(t)
	for _, p := range []string{"/v1/app-config?app=catalog&environment=Bad", "/v1/app-config/targets?app=catalog&environment=Bad", "/v1/app-config/channels?app=catalog&environment=Bad", "/v1/app-config/catalog/audit?environment=Bad"} {
		if w := call(kroutes, "GET", p, adm, ""); w.Code != 400 {
			t.Errorf("%s: %d", p, w.Code)
		}
	}
	if code, _ := post(kroutes, "/v1/app-config/catalog/versions?environment=Bad", adm, v1); code != 400 {
		t.Errorf("save in a bad environment: %d", code)
	}
	if code, _ := post(kroutes, "/v1/app-config/catalog/versions?environment=production&channel=stable", adm, v1); code == 500 {
		t.Errorf("production by name is fine: %d", code)
	}
}

func TestAFlagsHistoryIsThatEnvironmentsRowsOnly(t *testing.T) {
	h, routes := newFlagHarness(t)
	h.srv.hist = &fakeHistory{rows: []auditRow{
		{At: 5, Detail: "env=production flag=buy-button enabled=true"}, {At: 4, Detail: "env=staging flag=buy-button enabled=true"},
		{At: 3, Detail: "flag=buy-button enabled=true"}, // before environments existed: production's
		{At: 2, Detail: "env=staging flag=other enabled=true"}, {At: 1, Detail: "env=staging flag=buy-button"},
	}}
	rows := func(q string) []int64 {
		w := call(routes, "GET", "/v1/flags/catalog/buy-button/history"+q, token(true), "")
		var got struct{ History []auditRow }
		_ = json.Unmarshal(w.Body.Bytes(), &got)
		var at []int64
		for _, r := range got.History {
			at = append(at, r.At)
		}
		return at
	}
	if got := rows(""); len(got) != 2 || got[0] != 5 || got[1] != 3 {
		t.Errorf("production reads its own rows and the older ones with no environment: %v", got)
	}
	if got := rows("?environment=staging"); len(got) != 2 || got[0] != 4 || got[1] != 1 {
		t.Errorf("staging must not show production's rows: %v", got)
	}
	if got := rows("?environment=dev"); len(got) != 0 {
		t.Errorf("dev has none: %v", got)
	}
}

func TestAnExperimentRunsOnTheFlagInEveryEnvironmentWhereItExists(t *testing.T) {
	h, routes := newFlagHarness(t)
	adm := token(true)
	mustOK(t, routes, "PUT", "/v1/flags/catalog/buy-button?environment=staging", adm, flagBody) // only in staging
	mustOK(t, routes, "PUT", "/v1/experiments/e1", adm, expBody("e1", "", 50, "buy-button"))    // a flag in some environment is enough
	mustOK(t, routes, "PUT", "/v1/flags/catalog/buy-button", adm, flagBody)
	mustOK(t, routes, "POST", "/v1/experiments/e1/start", adm, "")
	seen := map[string]bool{}
	for _, l := range h.published[len(h.published)-1].Apps["catalog"] {
		if l.Experiment == nil || l.Experiment.ID != "e1" {
			t.Errorf("the running experiment is attached to buy-button in %s: %+v", l.Env, l)
		}
		seen[l.Env] = true
	}
	if !seen["production"] || !seen["staging"] || len(seen) != 2 {
		t.Errorf("attached in every environment where the flag exists: %v", seen)
	}
	for _, env := range []string{"", "?environment=staging"} {
		if w := call(routes, "DELETE", "/v1/flags/catalog/buy-button"+env, adm, ""); w.Code != 409 {
			t.Errorf("delete %q while it is tested: %d", env, w.Code)
		}
	}
	changed := strings.Replace(flagBody, `"weight":50},{"key":"green","weight":50`, `"weight":10},{"key":"green","weight":90`, 1)
	for _, env := range []string{"", "?environment=staging", "?environment=dev"} {
		if w := call(routes, "PUT", "/v1/flags/catalog/buy-button"+env, adm, changed); w.Code != 409 {
			t.Errorf("other variants %q while it runs: %d %s", env, w.Code, w.Body)
		}
	}
	mustOK(t, routes, "PUT", "/v1/flags/catalog/buy-button?environment=dev", adm, flagBody) // the same variants are fine
	mustOK(t, routes, "PUT", "/v1/flags/catalog/buy-button?environment=staging", adm, strings.Replace(flagBody, `"rollout":100`, `"rollout":10`, 1))
	_, k := keysOf(t, routes, "/v1/flags?app=catalog&environment=staging", "flags", "key")
	if len(k) != 1 {
		t.Errorf("%v", k)
	}
}

func TestAnExperimentCannotStartWhileItsFlagIsOffInEveryEnvironment(t *testing.T) {
	_, routes := newFlagHarness(t)
	adm := token(true)
	off := strings.Replace(flagBody, `"enabled":true`, `"enabled":false`, 1)
	mustOK(t, routes, "PUT", "/v1/flags/catalog/buy-button", adm, off)
	mustOK(t, routes, "PUT", "/v1/flags/catalog/buy-button?environment=staging", adm, off)
	mustOK(t, routes, "PUT", "/v1/experiments/e1", adm, expBody("e1", "", 50, "buy-button"))
	if w := call(routes, "POST", "/v1/experiments/e1/start", adm, ""); w.Code != 409 {
		t.Errorf("%d %s", w.Code, w.Body)
	}
	mustOK(t, routes, "PUT", "/v1/flags/catalog/buy-button?environment=staging", adm, flagBody)
	mustOK(t, routes, "POST", "/v1/experiments/e1/start", adm, "")
}

func TestContentIsSeparatePerEnvironmentAndProductionIsTheDefault(t *testing.T) {
	h, routes := newContentHarness(t)
	adm := token(true)
	item := func(text string) string { return `{"key":"promo","type":"text","value":"` + text + `","enabled":true}` }
	h.store.m["catalog/old"] = content.Item{App: "catalog", Key: "old", Type: "text", Value: "before environments", Enabled: true}
	mustOK(t, routes, "PUT", "/v1/content/catalog/promo", adm, item("Production text"))
	mustOK(t, routes, "PUT", "/v1/content/catalog/promo?environment=staging", adm, item("Staging text"))
	mustOK(t, routes, "PUT", "/v1/content/catalog/promo@fr?environment=staging", adm, `{"key":"promo","locale":"fr","type":"text","value":"Texte","enabled":true}`)
	if env, k := keysOf(t, routes, "/v1/content?app=catalog", "items", "id"); env != "production" || strings.Join(k, ",") != "old,promo" {
		t.Errorf("production: %s %v", env, k)
	}
	if env, k := keysOf(t, routes, "/v1/content?app=catalog&environment=staging", "items", "id"); env != "staging" || strings.Join(k, ",") != "promo,promo@fr" {
		t.Errorf("staging: %s %v", env, k)
	}
	if _, k := keysOf(t, routes, "/v1/content?app=catalog&environment=dev", "items", "id"); len(k) != 0 {
		t.Errorf("nothing: %v", k)
	}
	envs := map[string]int{}
	for _, i := range h.published[len(h.published)-1].Apps["catalog"] {
		envs[i.Env]++
	}
	if envs["production"] != 2 || envs["staging"] != 2 || len(envs) != 2 {
		t.Errorf("published entries by environment: %v", envs)
	}
	mustOK(t, routes, "DELETE", "/v1/content/catalog/promo@fr?environment=staging", adm, "")
	if _, k := keysOf(t, routes, "/v1/content?app=catalog&environment=staging", "items", "id"); len(k) != 1 {
		t.Errorf("deleted in staging: %v", k)
	}
	if _, k := keysOf(t, routes, "/v1/content?app=catalog", "items", "id"); len(k) != 2 {
		t.Errorf("production untouched: %v", k)
	}
	if !strings.Contains(h.audits[1], "content.save|catalog|env=staging item=promo ") || !strings.Contains(h.audits[len(h.audits)-1], "content.delete|catalog|env=staging item=promo@fr") {
		t.Errorf("audits: %v", h.audits)
	}
	h.hist.rows = []auditRow{{At: 4, Detail: "env=production item=promo x"}, {At: 3, Detail: "env=staging item=promo x"}, {At: 2, Detail: "item=promo x"}, {At: 1, Detail: "env=staging item=other"}}
	count := func(q string) int {
		w := call(routes, "GET", "/v1/content/catalog/promo/history"+q, adm, "")
		var got struct{ History []auditRow }
		_ = json.Unmarshal(w.Body.Bytes(), &got)
		return len(got.History)
	}
	if count("") != 2 || count("?environment=staging") != 1 || count("?environment=dev") != 0 {
		t.Errorf("history: production %d, staging %d, dev %d", count(""), count("?environment=staging"), count("?environment=dev"))
	}
}

func TestApplicationConfigurationIsSeparatePerEnvironment(t *testing.T) {
	h, routes := newConfigHarness(t)
	adm := token(true)
	if code, m := post(routes, "/v1/app-config/catalog/versions", adm, `{"doc":{"cart":{"maxItems":10}},"activate":true}`); code != 200 || m["version"] != float64(1) {
		t.Fatalf("production: %d %v", code, m)
	}
	// the same app in staging has its own versions: this is its version 1
	if code, m := post(routes, "/v1/app-config/catalog/versions?environment=staging", adm, `{"doc":{"cart":{"maxItems":3}},"activate":true}`); code != 200 || m["version"] != float64(1) {
		t.Fatalf("staging: %d %v", code, m)
	}
	for _, sc := range []string{"catalog", "catalog~staging"} {
		if len(h.store.vs[sc]) != 1 {
			t.Errorf("a version should be kept under the scope %q: %v", sc, h.store.vs)
		}
	}
	read := func(q string) (string, string) {
		w := call(routes, "GET", "/v1/app-config?app=catalog"+q, token(false), "")
		var m map[string]any
		_ = json.Unmarshal(w.Body.Bytes(), &m)
		env, _ := m["environment"].(string)
		return env, w.Body.String()
	}
	if env, b := read(""); env != "production" || !strings.Contains(b, `"maxItems":10`) {
		t.Errorf("production: %s", b)
	}
	if env, b := read("&environment=staging"); env != "staging" || !strings.Contains(b, `"maxItems":3`) || strings.Contains(b, `"maxItems":10`) {
		t.Errorf("staging: %s", b)
	}
	if env, b := read("&environment=dev"); env != "dev" || strings.Contains(b, "maxItems") {
		t.Errorf("an environment with nothing has no active configuration: %s", b)
	}
	if len(h.audits) < 4 || !strings.Contains(h.audits[2], "catalog~staging|env=staging ") {
		t.Errorf("audits: %v", h.audits)
	}
	// published: each environment's scope, and it reads back
	last := h.published[len(h.published)-1]
	if _, ok := last.Apps["catalog"]; !ok {
		t.Errorf("published scopes: %v", last.Apps)
	}
	if _, ok := last.Apps["catalog~staging"]; !ok {
		t.Errorf("published scopes: %v", last.Apps)
	}
	back, err := appconfig.ParseConfig(last.Encode())
	if err != nil {
		t.Fatalf("what is published must read back: %v", err)
	}
	var st appconfig.Store
	st.Set(back)
	if a, _ := st.ForApp(appconfig.InEnv("catalog", "staging")); !strings.Contains(string(a.Config), `"maxItems":3`) {
		t.Errorf("%+v", a)
	}
}
