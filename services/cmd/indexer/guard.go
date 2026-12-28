package main

import (
	"context"

	"journeyaws/services/internal/model"
)

// The session guard protects session integrity at the one place that sees every record of a session in order
// (Kinesis partitions by session id, so one indexer worker handles a given session):
//
//   - Ownership: the first user to write to a session id owns it (first writer wins, stored in Mongo so it survives
//     restarts and is shared by every indexer). Records from any other user are dropped, so nobody can add events or
//     replay to, or take over, a session they did not start. The user hash comes from the verified token at ingest.
//     Backend spans carry no user (they are authenticated by app key) and may join any session.
//   - Caps: a session accepts at most MaxEvents journey events and MaxReplayEvents rrweb events. Beyond that,
//     records are dropped, which bounds storage and query cost for any single session id.

type sessionInfo struct {
	owner  string // user hash, "" when unclaimed
	events int64
	replay int64
}

// ownerStore is the persistence the guard needs.
type ownerStore interface {
	load(ctx context.Context, sid string) (sessionInfo, error)
	// claim makes userHash the owner unless the session already has one, and returns whoever owns it afterwards.
	claim(ctx context.Context, sid, userHash string) (owner string, err error)
}

type sessionState struct {
	sessionInfo
	replayFull bool
}

type guard struct {
	store ownerStore
	max   struct{ events, replay int64 }
	st    map[string]*sessionState
}

const maxCachedSessions = 100_000

func newGuard(store ownerStore, maxEvents, maxReplay int64) *guard {
	g := &guard{store: store, st: map[string]*sessionState{}}
	g.max.events, g.max.replay = maxEvents, maxReplay
	return g
}

// prepare loads (or claims) the state of every session in the batch. Call it before transformRecords; on error the
// whole batch should be retried.
func (g *guard) prepare(ctx context.Context, recs []model.Record) error {
	inBatch := map[string]bool{}
	for _, r := range recs {
		inBatch[r.SessionID] = true
		st := g.st[r.SessionID]
		if st == nil {
			info, err := g.store.load(ctx, r.SessionID)
			if err != nil {
				return err
			}
			st = &sessionState{sessionInfo: info}
			g.st[r.SessionID] = st
		}
		if r.UserHash != "" && st.owner == "" {
			owner, err := g.store.claim(ctx, r.SessionID, r.UserHash)
			if err != nil {
				return err
			}
			st.owner = owner
		}
	}
	// Bound memory: forget sessions that are not part of this batch (their state is reloaded from Mongo if they return).
	if len(g.st) > maxCachedSessions {
		for sid := range g.st {
			if !inBatch[sid] {
				delete(g.st, sid)
			}
		}
	}
	return nil
}

func (g *guard) owns(sid, userHash string) bool {
	if userHash == "" {
		return true
	}
	st := g.st[sid]
	return st == nil || st.owner == "" || st.owner == userHash
}

func (g *guard) admitEvents(sid string, n int) int {
	st := g.st[sid]
	if st == nil {
		return n
	}
	room := g.max.events - st.events
	if room < 0 {
		room = 0
	}
	if int64(n) > room {
		n = int(room)
	}
	st.events += int64(n)
	return n
}

func (g *guard) admitReplay(sid string, n int) bool {
	st := g.st[sid]
	if st == nil {
		return true
	}
	// Once a chunk does not fit, drop every later one too: replay with holes in it cannot be played back.
	if st.replayFull || st.replay+int64(n) > g.max.replay {
		st.replayFull = true
		return false
	}
	st.replay += int64(n)
	return true
}
