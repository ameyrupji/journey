package main

import (
	"context"
	"testing"
)

// fakeStore is an in-memory ownerStore that also counts calls, so the tests can see the cache working.
type fakeStore struct {
	owners map[string]string
	info   map[string]sessionInfo
	loads  int
	claims int
}

func newFakeStore() *fakeStore {
	return &fakeStore{owners: map[string]string{}, info: map[string]sessionInfo{}}
}

func (f *fakeStore) load(_ context.Context, sid string) (sessionInfo, error) {
	f.loads++
	i := f.info[sid]
	i.owner = f.owners[sid]
	return i, nil
}

func (f *fakeStore) claim(_ context.Context, sid, h string) (string, error) {
	f.claims++
	if _, ok := f.owners[sid]; !ok {
		f.owners[sid] = h
	}
	return f.owners[sid], nil
}

func events(n int) []map[string]any {
	out := make([]map[string]any, n)
	for i := range out {
		out[i] = map[string]any{"ts": 1000 + i, "type": "ui", "name": "click"}
	}
	return out
}

func run(t *testing.T, g *guard, payloads ...[]byte) batchResult {
	t.Helper()
	recs, bad := decode(payloads)
	if bad != 0 {
		t.Fatalf("bad=%d", bad)
	}
	if err := g.prepare(context.Background(), recs); err != nil {
		t.Fatal(err)
	}
	return transformRecords(recs, g)
}

func TestFirstWriterOwnsTheSession(t *testing.T) {
	g := newGuard(newFakeStore(), 1000, 1000)
	res := run(t, g,
		rec("event", "s1", "shop", "alice", "alice", 0, 1, events(2)),
		rec("event", "s1", "shop", "mallory", "mallory", 0, 2, events(3)), // same session, different user
		rec("replay", "s1", "shop", "mallory", "mallory", 0, 3, []map[string]any{{"type": 2, "timestamp": 5}, {"type": 3, "timestamp": 6}}),
	)
	if res.DroppedOwner != 2 || res.Mismatch["s1"] != "mallory" {
		t.Fatalf("dropped=%d mismatch=%v", res.DroppedOwner, res.Mismatch)
	}
	a := res.Aggs["s1"]
	if a.UserHash != "alice" || a.Username != "alice" || a.Events != 2 || a.HasReplay || len(res.Chunks) != 0 {
		t.Errorf("only alice's data may be stored: %+v chunks=%d", a, len(res.Chunks))
	}
	if len(res.Rows) != 2 {
		t.Errorf("rows=%d", len(res.Rows))
	}
}

func TestOwnershipSurvivesRestartAndOtherIndexers(t *testing.T) {
	st := newFakeStore()
	run(t, newGuard(st, 1000, 1000), rec("event", "s1", "shop", "alice", "alice", 0, 1, events(1)))
	// A fresh guard (restarted indexer, or another worker) learns the owner from the store.
	res := run(t, newGuard(st, 1000, 1000), rec("event", "s1", "shop", "mallory", "mallory", 0, 2, events(1)))
	if res.DroppedOwner != 1 || len(res.Aggs) != 0 || len(res.Rows) != 0 {
		t.Errorf("mallory must be rejected without creating anything: %+v", res)
	}
}

func TestBackendSpansWithoutAUserMayJoinAnOwnedSession(t *testing.T) {
	g := newGuard(newFakeStore(), 1000, 1000)
	res := run(t, g,
		rec("event", "s1", "shop", "alice", "alice", 0, 1, events(1)),
		rec("event", "s1", "checkout-api", "", "", 0, 2, events(2)), // OTLP: authenticated by app key, no user
	)
	if res.DroppedOwner != 0 || res.Aggs["s1"].Events != 3 {
		t.Errorf("backend records must be accepted: dropped=%d events=%d", res.DroppedOwner, res.Aggs["s1"].Events)
	}
}

func TestBackendOnlyRecordsDoNotClaimASession(t *testing.T) {
	st := newFakeStore()
	g := newGuard(st, 1000, 1000)
	run(t, g, rec("event", "s1", "checkout-api", "", "", 0, 1, events(1)))
	if _, owned := st.owners["s1"]; owned || st.claims != 0 {
		t.Fatal("a backend span must not claim a session")
	}
	// The real user can still claim it afterwards.
	res := run(t, g, rec("event", "s1", "shop", "alice", "alice", 0, 2, events(1)))
	if res.DroppedOwner != 0 || st.owners["s1"] != "alice" {
		t.Errorf("alice should own it: %v dropped=%d", st.owners, res.DroppedOwner)
	}
}

func TestEventCapTrimsAndThenDrops(t *testing.T) {
	g := newGuard(newFakeStore(), 5, 1000)
	res := run(t, g, rec("event", "s1", "shop", "alice", "alice", 0, 1, events(4)), rec("event", "s1", "shop", "alice", "alice", 0, 2, events(4)))
	if res.Aggs["s1"].Events != 5 || res.DroppedEvents != 3 || len(res.Rows) != 5 {
		t.Fatalf("events=%d dropped=%d rows=%d", res.Aggs["s1"].Events, res.DroppedEvents, len(res.Rows))
	}
	res = run(t, g, rec("event", "s1", "shop", "alice", "alice", 0, 3, events(2)))
	if res.DroppedEvents != 2 || len(res.Aggs) != 0 {
		t.Errorf("over the cap nothing more is stored and no empty aggregate appears: %+v", res)
	}
}

func TestCapsStartFromWhatIsAlreadyStored(t *testing.T) {
	st := newFakeStore()
	st.info["s1"] = sessionInfo{events: 9, replay: 99}
	g := newGuard(st, 10, 100)
	res := run(t, g, rec("event", "s1", "shop", "alice", "alice", 0, 1, events(3)))
	if res.Aggs["s1"].Events != 1 || res.DroppedEvents != 2 {
		t.Errorf("only one event fits: %+v dropped=%d", res.Aggs["s1"], res.DroppedEvents)
	}
}

func TestReplayCapDropsWholeChunksAndStaysClosed(t *testing.T) {
	g := newGuard(newFakeStore(), 1000, 4)
	chunk := func(seq uint32, n int) []byte {
		evs := make([]map[string]any, n)
		for i := range evs {
			evs[i] = map[string]any{"type": 3, "timestamp": 100 + i}
		}
		return rec("replay", "s1", "shop", "alice", "alice", seq, 1, evs)
	}
	res := run(t, g, chunk(0, 3), chunk(1, 3), chunk(2, 1)) // 3 fit, the next 3 do not, and then nothing more may follow
	if len(res.Chunks) != 1 || res.DroppedReplay != 2 || res.Aggs["s1"].ReplayEvents != 3 {
		t.Errorf("chunks=%d dropped=%d events=%d", len(res.Chunks), res.DroppedReplay, res.Aggs["s1"].ReplayEvents)
	}
}

func TestSessionStateIsCached(t *testing.T) {
	st := newFakeStore()
	g := newGuard(st, 1000, 1000)
	run(t, g, rec("event", "s1", "shop", "alice", "alice", 0, 1, events(1)))
	run(t, g, rec("event", "s1", "shop", "alice", "alice", 0, 2, events(1)))
	if st.loads != 1 || st.claims != 1 {
		t.Errorf("loads=%d claims=%d, want 1 each", st.loads, st.claims)
	}
}
