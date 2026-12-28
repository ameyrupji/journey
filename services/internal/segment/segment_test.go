package segment

import (
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"io"
	"strings"
	"testing"
	"time"
)

func gunzip(t *testing.T, b []byte) string {
	t.Helper()
	zr, err := gzip.NewReader(bytes.NewReader(b))
	if err != nil {
		t.Fatal(err)
	}
	out, err := io.ReadAll(zr)
	if err != nil {
		t.Fatal(err)
	}
	return string(out)
}

func TestRangedReadOfEachChunk(t *testing.T) {
	store := map[string][]byte{}
	w := New(1<<20, time.Hour, func(_ context.Context, k string, d []byte) error { store[k] = append([]byte(nil), d...); return nil })
	chunks := map[uint32]string{1: `{"seq":1}`, 2: `{"seq":2,"x":"yyyyyyyy"}`, 3: `{"seq":3}`}
	for seq := uint32(1); seq <= 3; seq++ {
		if err := w.Add(Chunk{SessionID: "s", App: "claims", Seq: seq, TS: 1}, []byte(chunks[seq])); err != nil {
			t.Fatal(err)
		}
	}
	w.Add(Chunk{SessionID: "s2", App: "billing", Seq: 1, TS: 1}, []byte(`{"b":1}`))
	if w.Empty() {
		t.Fatal("should not be empty")
	}
	entries, err := w.Flush(context.Background(), true)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 4 || len(store) != 2 || !w.Empty() {
		t.Fatalf("entries=%d objects=%d empty=%v", len(entries), len(store), w.Empty())
	}
	for _, e := range entries {
		obj := store[e.Key]
		part := obj[e.Offset : e.Offset+e.Length] // what an S3 ranged GET returns
		got := gunzip(t, part)
		want := chunks[e.Seq]
		if e.App == "billing" {
			want = `{"b":1}`
		}
		if got != want {
			t.Errorf("%s seq %d: got %q want %q", e.App, e.Seq, got, want)
		}
	}
	// whole object is also a valid multi-member gzip stream
	for k, obj := range store {
		if len(gunzip(t, obj)) == 0 {
			t.Errorf("%s empty", k)
		}
	}
}

func TestKeyLayout(t *testing.T) {
	k := Key("claims", time.Date(2026, 11, 23, 23, 0, 0, 0, time.UTC))
	if !strings.HasPrefix(k, "replay/app=claims/dt=2026-11-23/seg-") || !strings.HasSuffix(k, ".gz") {
		t.Errorf("key %q", k)
	}
}

func TestDueBySizeAndAge(t *testing.T) {
	now := time.Now()
	w := New(10, time.Minute, func(context.Context, string, []byte) error { return nil })
	w.Now = func() time.Time { return now }
	if w.Due() {
		t.Error("empty writer due")
	}
	w.Add(Chunk{App: "a"}, bytes.Repeat([]byte("x"), 200))
	if !w.Due() {
		t.Error("size threshold not detected")
	}
	w2 := New(1<<20, time.Minute, func(context.Context, string, []byte) error { return nil })
	w2.Now = func() time.Time { return now }
	w2.Add(Chunk{App: "a"}, []byte("x"))
	if w2.Due() {
		t.Error("due too early")
	}
	w2.Now = func() time.Time { return now.Add(2 * time.Minute) }
	if !w2.Due() {
		t.Error("age threshold not detected")
	}
	// non-forced flush only uploads due buffers
	n := 0
	w2.Put = func(context.Context, string, []byte) error { n++; return nil }
	if _, err := w2.Flush(context.Background(), false); err != nil || n != 1 {
		t.Errorf("flush err=%v n=%d", err, n)
	}
}

func TestPutFailureKeepsBuffer(t *testing.T) {
	fail := true
	w := New(1<<20, time.Hour, func(context.Context, string, []byte) error {
		if fail {
			return errors.New("boom")
		}
		return nil
	})
	w.Add(Chunk{App: "a", SessionID: "s", Seq: 1}, []byte("x"))
	if _, err := w.Flush(context.Background(), true); err == nil {
		t.Fatal("expected error")
	}
	if w.Empty() {
		t.Fatal("buffer dropped on failure")
	}
	fail = false
	entries, err := w.Flush(context.Background(), true)
	if err != nil || len(entries) != 1 || !w.Empty() {
		t.Errorf("retry: err=%v entries=%d", err, len(entries))
	}
}
