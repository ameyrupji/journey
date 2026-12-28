// Package scrub removes sensitive parts of URLs before they are stored.
package scrub

import "strings"

// URL drops the query string and fragment. Absolute URLs keep scheme and host.
func URL(s string) string {
	if i := strings.IndexAny(s, "?#"); i >= 0 {
		return s[:i]
	}
	return s
}

// Attrs scrubs URL-like attributes in place.
func Attrs(attrs map[string]any) {
	for _, k := range []string{"url", "path", "route", "href", "referrer"} {
		if v, ok := attrs[k].(string); ok {
			attrs[k] = URL(v)
		}
	}
}
