// Package content is dynamic content: texts, labels, messages, notifications and banners that an admin can change while an app is
// running, without a deployment. An app asks for an item by key (`journey.content('promo-banner', 'fallback')` in the SDK) and gets the
// text that is live now, in the visitor's language when there is one.
//
// Like feature flags, the settings are published to the bucket by the query API, served to the SDK by ingest, and applied in the browser
// (Pick, mirrored in web/sdk/src/content.ts; both are tested against the same vectors). Content is configuration written by staff: plain
// text, never HTML, and never about a person.
package content

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"regexp"
	"sort"
	"strings"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"journeyaws/services/internal/capture"
	"journeyaws/services/internal/environment"
)

// Key is where the content is published in the bucket.
const Key = "config/content.json"

const MaxValueChars = 1000

var (
	KeyRe    = regexp.MustCompile(`^[a-z0-9][a-z0-9_.-]{0,62}$`)
	AppRe    = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,62}$`)
	LocaleRe = regexp.MustCompile(`^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$`)
)

// Types of content. A banner and a notification also have a severity (how it should look).
var Types = []string{"text", "label", "message", "notification", "banner"}
var Severities = []string{"info", "success", "warning", "error"}

func oneOf(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

// Item is one piece of content of a micro app in one environment. Key and Locale identify it: the same key can have a text for each language,
// and one with no locale that is used for every language that has none of its own. The same key can exist in several environments with different
// texts. Env is "" for production, and for an item saved before environments existed (which is production); it is not part of the API's JSON,
// a request names its environment in the address.
type Item struct {
	App      string `json:"app" bson:"app"`
	Env      string `json:"-" bson:"env"`
	Key      string `json:"key" bson:"key"`
	Locale   string `json:"locale,omitempty" bson:"locale"`
	Type     string `json:"type" bson:"type"`
	Value    string `json:"value" bson:"value"`
	Severity string `json:"severity,omitempty" bson:"severity"`
	Enabled  bool   `json:"enabled" bson:"enabled"`
	// StartsAt and EndsAt (epoch ms, 0 for none) bound when the item is live: from StartsAt up to, not including, EndsAt.
	StartsAt  int64  `json:"startsAt,omitempty" bson:"startsAt"`
	EndsAt    int64  `json:"endsAt,omitempty" bson:"endsAt"`
	UpdatedBy string `json:"updatedBy,omitempty" bson:"updatedBy"`
	UpdatedAt int64  `json:"updatedAt,omitempty" bson:"updatedAt"`
}

// ID is what names an item in the API: its key, and `@locale` after it when it has one.
func ID(key, locale string) string {
	if locale == "" {
		return key
	}
	return key + "@" + locale
}

func (i Item) ID() string { return ID(i.Key, i.Locale) }

// Validate says what is wrong with an item, or nil.
func Validate(i Item) error {
	switch {
	case !AppRe.MatchString(i.App):
		return errors.New("the app is a short lower case name such as catalog")
	case !KeyRe.MatchString(i.Key):
		return errors.New("the key is lower case letters, digits, . - and _ (up to 63), such as promo-banner")
	case i.Locale != "" && !LocaleRe.MatchString(i.Locale):
		return errors.New("the locale is a language such as en or fr, or en-CA")
	case !oneOf(Types, i.Type):
		return errors.New("the type is text, label, message, notification or banner")
	case strings.TrimSpace(i.Value) == "":
		return errors.New("the content is required")
	case utf8.RuneCountInString(i.Value) > MaxValueChars:
		return fmt.Errorf("the content is at most %d characters", MaxValueChars)
	case i.Severity != "" && !oneOf(Severities, i.Severity):
		return errors.New("the severity is info, success, warning or error")
	case i.StartsAt < 0 || i.EndsAt < 0:
		return errors.New("a time cannot be negative")
	case i.StartsAt > 0 && i.EndsAt > 0 && i.EndsAt <= i.StartsAt:
		return errors.New("it must end after it starts")
	}
	return nil
}

// Status says where an item is in its life at a time: off (switched off), scheduled (not yet), live, or expired.
func Status(i Item, now int64) string {
	switch {
	case !i.Enabled:
		return "off"
	case i.StartsAt > 0 && now < i.StartsAt:
		return "scheduled"
	case i.EndsAt > 0 && now >= i.EndsAt:
		return "expired"
	}
	return "live"
}

// Pick is the rule that gives an app its content: among the live items with the key, the one in the visitor's language (en-CA before en),
// else the one with no locale. It is deterministic in (items, key, locale, now).
func Pick(items []Item, key, locale string, now int64) (Item, bool) {
	locale = strings.ToLower(strings.TrimSpace(locale))
	want := []string{}
	if locale != "" {
		want = append(want, locale)
		if at := strings.IndexByte(locale, '-'); at > 0 {
			want = append(want, locale[:at])
		}
	}
	want = append(want, "")
	for _, l := range want {
		for _, i := range items {
			if i.Key == key && strings.ToLower(i.Locale) == l && Status(i, now) == "live" {
				return i, true
			}
		}
	}
	return Item{}, false
}

// PublicItem is what a browser gets: only what is needed to show the content. Not the app (the key of the request says it), not who changed it
// or when, and not whether it is enabled (only items that are live or coming are sent). Env is the environment it is for in the published file
// (an entry without one is production); the Store drops it, so what ingest serves has none.
type PublicItem struct {
	Env      string `json:"env,omitempty"`
	Key      string `json:"key"`
	Locale   string `json:"locale,omitempty"`
	Type     string `json:"type"`
	Value    string `json:"value"`
	Severity string `json:"severity,omitempty"`
	StartsAt int64  `json:"startsAt,omitempty"`
	EndsAt   int64  `json:"endsAt,omitempty"`
}

// Public is the part of an item a browser needs.
func (i Item) Public() PublicItem {
	return PublicItem{Env: environment.Norm(i.Env), Key: i.Key, Locale: i.Locale, Type: i.Type, Value: i.Value, Severity: i.Severity, StartsAt: i.StartsAt, EndsAt: i.EndsAt}
}

func (p PublicItem) item(app string) Item {
	return Item{App: app, Env: p.Env, Key: p.Key, Locale: p.Locale, Type: p.Type, Value: p.Value, Severity: p.Severity, Enabled: true, StartsAt: p.StartsAt, EndsAt: p.EndsAt}
}

// Config is what the query API publishes and ingest serves: the items of each micro app (in every environment, each entry says which) that are live
// or coming (an item that is off or over is not sent), in their public form. The admin pages read the full items from the query API.
type Config struct {
	Version int64                   `json:"version"`
	Apps    map[string][]PublicItem `json:"apps"`
}

// Build makes the setting from the items. Items that are switched off or have ended are left out: the browser has nothing to do with them.
func Build(items []Item, version, now int64) *Config {
	c := &Config{Version: version, Apps: map[string][]PublicItem{}}
	sorted := append([]Item(nil), items...)
	sort.Slice(sorted, func(a, b int) bool {
		ea, eb := environment.Norm(sorted[a].Env), environment.Norm(sorted[b].Env)
		return ea < eb || (ea == eb && sorted[a].ID() < sorted[b].ID())
	})
	for _, i := range sorted {
		if st := Status(i, now); st == "live" || st == "scheduled" {
			c.Apps[i.App] = append(c.Apps[i.App], i.Public())
		}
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
		return nil, fmt.Errorf("content config: %w", err)
	}
	if c.Apps == nil {
		c.Apps = map[string][]PublicItem{}
	}
	for app, list := range c.Apps {
		if !AppRe.MatchString(app) {
			return nil, fmt.Errorf("content config: bad app %q", app)
		}
		for _, pi := range list {
			i := pi.item(app)
			if !environment.Valid(pi.Env) {
				return nil, fmt.Errorf("content config: %s/%s: bad environment %q", app, i.ID(), pi.Env)
			}
			if err := Validate(i); err != nil {
				return nil, fmt.Errorf("content config: %s/%s: %w", app, i.ID(), err)
			}
		}
	}
	return &c, nil
}

// Store holds the latest setting, safe to read while it is replaced. It keeps one list per app and environment.
type Store struct{ cur atomic.Pointer[state] }

type state struct {
	version int64
	by      map[string][]PublicItem // "app|environment" -> items, the environment dropped from each entry
}

func (s *Store) Set(c *Config) {
	st := &state{version: c.Version, by: map[string][]PublicItem{}}
	for app, list := range c.Apps {
		for _, i := range list {
			k := app + "|" + environment.Norm(i.Env)
			i.Env = ""
			st.by[k] = append(st.by[k], i)
		}
	}
	s.cur.Store(st)
}

// ForApp is the content of an app in an environment ("" is production): empty before anything is published, and for an environment with nothing.
func (s *Store) ForApp(app, env string) ([]PublicItem, int64) {
	st := s.cur.Load()
	if st == nil {
		return []PublicItem{}, 0
	}
	l := st.by[app+"|"+environment.Norm(env)]
	if l == nil {
		l = []PublicItem{}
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
			log.Warn("content config: could not read it, keeping the last one", "err", err)
			return
		case !changed:
			return
		}
		c, err := Parse(body)
		if err != nil {
			log.Warn("content config: not understood, keeping the last one", "err", err)
			return
		}
		st.Set(c)
		etag = newETag
		log.Info("content config loaded", "version", c.Version, "apps", len(c.Apps))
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
