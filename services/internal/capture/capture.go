// Package capture is the setting that switches Journey capture on or off for a suite of apps (Maple Market, for example).
//
// An admin changes it in the query API, which keeps it in Mongo and publishes it as one small JSON object in S3. Ingest watches
// that object and drops what a switched-off suite sends, at the edge, so nothing more is collected. Nothing in the object is
// patient data: only suite ids, whether capture is on, and when it changed.
package capture

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"regexp"
	"sync/atomic"
	"time"
)

// Key is where the setting is published in the bucket.
const Key = "config/capture.json"

// SuiteRe is what a suite id looks like: lower case words joined by dashes.
var SuiteRe = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)

// The kinds of error an admin can stop capturing, one by one, for a suite. Capture of sessions stays on.
const (
	KindJS      = "javascript" // the page's own code threw: a js.error event
	KindAPI     = "api"        // a call from the browser to the backend failed: an http.request event with severity error
	KindBackend = "backend"    // the backend's own request span failed: a trace span named like "POST /api/checkout" with severity error
)

// Kinds lists them in the order they are shown.
var Kinds = []string{KindJS, KindAPI, KindBackend}

var serverSpan = regexp.MustCompile(`^[A-Z]+ /`)

// ErrorKind says which kind of error an event is, or "" when it is not one (a successful call, a page view, a metric).
func ErrorKind(typ, name, severity string) string {
	switch {
	case typ == "error" && name == "js.error":
		return KindJS
	case name == "http.request" && severity == "error":
		return KindAPI
	case typ == "trace" && severity == "error" && serverSpan.MatchString(name):
		return KindBackend
	}
	return ""
}

type Suite struct {
	Enabled   bool  `json:"enabled"`
	UpdatedAt int64 `json:"updatedAt,omitempty"` // epoch ms
	// ErrorsOff lists the kinds of error that are no longer captured. Empty (the default) means every kind is.
	ErrorsOff []string `json:"errorsOff,omitempty"`
}

type Config struct {
	// Version changes with every edit (epoch ms), so a reader can tell a newer copy from an older one.
	Version int64            `json:"version"`
	Suites  map[string]Suite `json:"suites"`
}

// Parse reads a published setting and refuses one that is not well formed.
func Parse(b []byte) (*Config, error) {
	var c Config
	if err := json.Unmarshal(b, &c); err != nil {
		return nil, fmt.Errorf("capture config: %w", err)
	}
	if c.Version < 0 {
		return nil, errors.New("capture config: negative version")
	}
	for id := range c.Suites {
		if !SuiteRe.MatchString(id) {
			return nil, fmt.Errorf("capture config: bad suite id %q", id)
		}
	}
	for id, s := range c.Suites {
		for _, k := range s.ErrorsOff {
			if k != KindJS && k != KindAPI && k != KindBackend {
				return nil, fmt.Errorf("capture config: suite %q has an unknown kind of error %q", id, k)
			}
		}
	}
	if c.Suites == nil {
		c.Suites = map[string]Suite{}
	}
	return &c, nil
}

func (c *Config) Encode() []byte {
	b, _ := json.Marshal(c)
	return b
}

// Gate says whether capture is on for an app. An app belongs to at most one suite; an app in no suite is always captured,
// and so is a suite nobody has configured, so a fresh install collects data until an admin says otherwise.
type Gate struct {
	appSuite map[string]string
	cur      atomic.Pointer[Config]
}

// NewGate takes the suite each app belongs to (app -> suite).
func NewGate(appSuite map[string]string) *Gate { return &Gate{appSuite: appSuite} }

// Set replaces the setting. It is safe to call while requests are being decided.
func (g *Gate) Set(c *Config) { g.cur.Store(c) }

// Suite is the suite an app belongs to, or "".
func (g *Gate) Suite(app string) string { return g.appSuite[app] }

// Enabled reports whether capture is on for the app.
func (g *Gate) Enabled(app string) bool {
	suite, ok := g.appSuite[app]
	if !ok {
		return true
	}
	c := g.cur.Load()
	if c == nil {
		return true
	}
	s, ok := c.Suites[suite]
	return !ok || s.Enabled
}

// ErrorEnabled reports whether errors of a kind are captured for the app. It is false when the whole of capture is off, and true for
// an app in no suite, a suite nobody has configured, and before the first setting is read.
func (g *Gate) ErrorEnabled(app, kind string) bool {
	if !g.Enabled(app) {
		return false
	}
	suite, ok := g.appSuite[app]
	if !ok {
		return true
	}
	c := g.cur.Load()
	if c == nil {
		return true
	}
	for _, k := range c.Suites[suite].ErrorsOff {
		if k == kind {
			return false
		}
	}
	return true
}

// ErrNotFound means nothing has been published yet.
var ErrNotFound = errors.New("capture config not published")

// Source is where the setting is read from (S3 in production).
type Source interface {
	// Fetch returns the published setting, or changed=false when it still has the given etag.
	Fetch(ctx context.Context, etag string) (body []byte, newETag string, changed bool, err error)
}

// Watch keeps the gate up to date until ctx ends, checking every `every`. A failed or garbled read keeps the last setting
// that was understood, so a storage hiccup can never switch a stopped suite back on. Before the first good read the gate lets everything through.
func Watch(ctx context.Context, src Source, g *Gate, every time.Duration, log *slog.Logger) {
	etag := ""
	poll := func() {
		pctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		body, newETag, changed, err := src.Fetch(pctx, etag)
		switch {
		case errors.Is(err, ErrNotFound):
			return
		case err != nil:
			log.Warn("capture config: could not read it, keeping the last one", "err", err)
			return
		case !changed:
			return
		}
		c, err := Parse(body)
		if err != nil {
			log.Warn("capture config: not understood, keeping the last one", "err", err)
			return
		}
		g.Set(c)
		etag = newETag
		log.Info("capture config loaded", "version", c.Version, "suites", len(c.Suites))
	}
	poll()
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			poll()
		}
	}
}
