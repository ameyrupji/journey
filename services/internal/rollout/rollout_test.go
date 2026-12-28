package rollout

import (
	"fmt"
	"testing"
)

func green(v string) Release { return Release{Version: v, Channel: "green"} }

func TestResolveOrder(t *testing.T) {
	r := Rules{
		Default: Release{Version: "1.1.0"},
		Users:   map[string]Release{"jane.doe": green("1.2.0")},
		Percent: &Percent{Value: 100, Release: Release{Version: "1.2.0", Channel: "canary"}},
	}
	if rel, why := r.Resolve("catalog", "prod", "Jane.Doe"); why != ReasonUser || rel != green("1.2.0") {
		t.Errorf("a named user (any case) gets their release: %v %s", rel, why)
	}
	if rel, why := r.Resolve("catalog", "prod", "someone"); why != ReasonPercent || rel.Channel != "canary" {
		t.Errorf("everyone else is inside 100%%: %v %s", rel, why)
	}
	r.Percent.Value = 0
	if rel, why := r.Resolve("catalog", "prod", "someone"); why != ReasonDefault || rel.Version != "1.1.0" || rel.Channel != "stable" {
		t.Errorf("0%% means the default, on stable: %v %s", rel, why)
	}
	if _, why := r.Resolve("catalog", "prod", ""); why != ReasonDefault {
		t.Error("nobody signed in gets the default")
	}
}

func TestPercentIsStableAndRoughlyFair(t *testing.T) {
	r := Rules{Percent: &Percent{Value: 20, Release: green("2.0.0")}}
	in := 0
	for i := 0; i < 5000; i++ {
		u := fmt.Sprintf("user%d", i)
		a, _ := r.Resolve("catalog", "prod", u)
		b, _ := r.Resolve("catalog", "prod", u)
		if a != b {
			t.Fatal("the same person landed on both sides")
		}
		if a.Channel == "green" {
			in++
		}
	}
	if in < 800 || in > 1200 {
		t.Errorf("20%% of 5000 should be near 1000, got %d", in)
	}
	// raising the share only adds people: nobody who was in falls out
	hi := Rules{Percent: &Percent{Value: 40, Release: green("2.0.0")}}
	for i := 0; i < 5000; i++ {
		u := fmt.Sprintf("user%d", i)
		if a, _ := r.Resolve("catalog", "prod", u); a.Channel == "green" {
			if b, _ := hi.Resolve("catalog", "prod", u); b.Channel != "green" {
				t.Fatalf("%s was in at 20%% and out at 40%%", u)
			}
		}
	}
	// another app or environment buckets differently
	other := 0
	for i := 0; i < 5000; i++ {
		u := fmt.Sprintf("user%d", i)
		a, _ := r.Resolve("catalog", "prod", u)
		b, _ := r.Resolve("checkout", "prod", u)
		if a != b {
			other++
		}
	}
	if other == 0 {
		t.Error("two apps get the same people")
	}
}

func TestNormalize(t *testing.T) {
	n, err := Rules{Default: Release{Version: "1.1.0"}, Users: map[string]Release{" Jane.Doe ": {Version: "1.2.0", Channel: "green"}}, Percent: &Percent{Value: 0}}.Normalize()
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := n.Users["jane.doe"]; !ok || n.Default.Channel != "stable" || n.Percent != nil {
		t.Errorf("not normalised: %+v", n)
	}
	for name, r := range map[string]Rules{
		"bad version":  {Default: Release{Version: "1 2"}},
		"bad channel":  {Default: Release{Channel: "Green!"}},
		"bad user":     {Users: map[string]Release{"bad name": {}}},
		"bad percent":  {Percent: &Percent{Value: 101}},
		"bad pct rel":  {Percent: &Percent{Value: 5, Release: Release{Channel: "X"}}},
		"empty user":   {Users: map[string]Release{"": {}}},
		"user version": {Users: map[string]Release{"jane": {Version: "<script>"}}},
	} {
		if _, err := r.Normalize(); err == nil {
			t.Errorf("%s was accepted", name)
		}
	}
	many := Rules{Users: map[string]Release{}}
	for i := 0; i <= MaxUsers; i++ {
		many.Users[fmt.Sprintf("u%d", i)] = Release{}
	}
	if _, err := many.Normalize(); err == nil {
		t.Error("too many users accepted")
	}
}

func TestNarrows(t *testing.T) {
	base := Rules{Default: Release{Version: "1.1.0"}, Users: map[string]Release{"a": green("1.2.0"), "b": green("1.2.0")}, Percent: &Percent{Value: 10, Release: green("1.2.0")}}
	cases := map[string]struct {
		next Rules
		want bool
	}{
		"the same":              {base, true},
		"a user removed":        {Rules{Default: base.Default, Users: map[string]Release{"a": green("1.2.0")}, Percent: base.Percent}, true},
		"percentage lowered":    {Rules{Default: base.Default, Users: base.Users, Percent: &Percent{Value: 5, Release: green("1.2.0")}}, true},
		"percentage removed":    {Rules{Default: base.Default, Users: base.Users}, true},
		"a user added":          {Rules{Default: base.Default, Users: map[string]Release{"a": green("1.2.0"), "b": green("1.2.0"), "c": green("1.2.0")}, Percent: base.Percent}, false},
		"a user moved":          {Rules{Default: base.Default, Users: map[string]Release{"a": green("1.3.0"), "b": green("1.2.0")}, Percent: base.Percent}, false},
		"percentage raised":     {Rules{Default: base.Default, Users: base.Users, Percent: &Percent{Value: 11, Release: green("1.2.0")}}, false},
		"percentage re-aimed":   {Rules{Default: base.Default, Users: base.Users, Percent: &Percent{Value: 10, Release: green("1.3.0")}}, false},
		"default changed":       {Rules{Default: Release{Version: "1.2.0"}, Users: base.Users, Percent: base.Percent}, false},
		"everyone back to base": {Rules{Default: base.Default}, true},
	}
	for name, c := range cases {
		if got := Narrows(base, c.next); got != c.want {
			t.Errorf("%s: Narrows = %v, want %v", name, got, c.want)
		}
	}
	// from nothing, naming anyone widens
	if Narrows(Rules{}, Rules{Users: map[string]Release{"a": green("1")}}) {
		t.Error("the first named user is not a narrowing")
	}
	if !Narrows(Rules{}, Rules{}) {
		t.Error("no change is not a widening")
	}
}

func TestApprovalWithOneApprover(t *testing.T) {
	r := &Record{App: "catalog", Env: "prod", Active: Rules{Default: Release{Version: "1.1.0"}}}
	widen := Rules{Default: Release{Version: "1.1.0"}, Users: map[string]Release{"jane": green("1.2.0")}}
	if r.Propose(widen, "admin", "try it", 100) {
		t.Fatal("a widening took effect without approval")
	}
	if r.Pending == nil || r.Pending.By != "admin" || len(r.Active.Users) != 0 {
		t.Fatalf("pending not recorded: %+v", r)
	}
	if _, err := (&Record{}).Approve("x", 1); err != ErrNothingPending {
		t.Errorf("approving nothing: %v", err)
	}
	done, err := r.Approve("admin", 101) // the proposer may approve while one approval is needed (testing)
	if err != nil || !done || r.Pending != nil || r.Active.Users["jane"] != green("1.2.0") || r.ActiveBy != "admin" || r.ActiveAt != 101 {
		t.Fatalf("self-approval with one approver: done=%v err=%v %+v", done, err, r)
	}
	if r.Previous == nil || len(r.Previous.Users) != 0 {
		t.Error("the rules before the change were not kept")
	}
	// narrowing is immediate, no approval
	if !r.Propose(Rules{Default: Release{Version: "1.1.0"}}, "admin", "", 102) || len(r.Active.Users) != 0 || r.Pending != nil {
		t.Errorf("a narrowing waited: %+v", r)
	}
}

func TestTwoPersonRule(t *testing.T) {
	r := &Record{Required: 2, Active: Rules{}}
	widen := Rules{Percent: &Percent{Value: 5, Release: green("2.0.0")}}
	r.Propose(widen, "ann", "", 1)
	if done, _ := r.Approve("ann", 2); done || r.Pending == nil {
		t.Fatal("the proposer's own yes was enough for the two-person rule")
	}
	if _, err := r.Approve("ann", 3); err != ErrAlreadyDone {
		t.Errorf("approving twice: %v", err)
	}
	if done, err := r.Approve("bob", 4); err != nil || !done || r.Active.Percent == nil || r.Active.Percent.Value != 5 || r.ActiveBy != "ann" {
		t.Fatalf("a second person should complete it: done=%v err=%v %+v", done, err, r)
	}
	// three people: two others are needed
	r3 := &Record{Required: 3}
	r3.Propose(widen, "ann", "", 1)
	r3.Approve("bob", 2)
	if r3.Pending == nil {
		t.Fatal("two people were enough for three")
	}
	if done, _ := r3.Approve("cy", 3); !done {
		t.Error("three people were not enough for three")
	}
}

func TestRejectAndRollback(t *testing.T) {
	r := &Record{Active: Rules{Default: Release{Version: "1.0.0"}}}
	if err := r.Reject(); err != ErrNothingPending {
		t.Errorf("reject nothing: %v", err)
	}
	r.Propose(Rules{Default: Release{Version: "2.0.0"}}, "ann", "", 1)
	if err := r.Reject(); err != nil || r.Pending != nil || r.Active.Default.Version != "1.0.0" {
		t.Fatalf("reject: %v %+v", err, r)
	}
	if err := r.Rollback("ann", 2); err != ErrNoPrevious {
		t.Errorf("rollback with nothing before: %v", err)
	}
	r.Propose(Rules{Default: Release{Version: "2.0.0"}}, "ann", "", 3)
	r.Approve("ann", 4)
	r.Propose(Rules{Default: Release{Version: "3.0.0"}}, "ann", "", 5) // waiting
	if err := r.Rollback("bob", 6); err != nil || r.Active.Default.Version != "1.0.0" || r.Pending != nil || r.ActiveBy != "bob" {
		t.Fatalf("rollback goes back at once and drops what was waiting: %v %+v", err, r)
	}
	if r.Previous == nil || r.Previous.Default.Version != "2.0.0" {
		t.Error("rolling back should let you roll forward again")
	}
}

func TestPublishedConfigRoundTripAndStore(t *testing.T) {
	c := &Config{Version: 5, Rules: map[string]Rules{RuleKey("catalog", "prod"): {Default: Release{Version: "1.1.0"}, Users: map[string]Release{"Jane": green("1.2.0")}}}}
	back, err := ParseConfig(c.Encode())
	if err != nil {
		t.Fatal(err)
	}
	var st Store
	if rel, why := st.Resolve("catalog", "prod", "jane"); why != ReasonDefault || rel.Channel != "stable" || rel.Version != "" {
		t.Errorf("an empty store: %v %s", rel, why)
	}
	st.Set(back)
	if rel, why := st.Resolve("catalog", "prod", "JANE"); why != ReasonUser || rel != green("1.2.0") {
		t.Errorf("named user: %v %s", rel, why)
	}
	if rel, _ := st.Resolve("catalog", "staging", "jane"); rel.Channel != "stable" {
		t.Error("rules for prod applied in staging")
	}
	if _, err := ParseConfig([]byte(`{"rules":{"bad key":{}}}`)); err == nil {
		t.Error("a bad key was accepted")
	}
	if _, err := ParseConfig([]byte(`{"rules":{"catalog|prod":{"default":{"channel":"NOPE"}}}}`)); err == nil {
		t.Error("a bad channel was accepted")
	}
}

func TestEveryActivationIsAVersion(t *testing.T) {
	r := &Record{Active: Rules{}}
	if r.Version != 0 || len(r.Versions) != 0 {
		t.Fatal("a new record has no versions")
	}
	r.Propose(Rules{Default: Release{Version: "1.0.0"}}, "ann", "first", 10)
	r.Approve("ann", 11) // 1: approved
	r.Propose(Rules{Default: Release{Version: "1.1.0"}, Users: map[string]Release{"jane": green("1.2.0")}}, "ann", "second", 20)
	r.Approve("bob", 21)                                                        // 2: approved, by bob (one person is enough)
	r.Propose(Rules{Default: Release{Version: "1.1.0"}}, "ann", "jane out", 30) // 3: narrowed, at once
	if err := r.Rollback("cy", 40); err != nil {                                // 4: rolled back to the rules of version 2
		t.Fatal(err)
	}
	if r.Version != 4 || len(r.Versions) != 4 {
		t.Fatalf("version %d, %d kept", r.Version, len(r.Versions))
	}
	want := []struct {
		n   int
		via string
		by  string
	}{{4, ViaRolledBack, "cy"}, {3, ViaNarrowed, "ann"}, {2, ViaApproved, "ann"}, {1, ViaApproved, "ann"}}
	for i, w := range want {
		v := r.Versions[i]
		if v.Version != w.n || v.Via != w.via || v.By != w.by {
			t.Errorf("versions[%d] = %+v, want %+v", i, v, w)
		}
	}
	if r.Versions[2].Note != "second" || len(r.Versions[2].ApprovedBy) != 1 || r.Versions[2].ApprovedBy[0] != "bob" {
		t.Errorf("who approved and the note: %+v", r.Versions[2])
	}
	if r.Versions[0].Again != 2 || len(r.Versions[0].Rules.Users) != 1 {
		t.Errorf("the rollback should say it put version 2 back: %+v", r.Versions[0])
	}
	if r.Active.Users["jane"] != green("1.2.0") || r.ActiveBy != "cy" {
		t.Errorf("the rules in force: %+v", r)
	}
}

func TestOnlyTheLastVersionsAreKept(t *testing.T) {
	r := &Record{}
	for i := 1; i <= MaxVersions+5; i++ {
		r.Propose(Rules{Default: Release{Version: fmt.Sprintf("1.%d.0", i)}}, "ann", "", int64(i))
		r.Approve("ann", int64(i))
	}
	if r.Version != MaxVersions+5 || len(r.Versions) != MaxVersions || r.Versions[0].Version != MaxVersions+5 || r.Versions[MaxVersions-1].Version != 6 {
		t.Errorf("version %d, %d kept, from %d to %d", r.Version, len(r.Versions), r.Versions[0].Version, r.Versions[len(r.Versions)-1].Version)
	}
}

func TestARecordMadeBeforeVersionsGetsAFirstOne(t *testing.T) {
	r := &Record{Active: Rules{Default: Release{Version: "1.1.0"}}, ActiveAt: 50, ActiveBy: "ann"}
	r.EnsureVersions()
	if r.Version != 1 || len(r.Versions) != 1 || r.Versions[0].At != 50 || r.Versions[0].By != "ann" || r.Versions[0].Rules.Default.Version != "1.1.0" {
		t.Fatalf("%+v", r)
	}
	r.EnsureVersions() // does it once
	if len(r.Versions) != 1 {
		t.Error("it added a second version")
	}
	empty := &Record{}
	empty.EnsureVersions()
	if empty.Version != 0 || len(empty.Versions) != 0 {
		t.Error("a record with no rules in force has no versions")
	}
}

func TestUseAnEarlierVersionAgain(t *testing.T) {
	r := &Record{}
	one := Rules{Default: Release{Version: "1.0.0"}}
	two := Rules{Default: Release{Version: "1.0.0"}, Users: map[string]Release{"jane": green("1.2.0"), "raj": green("1.2.0")}}
	three := Rules{Default: Release{Version: "1.0.0"}, Users: map[string]Release{"jane": green("1.2.0")}}
	for _, rules := range []Rules{one, two} {
		r.Propose(rules, "ann", "", 1)
		r.Approve("ann", 2)
	}
	r.Propose(three, "ann", "", 3) // narrows: version 3 in force at once
	if _, err := r.UseVersion(9, "ann", "", 4); err != ErrNoVersion {
		t.Errorf("an unknown version: %v", err)
	}
	if _, err := r.UseVersion(3, "ann", "", 4); err != ErrSameRules {
		t.Errorf("the version in force: %v", err)
	}
	// version 2 has one more person than version 3: that widens, so it waits for approval
	if done, err := r.UseVersion(2, "ann", "back to the bigger group", 5); err != nil || done || r.Pending == nil || r.Pending.Again != 2 || r.Pending.Note != "back to the bigger group" {
		t.Fatalf("a widening waits: done=%v err=%v %+v", done, err, r.Pending)
	}
	if done, _ := r.Approve("ann", 6); !done || r.Version != 4 || r.Versions[0].Again != 2 || r.Versions[0].Via != ViaApproved || !Same(r.Active, two) {
		t.Fatalf("approving it makes version 4, which says it put version 2 back: %+v", r.Versions[0])
	}
	// version 1 has nobody named: going back to it only narrows, so it is at once
	if done, err := r.UseVersion(1, "ann", "", 7); err != nil || !done || r.Version != 5 || r.Versions[0].Via != ViaNarrowed || r.Versions[0].Again != 1 || !Same(r.Active, one) {
		t.Fatalf("a narrowing is at once: done=%v err=%v %+v", done, err, r.Versions[0])
	}
}
