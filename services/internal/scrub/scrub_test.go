package scrub

import (
	"strings"
	"testing"
)

func TestURL(t *testing.T) {
	cases := map[string]string{
		"/claims/42?patient=123&ssn=1": "/claims/42",
		"/a#frag":                      "/a",
		"https://x.test/p?q=1#f":       "https://x.test/p",
		"/plain":                       "/plain",
		"":                             "",
	}
	for in, want := range cases {
		if got := URL(in); got != want {
			t.Errorf("URL(%q)=%q want %q", in, got, want)
		}
	}
}

func TestAttrs(t *testing.T) {
	a := map[string]any{"url": "/x?a=1", "path": "/y?b=2", "status": 200, "message": "keep?this"}
	Attrs(a)
	if a["url"] != "/x" || a["path"] != "/y" || a["status"] != 200 || a["message"] != "keep?this" {
		t.Fatalf("%v", a)
	}
}

func TestFeedback(t *testing.T) {
	a := map[string]any{"score": float64(9), "comment": "  call me on 555 123 4567 or a.b@x.org, member 123456  "}
	if !Feedback(a) || a["score"] != 9 || a["comment"] != "call me on [number] or [email], member [number]" {
		t.Fatalf("%v", a)
	}
	for _, bad := range []any{float64(11), float64(-1), 7.5, "9", nil} {
		if Feedback(map[string]any{"score": bad}) {
			t.Errorf("score %v kept", bad)
		}
	}
	long := map[string]any{"score": float64(0), "comment": strings.Repeat("é", 600)}
	if !Feedback(long) || len([]rune(long["comment"].(string))) != MaxComment {
		t.Fatal("comment not cut")
	}
	e := map[string]any{"score": float64(5), "comment": "   ", "x": 1}
	if !Feedback(e) || e["comment"] != nil {
		t.Fatalf("%v", e)
	}
}
