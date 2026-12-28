package flags

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"sort"
	"sync/atomic"
	"time"

	"journeyaws/services/internal/capture"
	"journeyaws/services/internal/environment"
)

// Key is where the flags setting is published in the bucket.
const Key = "config/flags.json"

// PublicFlag is what a browser gets of a flag: only what decides which variant a session is given. Not the app (the key of the request says it),
// not the name or description, and not who changed it or when.
type PublicFlag struct {
	Key      string    `json:"key"`
	Enabled  bool      `json:"enabled"`
	Rollout  float64   `json:"rollout"`
	Default  string    `json:"default"`
	Variants []Variant `json:"variants"`
}

// PublicLive is a flag in its public form with the running experiment on it (its id, layer and slice, which decide who is in it). Env is the
// environment it is for in the published file (an entry without one is production); the Store drops it, so what ingest serves has none.
type PublicLive struct {
	Env        string     `json:"env,omitempty"`
	Flag       PublicFlag `json:"flag"`
	Experiment *LiveExp   `json:"experiment,omitempty"`
}

// Live is the full form the rule works on (the name only matters to validation).
func (p PublicLive) Live(app string) Live {
	return Live{Flag: Flag{App: app, Key: p.Flag.Key, Name: p.Flag.Key, Enabled: p.Flag.Enabled, Rollout: p.Flag.Rollout, Default: p.Flag.Default, Variants: p.Flag.Variants}, Experiment: p.Experiment}
}

// Config is what the query API publishes and ingest serves to the SDK: for each micro app, its flags (in every environment, each entry says which) and
// the running experiment on each, in their public form. Nothing in it is about a person. The admin pages read the full flags from the query API.
type Config struct {
	Version int64                   `json:"version"`
	Apps    map[string][]PublicLive `json:"apps"`
}

// Build makes the setting from the definitions. An experiment counts only while it is running, and only if its flag exists. Experiments are per
// app, so a running experiment is attached to the flag with its key in every environment where that flag exists.
func Build(fl []Flag, ex []Experiment, version int64) *Config {
	c := &Config{Version: version, Apps: map[string][]PublicLive{}}
	running := map[string]Experiment{} // app/flag -> running experiment
	for _, e := range ex {
		if e.Status == StatusRun {
			running[e.App+"/"+e.Flag] = e
		}
	}
	for _, f := range fl {
		l := PublicLive{Env: environment.Norm(f.Env), Flag: PublicFlag{Key: f.Key, Enabled: f.Enabled, Rollout: f.Rollout, Default: f.Default, Variants: f.Variants}}
		if e, ok := running[f.App+"/"+f.Key]; ok {
			x := &LiveExp{ID: e.ID, Layer: e.Layer, Width: e.Width()}
			if e.Layer != "" {
				x.Start = e.LayerStart
			}
			l.Experiment = x
		}
		c.Apps[f.App] = append(c.Apps[f.App], l)
	}
	for _, list := range c.Apps {
		sort.Slice(list, func(i, j int) bool {
			if list[i].Env != list[j].Env {
				return list[i].Env < list[j].Env
			}
			return list[i].Flag.Key < list[j].Flag.Key
		})
	}
	return c
}

func (c *Config) Encode() []byte {
	b, _ := json.Marshal(c)
	return b
}

// Parse reads a published setting and refuses one that is not well formed.
func Parse(b []byte) (*Config, error) {
	var c Config
	if err := json.Unmarshal(b, &c); err != nil {
		return nil, fmt.Errorf("flags config: %w", err)
	}
	if c.Apps == nil {
		c.Apps = map[string][]PublicLive{}
	}
	for app, list := range c.Apps {
		if !AppRe.MatchString(app) {
			return nil, fmt.Errorf("flags config: bad app %q", app)
		}
		for _, l := range list {
			if !environment.Valid(l.Env) {
				return nil, fmt.Errorf("flags config: %s/%s: bad environment %q", app, l.Flag.Key, l.Env)
			}
			if err := ValidateFlag(l.Live(app).Flag); err != nil {
				return nil, fmt.Errorf("flags config: %s/%s: %w", app, l.Flag.Key, err)
			}
		}
	}
	return &c, nil
}

// Store holds the latest setting, safe to read while it is replaced. It keeps one list per app and environment.
type Store struct{ cur atomic.Pointer[state] }

type state struct {
	version int64
	by      map[string][]PublicLive // "app|environment" -> flags, the environment dropped from each entry
}

func (s *Store) Set(c *Config) {
	st := &state{version: c.Version, by: map[string][]PublicLive{}}
	for app, list := range c.Apps {
		for _, l := range list {
			k := app + "|" + environment.Norm(l.Env)
			l.Env = ""
			st.by[k] = append(st.by[k], l)
		}
	}
	s.cur.Store(st)
}

// ForApp is the flags of an app in an environment ("" is production): empty before anything is published, and for an environment with nothing.
func (s *Store) ForApp(app, env string) ([]PublicLive, int64) {
	st := s.cur.Load()
	if st == nil {
		return []PublicLive{}, 0
	}
	l := st.by[app+"|"+environment.Norm(env)]
	if l == nil {
		l = []PublicLive{}
	}
	return l, st.version
}

// Watch keeps the store up to date until ctx ends. A failed or garbled read keeps the last setting that was understood.
func Watch(ctx context.Context, src capture.Source, st *Store, every time.Duration, log *slog.Logger) {
	etag := ""
	poll := func() {
		pctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		body, newETag, changed, err := src.Fetch(pctx, etag)
		switch {
		case errors.Is(err, capture.ErrNotFound):
			return
		case err != nil:
			log.Warn("flags config: could not read it, keeping the last one", "err", err)
			return
		case !changed:
			return
		}
		c, err := Parse(body)
		if err != nil {
			log.Warn("flags config: not understood, keeping the last one", "err", err)
			return
		}
		st.Set(c)
		etag = newETag
		log.Info("flags config loaded", "version", c.Version, "apps", len(c.Apps))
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
