package main

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"io"
	"time"

	"journeyaws/services/internal/model"
)

// eventRow is one row of journey.events.
type eventRow struct {
	EventID     string
	SessionID   string
	TS          time.Time
	ReceivedAt  time.Time
	App         string
	Environment string
	Type        string
	Name        string
	Severity    string
	TraceID     string
	SpanID      string
	DurationMs  *uint32
	Route       string
	Attrs       string
}

// sessionAgg is the per-batch aggregate applied to Mongo.
type sessionAgg struct {
	SessionID string
	UserHash  string
	Username  string
	MinTS     int64
	MaxTS     int64
	Apps      map[string]bool
	// Envs are the "app:environment" pairs seen in the batch, for the session filter by environment.
	Envs      map[string]bool
	Steps     []model.Step
	Errors    int64
	Events    int64
	HasReplay bool
	// ReplayEvents counts accepted rrweb events (the per-session replay cap is enforced on it).
	ReplayEvents int64
	IdentityOf   string // app that supplied the username
}

// chunkJob is a replay chunk waiting for a segment.
type chunkJob struct {
	SessionID string
	App       string
	Seq       uint32
	TS        int64
	Raw       []byte // {"sessionId","seq","events":[...]}
}

type batchResult struct {
	Rows   []eventRow
	Aggs   map[string]*sessionAgg
	Chunks []chunkJob
	Bad    int // undecodable records

	// Dropped by the session guard (see guard.go).
	DroppedOwner  int               // records posted by a user who does not own the session
	DroppedEvents int               // journey events over the per-session cap
	DroppedReplay int               // replay chunks over the per-session cap
	Mismatch      map[string]string // session id -> user hash that tried to write to someone else's session
}

func (b *batchResult) agg(sid string) *sessionAgg {
	a := b.Aggs[sid]
	if a == nil {
		a = &sessionAgg{SessionID: sid, Apps: map[string]bool{}, Envs: map[string]bool{}}
		b.Aggs[sid] = a
	}
	return a
}

func (a *sessionAgg) touch(ts int64) {
	if ts <= 0 {
		return
	}
	if a.MinTS == 0 || ts < a.MinTS {
		a.MinTS = ts
	}
	if ts > a.MaxTS {
		a.MaxTS = ts
	}
}

// decode parses raw Kinesis record payloads. Undecodable ones are counted, not returned.
func decode(payloads [][]byte) (recs []model.Record, bad int) {
	for _, p := range payloads {
		var rec model.Record
		if err := json.Unmarshal(maybeGunzip(p), &rec); err != nil || rec.SessionID == "" {
			bad++
			continue
		}
		recs = append(recs, rec)
	}
	return recs, bad
}

// transform is decode + transformRecords without any session guard (used by tests and simple callers).
func transform(payloads [][]byte) batchResult {
	recs, bad := decode(payloads)
	res := transformRecords(recs, nil)
	res.Bad += bad
	return res
}

// admitter decides which records may be written. nil admits everything.
type admitter interface {
	// owns reports whether userHash may write to the session. Records without a user (backend spans) always may.
	owns(sid, userHash string) bool
	// admitEvents returns how many of n journey events fit under the per-session cap.
	admitEvents(sid string, n int) int
	// admitReplay reports whether a replay chunk of n rrweb events fits under the per-session cap.
	admitReplay(sid string, n int) bool
}

// transformRecords converts records into rows, aggregates and chunk jobs. It is pure.
func transformRecords(recs []model.Record, g admitter) batchResult {
	res := batchResult{Aggs: map[string]*sessionAgg{}, Mismatch: map[string]string{}}
	for _, rec := range recs {
		if g != nil && !g.owns(rec.SessionID, rec.UserHash) {
			res.DroppedOwner++
			res.Mismatch[rec.SessionID] = rec.UserHash
			continue
		}
		// The aggregate is created only once something from the record is accepted, so a fully rejected record
		// can never create a phantom session.
		ident := func() *sessionAgg {
			a := res.agg(rec.SessionID)
			if rec.UserHash != "" && a.UserHash == "" {
				a.UserHash = rec.UserHash
			}
			if rec.Username != "" && a.Username == "" {
				a.Username = rec.Username
			}
			return a
		}
		switch rec.Kind {
		case "replay":
			var evs []struct {
				Timestamp int64 `json:"timestamp"`
			}
			json.Unmarshal(rec.Events, &evs)
			if g != nil && !g.admitReplay(rec.SessionID, len(evs)) {
				res.DroppedReplay++
				continue
			}
			a := ident()
			a.ReplayEvents += int64(len(evs))
			ts := rec.ReceivedAt
			var first int64
			for _, e := range evs {
				if e.Timestamp > 0 && (first == 0 || e.Timestamp < first) {
					first = e.Timestamp
				}
				a.touch(e.Timestamp)
			}
			if first > 0 {
				ts = first
			}
			a.touch(rec.ReceivedAt)
			a.HasReplay = true
			a.Apps[rec.App] = true
			raw, _ := json.Marshal(struct {
				SessionID string          `json:"sessionId"`
				Seq       uint32          `json:"seq"`
				Events    json.RawMessage `json:"events"`
			}{rec.SessionID, rec.Seq, rec.Events})
			res.Chunks = append(res.Chunks, chunkJob{SessionID: rec.SessionID, App: rec.App, Seq: rec.Seq, TS: ts, Raw: raw})
		case "event":
			var evs []model.JourneyEvent
			if err := json.Unmarshal(rec.Events, &evs); err != nil {
				res.Bad++
				continue
			}
			if g != nil {
				if n := g.admitEvents(rec.SessionID, len(evs)); n < len(evs) {
					res.DroppedEvents += len(evs) - n
					evs = evs[:n]
				}
			}
			if len(evs) == 0 {
				continue
			}
			a := ident()
			for _, e := range evs {
				app := e.App
				if app == "" {
					app = rec.App
				}
				a.Apps[app] = true
				env := model.NormalizeEnvironment(e.Environment)
				if env != "" {
					a.Envs[app+":"+env] = true
				}
				a.touch(e.TS)
				a.Events++
				if e.Severity == "error" || e.Type == "error" {
					a.Errors++
				}
				route := e.Route()
				if e.Type == "nav" {
					a.Steps = append(a.Steps, model.Step{TS: e.TS, App: app, Route: route})
				}
				attrs := "{}"
				if len(e.Attrs) > 0 {
					if b, err := json.Marshal(e.Attrs); err == nil {
						attrs = string(b)
					}
				}
				sev := e.Severity
				if sev == "" {
					sev = "info"
				}
				row := eventRow{
					EventID: e.EventID, SessionID: rec.SessionID, TS: time.UnixMilli(e.TS), ReceivedAt: time.UnixMilli(rec.ReceivedAt),
					App: app, Environment: env, Type: e.Type, Name: e.Name, Severity: sev, TraceID: e.TraceID, SpanID: e.SpanID, Route: route, Attrs: attrs,
				}
				if e.DurationMs != nil && *e.DurationMs >= 0 {
					d := uint32(*e.DurationMs)
					row.DurationMs = &d
				}
				res.Rows = append(res.Rows, row)
			}
		default:
			res.Bad++
		}
	}
	return res
}

// maybeGunzip returns the decompressed record if it starts with the gzip magic bytes (ingest compresses large records).
func maybeGunzip(p []byte) []byte {
	if len(p) < 2 || p[0] != 0x1f || p[1] != 0x8b {
		return p
	}
	zr, err := gzip.NewReader(bytes.NewReader(p))
	if err != nil {
		return p
	}
	defer zr.Close()
	out, err := io.ReadAll(io.LimitReader(zr, 32<<20))
	if err != nil {
		return p
	}
	return out
}
