package main

import (
	"fmt"
	"testing"

	"journeyaws/services/internal/model"
)

// docsNewestFirst makes n sessions s000, s001, ... where a higher number started later; the list is newest first.
func docsNewestFirst(n int) []sessionDoc {
	out := make([]sessionDoc, 0, n)
	for i := n - 1; i >= 0; i-- {
		out = append(out, sessionDoc{SessionSummary: model.SessionSummary{SessionID: fmt.Sprintf("s%03d", i), StartedAt: int64(1000 + i)}})
	}
	return out
}

// fetcher is a stand-in for Mongo: the sessions after a point, newest first, at most n; it counts what it was asked for.
type fetcher struct {
	all   []sessionDoc
	calls int
	read  int
}

func (f *fetcher) fetch(after *sessionAfter, n int) ([]sessionDoc, error) {
	f.calls++
	var out []sessionDoc
	for _, d := range f.all {
		if after != nil && !(d.StartedAt < after.ts || (d.StartedAt == after.ts && d.SessionID < after.id)) {
			continue
		}
		out = append(out, d)
		if len(out) == n {
			break
		}
	}
	f.read += len(out)
	return out, nil
}

func ids(docs []sessionDoc) []string {
	out := make([]string, len(docs))
	for i, d := range docs {
		out[i] = d.SessionID
	}
	return out
}

func TestParseHasReadsTheFilterNamesAndRefusesOthers(t *testing.T) {
	h, ok := parseHas("errors, rage")
	if !ok || !h.errors || !h.rage || h.clicks || h.feedback {
		t.Errorf("%+v %v", h, ok)
	}
	if h, ok := parseHas(""); !ok || h != (sessionHas{}) {
		t.Errorf("nothing asked for: %+v %v", h, ok)
	}
	if _, ok := parseHas("errors,everything"); ok {
		t.Error("an unknown name is refused")
	}
	if !(sessionHas{clicks: true}).needsAnalytics() || (sessionHas{errors: true}).needsAnalytics() {
		t.Error("errors are on the session itself; the rest need the events")
	}
}

func TestAPageReadsOnlyWhatItNeedsAndPointsToTheNextOne(t *testing.T) {
	f := &fetcher{all: docsNewestFirst(25)}
	page, next, err := collectSessions(10, nil, 50, f.fetch, nil)
	if err != nil || len(page) != 10 || page[0].SessionID != "s024" || page[9].SessionID != "s015" {
		t.Fatalf("the ten newest: %v %v", ids(page), err)
	}
	if next == nil || next.id != "s015" {
		t.Fatalf("the next page starts after the last one shown: %+v", next)
	}
	if f.read != 11 {
		t.Errorf("one more than the page was read, to know there is more (not all 25): %d", f.read)
	}
	// following the pointer gives the next ten, then the last five, with no pointer
	page2, next2, _ := collectSessions(10, next, 50, f.fetch, nil)
	if len(page2) != 10 || page2[0].SessionID != "s014" || next2 == nil {
		t.Fatalf("second page: %v %+v", ids(page2), next2)
	}
	page3, next3, _ := collectSessions(10, next2, 50, f.fetch, nil)
	if len(page3) != 5 || page3[0].SessionID != "s004" || page3[4].SessionID != "s000" || next3 != nil {
		t.Fatalf("the last page has no pointer: %v %+v", ids(page3), next3)
	}
}

func TestAnExactlyFullLastPageHasNoPointer(t *testing.T) {
	f := &fetcher{all: docsNewestFirst(10)}
	page, next, _ := collectSessions(10, nil, 50, f.fetch, nil)
	if len(page) != 10 || next != nil {
		t.Errorf("exactly ten, nothing more: %d %+v", len(page), next)
	}
	if page, next, _ := collectSessions(10, nil, 50, (&fetcher{}).fetch, nil); len(page) != 0 || next != nil {
		t.Errorf("no sessions at all: %d %+v", len(page), next)
	}
}

func TestAFilterKeepsOnlyMatchesAndKeepsReadingUntilThePageIsFull(t *testing.T) {
	f := &fetcher{all: docsNewestFirst(200)}
	every7 := func(docs []sessionDoc) ([]bool, error) {
		ok := make([]bool, len(docs))
		for i, d := range docs {
			var n int
			fmt.Sscanf(d.SessionID, "s%d", &n)
			ok[i] = n%7 == 0
		}
		return ok, nil
	}
	page, next, err := collectSessions(10, nil, 50, f.fetch, every7)
	if err != nil || len(page) != 10 {
		t.Fatalf("%d %v", len(page), err)
	}
	for _, d := range page {
		var n int
		fmt.Sscanf(d.SessionID, "s%d", &n)
		if n%7 != 0 {
			t.Errorf("%s does not match", d.SessionID)
		}
	}
	if next == nil || next.id != page[9].SessionID {
		t.Errorf("the pointer is after the last match shown, so none is skipped: %+v", next)
	}
	// the next page carries on from there with no gap and no repeat
	page2, _, _ := collectSessions(10, next, 50, f.fetch, every7)
	if page2[0].SessionID >= page[9].SessionID || len(page2) != 10 {
		t.Errorf("second page: %v", ids(page2))
	}
	if f.read > 200 {
		t.Errorf("it stopped reading once it had what it needed: read %d", f.read)
	}
}

func TestARareFilterStopsAtTheScanLimitAndSaysWhereToGoOn(t *testing.T) {
	f := &fetcher{all: docsNewestFirst(5000)}
	none := func(docs []sessionDoc) ([]bool, error) { return make([]bool, len(docs)), nil }
	page, next, err := collectSessions(10, nil, 100, f.fetch, none)
	if err != nil || len(page) != 0 {
		t.Fatalf("%d %v", len(page), err)
	}
	if next == nil || f.read > maxSessionScan+100 {
		t.Fatalf("one request must not read the whole history: read %d, pointer %+v", f.read, next)
	}
	if next.id != fmt.Sprintf("s%03d", 5000-f.read) {
		t.Errorf("the pointer is the last session looked at: %+v after %d", next, f.read)
	}
	// and the filter finds nothing at all in a short history: no pointer
	if page, next, _ := collectSessions(10, nil, 100, (&fetcher{all: docsNewestFirst(30)}).fetch, none); len(page) != 0 || next != nil {
		t.Errorf("read it all, nothing matched: %d %+v", len(page), next)
	}
}

func TestEverythingAskedForMustBeTrueOfASession(t *testing.T) {
	d := func(id string, errs int64) sessionDoc {
		return sessionDoc{SessionSummary: model.SessionSummary{SessionID: id, ErrorCount: errs}}
	}
	docs := []sessionDoc{d("a", 2), d("b", 0), d("c", 1), d("d", 1)}
	stats := map[string]sessionStats{"a": {Clicks: 5, RageClicks: 1}, "b": {Clicks: 5, RageClicks: 1}, "c": {Clicks: 5}, "d": {}}
	answers := map[string]fbAnswer{"a": {Score: 9}, "c": {Score: 3}}
	for _, c := range []struct {
		name string
		has  sessionHas
		want []bool
	}{
		{"errors", sessionHas{errors: true}, []bool{true, false, true, true}},
		{"clicks", sessionHas{clicks: true}, []bool{true, true, true, false}},
		{"rage", sessionHas{rage: true}, []bool{true, true, false, false}},
		{"feedback", sessionHas{feedback: true}, []bool{true, false, true, false}},
		{"errors and rage", sessionHas{errors: true, rage: true}, []bool{true, false, false, false}},
		{"errors, clicks and feedback", sessionHas{errors: true, clicks: true, feedback: true}, []bool{true, false, true, false}},
		{"all four", sessionHas{errors: true, clicks: true, rage: true, feedback: true}, []bool{true, false, false, false}},
		{"none asked for", sessionHas{}, []bool{true, true, true, true}},
	} {
		got := matchSessions(docs, stats, answers, c.has)
		for i := range got {
			if got[i] != c.want[i] {
				t.Errorf("%s: %v, want %v", c.name, got, c.want)
				break
			}
		}
	}
}
