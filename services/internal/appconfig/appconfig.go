// Package appconfig is application configuration kept outside the code: one JSON document per micro app, with a limit, a timeout, a switch, a list
// of options, changed while the app runs and without rebuilding or redeploying it.
//
// A micro app can have several backends. Its browser document is the one above; each backend service of the app has a document of its own (see Scope),
// with its own versions, active version and history, so a change for one backend does not roll out another. A backend document is never sent to a browser.
//
// Every edit is a new **version**, kept forever. One version is **active**: that is the one browsers get. A new version can be prepared ahead and
// made active during a deployment, and an earlier one can be made active again to roll back. For every element of the document the history says
// in which version it was introduced and when it was last changed, and by whom (see Diff and Provenance).
//
// The active version goes to every browser, so **the configuration is never a secret**: keys that look like one are refused.
package appconfig

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"reflect"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"journeyaws/services/internal/capture"
	"journeyaws/services/internal/environment"
)

// Scope is what a document belongs to: a micro app (its browser configuration) or one backend service of it, written "checkout/payments-api";
// a browser configuration other than the default one carries its name after a colon ("checkout:limits"), and a backend service has no names;
// then, for a channel other than stable, the channel after an @ ("checkout@green", "checkout:limits@green", "checkout/payments-api@green"), then,
// for an environment other than production, the environment after a ~ ("checkout~staging", "checkout/payments-api@preview~staging",
// "checkout:limits@preview~staging").
// The grammar is app[:name][/service][@channel][~env], and :name and /service exclude each other.
// Everything below (versions, the active version, what is published) is kept per scope. A colon, a slash, an @ or a ~ is in no app, service,
// name, channel or environment name. Production has no suffix, and "default" is never written, so everything saved before environments and
// named configurations existed is the default configuration in production.
func Scope(app, service string) string {
	if service == "" {
		return app
	}
	return app + "/" + service
}

// Stable is the channel everyone is on unless a rollout rule says otherwise. Its documents have no @ in their scope.
const Stable = "stable"

// Production is the environment whose documents have no ~ in their scope.
const Production = environment.Production

// DefaultName is the configuration an app has always had: the one with no :name in its scope. The name is reserved.
const DefaultName = "default"

// MaxNames is how many named configurations (not counting the default one) an app can have in an environment.
const MaxNames = 20

// NameRe is the name of a configuration: a short lower case word such as limits or ui-theme.
var NameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,39}$`)

// ValidName reports whether a name can be given to a configuration ("" and "default" mean the default one).
func ValidName(n string) bool { return n == "" || n == DefaultName || NameRe.MatchString(n) }

// appEnd is where the app name ends in a scope: at the first : / @ or ~.
func appEnd(scope string) int {
	if i := strings.IndexAny(scope, ":/@~"); i >= 0 {
		return i
	}
	return len(scope)
}

// InName is the scope of a named configuration of the app in the channel and environment a scope already names ("checkout@preview~staging" and
// "limits" give "checkout:limits@preview~staging"). The default configuration (name "" or "default") is the scope itself. It is for a scope with no
// service: a backend service has no names, and the scope is returned unchanged.
func InName(scope, name string) string {
	if name == "" || name == DefaultName {
		return scope
	}
	i := appEnd(scope)
	if i < len(scope) && scope[i] != '@' && scope[i] != '~' {
		return scope
	}
	return scope[:i] + ":" + name + scope[i:]
}

// SplitName is the scope without its name (the channel and the environment are kept), and the name ("default" when the scope has none).
func SplitName(scope string) (base, name string) {
	i := appEnd(scope)
	if i >= len(scope) || scope[i] != ':' {
		return scope, DefaultName
	}
	j := i + 1 + strings.IndexAny(scope[i+1:]+"@", "/@~")
	return scope[:i] + scope[j:], scope[i+1 : j]
}

// ChannelRe is a channel name: a short lower case word such as preview, canary or beta.
var ChannelRe = regexp.MustCompile(`^[a-z][a-z0-9-]{0,30}$`)

// EnvRe is an environment name.
var EnvRe = environment.Re

// ValidChannel reports whether a name can be a channel ("" and "stable" mean the stable one).
func ValidChannel(c string) bool { return c == "" || c == Stable || ChannelRe.MatchString(c) }

// ValidEnv reports whether a name can be an environment ("" and "production" mean production).
func ValidEnv(e string) bool { return e == "" || e == Production || EnvRe.MatchString(e) }

// InEnv is the scope of the same document in another environment (the scope itself for production). The environment goes last, after the
// channel: build a scope as InEnv(InChannel(Scope(app, service), channel), env).
func InEnv(scope, env string) string {
	if env == "" || env == Production {
		return scope
	}
	return scope + "~" + env
}

// SplitEnv is the scope without its environment, and the environment (production when the scope has none).
func SplitEnv(scope string) (base, env string) {
	base, env, ok := strings.Cut(scope, "~")
	if !ok {
		return scope, Production
	}
	return base, env
}

// InChannel is the scope of the same document in another channel (the scope itself for stable). A scope that has an environment keeps it.
func InChannel(scope, channel string) string {
	base, env := SplitEnv(scope)
	if channel != "" && channel != Stable {
		base += "@" + channel
	}
	return InEnv(base, env)
}

// SplitChannel is the scope without its channel (its environment is kept), and the channel (stable when the scope has none).
func SplitChannel(scope string) (base, channel string) {
	core, env := SplitEnv(scope)
	core, channel, ok := strings.Cut(core, "@")
	if !ok {
		return scope, Stable
	}
	return InEnv(core, env), channel
}

// SplitScope is the micro app and the backend service ("" for the browser document) of a scope, whatever its channel and environment.
func SplitScope(scope string) (app, service string) {
	core, _ := SplitEnv(scope)
	core, _, _ = strings.Cut(core, "@")
	app, service, _ = strings.Cut(core, "/")
	app, _, _ = strings.Cut(app, ":") // a name is not part of the app
	return app, service
}

// ValidScope reports whether a scope names a micro app, or a service of one, in a channel and an environment, the way they are written.
func ValidScope(scope string) bool {
	core, env, hasEnv := strings.Cut(scope, "~")
	if hasEnv && (env == Production || !EnvRe.MatchString(env)) {
		return false // a ~ has to be followed by an environment name, and production is written with no ~
	}
	base, channel, hasChannel := strings.Cut(core, "@")
	if hasChannel && (channel == Stable || !ChannelRe.MatchString(channel)) {
		return false // an @ has to be followed by a channel name, and stable is written with no @
	}
	appPart, service, hasService := strings.Cut(base, "/")
	app, name, hasName := strings.Cut(appPart, ":")
	if !AppRe.MatchString(app) {
		return false
	}
	if hasName && (hasService || name == DefaultName || !NameRe.MatchString(name)) {
		return false // a name and a service exclude each other, and the default configuration is written with no :name
	}
	return !hasService || ServiceRe.MatchString(service)
}

// Key is where the active configuration of every app is published in the bucket.
const Key = "config/appconfig.json"

const (
	MaxBytes    = 20_000 // of a document
	MaxDepth    = 8
	MaxNodes    = 1000
	MaxString   = 1000 // characters of a string value
	MaxArray    = 200
	MaxNote     = 300
	MaxVersions = 500 // per app
)

var (
	AppRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,62}$`)
	// ServiceRe is a backend service name (an OpenTelemetry service.name such as checkout-api), as the API catalog spells it.
	ServiceRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`)
	// KeyRe is what a key inside the document looks like. No dots or brackets, so a path such as shipping.tiers[0].min is unambiguous.
	KeyRe = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	// secretLike catches names that say the value is a secret. The configuration goes to every browser, so a secret must never be stored here.
	secretLike = regexp.MustCompile(`(?i)(secret|passw|token|credential|private|api[-_]?key|apikey|auth[-_]?key|signing)`)
)

// Parse reads a document: valid JSON, an object at the top, and nothing after it.
func parse(doc []byte) (any, error) {
	dec := json.NewDecoder(bytes.NewReader(doc))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil, fmt.Errorf("the document is not valid JSON: %w", err)
	}
	if dec.More() {
		return nil, errors.New("the document is not valid JSON: there is more after the end")
	}
	return v, nil
}

// Validate says what is wrong with a document, or nil.
func Validate(doc []byte) error {
	if len(bytes.TrimSpace(doc)) == 0 {
		return errors.New("the document is empty")
	}
	if len(doc) > MaxBytes {
		return fmt.Errorf("the document is at most %d bytes", MaxBytes)
	}
	v, err := parse(doc)
	if err != nil {
		return err
	}
	if _, ok := v.(map[string]any); !ok {
		return errors.New("the document must be a JSON object, such as {\"cart\": {\"maxItems\": 10}}")
	}
	nodes := 0
	if err := check("", v, 0, &nodes); err != nil {
		return err
	}
	return checkJourney(v.(map[string]any))
}

var (
	// headerRe is a header an app may be told to add to its backend calls (X-Release: green): an X- name, and never Journey's own.
	headerRe = regexp.MustCompile(`^X-[A-Za-z0-9-]{1,40}$`)
	// headerValueRe is what such a header may say: printable ASCII only, so it cannot split a request.
	headerValueRe = regexp.MustCompile(`^[\x20-\x7e]{0,100}$`)
)

const MaxRequestHeaders = 5

// checkJourney checks the one section of the document that Journey itself reads, "journey":
//
//	"journey": { "requestHeaders": {"X-Release": "green"}, "apiBaseUrl": "https://green.api.example.com" }
//
// requestHeaders are added by the SDK to the app's calls to its backend (so a gateway can send them to another environment, such as a preview one); they are few,
// named X-…, never X-Journey-…, and cannot carry Authorization or cookies. apiBaseUrl is for the app to read; it has to be https (or http on localhost),
// because a document that can point an app's API calls at another host is as powerful as a deployment.
func checkJourney(doc map[string]any) error {
	j, ok := doc["journey"]
	if !ok {
		return nil
	}
	obj, ok := j.(map[string]any)
	if !ok {
		return errors.New(`"journey" has to be an object, such as {"requestHeaders": {"X-Release": "green"}}`)
	}
	for k, v := range obj {
		switch k {
		case "requestHeaders":
			hs, ok := v.(map[string]any)
			if !ok {
				return errors.New(`"journey.requestHeaders" has to be an object of header names and values`)
			}
			if len(hs) > MaxRequestHeaders {
				return fmt.Errorf(`"journey.requestHeaders" has at most %d headers`, MaxRequestHeaders)
			}
			for name, val := range hs {
				sv, isStr := val.(string)
				if !headerRe.MatchString(name) || strings.HasPrefix(strings.ToLower(name), "x-journey-") {
					return fmt.Errorf(`"journey.requestHeaders": %q is not an allowed header name (X- then letters, digits and dashes, never X-Journey-)`, name)
				}
				if !isStr || !headerValueRe.MatchString(sv) {
					return fmt.Errorf(`"journey.requestHeaders": the value of %s has to be plain text of at most 100 characters`, name)
				}
			}
		case "apiBaseUrl":
			u, ok := v.(string)
			if !ok || len(u) > 300 || !(strings.HasPrefix(u, "https://") || strings.HasPrefix(u, "http://localhost") || strings.HasPrefix(u, "http://127.0.0.1")) {
				return errors.New(`"journey.apiBaseUrl" has to be a URL starting with https:// (or http://localhost for development)`)
			}
			if strings.ContainsAny(u, " \t\r\n\"'<>") {
				return errors.New(`"journey.apiBaseUrl" is not a valid URL`)
			}
		default:
			return fmt.Errorf(`"journey.%s" is not something Journey reads (requestHeaders, apiBaseUrl)`, k)
		}
	}
	return nil
}

func check(path string, v any, depth int, nodes *int) error {
	if *nodes++; *nodes > MaxNodes {
		return fmt.Errorf("the document has more than %d elements", MaxNodes)
	}
	if depth > MaxDepth {
		return fmt.Errorf("the document is nested more than %d levels deep (at %s)", MaxDepth, path)
	}
	switch t := v.(type) {
	case map[string]any:
		for k, c := range t {
			if !KeyRe.MatchString(k) {
				return fmt.Errorf("the key %q is letters, digits, - and _ (up to 64), with no dots, spaces or brackets", k)
			}
			if secretLike.MatchString(k) {
				return fmt.Errorf("the key %q looks like a secret: the configuration goes to every browser, so passwords, tokens and keys must never be stored here", k)
			}
			if err := check(join(path, k), c, depth+1, nodes); err != nil {
				return err
			}
		}
	case []any:
		if len(t) > MaxArray {
			return fmt.Errorf("a list has at most %d items (at %s)", MaxArray, path)
		}
		for i, c := range t {
			if err := check(path+"["+strconv.Itoa(i)+"]", c, depth+1, nodes); err != nil {
				return err
			}
		}
	case string:
		if utf8.RuneCountInString(t) > MaxString {
			return fmt.Errorf("a text is at most %d characters (at %s)", MaxString, path)
		}
	case json.Number:
		if f, err := t.Float64(); err != nil || math.IsInf(f, 0) || math.IsNaN(f) {
			return fmt.Errorf("%s is not a usable number", path)
		}
	}
	return nil
}

func join(path, key string) string {
	if path == "" {
		return key
	}
	return path + "." + key
}

// Canonical is the document written with two-space indentation, keeping the order of the keys, so two documents that mean the same compare equal.
func Canonical(doc []byte) ([]byte, error) {
	if err := Validate(doc); err != nil {
		return nil, err
	}
	var out bytes.Buffer
	if err := json.Indent(&out, bytes.TrimSpace(doc), "", "  "); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}

// Same says whether two documents have the same content (key order does not matter).
func Same(a, b []byte) bool {
	x, err1 := parse(a)
	y, err2 := parse(b)
	return err1 == nil && err2 == nil && reflect.DeepEqual(x, y)
}

// Change is one element that was added, changed or removed between two versions. The path is a.b[0].c.
type Change struct {
	Path   string          `json:"path"`
	Op     string          `json:"op"`   // added, changed or removed
	Kind   string          `json:"kind"` // object, array, string, number, boolean or null (the kind after the change; before it for removed)
	Before json.RawMessage `json:"before,omitempty"`
	After  json.RawMessage `json:"after,omitempty"`
}

func kindOf(v any) string {
	switch v.(type) {
	case map[string]any:
		return "object"
	case []any:
		return "array"
	case string:
		return "string"
	case json.Number:
		return "number"
	case bool:
		return "boolean"
	}
	return "null"
}

func isContainer(v any) bool { k := kindOf(v); return k == "object" || k == "array" }

func raw(v any) json.RawMessage {
	if isContainer(v) {
		return nil // a container's content is its children, listed on their own
	}
	b, _ := json.Marshal(v)
	return b
}

func children(path string, v any) []struct {
	path string
	v    any
} {
	var out []struct {
		path string
		v    any
	}
	switch t := v.(type) {
	case map[string]any:
		keys := make([]string, 0, len(t))
		for k := range t {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			out = append(out, struct {
				path string
				v    any
			}{join(path, k), t[k]})
		}
	case []any:
		for i, c := range t {
			out = append(out, struct {
				path string
				v    any
			}{path + "[" + strconv.Itoa(i) + "]", c})
		}
	}
	return out
}

// emit lists an element and everything under it as added or removed.
func emit(out *[]Change, op, path string, v any) {
	c := Change{Path: path, Op: op, Kind: kindOf(v)}
	if op == "added" {
		c.After = raw(v)
	} else {
		c.Before = raw(v)
	}
	*out = append(*out, c)
	for _, ch := range children(path, v) {
		emit(out, op, ch.path, ch.v)
	}
}

func diff(out *[]Change, path string, a, b any) {
	switch x := a.(type) {
	case map[string]any:
		if y, ok := b.(map[string]any); ok {
			keys := map[string]bool{}
			for k := range x {
				keys[k] = true
			}
			for k := range y {
				keys[k] = true
			}
			sorted := make([]string, 0, len(keys))
			for k := range keys {
				sorted = append(sorted, k)
			}
			sort.Strings(sorted)
			for _, k := range sorted {
				p := join(path, k)
				av, inA := x[k]
				bv, inB := y[k]
				switch {
				case !inA:
					emit(out, "added", p, bv)
				case !inB:
					emit(out, "removed", p, av)
				default:
					diff(out, p, av, bv)
				}
			}
			return
		}
	case []any:
		if y, ok := b.([]any); ok {
			for i := 0; i < len(x) || i < len(y); i++ {
				p := path + "[" + strconv.Itoa(i) + "]"
				switch {
				case i >= len(x):
					emit(out, "added", p, y[i])
				case i >= len(y):
					emit(out, "removed", p, x[i])
				default:
					diff(out, p, x[i], y[i])
				}
			}
			return
		}
	}
	if reflect.DeepEqual(a, b) {
		return
	}
	// a different kind (a value became an object, a list became a text...) or a different value
	for _, ch := range children(path, a) {
		emit(out, "removed", ch.path, ch.v)
	}
	*out = append(*out, Change{Path: path, Op: "changed", Kind: kindOf(b), Before: raw(a), After: raw(b)})
	for _, ch := range children(path, b) {
		emit(out, "added", ch.path, ch.v)
	}
}

// Diff lists what changed from document a to document b (a may be empty for a first version), in path order.
func Diff(a, b []byte) ([]Change, error) {
	var av any = map[string]any{}
	if len(bytes.TrimSpace(a)) > 0 {
		var err error
		if av, err = parse(a); err != nil {
			return nil, err
		}
	}
	bv, err := parse(b)
	if err != nil {
		return nil, err
	}
	out := []Change{}
	diff(&out, "", av, bv)
	return out, nil
}

// Counts is how many elements a version added, changed and removed.
type Counts struct {
	Added   int `json:"added" bson:"added"`
	Changed int `json:"changed" bson:"changed"`
	Removed int `json:"removed" bson:"removed"`
}

// CountOf summarises a list of changes.
func CountOf(changes []Change) Counts {
	var c Counts
	for _, ch := range changes {
		switch ch.Op {
		case "added":
			c.Added++
		case "changed":
			c.Changed++
		case "removed":
			c.Removed++
		}
	}
	return c
}

// Activation is one time a version was made the active one.
type Activation struct {
	At int64  `json:"at" bson:"at"`
	By string `json:"by" bson:"by"`
}

// Version is one saved edit of an app's document. A version never changes after it is saved.
type Version struct {
	App     string `json:"app" bson:"app"`
	Version int    `json:"version" bson:"version"`
	// Doc is the document, in canonical form.
	Doc  json.RawMessage `json:"-" bson:"-"`
	Raw  string          `json:"-" bson:"doc"`
	Note string          `json:"note,omitempty" bson:"note"`
	// Base is the version the editor started from (0 for the first).
	Base      int      `json:"base" bson:"base"`
	CreatedBy string   `json:"createdBy" bson:"createdBy"`
	CreatedAt int64    `json:"createdAt" bson:"createdAt"`
	Counts    Counts   `json:"counts" bson:"counts"`
	Changes   []Change `json:"-" bson:"changes"` // against the version before it, so the history of any element can be followed
	// Activations lists every time it was made the active version.
	Activations []Activation `json:"activations" bson:"activations"`
}

// Prov says where an element came from.
type Prov struct {
	IntroducedIn int    `json:"introducedIn"`
	IntroducedAt int64  `json:"introducedAt"`
	IntroducedBy string `json:"introducedBy"`
	UpdatedIn    int    `json:"updatedIn"`
	UpdatedAt    int64  `json:"updatedAt"`
	UpdatedBy    string `json:"updatedBy"`
	// Updates is how many versions changed it after it was introduced.
	Updates int `json:"updates"`
}

func parentOf(path string) string {
	if i := strings.LastIndexAny(path, ".["); i >= 0 {
		if path[i] == '[' {
			return path[:i]
		}
		return path[:i]
	}
	return ""
}

// Provenance follows the changes of versions 1 to `upTo` (in order) and says, for every element of the document at that version, in which version it was
// introduced and when it was last changed, and by whom. An element that is removed and later added again was introduced again. A container
// (an object or a list) counts as changed when anything inside it did.
func Provenance(versions []Version, upTo int) map[string]Prov {
	sorted := append([]Version(nil), versions...)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i].Version < sorted[j].Version })
	out := map[string]Prov{}
	for _, v := range sorted {
		if v.Version > upTo {
			break
		}
		for _, c := range v.Changes {
			switch c.Op {
			case "added":
				out[c.Path] = Prov{IntroducedIn: v.Version, IntroducedAt: v.CreatedAt, IntroducedBy: v.CreatedBy, UpdatedIn: v.Version, UpdatedAt: v.CreatedAt, UpdatedBy: v.CreatedBy}
			case "changed":
				p := out[c.Path]
				if p.IntroducedIn == 0 { // an element the history does not know: treat this version as where it came from
					p = Prov{IntroducedIn: v.Version, IntroducedAt: v.CreatedAt, IntroducedBy: v.CreatedBy}
				}
				p.UpdatedIn, p.UpdatedAt, p.UpdatedBy = v.Version, v.CreatedAt, v.CreatedBy
				p.Updates++
				out[c.Path] = p
			case "removed":
				delete(out, c.Path)
			}
		}
		// a container is updated by this version if anything under it was added, changed or removed in it
		for _, c := range v.Changes {
			for a := parentOf(c.Path); a != ""; a = parentOf(a) {
				if p, ok := out[a]; ok && p.UpdatedIn != v.Version {
					p.UpdatedIn, p.UpdatedAt, p.UpdatedBy = v.Version, v.CreatedAt, v.CreatedBy
					p.Updates++
					out[a] = p
				}
			}
		}
	}
	return out
}

// Active is what a browser gets: the version number and the document. Nothing about who wrote it or when.
type Active struct {
	Version int             `json:"version"`
	Config  json.RawMessage `json:"config"`
}

// Config is what the query API publishes and ingest serves: the active version of each micro app, and of each backend service of one (by scope).
type Config struct {
	Version int64             `json:"version"` // changes with every publish
	Apps    map[string]Active `json:"apps"`
}

// Build makes the published setting from the active versions (one per app).
func Build(actives map[string]Active, version int64) *Config {
	return &Config{Version: version, Apps: actives}
}

func (c *Config) Encode() []byte {
	b, _ := json.Marshal(c)
	return b
}

// ParseConfig reads a published setting and refuses one that is not well formed.
func ParseConfig(b []byte) (*Config, error) {
	var c Config
	if err := json.Unmarshal(b, &c); err != nil {
		return nil, fmt.Errorf("app config: %w", err)
	}
	if c.Apps == nil {
		c.Apps = map[string]Active{}
	}
	for app, a := range c.Apps {
		if !ValidScope(app) {
			return nil, fmt.Errorf("app config: bad app or service %q", app)
		}
		if err := Validate(a.Config); err != nil {
			return nil, fmt.Errorf("app config: %s: %w", app, err)
		}
	}
	return &c, nil
}

// Store holds the latest setting, safe to read while it is replaced.
type Store struct{ cur atomic.Pointer[Config] }

func (s *Store) Set(c *Config) { s.cur.Store(c) }

// ForApp is the active version of an app: version 0 and an empty document when there is none.
func (s *Store) ForApp(app string) (Active, int64) {
	c := s.cur.Load()
	if c == nil {
		return Active{Config: json.RawMessage(`{}`)}, 0
	}
	a, ok := c.Apps[app]
	if !ok {
		return Active{Config: json.RawMessage(`{}`)}, c.Version
	}
	return a, c.Version
}

// Named is every named configuration of an app that is active in an environment, in a channel, with the stable channel of the same configuration
// and environment standing in for one that has no active document of its own in that channel. The default configuration is not in it.
func (s *Store) Named(app, channel, env string) map[string]Active {
	out := map[string]Active{}
	c := s.cur.Load()
	if c == nil {
		return out
	}
	names := map[string]bool{}
	for scope := range c.Apps {
		if _, e := SplitEnv(scope); e != env {
			continue
		}
		if a, svc := SplitScope(scope); a != app || svc != "" {
			continue
		}
		base, _ := SplitChannel(scope)
		if _, name := SplitName(base); name != DefaultName {
			names[name] = true
		}
	}
	for name := range names {
		if a, ok := c.Apps[InEnv(InChannel(InName(app, name), channel), env)]; ok && a.Version > 0 {
			out[name] = a
		} else if a, ok := c.Apps[InEnv(InName(app, name), env)]; ok && a.Version > 0 {
			out[name] = a
		}
	}
	return out
}

// ForService is the active version of one backend service of an app: version 0 and an empty document when there is none.
func (s *Store) ForService(app, service string) (Active, int64) { return s.ForApp(Scope(app, service)) }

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
			log.Warn("app config: could not read it, keeping the last one", "err", err)
			return
		case !changed:
			return
		}
		c, err := ParseConfig(body)
		if err != nil {
			log.Warn("app config: not understood, keeping the last one", "err", err)
			return
		}
		st.Set(c)
		etag = newETag
		log.Info("app config loaded", "version", c.Version, "apps", len(c.Apps))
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
