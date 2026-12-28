// Package flags is the model of feature flags, experiments and layers, and the one rule that decides which variant a session gets.
//
// A flag has variants with weights. An experiment measures a flag: a goal (an event a session either has or has not), and optionally a
// layer. A layer is a group of experiments that cannot overlap: a session is in at most one of them, because each experiment owns a slice
// of the layer's 10,000 buckets. Everything here is per micro app.
//
// The variant is a pure function of the session id and the published settings (Evaluate), so it is sticky for a session without any
// storage, and the SDK (web/sdk/src/flags.ts) and this package give the same answer: they share the test vectors in flags_test.go.
package flags

import (
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"
)

// Buckets is how finely traffic is cut: 10,000 buckets, so 0.01% is the smallest share.
const Buckets = 10000

var (
	// KeyRe is what a flag key, variant key, experiment id and layer id look like.
	KeyRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,62}$`)
	// AppRe is what a micro app name looks like.
	AppRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,62}$`)
	// EventRe is what a goal event name looks like (event names such as cart.add, click.rage, conversion).
	EventRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$`)
)

const (
	MaxVariants = 6
	StatusDraft = "draft"
	StatusRun   = "running"
	StatusEnded = "ended"
)

type Variant struct {
	Key    string  `json:"key" bson:"key"`
	Weight float64 `json:"weight" bson:"weight"` // relative: 50 and 50, or 1 and 3
}

// Flag is a feature flag of one micro app in one environment: the same key can exist in several environments with different values. Env is "" for
// production, and for a flag saved before environments existed (which is production); it is not part of the API's JSON, a request names its
// environment in the address.
type Flag struct {
	App         string    `json:"app" bson:"app"`
	Env         string    `json:"-" bson:"env"`
	Key         string    `json:"key" bson:"key"`
	Name        string    `json:"name" bson:"name"`
	Description string    `json:"description,omitempty" bson:"description"`
	Enabled     bool      `json:"enabled" bson:"enabled"` // off: everybody gets Default
	Rollout     float64   `json:"rollout" bson:"rollout"` // percent of sessions that get the variants; the rest get Default
	Default     string    `json:"default" bson:"default"` // the variant served when the flag is off, or a session is outside the rollout
	Variants    []Variant `json:"variants" bson:"variants"`
	UpdatedBy   string    `json:"updatedBy,omitempty" bson:"updatedBy"`
	UpdatedAt   int64     `json:"updatedAt,omitempty" bson:"updatedAt"`
}

// Layer is a group of experiments of one micro app that cannot overlap.
type Layer struct {
	App         string `json:"app" bson:"app"`
	ID          string `json:"id" bson:"id"`
	Name        string `json:"name" bson:"name"`
	Description string `json:"description,omitempty" bson:"description"`
	UpdatedBy   string `json:"updatedBy,omitempty" bson:"updatedBy"`
	UpdatedAt   int64  `json:"updatedAt,omitempty" bson:"updatedAt"`
}

// Goal is what an experiment tries to improve: a session either has an event of this name after it was exposed, or it has not.
// Direction says which way is better (an error event is better when there are fewer of them).
type Goal struct {
	Event     string `json:"event" bson:"event"`
	Direction string `json:"direction" bson:"direction"` // up or down
}

// Experiment measures one flag.
type Experiment struct {
	App        string  `json:"app" bson:"app"`
	ID         string  `json:"id" bson:"id"`
	Name       string  `json:"name" bson:"name"`
	Hypothesis string  `json:"hypothesis,omitempty" bson:"hypothesis"`
	Flag       string  `json:"flag" bson:"flag"`
	Goal       Goal    `json:"goal" bson:"goal"`
	Layer      string  `json:"layer,omitempty" bson:"layer"`
	Traffic    float64 `json:"traffic" bson:"traffic"` // percent of the layer (or of all sessions, with no layer) in the experiment
	Status     string  `json:"status" bson:"status"`
	// LayerStart is where the experiment's slice of the layer begins (in buckets), fixed when it starts, so ending another experiment never moves it.
	LayerStart int    `json:"layerStart" bson:"layerStart"`
	StartedAt  int64  `json:"startedAt,omitempty" bson:"startedAt"`
	EndedAt    int64  `json:"endedAt,omitempty" bson:"endedAt"`
	CreatedBy  string `json:"createdBy,omitempty" bson:"createdBy"`
	CreatedAt  int64  `json:"createdAt,omitempty" bson:"createdAt"`
	UpdatedAt  int64  `json:"updatedAt,omitempty" bson:"updatedAt"`
}

// Width is how many buckets the experiment owns.
func (e Experiment) Width() int { return int(e.Traffic*Buckets/100 + 0.5) }

// ValidateFlag says what is wrong with a flag definition, or nil.
func ValidateFlag(f Flag) error {
	switch {
	case !AppRe.MatchString(f.App):
		return errors.New("the app is a short lower case name such as catalog")
	case !KeyRe.MatchString(f.Key):
		return errors.New("the flag key is lower case letters, digits, - and _ (up to 63)")
	case strings.TrimSpace(f.Name) == "" || len(f.Name) > 80:
		return errors.New("the name is required (up to 80 characters)")
	case len(f.Description) > 400:
		return errors.New("the description is at most 400 characters")
	case f.Rollout < 0 || f.Rollout > 100:
		return errors.New("the rollout is a percentage from 0 to 100")
	case len(f.Variants) < 2 || len(f.Variants) > MaxVariants:
		return fmt.Errorf("a flag has 2 to %d variants", MaxVariants)
	}
	seen := map[string]bool{}
	var total float64
	for _, v := range f.Variants {
		if !KeyRe.MatchString(v.Key) {
			return errors.New("a variant key is lower case letters, digits, - and _ (up to 63)")
		}
		if seen[v.Key] {
			return fmt.Errorf("the variant %q is listed twice", v.Key)
		}
		if v.Weight < 0 || v.Weight > 1000 {
			return errors.New("a variant weight is from 0 to 1000")
		}
		seen[v.Key] = true
		total += v.Weight
	}
	if total <= 0 {
		return errors.New("at least one variant needs a weight above 0")
	}
	if !seen[f.Default] {
		return errors.New("the default must be one of the variants")
	}
	return nil
}

// ValidateLayer says what is wrong with a layer definition, or nil.
func ValidateLayer(l Layer) error {
	switch {
	case !AppRe.MatchString(l.App):
		return errors.New("the app is a short lower case name such as catalog")
	case !KeyRe.MatchString(l.ID):
		return errors.New("the layer id is lower case letters, digits, - and _ (up to 63)")
	case strings.TrimSpace(l.Name) == "" || len(l.Name) > 80:
		return errors.New("the name is required (up to 80 characters)")
	case len(l.Description) > 400:
		return errors.New("the description is at most 400 characters")
	}
	return nil
}

// ValidateExperiment says what is wrong with an experiment definition (its shape, not whether its flag or layer exist), or nil.
func ValidateExperiment(e Experiment) error {
	switch {
	case !AppRe.MatchString(e.App):
		return errors.New("the app is a short lower case name such as catalog")
	case !KeyRe.MatchString(e.ID):
		return errors.New("the experiment id is lower case letters, digits, - and _ (up to 63)")
	case strings.TrimSpace(e.Name) == "" || len(e.Name) > 80:
		return errors.New("the name is required (up to 80 characters)")
	case len(e.Hypothesis) > 400:
		return errors.New("the hypothesis is at most 400 characters")
	case !KeyRe.MatchString(e.Flag):
		return errors.New("choose the flag to test")
	case !EventRe.MatchString(e.Goal.Event):
		return errors.New("the goal is an event name such as conversion or cart.add")
	case e.Goal.Direction != "up" && e.Goal.Direction != "down":
		return errors.New("the goal direction is up (more is better) or down (fewer is better)")
	case e.Layer != "" && !KeyRe.MatchString(e.Layer):
		return errors.New("the layer id is lower case letters, digits, - and _ (up to 63)")
	case e.Traffic <= 0 || e.Traffic > 100:
		return errors.New("the traffic is a percentage above 0 and up to 100")
	}
	return nil
}

// FreeStart finds where an experiment of `width` buckets fits in a layer, next to the running experiments that already own slices
// (first fit from the start), or -1 when it does not fit.
func FreeStart(running []Experiment, width int) int {
	type span struct{ a, b int }
	var used []span
	for _, e := range running {
		used = append(used, span{e.LayerStart, e.LayerStart + e.Width()})
	}
	sort.Slice(used, func(i, j int) bool { return used[i].a < used[j].a })
	at := 0
	for _, u := range used {
		if u.a-at >= width {
			return at
		}
		if u.b > at {
			at = u.b
		}
	}
	if Buckets-at >= width {
		return at
	}
	return -1
}

// Hash is FNV-1a over the bytes of s, 32 bits. The SDK uses the same function.
func Hash(s string) uint32 {
	h := uint32(2166136261)
	for i := 0; i < len(s); i++ {
		h ^= uint32(s[i])
		h *= 16777619
	}
	return h
}

// Bucket is where a session falls for a purpose (a salt), from 0 to Buckets-1.
func Bucket(salt, session string) int { return int(Hash(salt+":"+session) % Buckets) }

// Live is what the SDK needs about a flag: the flag, and the running experiment on it (if any) with its slice of the layer.
type Live struct {
	Flag       Flag     `json:"flag"`
	Experiment *LiveExp `json:"experiment,omitempty"`
}

type LiveExp struct {
	ID    string `json:"id"`
	Layer string `json:"layer,omitempty"`
	// Start and Width are the experiment's slice, in buckets: of its layer, or (with no layer) of all sessions starting at 0.
	Start int `json:"start"`
	Width int `json:"width"`
}

// Result is what a session gets for a flag.
type Result struct {
	Variant string
	// Exposed: the session took part, so it counts in the experiment and an exposure event is sent. A flag that is off, a session
	// outside the rollout or outside the experiment's slice is served the default and is not exposed.
	Exposed    bool
	Experiment string
}

// Evaluate is the rule. It is deterministic in (live, session).
func Evaluate(l Live, session string) Result {
	f := l.Flag
	out := Result{Variant: f.Default}
	if !f.Enabled || session == "" {
		return out
	}
	if l.Experiment != nil {
		x := l.Experiment
		var b int
		if x.Layer != "" {
			b = Bucket("layer:"+x.Layer, session)
		} else {
			b = Bucket("exp:"+x.ID, session)
		}
		if b < x.Start || b >= x.Start+x.Width {
			return out // not in this experiment
		}
		out.Experiment = x.ID
	}
	if float64(Bucket("rollout:"+f.Key, session)) >= f.Rollout*Buckets/100 {
		out.Experiment = ""
		return out
	}
	var total float64
	for _, v := range f.Variants {
		total += v.Weight
	}
	salt := "var:" + f.Key
	if out.Experiment != "" {
		salt += ":" + out.Experiment
	}
	at := float64(Bucket(salt, session)) / Buckets * total
	for _, v := range f.Variants {
		if at < v.Weight {
			out.Variant = v.Key
			out.Exposed = true
			return out
		}
		at -= v.Weight
	}
	out.Variant = f.Variants[len(f.Variants)-1].Key
	out.Exposed = true
	return out
}
