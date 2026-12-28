package capture

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"sync"
	"testing"
	"time"
)

func TestParse(t *testing.T) {
	c, err := Parse([]byte(`{"version":5,"suites":{"maple-market":{"enabled":false,"updatedAt":9}}}`))
	if err != nil || c.Version != 5 || c.Suites["maple-market"].Enabled || c.Suites["maple-market"].UpdatedAt != 9 {
		t.Fatalf("%+v %v", c, err)
	}
	if c, err := Parse([]byte(`{"version":1}`)); err != nil || c.Suites == nil {
		t.Errorf("a missing suites list is an empty one: %+v %v", c, err)
	}
	for _, bad := range []string{``, `nope`, `{"version":-1}`, `{"suites":{"Bad Suite":{"enabled":true}}}`, `{"suites":{"":{}}}`} {
		if _, err := Parse([]byte(bad)); err == nil {
			t.Errorf("%q must be refused", bad)
		}
	}
}

func TestEncodeRoundTrip(t *testing.T) {
	in := &Config{Version: 3, Suites: map[string]Suite{"a-b": {Enabled: true, UpdatedAt: 1}}}
	out, err := Parse(in.Encode())
	if err != nil || out.Version != 3 || !out.Suites["a-b"].Enabled {
		t.Fatalf("%+v %v", out, err)
	}
}

func TestGate(t *testing.T) {
	g := NewGate(map[string]string{"shell": "maple-market", "catalog": "maple-market", "claims": "other"})
	if !g.Enabled("shell") {
		t.Error("nothing is switched off before a setting is loaded")
	}
	g.Set(&Config{Suites: map[string]Suite{"maple-market": {Enabled: false}, "other": {Enabled: true}}})
	for app, want := range map[string]bool{"shell": false, "catalog": false, "claims": true, "unknown-app": true} {
		if got := g.Enabled(app); got != want {
			t.Errorf("%s: got %v, want %v", app, got, want)
		}
	}
	g.Set(&Config{Suites: map[string]Suite{}})
	if !g.Enabled("shell") {
		t.Error("a suite nobody configured is captured")
	}
	if g.Suite("shell") != "maple-market" || g.Suite("x") != "" {
		t.Error("suite lookup")
	}
}

type fakeSource struct {
	mu    sync.Mutex
	steps []step
	calls []string
}
type step struct {
	body string
	etag string
	err  error
	same bool
}

func (f *fakeSource) Fetch(_ context.Context, etag string) ([]byte, string, bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, etag)
	if len(f.steps) == 0 {
		return nil, etag, false, nil
	}
	s := f.steps[0]
	if len(f.steps) > 1 {
		f.steps = f.steps[1:]
	}
	if s.err != nil {
		return nil, "", false, s.err
	}
	if s.same {
		return nil, etag, false, nil
	}
	return []byte(s.body), s.etag, true, nil
}

func waitFor(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for i := 0; i < 200; i++ {
		if ok() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

func TestWatchFollowsTheSettingAndKeepsTheLastOneOnTrouble(t *testing.T) {
	off := `{"version":1,"suites":{"m":{"enabled":false}}}`
	on := `{"version":2,"suites":{"m":{"enabled":true}}}`
	src := &fakeSource{steps: []step{
		{err: ErrNotFound},              // nothing published yet: everything is captured
		{body: off, etag: "e1"},         // switched off
		{err: errors.New("s3 is down")}, // a read fails: still off
		{body: "not json", etag: "e2"},  // a garbled copy: still off
		{same: true},                    // unchanged
		{body: on, etag: "e3"},          // switched back on
	}}
	g := NewGate(map[string]string{"app": "m"})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go Watch(ctx, src, g, 10*time.Millisecond, slog.New(slog.NewTextHandler(io.Discard, nil)))

	if !g.Enabled("app") {
		t.Error("on before anything is published")
	}
	waitFor(t, "capture to switch off", func() bool { return !g.Enabled("app") })
	time.Sleep(60 * time.Millisecond) // through the failed and garbled reads
	if g.Enabled("app") && len(src.calls) < 4 {
		t.Fatal("test did not get through the bad reads")
	}
	waitFor(t, "capture to switch back on", func() bool { return g.Enabled("app") })
	src.mu.Lock()
	defer src.mu.Unlock()
	sawEtag := false
	for _, c := range src.calls {
		if c == "e1" {
			sawEtag = true // later reads ask only for changes since the copy it already has
		}
	}
	if !sawEtag {
		t.Errorf("reads did not send the etag: %v", src.calls)
	}
}

func TestWatchStopsWithItsContext(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		Watch(ctx, &fakeSource{}, NewGate(nil), time.Hour, slog.New(slog.NewTextHandler(io.Discard, nil)))
		close(done)
	}()
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("Watch did not return")
	}
}

func TestErrorKindTellsWhichKindOfErrorAnEventIs(t *testing.T) {
	for _, c := range []struct{ typ, name, sev, want string }{
		{"error", "js.error", "error", KindJS},
		{"error", "js.error", "", KindJS},
		{"ui", "http.request", "error", KindAPI},
		{"ui", "http.request", "info", ""}, // a call that worked is not an error
		{"trace", "POST /api/checkout", "error", KindBackend},
		{"trace", "POST /api/checkout", "info", ""},
		{"trace", "db.query", "error", ""}, // not a request span
		{"nav", "page.view", "error", ""},
		{"error", "console.error", "error", ""}, // only the page's own thrown errors are the JavaScript kind
	} {
		if got := ErrorKind(c.typ, c.name, c.sev); got != c.want {
			t.Errorf("%+v: %q, want %q", c, got, c.want)
		}
	}
}

func TestGateStopsOneKindOfErrorAndLeavesTheRest(t *testing.T) {
	g := NewGate(map[string]string{"shell": "maple-market", "elsewhere": "other"})
	if !g.ErrorEnabled("shell", KindAPI) {
		t.Fatal("before any setting every kind is captured")
	}
	g.Set(&Config{Suites: map[string]Suite{"maple-market": {Enabled: true, ErrorsOff: []string{KindAPI}}, "other": {Enabled: true}}})
	for kind, want := range map[string]bool{KindJS: true, KindAPI: false, KindBackend: true} {
		if got := g.ErrorEnabled("shell", kind); got != want {
			t.Errorf("%s for shell: %v, want %v", kind, got, want)
		}
	}
	if !g.ErrorEnabled("elsewhere", KindAPI) || !g.ErrorEnabled("no-suite-app", KindAPI) {
		t.Error("another suite, and an app in no suite, keep capturing every kind")
	}
	g.Set(&Config{Suites: map[string]Suite{"maple-market": {Enabled: false}}})
	if g.ErrorEnabled("shell", KindJS) {
		t.Error("with capture off as a whole, no error is captured either")
	}
}

func TestParseRefusesAnUnknownKindOfError(t *testing.T) {
	if _, err := Parse([]byte(`{"version":1,"suites":{"maple-market":{"enabled":true,"errorsOff":["javascript","api"]}}}`)); err != nil {
		t.Errorf("known kinds: %v", err)
	}
	if _, err := Parse([]byte(`{"version":1,"suites":{"maple-market":{"enabled":true,"errorsOff":["everything"]}}}`)); err == nil {
		t.Error("an unknown kind of error is refused")
	}
}
