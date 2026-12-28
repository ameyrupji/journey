// Package rollout decides which release of a micro app a signed-in person gets: a version of the app, and the channel (stable, preview, canary …)
// whose application configuration it runs with. A channel carries the backend URLs and request headers of a blue/green environment (see
// internal/appconfig), so sending a person to a new version and to a new backend is one decision.
//
// Each app has, per environment, a set of rules: a default release, named users (matched by username, not case sensitive) and a percentage of the
// remaining users, chosen by a hash of the username so the same person always lands on the same side. Rules are evaluated by Journey, on the
// server, and only the answer for the caller goes to a browser: the list of names is never sent.
//
// A change that gives more people a different release has to be approved before it takes effect (one approval now, two later: see Record). A change that
// only takes people back to what they had (fewer named users, a lower percentage) takes effect at once, because making an incident smaller should
// never wait for a second person.
package rollout

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"log/slog"
	"regexp"
	"sort"
	"strings"
	"sync/atomic"
	"time"

	"journeyaws/services/internal/appconfig"
	"journeyaws/services/internal/capture"
)

// Key is where the active rules of every app are published in the bucket.
const Key = "config/rollout.json"

const (
	MaxUsers = 500
	MaxNote  = 300
)

var (
	// VersionRe is a version of a micro app as its build names it (1.2.0, 2024-06-rc1). The app decides what the names mean.
	VersionRe = regexp.MustCompile(`^[0-9A-Za-z][0-9A-Za-z.+_-]{0,39}$`)
	EnvRe     = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,31}$`)
	UserRe    = regexp.MustCompile(`^[\w.@-]{1,64}$`)
)

// Release is what a person gets. An empty Version means "the app's own default" (the newest it has), and an empty Channel means stable.
type Release struct {
	Version string `json:"version,omitempty" bson:"version"`
	Channel string `json:"channel" bson:"channel"`
}

// Norm writes the channel out ("" is stable).
func (r Release) Norm() Release {
	if r.Channel == "" {
		r.Channel = appconfig.Stable
	}
	return r
}

// Percent sends a share of the users who are not named to another release.
type Percent struct {
	Value   int `json:"value" bson:"value"` // 0 to 100
	Release `bson:",inline"`
}

// Rules are what applies to one app in one environment.
type Rules struct {
	Default Release            `json:"default" bson:"default"`
	Users   map[string]Release `json:"users,omitempty" bson:"users"` // by lower case username
	Percent *Percent           `json:"percent,omitempty" bson:"percent"`
}

// Key names the rules of an app in an environment.
func RuleKey(app, env string) string { return app + "|" + env }

// Normalize cleans a set of rules the way they are compared and stored: lower case names, channels written out. It refuses what is not valid.
func (r Rules) Normalize() (Rules, error) {
	chk := func(rel Release, what string) (Release, error) {
		rel = rel.Norm()
		if rel.Version != "" && !VersionRe.MatchString(rel.Version) {
			return rel, fmt.Errorf("%s: %q is not a version (letters, digits and . + _ -, at most 40)", what, rel.Version)
		}
		if !appconfig.ValidChannel(rel.Channel) {
			return rel, fmt.Errorf("%s: %q is not a channel name (a lower case word such as preview)", what, rel.Channel)
		}
		return rel, nil
	}
	var err error
	out := Rules{}
	if out.Default, err = chk(r.Default, "the default release"); err != nil {
		return r, err
	}
	if len(r.Users) > MaxUsers {
		return r, fmt.Errorf("at most %d named users", MaxUsers)
	}
	if len(r.Users) > 0 {
		out.Users = make(map[string]Release, len(r.Users))
	}
	for name, rel := range r.Users {
		n := strings.ToLower(strings.TrimSpace(name))
		if !UserRe.MatchString(n) {
			return r, fmt.Errorf("%q is not a username (letters, digits and . _ - @)", name)
		}
		if out.Users[n], err = chk(rel, "user "+n); err != nil {
			return r, err
		}
	}
	if r.Percent != nil {
		if r.Percent.Value < 0 || r.Percent.Value > 100 {
			return r, errors.New("the percentage is a whole number from 0 to 100")
		}
		rel, err := chk(r.Percent.Release, "the percentage")
		if err != nil {
			return r, err
		}
		if r.Percent.Value > 0 {
			out.Percent = &Percent{Value: r.Percent.Value, Release: rel}
		}
	}
	return out, nil
}

// bucket is a person's place from 0 to 9999 for an app in an environment, the same every time.
func bucket(app, env, user string) int {
	h := fnv.New64a()
	h.Write([]byte("rollout:" + app + ":" + env + ":" + user))
	return int(h.Sum64() % 10000)
}

// Reason says why a person got the release they got.
const (
	ReasonUser    = "user"
	ReasonPercent = "percent"
	ReasonDefault = "default"
)

// Resolve is the release a person gets: a named user first, then the percentage, then the default.
func (r Rules) Resolve(app, env, username string) (Release, string) {
	u := strings.ToLower(username)
	if rel, ok := r.Users[u]; ok {
		return rel.Norm(), ReasonUser
	}
	if r.Percent != nil && u != "" && bucket(app, env, u) < r.Percent.Value*100 {
		return r.Percent.Release.Norm(), ReasonPercent
	}
	return r.Default.Norm(), ReasonDefault
}

// Same reports whether two sets of rules say the same thing (after normalising).
func Same(a, b Rules) bool {
	x, _ := json.Marshal(a)
	y, _ := json.Marshal(b)
	return string(x) == string(y)
}

// Narrows reports whether moving from old to next only takes people back towards what they have now: the same default, no one new named or
// moved, and a percentage that did not grow or change its target. Such a change needs no approval.
func Narrows(old, next Rules) bool {
	if old.Default.Norm() != next.Default.Norm() {
		return false
	}
	for name, rel := range next.Users {
		if o, ok := old.Users[name]; !ok || o.Norm() != rel.Norm() {
			return false
		}
	}
	if next.Percent != nil {
		if old.Percent == nil || old.Percent.Release.Norm() != next.Percent.Release.Norm() || next.Percent.Value > old.Percent.Value {
			return false
		}
	}
	return true
}

// Approval is one person's yes.
type Approval struct {
	By string `json:"by" bson:"by"`
	At int64  `json:"at" bson:"at"`
}

// Proposal is a change waiting for approval.
type Proposal struct {
	Rules     Rules      `json:"rules" bson:"rules"`
	By        string     `json:"by" bson:"by"`
	At        int64      `json:"at" bson:"at"`
	Note      string     `json:"note,omitempty" bson:"note"`
	Approvals []Approval `json:"approvals" bson:"approvals"`
	// Again is the version this proposal puts back (0 for a new set of rules).
	Again int `json:"again,omitempty" bson:"again"`
}

// How a set of rules came into force.
const (
	ViaApproved   = "approved"    // proposed, then approved by enough people
	ViaNarrowed   = "narrowed"    // a change that only narrows what people get, in force at once
	ViaRolledBack = "rolled back" // the rules from before the last change, put back at once
)

// MaxVersions is how many earlier sets of rules a record keeps.
const MaxVersions = 30

// Version is one set of rules that has been in force: the rules, when and who put them there, and how.
type Version struct {
	Version    int      `json:"version" bson:"version"`
	Rules      Rules    `json:"rules" bson:"rules"`
	At         int64    `json:"at" bson:"at"`
	By         string   `json:"by" bson:"by"` // who proposed them (who rolled back, for a rollback)
	Note       string   `json:"note,omitempty" bson:"note"`
	Via        string   `json:"via" bson:"via"`
	ApprovedBy []string `json:"approvedBy,omitempty" bson:"approvedBy"`
	// Again is the earlier version these rules put back (0 when they are new).
	Again int `json:"again,omitempty" bson:"again"`
}

// Record is everything about one app in one environment: the rules that apply now, the rules before them (to go back to), the change waiting
// for approval, and how many different people a change needs (Required, at least 1). With 1 (the default; testing) whoever proposed may approve it
// themselves. With 2, the person who proposed it plus one other has to approve it (the two-person rule); with 3, plus two others, and so on:
// the proposer's own yes never counts once Required is 2 or more.
type Record struct {
	App      string    `json:"app" bson:"app"`
	Env      string    `json:"env" bson:"env"`
	Active   Rules     `json:"active" bson:"active"`
	ActiveAt int64     `json:"activeAt" bson:"activeAt"`
	ActiveBy string    `json:"activeBy" bson:"activeBy"`
	Previous *Rules    `json:"previous,omitempty" bson:"previous"`
	Pending  *Proposal `json:"pending,omitempty" bson:"pending"`
	// Version is the number of the rules in force (0 when there are none) and Versions every set of rules that has been in force, newest first.
	Version  int       `json:"version" bson:"version"`
	Versions []Version `json:"versions" bson:"versions"`
	Required int       `json:"required" bson:"required"`
	// Rev counts the saves of this record, so two admins changing it at the same time cannot overwrite each other.
	Rev int `json:"rev" bson:"rev"`
}

// Need is how many different people a change needs, the proposer included (at least one).
func (r *Record) Need() int {
	if r.Required < 1 {
		return 1
	}
	return r.Required
}

var (
	ErrNothingPending = errors.New("there is no change waiting for approval")
	ErrAlreadyDone    = errors.New("you have already approved this change")
	ErrNoPrevious     = errors.New("there are no earlier rules to go back to")
)

// activate puts rules in force as a new version. The record keeps the last MaxVersions of them.
func (r *Record) activate(rules Rules, by string, now int64, v Version) {
	prev := r.Active
	r.Previous = &prev
	r.Active, r.ActiveBy, r.ActiveAt, r.Pending = rules, by, now, nil
	r.Version++
	v.Version, v.Rules, v.At, v.By = r.Version, rules, now, by
	r.Versions = append([]Version{v}, r.Versions...)
	if len(r.Versions) > MaxVersions {
		r.Versions = r.Versions[:MaxVersions]
	}
}

// EnsureVersions gives a record made before versions were kept (it has rules in force and no versions) a first version, so the history starts
// from what is in force now.
func (r *Record) EnsureVersions() {
	if len(r.Versions) == 0 && r.ActiveAt > 0 {
		r.Version = 1
		r.Versions = []Version{{Version: 1, Rules: r.Active, At: r.ActiveAt, By: r.ActiveBy, Via: ViaApproved}}
	}
}

// Propose offers new rules. A change that only narrows what people get takes effect at once (activated true); any other waits for approval.
// A new proposal replaces the one waiting.
func (r *Record) Propose(rules Rules, by, note string, now int64) (activated bool) {
	return r.propose(rules, by, note, now, 0)
}

func (r *Record) propose(rules Rules, by, note string, now int64, again int) bool {
	if Narrows(r.Active, rules) {
		r.activate(rules, by, now, Version{Note: note, Via: ViaNarrowed, Again: again})
		return true
	}
	r.Pending = &Proposal{Rules: rules, By: by, At: now, Note: note, Approvals: []Approval{}, Again: again}
	return false
}

// ErrNoVersion and ErrSameRules are what UseVersion refuses.
var (
	ErrNoVersion = errors.New("there is no such version")
	ErrSameRules = errors.New("these are the rules already in force")
)

// UseVersion proposes the rules of an earlier version again. It is a proposal like any other: it takes effect at once when it only narrows what people
// get, and otherwise waits for approval.
func (r *Record) UseVersion(n int, by, note string, now int64) (activated bool, err error) {
	var found *Version
	for i := range r.Versions {
		if r.Versions[i].Version == n {
			found = &r.Versions[i]
		}
	}
	if found == nil {
		return false, ErrNoVersion
	}
	if Same(r.Active, found.Rules) {
		return false, ErrSameRules
	}
	return r.propose(found.Rules, by, note, now, n), nil
}

// Approve records a yes. It reports whether that was enough to put the change in effect.
func (r *Record) Approve(by string, now int64) (activated bool, err error) {
	p := r.Pending
	if p == nil {
		return false, ErrNothingPending
	}
	for _, a := range p.Approvals {
		if a.By == by {
			return false, ErrAlreadyDone
		}
	}
	p.Approvals = append(p.Approvals, Approval{By: by, At: now})
	others := 0
	for _, a := range p.Approvals {
		if a.By != p.By {
			others++
		}
	}
	if r.Need() > 1 && others < r.Need()-1 {
		return false, nil
	}
	by2 := make([]string, 0, len(p.Approvals))
	for _, a := range p.Approvals {
		by2 = append(by2, a.By)
	}
	r.activate(p.Rules, p.By, now, Version{Note: p.Note, Via: ViaApproved, ApprovedBy: by2, Again: p.Again})
	return true, nil
}

// Reject drops the waiting change.
func (r *Record) Reject() error {
	if r.Pending == nil {
		return ErrNothingPending
	}
	r.Pending = nil
	return nil
}

// Rollback puts the rules from before the last change back, at once, as a new version. Going back is never held up for approval.
func (r *Record) Rollback(by string, now int64) error {
	if r.Previous == nil {
		return ErrNoPrevious
	}
	back := *r.Previous
	again := 0
	for _, v := range r.Versions { // the newest earlier version with these rules, so the history says which one was put back
		if Same(v.Rules, back) {
			again = v.Version
			break
		}
	}
	r.activate(back, by, now, Version{Via: ViaRolledBack, Again: again})
	return nil
}

// Config is what the query API publishes and ingest reads: the active rules of every app in every environment.
type Config struct {
	Version int64            `json:"version"` // changes with every publish
	Rules   map[string]Rules `json:"rules"`   // by RuleKey(app, env)
}

func (c *Config) Encode() []byte { b, _ := json.Marshal(c); return b }

// ParseConfig reads a published setting and refuses one that is not well formed.
func ParseConfig(b []byte) (*Config, error) {
	var c Config
	if err := json.Unmarshal(b, &c); err != nil {
		return nil, fmt.Errorf("rollout: %w", err)
	}
	if c.Rules == nil {
		c.Rules = map[string]Rules{}
	}
	for k, rules := range c.Rules {
		app, env, ok := strings.Cut(k, "|")
		if !ok || !appconfig.AppRe.MatchString(app) || !EnvRe.MatchString(env) {
			return nil, fmt.Errorf("rollout: bad key %q", k)
		}
		n, err := rules.Normalize()
		if err != nil {
			return nil, fmt.Errorf("rollout: %s: %w", k, err)
		}
		c.Rules[k] = n
	}
	return &c, nil
}

// Store holds the latest rules, safe to read while they are replaced.
type Store struct{ cur atomic.Pointer[Config] }

func (s *Store) Set(c *Config) { s.cur.Store(c) }

// Resolve is the release a person gets for an app in an environment. With no rules for it, everyone is on stable and the app's own default version.
func (s *Store) Resolve(app, env, username string) (Release, string) {
	c := s.cur.Load()
	if c == nil {
		return Release{Channel: appconfig.Stable}, ReasonDefault
	}
	rules, ok := c.Rules[RuleKey(app, env)]
	if !ok {
		return Release{Channel: appconfig.Stable}, ReasonDefault
	}
	return rules.Resolve(app, env, username)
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
			log.Warn("rollout: could not read it, keeping the last one", "err", err)
			return
		case !changed:
			return
		}
		c, err := ParseConfig(body)
		if err != nil {
			log.Warn("rollout: not understood, keeping the last one", "err", err)
			return
		}
		st.Set(c)
		etag = newETag
		log.Info("rollout rules loaded", "version", c.Version, "rules", len(c.Rules))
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

// Users is the named users of a set of rules, sorted.
func (r Rules) UserNames() []string {
	out := make([]string, 0, len(r.Users))
	for n := range r.Users {
		out = append(out, n)
	}
	sort.Strings(out)
	return out
}
