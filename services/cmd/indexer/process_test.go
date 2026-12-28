package main

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"testing"
)

func rec(kind, sid, app, uh, user string, seq uint32, received int64, events any) []byte {
	ev, _ := json.Marshal(events)
	b, _ := json.Marshal(map[string]any{"v": 1, "kind": kind, "sessionId": sid, "app": app, "userHash": uh, "username": user, "receivedAt": received, "seq": seq, "events": json.RawMessage(ev)})
	return b
}

func TestTransformEventsAndReplay(t *testing.T) {
	dur := 40
	payloads := [][]byte{
		rec("event", "s1", "claims", "h1", "jane", 0, 2000, []map[string]any{
			{"eventId": "e1", "ts": 1000, "type": "nav", "app": "claims", "name": "route_change", "attrs": map[string]any{"route": "/claims"}},
			{"eventId": "e2", "ts": 1500, "type": "error", "app": "claims", "name": "boom", "severity": "error", "durationMs": dur, "traceId": "t1", "attrs": map[string]any{"message": "x"}},
		}),
		rec("event", "s1", "billing-api", "", "", 0, 2100, []map[string]any{
			{"eventId": "e3", "ts": 1800, "type": "trace", "app": "billing-api", "name": "GET /pay"},
		}),
		rec("replay", "s1", "claims", "h1", "jane", 4, 3000, []map[string]any{{"type": 2, "timestamp": 900}, {"type": 3, "timestamp": 2500}}),
		[]byte("not json"),
		rec("wat", "s2", "claims", "", "", 0, 1, []int{}),
	}
	res := transform(payloads)
	if res.Bad != 2 {
		t.Errorf("bad=%d", res.Bad)
	}
	if len(res.Rows) != 3 {
		t.Fatalf("rows=%d", len(res.Rows))
	}
	r := res.Rows[1]
	if r.EventID != "e2" || r.DurationMs == nil || *r.DurationMs != 40 || r.TraceID != "t1" || r.Severity != "error" || r.TS.UnixMilli() != 1500 {
		t.Errorf("row: %+v", r)
	}
	if res.Rows[0].Route != "/claims" || res.Rows[2].Severity != "info" {
		t.Errorf("rows: %+v", res.Rows)
	}
	a := res.Aggs["s1"]
	if a.UserHash != "h1" || a.Username != "jane" {
		t.Errorf("identity: %+v", a)
	}
	if a.Events != 3 || a.Errors != 1 || !a.HasReplay {
		t.Errorf("counts: %+v", a)
	}
	if a.MinTS != 900 || a.MaxTS != 3000 {
		t.Errorf("time range %d..%d", a.MinTS, a.MaxTS)
	}
	if !a.Apps["claims"] || !a.Apps["billing-api"] || len(a.Apps) != 2 {
		t.Errorf("apps: %v", a.Apps)
	}
	if len(a.Steps) != 1 || a.Steps[0].Route != "/claims" || a.Steps[0].App != "claims" {
		t.Errorf("steps: %+v", a.Steps)
	}
	if len(res.Chunks) != 1 || res.Chunks[0].Seq != 4 || res.Chunks[0].TS != 900 || res.Chunks[0].App != "claims" {
		t.Fatalf("chunks: %+v", res.Chunks)
	}
	var doc struct {
		SessionID string            `json:"sessionId"`
		Seq       uint32            `json:"seq"`
		Events    []json.RawMessage `json:"events"`
	}
	if err := json.Unmarshal(res.Chunks[0].Raw, &doc); err != nil || doc.SessionID != "s1" || doc.Seq != 4 || len(doc.Events) != 2 {
		t.Errorf("chunk body: %v %+v", err, doc)
	}
}

func TestShardOwnership(t *testing.T) {
	if shardNumber("shardId-000000000000") != 0 || shardNumber("shardId-000000000012") != 12 {
		t.Error("shardNumber")
	}
	owned := 0
	for i := 0; i < 8; i++ {
		id := "shardId-00000000000" + string(rune('0'+i))
		n := 0
		for idx := 0; idx < 3; idx++ {
			if mine(id, idx, 3) {
				n++
			}
		}
		if n != 1 {
			t.Errorf("shard %s owned by %d instances", id, n)
		}
		owned += n
	}
	if !mine("shardId-000000000005", 0, 1) {
		t.Error("single instance must own all shards")
	}
}

func TestMaybeGunzip(t *testing.T) {
	plain := []byte(`{"v":1,"kind":"event","sessionId":"s","app":"claims","events":[]}`)
	var b bytes.Buffer
	zw := gzip.NewWriter(&b)
	zw.Write(plain)
	zw.Close()
	if got := maybeGunzip(b.Bytes()); !bytes.Equal(got, plain) {
		t.Errorf("gzip not decoded: %q", got)
	}
	if got := maybeGunzip(plain); !bytes.Equal(got, plain) {
		t.Errorf("plain changed: %q", got)
	}
	res := transform([][]byte{b.Bytes()})
	if res.Bad != 0 {
		t.Errorf("gzip record counted bad")
	}
}
