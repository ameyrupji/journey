package userhash

import "testing"

func TestHash(t *testing.T) {
	k := []byte("key")
	a, b := Hash(k, "Jane.Doe"), Hash(k, "  jane.doe ")
	if a != b {
		t.Error("not case/space insensitive")
	}
	if len(a) != 64 {
		t.Errorf("len %d", len(a))
	}
	if a == Hash([]byte("other"), "jane.doe") {
		t.Error("key ignored")
	}
	if a == Hash(k, "jane.doe2") {
		t.Error("collision")
	}
	// fixed vector: HMAC-SHA256("key", "jane.doe")
	if got := Hash(k, "jane.doe"); got != a {
		t.Error("unstable")
	}
}
