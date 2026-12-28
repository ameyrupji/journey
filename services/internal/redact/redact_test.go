package redact

import (
	"testing"

	"journeyaws/services/internal/model"
)

func ev(app string) model.JourneyEvent {
	d := int64(5)
	return model.JourneyEvent{
		TS: 1, Type: "trace", App: app, Name: "GET /x", Severity: "error", TraceID: "t", SpanID: "s", DurationMs: &d,
		Attrs: map[string]any{"message": "secret", "stack": "at x"},
	}
}

func TestEventRedaction(t *testing.T) {
	a := Access{Apps: map[string]bool{"claims": true}}
	if got := Event(ev("claims"), a); got.TraceID != "t" || got.Attrs["message"] != "secret" {
		t.Errorf("allowed app was redacted: %+v", got)
	}
	got := Event(ev("billing"), a)
	if got.TraceID != "" || got.SpanID != "" || len(got.Attrs) != 0 {
		t.Errorf("detail leaked: %+v", got)
	}
	if got.Name != "GET /x" || got.Severity != "error" || got.DurationMs == nil || got.App != "billing" {
		t.Errorf("skeleton fields lost: %+v", got)
	}
}

func TestServiceNameIsSkeleton(t *testing.T) {
	e := ev("billing")
	e.Attrs["service"] = "billing-api"
	got := Event(e, Access{})
	if got.Attrs["service"] != "billing-api" || len(got.Attrs) != 1 {
		t.Errorf("service name should be the only attr kept: %+v", got.Attrs)
	}
	if plain := Event(ev("billing"), Access{}); plain.Attrs != nil {
		t.Errorf("no service, no attrs: %+v", plain.Attrs)
	}
}

func TestNavRouteKept(t *testing.T) {
	e := model.JourneyEvent{TS: 1, Type: "nav", App: "billing", Name: "route_change", Attrs: map[string]any{"route": "/billing/pay", "referrer": "/x"}}
	got := Event(e, Access{})
	if got.Attrs["route"] != "/billing/pay" || len(got.Attrs) != 1 {
		t.Errorf("%+v", got.Attrs)
	}
}

func TestAllAccessAndDetailApps(t *testing.T) {
	all := Access{All: true}
	if got := Event(ev("x"), all); got.TraceID != "t" {
		t.Error("admin redacted")
	}
	apps := DetailApps([]string{"a", "b", "c"}, Access{Apps: map[string]bool{"b": true}})
	if len(apps) != 1 || apps[0] != "b" {
		t.Errorf("%v", apps)
	}
	if got := DetailApps([]string{"a", "b"}, all); len(got) != 2 {
		t.Errorf("%v", got)
	}
	if got := DetailApps([]string{"a"}, Access{}); got == nil || len(got) != 0 {
		t.Errorf("want empty non-nil slice, got %#v", got)
	}
}
