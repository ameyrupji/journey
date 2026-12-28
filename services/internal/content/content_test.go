package content

import (
	"encoding/json"
	"strings"
	"testing"
)

func item(key, locale, value string) Item {
	return Item{App: "catalog", Key: key, Locale: locale, Type: "banner", Value: value, Severity: "info", Enabled: true}
}

// These cases are copied into the SDK's tests (web/sdk/test/content.test.ts): the browser and the server must pick the same item.
func TestSharedVectorsWithTheSDK(t *testing.T) {
	const now = 1_000_000
	items := []Item{
		item("promo", "", "Spring sale"),
		item("promo", "fr", "Soldes de printemps"),
		item("promo", "fr-ca", "Soldes du printemps (Canada)"),
		{App: "catalog", Key: "later", Type: "text", Value: "Not yet", Enabled: true, StartsAt: now + 10},
		{App: "catalog", Key: "gone", Type: "text", Value: "Over", Enabled: true, EndsAt: now},
		{App: "catalog", Key: "off", Type: "text", Value: "Off", Enabled: false},
		{App: "catalog", Key: "window", Type: "text", Value: "In the window", Enabled: true, StartsAt: now - 5, EndsAt: now + 5},
	}
	for _, c := range []struct{ key, locale, want string }{
		{"promo", "", "Spring sale"}, {"promo", "en", "Spring sale"}, {"promo", "fr", "Soldes de printemps"}, {"promo", "FR", "Soldes de printemps"},
		{"promo", "fr-CA", "Soldes du printemps (Canada)"}, {"promo", "fr-BE", "Soldes de printemps"}, {"promo", "de", "Spring sale"},
		{"later", "", ""}, {"gone", "", ""}, {"off", "", ""}, {"window", "", "In the window"}, {"nope", "", ""},
	} {
		got, ok := Pick(items, c.key, c.locale, now)
		if (c.want != "") != ok || got.Value != c.want {
			t.Errorf("%s/%s: %q (%v), want %q", c.key, c.locale, got.Value, ok, c.want)
		}
	}
	if _, ok := Pick(items, "window", "", now+5); ok {
		t.Error("an item ends at EndsAt, not after it")
	}
	if _, ok := Pick(items, "later", "", now+10); !ok {
		t.Error("an item starts at StartsAt")
	}
}

func TestStatus(t *testing.T) {
	i := Item{Enabled: true, StartsAt: 100, EndsAt: 200}
	for now, want := range map[int64]string{50: "scheduled", 100: "live", 199: "live", 200: "expired"} {
		if got := Status(i, now); got != want {
			t.Errorf("%d: %s want %s", now, got, want)
		}
	}
	if Status(Item{Enabled: false}, 1) != "off" || Status(Item{Enabled: true}, 1) != "live" {
		t.Error("off, and live with no schedule")
	}
}

func TestValidation(t *testing.T) {
	if err := Validate(item("promo", "", "Hello")); err != nil {
		t.Fatal(err)
	}
	for name, mutate := range map[string]func(*Item){
		"key":      func(i *Item) { i.Key = "Promo Banner" },
		"locale":   func(i *Item) { i.Locale = "english" },
		"type":     func(i *Item) { i.Type = "html" },
		"empty":    func(i *Item) { i.Value = "  " },
		"long":     func(i *Item) { i.Value = strings.Repeat("a", MaxValueChars+1) },
		"severity": func(i *Item) { i.Severity = "loud" },
		"order":    func(i *Item) { i.StartsAt, i.EndsAt = 200, 100 },
		"app":      func(i *Item) { i.App = "Cat" },
		"negative": func(i *Item) { i.StartsAt = -1 },
	} {
		i := item("promo", "", "Hello")
		mutate(&i)
		if Validate(i) == nil {
			t.Errorf("%s should be refused", name)
		}
	}
	if ID("promo", "") != "promo" || ID("promo", "fr") != "promo@fr" {
		t.Error("ids")
	}
}

func TestBuildPublishesWhatIsLiveOrComingAndLeavesOutWhatIsOffOrOver(t *testing.T) {
	const now = 1000
	items := []Item{
		item("live", "", "x"),
		{App: "catalog", Key: "soon", Type: "text", Value: "x", Enabled: true, StartsAt: now + 1},
		{App: "catalog", Key: "over", Type: "text", Value: "x", Enabled: true, EndsAt: now},
		{App: "catalog", Key: "off", Type: "text", Value: "x"},
		{App: "shell", Key: "other", Type: "text", Value: "x", Enabled: true},
	}
	c := Build(items, 5, now)
	if len(c.Apps["catalog"]) != 2 || c.Apps["catalog"][0].Key != "live" || c.Apps["catalog"][1].Key != "soon" || len(c.Apps["shell"]) != 1 {
		t.Fatalf("%+v", c.Apps)
	}
	back, err := Parse(c.Encode())
	if err != nil || back.Version != 5 || len(back.Apps["catalog"]) != 2 {
		t.Fatalf("%v", err)
	}
	if _, err := Parse([]byte(`{"apps":{"Bad App":[]}}`)); err == nil {
		t.Error("a bad app is refused")
	}
	var st Store
	if l, v := st.ForApp("catalog", ""); len(l) != 0 || v != 0 {
		t.Error("nothing yet")
	}
	st.Set(c)
	if l, v := st.ForApp("catalog", ""); len(l) != 2 || v != 5 {
		t.Error("published")
	}
}

func TestABrowserGetsOnlyWhatItNeedsToShowTheContent(t *testing.T) {
	i := item("promo", "fr", "Soldes")
	i.UpdatedBy, i.UpdatedAt, i.StartsAt, i.EndsAt = "ada", 99, 5, 9_999_999_999_999
	var raw struct {
		Apps map[string][]map[string]any `json:"apps"`
	}
	if err := json.Unmarshal(Build([]Item{i}, 3, 0).Encode(), &raw); err != nil {
		t.Fatal(err)
	}
	got := raw.Apps["catalog"][0]
	// "env" is in the published file (which environment the entry is for); the Store drops it, so a browser never gets it (see TestContentIsSeparatePerEnvironment)
	want := map[string]bool{"env": true, "key": true, "locale": true, "type": true, "value": true, "severity": true, "startsAt": true, "endsAt": true}
	for k := range got {
		if !want[k] {
			t.Errorf("%q is not for a browser (who changed it, when, whether it is enabled, the app)", k)
		}
	}
	for k := range want {
		if _, ok := got[k]; !ok && k != "env" {
			t.Errorf("a browser needs %q", k)
		}
	}
	if strings.Contains(string(Build([]Item{i}, 3, 0).Encode()), "ada") {
		t.Error("no names")
	}
}

func TestContentIsSeparatePerEnvironment(t *testing.T) {
	now := int64(1_000)
	prod := Item{App: "catalog", Key: "banner", Type: "banner", Severity: "info", Value: "Production text", Enabled: true}
	stag := Item{App: "catalog", Env: "staging", Key: "banner", Type: "banner", Severity: "info", Value: "Staging text", Enabled: true}
	only := Item{App: "catalog", Env: "staging", Key: "staging-only", Type: "text", Value: "x", Enabled: true}
	off := Item{App: "catalog", Env: "dev", Key: "off", Type: "text", Value: "x", Enabled: false}
	c := Build([]Item{prod, stag, only, off}, 6, now)
	b := string(c.Encode())
	for _, need := range []string{`"env":"production"`, `"env":"staging"`} {
		if !strings.Contains(b, need) {
			t.Errorf("every entry says which environment it is for (%s): %s", need, b)
		}
	}
	back, err := Parse([]byte(b))
	if err != nil {
		t.Fatal(err)
	}
	var st Store
	st.Set(back)
	if l, v := st.ForApp("catalog", ""); v != 6 || len(l) != 1 || l[0].Value != "Production text" || l[0].Env != "" {
		t.Errorf("production: %+v", l)
	}
	if l, _ := st.ForApp("catalog", "production"); len(l) != 1 {
		t.Error("production by name")
	}
	if l, _ := st.ForApp("catalog", "staging"); len(l) != 2 || l[0].Value != "Staging text" || l[1].Key != "staging-only" {
		t.Errorf("staging has its own: %+v", l)
	}
	if l, v := st.ForApp("catalog", "dev"); len(l) != 0 || v != 6 {
		t.Errorf("an item that is off is not sent, and an environment with nothing serves nothing: %+v", l)
	}
	// a published file from before environments existed: its entries are production
	old, err := Parse([]byte(`{"version":2,"apps":{"catalog":[{"key":"banner","type":"banner","value":"Old text"}]}}`))
	if err != nil {
		t.Fatal(err)
	}
	var st2 Store
	st2.Set(old)
	if l, _ := st2.ForApp("catalog", ""); len(l) != 1 {
		t.Error("an entry with no environment is production")
	}
	if l, _ := st2.ForApp("catalog", "staging"); len(l) != 0 {
		t.Error("and not staging")
	}
	if _, err := Parse([]byte(`{"apps":{"catalog":[{"env":"Bad Env","key":"banner","type":"text","value":"x"}]}}`)); err == nil {
		t.Error("a bad environment is refused")
	}
}
