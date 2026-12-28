package appconfig

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestValidateAcceptsAnObjectAndRefusesTheRest(t *testing.T) {
	for _, ok := range []string{`{}`, `{"cart":{"maxItems":10,"tiers":[{"min":1},{"min":5}]},"on":true,"name":"x","none":null,"ratio":0.5}`} {
		if err := Validate([]byte(ok)); err != nil {
			t.Errorf("%s: %v", ok, err)
		}
	}
	deep := strings.Repeat(`{"a":`, MaxDepth+2) + `1` + strings.Repeat(`}`, MaxDepth+2)
	many := `{"l":[` + strings.TrimSuffix(strings.Repeat(`1,`, MaxArray+1), ",") + `]}`
	bad := map[string]string{
		"empty": ``, "not json": `{bad`, "an array": `[1]`, "a number": `5`, "trailing": `{} {}`, "a dotted key": `{"a.b":1}`, "a spaced key": `{"a b":1}`,
		"too deep": deep, "long string": `{"a":"` + strings.Repeat("x", MaxString+1) + `"}`, "long list": many, "too big": `{"a":"` + strings.Repeat("x", MaxBytes) + `"}`,
		"secret key": `{"db":{"password":"x"}}`, "token key": `{"authToken":"x"}`, "api key": `{"api-key":"x"}`, "in a list": `{"l":[{"client_secret":1}]}`,
	}
	for name, doc := range bad {
		if Validate([]byte(doc)) == nil {
			t.Errorf("%s should be refused", name)
		}
	}
	if err := Validate([]byte(`{"db":{"password":"x"}}`)); err == nil || !strings.Contains(err.Error(), "looks like a secret") {
		t.Errorf("%v", err)
	}
}

func TestCanonicalIsIndentedKeepsKeyOrderAndSameIgnoresIt(t *testing.T) {
	c, err := Canonical([]byte(`  {"b":1,"a":{"z":2,"y":[1,2]}}  `))
	if err != nil || string(c) != "{\n  \"b\": 1,\n  \"a\": {\n    \"z\": 2,\n    \"y\": [\n      1,\n      2\n    ]\n  }\n}" {
		t.Fatalf("%v %q", err, c)
	}
	if !Same([]byte(`{"a":1,"b":[1,2]}`), []byte("{\n \"b\": [1, 2],\n \"a\": 1}")) {
		t.Error("the same content in another order and layout is the same")
	}
	if Same([]byte(`{"a":1}`), []byte(`{"a":2}`)) || Same([]byte(`{"a":1}`), []byte(`{bad`)) {
		t.Error("different")
	}
}

func change(t *testing.T, a, b string) map[string]Change {
	t.Helper()
	cs, err := Diff([]byte(a), []byte(b))
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]Change{}
	for _, c := range cs {
		out[c.Path] = c
	}
	return out
}

func TestDiffListsEveryElementAddedChangedOrRemoved(t *testing.T) {
	got := change(t, `{"cart":{"max":10,"old":true},"theme":"blue","list":[1,2,3]}`, `{"cart":{"max":12,"new":{"a":1,"b":[true]}},"theme":"blue","list":[1,5]}`)
	want := map[string]string{
		"cart.max": "changed", "cart.old": "removed", "cart.new": "added", "cart.new.a": "added", "cart.new.b": "added", "cart.new.b[0]": "added", "list[1]": "changed", "list[2]": "removed",
	}
	if len(got) != len(want) {
		t.Errorf("%d changes: %v", len(got), got)
	}
	for p, op := range want {
		if got[p].Op != op {
			t.Errorf("%s: %q want %q", p, got[p].Op, op)
		}
	}
	if c := got["cart.max"]; string(c.Before) != "10" || string(c.After) != "12" || c.Kind != "number" {
		t.Errorf("%+v", c)
	}
	if c := got["cart.new"]; c.Kind != "object" || c.After != nil {
		t.Errorf("a container has no value of its own, its children are listed: %+v", c)
	}
	if string(got["cart.old"].Before) != "true" {
		t.Errorf("a removed value is kept in the change: %+v", got["cart.old"])
	}
	if c := change(t, `{"a":1}`, `{"a":1}`); len(c) != 0 {
		t.Error("no change, no entries")
	}
}

func TestDiffHandlesAnElementChangingKind(t *testing.T) {
	got := change(t, `{"a":{"x":1},"b":"text","c":[1]}`, `{"a":"flat","b":{"y":2},"c":{"k":1}}`)
	if got["a"].Op != "changed" || got["a"].Kind != "string" || got["a.x"].Op != "removed" {
		t.Errorf("an object became a text: %v", got)
	}
	if got["b"].Op != "changed" || got["b"].Kind != "object" || got["b.y"].Op != "added" {
		t.Errorf("a text became an object: %v", got)
	}
	if got["c"].Op != "changed" || got["c[0]"].Op != "removed" || got["c.k"].Op != "added" {
		t.Errorf("a list became an object: %v", got)
	}
	first, _ := Diff(nil, []byte(`{"a":{"b":1}}`))
	if CountOf(first) != (Counts{Added: 2}) {
		t.Errorf("a first version adds everything: %+v", CountOf(first))
	}
}

func version(t *testing.T, n int, prev, doc, by string, at int64) Version {
	t.Helper()
	ch, err := Diff([]byte(prev), []byte(doc))
	if err != nil {
		t.Fatal(err)
	}
	return Version{App: "catalog", Version: n, Doc: json.RawMessage(doc), CreatedBy: by, CreatedAt: at, Changes: ch, Counts: CountOf(ch)}
}

func TestProvenanceSaysWhereEachElementCameFromAndWhenItWasLastChanged(t *testing.T) {
	v1 := version(t, 1, ``, `{"cart":{"max":10},"theme":"blue"}`, "ada", 100)
	v2 := version(t, 2, `{"cart":{"max":10},"theme":"blue"}`, `{"cart":{"max":12},"theme":"blue","ship":{"free":50}}`, "bo", 200)
	v3 := version(t, 3, `{"cart":{"max":12},"theme":"blue","ship":{"free":50}}`, `{"cart":{"max":12},"ship":{"free":60}}`, "cy", 300)
	v4 := version(t, 4, `{"cart":{"max":12},"ship":{"free":60}}`, `{"cart":{"max":12},"theme":"green","ship":{"free":60}}`, "ada", 400)
	all := []Version{v4, v1, v3, v2} // any order

	p := Provenance(all, 4)
	if g := p["cart.max"]; g.IntroducedIn != 1 || g.IntroducedBy != "ada" || g.IntroducedAt != 100 || g.UpdatedIn != 2 || g.UpdatedBy != "bo" || g.UpdatedAt != 200 || g.Updates != 1 {
		t.Errorf("cart.max: %+v", g)
	}
	if g := p["ship.free"]; g.IntroducedIn != 2 || g.IntroducedBy != "bo" || g.UpdatedIn != 3 || g.UpdatedBy != "cy" || g.Updates != 1 {
		t.Errorf("ship.free: %+v", g)
	}
	if g := p["theme"]; g.IntroducedIn != 4 || g.UpdatedIn != 4 || g.Updates != 0 {
		t.Errorf("theme was removed in 3 and added again in 4, so it was introduced again: %+v", g)
	}
	if g := p["ship"]; g.IntroducedIn != 2 || g.UpdatedIn != 3 {
		t.Errorf("a container is updated when anything inside it is: %+v", g)
	}
	if g := p["cart"]; g.IntroducedIn != 1 || g.UpdatedIn != 2 {
		t.Errorf("cart: %+v", g)
	}
	if _, ok := p["cart.gone"]; ok {
		t.Error("only what is in the document")
	}
	// as of an earlier version
	p2 := Provenance(all, 2)
	if g := p2["theme"]; g.IntroducedIn != 1 || g.UpdatedIn != 1 {
		t.Errorf("as of version 2: %+v", g)
	}
	if _, ok := p2["ship.free"]; !ok || p2["ship.free"].UpdatedIn != 2 {
		t.Errorf("%+v", p2["ship.free"])
	}
	if len(Provenance(all, 0)) != 0 {
		t.Error("nothing before the first version")
	}
}

func TestAListItemRemovedFromTheEndIsGoneAndOneAddedIsIntroducedThen(t *testing.T) {
	v1 := version(t, 1, ``, `{"l":[1,2]}`, "ada", 1)
	v2 := version(t, 2, `{"l":[1,2]}`, `{"l":[1,2,3]}`, "bo", 2)
	v3 := version(t, 3, `{"l":[1,2,3]}`, `{"l":[1,9]}`, "cy", 3)
	p := Provenance([]Version{v1, v2, v3}, 3)
	if p["l[1]"].UpdatedIn != 3 || p["l[0]"].UpdatedIn != 1 || p["l[2]"].IntroducedIn != 0 {
		t.Errorf("%+v", p)
	}
	if p["l"].UpdatedIn != 3 || p["l"].IntroducedIn != 1 {
		t.Errorf("%+v", p["l"])
	}
}

func TestOnlyTheActiveVersionIsPublishedAndWithoutNames(t *testing.T) {
	c := Build(map[string]Active{"catalog": {Version: 3, Config: json.RawMessage(`{"cart":{"max":10}}`)}}, 9)
	b := string(c.Encode())
	if b != `{"version":9,"apps":{"catalog":{"version":3,"config":{"cart":{"max":10}}}}}` {
		t.Errorf("%s", b)
	}
	back, err := ParseConfig(c.Encode())
	if err != nil || back.Apps["catalog"].Version != 3 {
		t.Fatalf("%v", err)
	}
	if _, err := ParseConfig([]byte(`{"apps":{"Bad App":{"version":1,"config":{}}}}`)); err == nil {
		t.Error("a bad app is refused")
	}
	if _, err := ParseConfig([]byte(`{"apps":{"catalog":{"version":1,"config":{"password":"x"}}}}`)); err == nil {
		t.Error("a secret-looking key is refused when it is read too")
	}
	var st Store
	if a, v := st.ForApp("catalog"); a.Version != 0 || string(a.Config) != `{}` || v != 0 {
		t.Error("nothing yet is an empty document")
	}
	st.Set(c)
	if a, v := st.ForApp("catalog"); a.Version != 3 || v != 9 {
		t.Error("published")
	}
	if a, _ := st.ForApp("shell"); a.Version != 0 || string(a.Config) != `{}` {
		t.Error("an app with no active version gets an empty document")
	}
}

func TestAScopeIsAMicroAppOrABackendServiceOfIt(t *testing.T) {
	if Scope("checkout", "") != "checkout" || Scope("checkout", "payments-api") != "checkout/payments-api" {
		t.Error("scope")
	}
	app, svc := SplitScope("checkout/payments-api")
	if app != "checkout" || svc != "payments-api" {
		t.Errorf("%q %q", app, svc)
	}
	if app, svc := SplitScope("checkout"); app != "checkout" || svc != "" {
		t.Errorf("%q %q", app, svc)
	}
	for scope, want := range map[string]bool{"checkout": true, "checkout/payments-api": true, "checkout/svc.v2:a_b-c": true, "Checkout": false, "checkout/": false, "checkout/bad name": false, "checkout/a/b": false, "/payments-api": false, "": false} {
		if got := ValidScope(scope); got != want {
			t.Errorf("%q: %v, want %v", scope, got, want)
		}
	}
}

func TestAPublishedSettingMayHaveBackendDocumentsAndRefusesABadScope(t *testing.T) {
	good := Build(map[string]Active{"checkout": {Version: 1, Config: json.RawMessage(`{"a":1}`)}, "checkout/payments-api": {Version: 2, Config: json.RawMessage(`{"timeoutMs":2000}`)}}, 5)
	c, err := ParseConfig(good.Encode())
	if err != nil {
		t.Fatal(err)
	}
	st := &Store{}
	st.Set(c)
	if a, _ := st.ForService("checkout", "payments-api"); a.Version != 2 {
		t.Errorf("%+v", a)
	}
	if a, _ := st.ForApp("checkout"); a.Version != 1 {
		t.Errorf("the browser document is its own: %+v", a)
	}
	if a, _ := st.ForService("checkout", "other-api"); a.Version != 0 || string(a.Config) != "{}" {
		t.Errorf("a backend with nothing published: %+v", a)
	}
	bad := Build(map[string]Active{"checkout/bad name": {Version: 1, Config: json.RawMessage(`{}`)}}, 5)
	if _, err := ParseConfig(bad.Encode()); err == nil {
		t.Error("a bad scope is refused")
	}
}

func TestChannelScopes(t *testing.T) {
	for scope, ok := range map[string]bool{
		"checkout": true, "checkout@green": true, "checkout/payments-api": true, "checkout/payments-api@blue-2": true,
		"checkout@stable": false, "checkout@": false, "checkout@Green": false, "checkout@a@b": false, "checkout@1x": false, "@green": false, "Checkout@green": false,
	} {
		if got := ValidScope(scope); got != ok {
			t.Errorf("ValidScope(%q) = %v, want %v", scope, got, ok)
		}
	}
	if InChannel("checkout", "green") != "checkout@green" || InChannel("checkout/payments-api", "") != "checkout/payments-api" || InChannel("checkout", Stable) != "checkout" {
		t.Error("InChannel")
	}
	if b, c := SplitChannel("checkout/payments-api@green"); b != "checkout/payments-api" || c != "green" {
		t.Errorf("SplitChannel = %q %q", b, c)
	}
	if app, svc := SplitScope("checkout/payments-api@green"); app != "checkout" || svc != "payments-api" {
		t.Errorf("SplitScope = %q %q", app, svc)
	}
	if app, svc := SplitScope("checkout@green"); app != "checkout" || svc != "" {
		t.Errorf("SplitScope browser = %q %q", app, svc)
	}
}

func TestJourneySection(t *testing.T) {
	good := `{"journey": {"requestHeaders": {"X-Release": "green"}, "apiBaseUrl": "https://green.api.example.com"}, "cart": {"max": 3}}`
	if err := Validate([]byte(good)); err != nil {
		t.Fatalf("good document refused: %v", err)
	}
	for name, doc := range map[string]string{
		"not an object":    `{"journey": 3}`,
		"unknown key":      `{"journey": {"redirect": "x"}}`,
		"authorization":    `{"journey": {"requestHeaders": {"Authorization": "Bearer x"}}}`,
		"cookie":           `{"journey": {"requestHeaders": {"Cookie": "a=b"}}}`,
		"journey's own":    `{"journey": {"requestHeaders": {"X-Journey-Key": "k"}}}`,
		"too many":         `{"journey": {"requestHeaders": {"X-A":"1","X-B":"1","X-C":"1","X-D":"1","X-E":"1","X-F":"1"}}}`,
		"newline in value": `{"journey": {"requestHeaders": {"X-Release": "a\nb"}}}`,
		"number as value":  `{"journey": {"requestHeaders": {"X-Release": 1}}}`,
		"plain http api":   `{"journey": {"apiBaseUrl": "http://api.example.com"}}`,
		"javascript url":   `{"journey": {"apiBaseUrl": "javascript:alert(1)"}}`,
		"url with a quote": `{"journey": {"apiBaseUrl": "https://a.example.com/\"x"}}`,
	} {
		if Validate([]byte(doc)) == nil {
			t.Errorf("%s: %s was accepted", name, doc)
		}
	}
	if err := Validate([]byte(`{"journey": {"apiBaseUrl": "http://localhost:5191"}}`)); err != nil {
		t.Errorf("localhost for development refused: %v", err)
	}
}

func TestEnvironmentScopes(t *testing.T) {
	for scope, ok := range map[string]bool{
		"checkout~staging": true, "checkout@preview~staging": true, "checkout/payments-api~dev": true, "checkout/payments-api@preview~staging": true, "checkout~qa-2": true,
		"checkout~production": false, "checkout~": false, "checkout~Staging": false, "checkout~a~b": false, "checkout~st/aging": false, "checkout~staging@preview": false,
		"~staging": false, "checkout@~staging": false, "checkout@stable~staging": false,
	} {
		if got := ValidScope(scope); got != ok {
			t.Errorf("ValidScope(%q) = %v, want %v", scope, got, ok)
		}
	}
	// the environment goes last, whatever order the pieces are put on in
	scope := InEnv(InChannel(Scope("checkout", "payments-api"), "preview"), "staging")
	if scope != "checkout/payments-api@preview~staging" || !ValidScope(scope) {
		t.Fatalf("scope = %q", scope)
	}
	if InChannel("checkout~staging", "preview") != "checkout@preview~staging" || InChannel("checkout~staging", Stable) != "checkout~staging" {
		t.Error("a channel is put in front of the environment, and stable adds nothing")
	}
	if b, _ := SplitChannel("checkout@preview~staging"); b != "checkout~staging" {
		t.Error("taking the channel off keeps the environment")
	}
	if InEnv("checkout@preview", "production") != "checkout@preview" || InEnv("checkout", "") != "checkout" {
		t.Error("production has no suffix")
	}
	if b, e := SplitEnv(scope); b != "checkout/payments-api@preview" || e != "staging" {
		t.Errorf("SplitEnv = %q %q", b, e)
	}
	if b, e := SplitEnv("checkout@preview"); b != "checkout@preview" || e != Production {
		t.Errorf("SplitEnv with none = %q %q", b, e)
	}
	if b, c := SplitChannel(scope); b != "checkout/payments-api~staging" || c != "preview" {
		t.Errorf("SplitChannel = %q %q", b, c)
	}
	if b, c := SplitChannel("checkout~staging"); b != "checkout~staging" || c != Stable {
		t.Errorf("SplitChannel with no channel = %q %q", b, c)
	}
	if app, svc := SplitScope(scope); app != "checkout" || svc != "payments-api" {
		t.Errorf("SplitScope = %q %q", app, svc)
	}
	if app, svc := SplitScope("checkout~staging"); app != "checkout" || svc != "" {
		t.Errorf("SplitScope browser = %q %q", app, svc)
	}
	if !ValidEnv("") || !ValidEnv("production") || !ValidEnv("qa-2") || ValidEnv("Prod") || ValidEnv("a b") {
		t.Error("ValidEnv")
	}
	// what is published reads back, and the store keeps each environment's document apart
	c := Build(map[string]Active{"checkout": {Version: 3, Config: json.RawMessage(`{"a":1}`)}, "checkout~staging": {Version: 1, Config: json.RawMessage(`{"a":2}`)}}, 4)
	back, err := ParseConfig(c.Encode())
	if err != nil {
		t.Fatal(err)
	}
	var st Store
	st.Set(back)
	if a, _ := st.ForApp("checkout"); a.Version != 3 {
		t.Errorf("production: %+v", a)
	}
	if a, _ := st.ForApp(InEnv("checkout", "staging")); a.Version != 1 || string(a.Config) != `{"a":2}` {
		t.Errorf("staging: %+v", a)
	}
	if a, _ := st.ForApp(InEnv("checkout", "dev")); a.Version != 0 || string(a.Config) != `{}` {
		t.Errorf("an environment with nothing serves nothing: %+v", a)
	}
	if _, err := ParseConfig([]byte(`{"apps":{"checkout~production":{"version":1,"config":{}}}}`)); err == nil {
		t.Error("~production was accepted in a published setting")
	}
}

func TestNamedScopes(t *testing.T) {
	for scope, ok := range map[string]bool{
		"checkout": true, "checkout:limits": true, "checkout:limits@preview": true, "checkout:limits~staging": true, "checkout:limits@preview~staging": true,
		"checkout:ui-theme2": true, "checkout/payments-api": true, "checkout/payments-api@preview~staging": true,
		"checkout:default": false, "checkout:": false, "checkout:Limits": false, "checkout:-x": false, "checkout:limits/payments-api": false,
		"checkout:limits:more": false, ":limits": false, "checkout:" + strings.Repeat("a", 41): false,
	} {
		if got := ValidScope(scope); got != ok {
			t.Errorf("ValidScope(%q) = %v, want %v", scope, got, ok)
		}
	}
	for _, c := range []struct{ scope, name, want string }{
		{"checkout", "limits", "checkout:limits"},
		{"checkout@preview", "limits", "checkout:limits@preview"},
		{"checkout~staging", "limits", "checkout:limits~staging"},
		{"checkout@preview~staging", "limits", "checkout:limits@preview~staging"},
		{"checkout", "default", "checkout"},
		{"checkout", "", "checkout"},
		{"checkout/payments-api", "limits", "checkout/payments-api"}, // a backend has no names
	} {
		if got := InName(c.scope, c.name); got != c.want {
			t.Errorf("InName(%q, %q) = %q, want %q", c.scope, c.name, got, c.want)
		}
	}
	// the helpers agree with one another on a full scope
	full := InEnv(InChannel(InName("checkout", "limits"), "preview"), "staging")
	if full != "checkout:limits@preview~staging" {
		t.Fatalf("built %q", full)
	}
	if base, name := SplitName(full); base != "checkout@preview~staging" || name != "limits" {
		t.Errorf("SplitName = %q %q", base, name)
	}
	if base, ch := SplitChannel(full); base != "checkout:limits~staging" || ch != "preview" {
		t.Errorf("SplitChannel = %q %q", base, ch)
	}
	if base, env := SplitEnv(full); base != "checkout:limits@preview" || env != "staging" {
		t.Errorf("SplitEnv = %q %q", base, env)
	}
	if app, svc := SplitScope(full); app != "checkout" || svc != "" {
		t.Errorf("SplitScope = %q %q", app, svc)
	}
	if base, name := SplitName("checkout/payments-api@preview"); base != "checkout/payments-api@preview" || name != DefaultName {
		t.Errorf("a scope with no name: %q %q", base, name)
	}
	if base, name := SplitName("checkout/payments-api:limits"); base != "checkout/payments-api:limits" || name != DefaultName {
		t.Errorf("a colon after a slash belongs to the service name: %q %q", base, name)
	}
	if base, name := SplitName("checkout"); base != "checkout" || name != DefaultName {
		t.Errorf("the default: %q %q", base, name)
	}
	if !ValidName("") || !ValidName("default") || !ValidName("limits") || ValidName("Limits") || ValidName("a b") {
		t.Error("ValidName")
	}
}

func TestStoreNamedConfigurationsPerChannelAndEnvironment(t *testing.T) {
	doc := func(s string) json.RawMessage { return json.RawMessage(s) }
	var st Store
	if got := st.Named("checkout", Stable, Production); len(got) != 0 {
		t.Errorf("an empty store: %v", got)
	}
	st.Set(Build(map[string]Active{
		"checkout":                      {Version: 3, Config: doc(`{"a":1}`)},
		"checkout:limits":               {Version: 2, Config: doc(`{"max":10}`)},
		"checkout:limits@preview":       {Version: 1, Config: doc(`{"max":20}`)},
		"checkout:ui-theme":             {Version: 1, Config: doc(`{"c":"red"}`)},
		"checkout:limits~staging":       {Version: 5, Config: doc(`{"max":99}`)},
		"checkout/payments-api":         {Version: 1, Config: doc(`{"pool":5}`)},
		"checkout:only-preview@preview": {Version: 1, Config: doc(`{"x":1}`)},
		"catalog:limits":                {Version: 1, Config: doc(`{"other":true}`)},
	}, 1))
	got := st.Named("checkout", Stable, Production)
	if len(got) != 2 || got["limits"].Version != 2 || got["ui-theme"].Version != 1 {
		t.Errorf("stable in production: %v", got)
	}
	got = st.Named("checkout", "preview", Production)
	if got["limits"].Version != 1 || got["ui-theme"].Version != 1 || got["only-preview"].Version != 1 || len(got) != 3 {
		t.Errorf("preview: its own document where it has one, the stable one otherwise: %v", got)
	}
	if _, ok := st.Named("checkout", Stable, Production)["only-preview"]; ok {
		t.Error("a configuration that exists only in a channel is not served on stable")
	}
	got = st.Named("checkout", Stable, "staging")
	if len(got) != 1 || got["limits"].Version != 5 {
		t.Errorf("staging has its own and only its own: %v", got)
	}
	if got := st.Named("checkout", Stable, "dev"); len(got) != 0 {
		t.Errorf("an environment with nothing serves nothing: %v", got)
	}
	// the published form reads back
	back, err := ParseConfig(Build(map[string]Active{"checkout:limits@preview~staging": {Version: 1, Config: doc(`{}`)}}, 2).Encode())
	if err != nil || back.Apps["checkout:limits@preview~staging"].Version != 1 {
		t.Errorf("round trip: %v %v", back, err)
	}
	if _, err := ParseConfig([]byte(`{"apps":{"checkout:default":{"version":1,"config":{}}}}`)); err == nil {
		t.Error(":default must not be accepted in a published scope")
	}
}
