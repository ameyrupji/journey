// Package redact removes detail-tier fields from events a caller may not see in detail.
package redact

import "journeyaws/services/internal/model"

// Access describes which apps a caller may open in detail.
type Access struct {
	All  bool
	Apps map[string]bool
}

func (a Access) Allows(app string) bool { return a.All || a.Apps[app] }

// Event returns the event as the caller may see it. Skeleton fields are always kept;
// attrs (except the nav route and a backend span's service name), traceId and spanId are removed without detail access.
// The service name is skeleton on purpose: it is not health data, and it lets everyone see which API a span came from
// and which app, team and category the API catalog says owns it.
func Event(e model.JourneyEvent, a Access) model.JourneyEvent {
	if a.Allows(e.App) {
		return e
	}
	out := model.JourneyEvent{
		EventID: e.EventID, TS: e.TS, Type: e.Type, App: e.App, Name: e.Name,
		Severity: e.Severity, DurationMs: e.DurationMs,
	}
	if r := e.Route(); r != "" {
		out.Attrs = map[string]any{"route": r}
	}
	if svc, ok := e.Attrs["service"].(string); ok && svc != "" {
		if out.Attrs == nil {
			out.Attrs = map[string]any{}
		}
		out.Attrs["service"] = svc
	}
	return out
}

// DetailApps filters the apps of a session down to those the caller may open.
func DetailApps(apps []string, a Access) []string {
	out := []string{}
	for _, app := range apps {
		if a.Allows(app) {
			out = append(out, app)
		}
	}
	return out
}
