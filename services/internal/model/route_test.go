package model

import "testing"

func TestRoute(t *testing.T) {
	ev := func(typ string, route any) *JourneyEvent {
		return &JourneyEvent{Type: typ, Attrs: map[string]any{"route": route}}
	}
	cases := []struct {
		name string
		e    *JourneyEvent
		want string
	}{
		{"a navigation keeps its route as sent", ev("nav", "https://x.example/catalog"), "https://x.example/catalog"},
		{"a metric on a page", ev("metric", "/catalog"), "/catalog"},
		{"an error, a click and a request on a page", ev("error", "/checkout"), "/checkout"},
		{"a query string is not a page", ev("metric", "/catalog?patient=jane"), ""},
		{"free text from a custom event is not a page", ev("ui", "Jane Doe, DOB 1/1/1980"), ""},
		{"a protocol-relative URL is not a page", ev("metric", "//evil.example/x"), ""},
		{"a log event never carries a page", ev("log", "/catalog"), ""},
		{"too long", ev("metric", "/"+string(make([]byte, 300))), ""},
		{"not a string", ev("metric", 42), ""},
		{"no attrs", &JourneyEvent{Type: "metric"}, ""},
	}
	for _, c := range cases {
		if got := c.e.Route(); got != c.want {
			t.Errorf("%s: got %q, want %q", c.name, got, c.want)
		}
	}
}
