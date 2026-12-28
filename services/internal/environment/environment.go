// Package environment is what Feature Flags, Dynamic Content and Application Configuration share about environments (production, staging,
// dev ...): the name rule, and that a name left out means production. Everything those three keep is separate per environment; what was
// saved before environments existed is production, so nothing had to be migrated.
package environment

import "regexp"

// Production is the environment a request without one is about, and the one all earlier data belongs to.
const Production = "production"

// Re is what an environment name looks like.
var Re = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,31}$`)

// Valid reports whether a name can be used for an environment ("" counts: it means production).
func Valid(name string) bool { return name == "" || Re.MatchString(name) }

// Norm writes a name out: "" is production.
func Norm(name string) string {
	if name == "" {
		return Production
	}
	return name
}
