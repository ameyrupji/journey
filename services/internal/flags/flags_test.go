package flags

import (
	"fmt"
	"strings"
	"testing"
)

func buyButton() Flag {
	return Flag{App: "catalog", Key: "buy-button", Name: "Buy button", Enabled: true, Rollout: 80, Default: "control", Variants: []Variant{{"control", 50}, {"green", 30}, {"big", 20}}}
}

// These vectors are copied into the SDK's tests (web/sdk/test/flags.test.ts): both sides must give the same answer for the same session.
func TestSharedVectorsWithTheSDK(t *testing.T) {
	if Hash("a") != 3826002220 || Hash("journey") != 3464291987 || Hash("") != 2166136261 {
		t.Fatal("the hash is FNV-1a, 32 bits")
	}
	type want struct {
		session, variant string
		exposed          bool
		experiment       string
	}
	plain := []want{{"s-1", "control", false, ""}, {"s-2", "green", true, ""}, {"s-3", "control", true, ""}, {"s-6", "green", true, ""}, {"s-7", "big", true, ""}, {"s-8", "control", true, ""}}
	for _, w := range plain {
		if r := Evaluate(Live{Flag: buyButton()}, w.session); r.Variant != w.variant || r.Exposed != w.exposed {
			t.Errorf("%s: %+v want %+v", w.session, r, w)
		}
	}
	layered := Live{Flag: buyButton(), Experiment: &LiveExp{ID: "exp1", Layer: "L", Start: 2000, Width: 5000}}
	for _, w := range []want{{"s-1", "control", false, ""}, {"s-2", "green", true, "exp1"}, {"s-3", "control", false, ""}, {"s-6", "green", true, "exp1"}, {"s-7", "control", false, ""}} {
		if r := Evaluate(layered, w.session); r.Variant != w.variant || r.Exposed != w.exposed || r.Experiment != w.experiment {
			t.Errorf("layered %s: %+v want %+v", w.session, r, w)
		}
	}
}

func TestAnOffFlagServesTheDefaultAndExposesNobody(t *testing.T) {
	f := buyButton()
	f.Enabled = false
	for i := 0; i < 200; i++ {
		if r := Evaluate(Live{Flag: f}, fmt.Sprint("s", i)); r.Variant != "control" || r.Exposed {
			t.Fatalf("%+v", r)
		}
	}
	if r := Evaluate(Live{Flag: buyButton()}, ""); r.Exposed {
		t.Error("no session, no exposure")
	}
}

func TestTheVariantIsStickyAndFollowsTheWeights(t *testing.T) {
	f := buyButton()
	f.Rollout = 100
	counts := map[string]int{}
	for i := 0; i < 30000; i++ {
		s := fmt.Sprintf("session-%d", i)
		a, b := Evaluate(Live{Flag: f}, s), Evaluate(Live{Flag: f}, s)
		if a != b {
			t.Fatal("the same session must always get the same variant")
		}
		counts[a.Variant]++
	}
	for k, want := range map[string]float64{"control": 0.5, "green": 0.3, "big": 0.2} {
		got := float64(counts[k]) / 30000
		if got < want-0.02 || got > want+0.02 {
			t.Errorf("%s got %.3f want about %.2f", k, got, want)
		}
	}
}

func TestRolloutLimitsWhoIsExposedAndTheRestGetTheDefault(t *testing.T) {
	f := buyButton()
	f.Rollout = 25
	exposed := 0
	for i := 0; i < 20000; i++ {
		r := Evaluate(Live{Flag: f}, fmt.Sprint("r", i))
		if r.Exposed {
			exposed++
		} else if r.Variant != "control" {
			t.Fatal("outside the rollout means the default")
		}
	}
	if share := float64(exposed) / 20000; share < 0.23 || share > 0.27 {
		t.Errorf("exposed %.3f want about 0.25", share)
	}
	f.Rollout = 0
	if Evaluate(Live{Flag: f}, "x").Exposed {
		t.Error("0% exposes nobody")
	}
}

func TestExperimentsOfALayerNeverOverlapAndEachGetsItsShare(t *testing.T) {
	fa, fb := buyButton(), buyButton()
	fa.Key, fb.Key = "a", "b"
	fa.Rollout, fb.Rollout = 100, 100
	a := Live{Flag: fa, Experiment: &LiveExp{ID: "ea", Layer: "checkout", Start: 0, Width: 4000}}
	b := Live{Flag: fb, Experiment: &LiveExp{ID: "eb", Layer: "checkout", Start: 4000, Width: 3000}}
	var inA, inB int
	for i := 0; i < 30000; i++ {
		s := fmt.Sprint("L", i)
		ra, rb := Evaluate(a, s), Evaluate(b, s)
		if ra.Exposed && rb.Exposed {
			t.Fatalf("session %s is in both experiments of one layer", s)
		}
		if ra.Exposed {
			inA++
		}
		if rb.Exposed {
			inB++
		}
	}
	if fa, fb := float64(inA)/30000, float64(inB)/30000; fa < 0.38 || fa > 0.42 || fb < 0.28 || fb > 0.32 {
		t.Errorf("shares %.3f %.3f want about 0.40 and 0.30", fa, fb)
	}
}

func TestFreeStartFindsRoomNextToTheRunningExperiments(t *testing.T) {
	run := func(start int, traffic float64) Experiment {
		return Experiment{LayerStart: start, Traffic: traffic, Status: StatusRun}
	}
	if FreeStart(nil, 4000) != 0 {
		t.Error("an empty layer starts at 0")
	}
	if got := FreeStart([]Experiment{run(0, 40)}, 3000); got != 4000 {
		t.Errorf("after the first: %d", got)
	}
	if got := FreeStart([]Experiment{run(0, 20), run(5000, 50)}, 3000); got != 2000 {
		t.Errorf("the gap left by an experiment that ended is reused: %d", got)
	}
	if got := FreeStart([]Experiment{run(0, 70)}, 4000); got != -1 {
		t.Errorf("it does not fit: %d", got)
	}
}

func TestValidation(t *testing.T) {
	ok := buyButton()
	if err := ValidateFlag(ok); err != nil {
		t.Fatal(err)
	}
	bad := map[string]func(*Flag){
		"key":      func(f *Flag) { f.Key = "Buy Button" },
		"name":     func(f *Flag) { f.Name = " " },
		"rollout":  func(f *Flag) { f.Rollout = 101 },
		"one":      func(f *Flag) { f.Variants = f.Variants[:1] },
		"dup":      func(f *Flag) { f.Variants[1].Key = "control" },
		"weights":  func(f *Flag) { f.Variants = []Variant{{"a", 0}, {"b", 0}} },
		"negative": func(f *Flag) { f.Variants[0].Weight = -1 },
		"default":  func(f *Flag) { f.Default = "nope" },
		"many": func(f *Flag) {
			f.Variants = append(f.Variants, Variant{"d", 1}, Variant{"e", 1}, Variant{"f", 1}, Variant{"g", 1})
		},
		"app": func(f *Flag) { f.App = "Cat Alog" },
	}
	for name, mutate := range bad {
		f := buyButton()
		f.Variants = append([]Variant(nil), f.Variants...)
		mutate(&f)
		if ValidateFlag(f) == nil {
			t.Errorf("%s should be refused", name)
		}
	}
	e := Experiment{App: "catalog", ID: "e1", Name: "E", Flag: "buy-button", Goal: Goal{Event: "conversion", Direction: "up"}, Traffic: 50}
	if err := ValidateExperiment(e); err != nil {
		t.Fatal(err)
	}
	for name, mutate := range map[string]func(*Experiment){
		"goal":      func(x *Experiment) { x.Goal.Event = "a b" },
		"direction": func(x *Experiment) { x.Goal.Direction = "sideways" },
		"traffic":   func(x *Experiment) { x.Traffic = 0 },
		"over":      func(x *Experiment) { x.Traffic = 120 },
		"flag":      func(x *Experiment) { x.Flag = "" },
	} {
		x := e
		mutate(&x)
		if ValidateExperiment(x) == nil {
			t.Errorf("%s should be refused", name)
		}
	}
	if ValidateLayer(Layer{App: "catalog", ID: "L!", Name: "x"}) == nil || ValidateLayer(Layer{App: "catalog", ID: "l1", Name: "x"}) != nil {
		t.Error("layer ids")
	}
}

func TestBuildPublishesOnlyRunningExperimentsAndTheirSlices(t *testing.T) {
	fa, fb := buyButton(), buyButton()
	fb.Key = "other"
	ex := []Experiment{
		{App: "catalog", ID: "e1", Flag: "buy-button", Layer: "L", LayerStart: 3000, Traffic: 20, Status: StatusRun},
		{App: "catalog", ID: "e2", Flag: "other", Layer: "L", LayerStart: 0, Traffic: 20, Status: StatusEnded},
	}
	c := Build([]Flag{fa, fb}, ex, 7)
	live := c.Apps["catalog"]
	if len(live) != 2 || live[0].Flag.Key != "buy-button" || live[0].Experiment == nil || live[0].Experiment.Start != 3000 || live[0].Experiment.Width != 2000 || live[1].Experiment != nil {
		t.Fatalf("%+v", live)
	}
	back, err := Parse(c.Encode())
	if err != nil || back.Version != 7 || len(back.Apps["catalog"]) != 2 {
		t.Fatalf("%v %+v", err, back)
	}
	if _, err := Parse([]byte(`{"apps":{"Bad App":[]}}`)); err == nil || !strings.Contains(err.Error(), "bad app") {
		t.Errorf("a bad app is refused: %v", err)
	}
	var st Store
	if l, v := st.ForApp("catalog", ""); len(l) != 0 || v != 0 {
		t.Error("nothing is published yet")
	}
	st.Set(c)
	if l, v := st.ForApp("catalog", ""); len(l) != 2 || v != 7 {
		t.Error("published")
	}
}

func TestABrowserGetsOnlyWhatDecidesItsVariant(t *testing.T) {
	f := buyButton()
	f.Description, f.UpdatedBy, f.UpdatedAt = "A long description", "ada", 99
	ex := []Experiment{{App: "catalog", ID: "e1", Flag: "buy-button", Layer: "L", Traffic: 20, Status: StatusRun, Name: "Secret plan", Hypothesis: "private idea"}}
	b := string(Build([]Flag{f}, ex, 7).Encode())
	for _, leak := range []string{"ada", "A long description", "Buy button", "updatedBy", "updatedAt", `"app"`, "Secret plan", "private idea", "hypothesis"} {
		if strings.Contains(b, leak) {
			t.Errorf("%q is not for a browser: %s", leak, b)
		}
	}
	for _, need := range []string{`"key":"buy-button"`, `"enabled":true`, `"rollout":80`, `"default":"control"`, `"variants"`, `"experiment":{"id":"e1","layer":"L"`} {
		if !strings.Contains(b, need) {
			t.Errorf("a browser needs %s: %s", need, b)
		}
	}
	back, err := Parse([]byte(b))
	if err != nil {
		t.Fatal(err)
	}
	live := back.Apps["catalog"][0].Live("catalog")
	if r := Evaluate(live, "s-2"); r.Variant != Evaluate(Live{Flag: f, Experiment: &LiveExp{ID: "e1", Layer: "L", Width: 2000}}, "s-2").Variant {
		t.Error("the public form decides the same variant as the full one")
	}
}

func TestFlagsAreSeparatePerEnvironmentAndAnExperimentRunsOnTheFlagInEachOfThem(t *testing.T) {
	prod, stag, dev := buyButton(), buyButton(), buyButton()
	stag.Env, dev.Env = "staging", "dev"
	stag.Enabled = false
	other := buyButton()
	other.Key, other.Env = "only-in-staging", "staging"
	ex := []Experiment{{App: "catalog", ID: "e1", Flag: "buy-button", Layer: "L", LayerStart: 1000, Traffic: 10, Status: StatusRun}}
	c := Build([]Flag{prod, stag, dev, other}, ex, 9)
	b := string(c.Encode())
	for _, need := range []string{`"env":"production"`, `"env":"staging"`, `"env":"dev"`} {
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
	for _, env := range []string{"", "production", "staging", "dev"} {
		l, v := st.ForApp("catalog", env)
		if v != 9 || len(l) == 0 {
			t.Fatalf("%q: %d flags, version %d", env, len(l), v)
		}
		for _, x := range l {
			if x.Env != "" {
				t.Errorf("what ingest serves has no environment in it: %+v", x)
			}
			if x.Flag.Key == "buy-button" && (x.Experiment == nil || x.Experiment.ID != "e1" || x.Experiment.Start != 1000) {
				t.Errorf("the running experiment is attached to buy-button in %q: %+v", env, x)
			}
		}
	}
	if l, _ := st.ForApp("catalog", "production"); len(l) != 1 || l[0].Flag.Key != "buy-button" || !l[0].Flag.Enabled {
		t.Errorf("production has its own flags only: %+v", l)
	}
	if l, _ := st.ForApp("catalog", "staging"); len(l) != 2 || l[0].Flag.Key != "buy-button" || l[0].Flag.Enabled || l[1].Flag.Key != "only-in-staging" {
		t.Errorf("staging has its own flags and its own state: %+v", l)
	}
	if l, v := st.ForApp("catalog", "qa"); len(l) != 0 || v != 9 {
		t.Errorf("an environment with nothing serves nothing: %+v", l)
	}
	if l, _ := st.ForApp("billing", "staging"); len(l) != 0 {
		t.Error("another app has none")
	}
	// a published file from before environments existed has no env on its entries: they are production
	old, err := Parse([]byte(`{"version":3,"apps":{"catalog":[{"flag":{"key":"buy-button","enabled":true,"rollout":80,"default":"control","variants":[{"key":"control","weight":1},{"key":"green","weight":1}]}}]}}`))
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
	if _, err := Parse([]byte(`{"apps":{"catalog":[{"env":"Bad Env","flag":{"key":"buy-button","enabled":true,"rollout":80,"default":"control","variants":[{"key":"control","weight":1},{"key":"green","weight":1}]}}]}}`)); err == nil {
		t.Error("a bad environment is refused")
	}
}
