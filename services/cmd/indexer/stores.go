package main

import (
	"context"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	"journeyaws/services/internal/segment"
)

type sink struct {
	ch driver.Conn
	db *mongo.Database
}

// load reads who owns a session and how much of it has been stored. Missing documents mean "new session".
func (s *sink) load(ctx context.Context, sid string) (sessionInfo, error) {
	var info sessionInfo
	var owner struct {
		UserHash string `bson:"userHash"`
	}
	switch err := s.db.Collection("session_owner").FindOne(ctx, bson.M{"_id": sid}).Decode(&owner); err {
	case nil:
		info.owner = owner.UserHash
	case mongo.ErrNoDocuments:
	default:
		return info, err
	}
	var doc struct {
		Events int64 `bson:"eventCount"`
		Replay int64 `bson:"replayEventCount"`
	}
	switch err := s.db.Collection("sessions").FindOne(ctx, bson.M{"_id": sid}, options.FindOne().SetProjection(bson.M{"eventCount": 1, "replayEventCount": 1})).Decode(&doc); err {
	case nil:
		info.events, info.replay = doc.Events, doc.Replay
	case mongo.ErrNoDocuments:
	default:
		return info, err
	}
	return info, nil
}

// claim stores userHash as the session's owner if nobody owns it yet (first writer wins) and returns the owner.
// It is atomic across indexers: a concurrent claim that loses the race re-reads the winner.
func (s *sink) claim(ctx context.Context, sid, userHash string) (string, error) {
	coll := s.db.Collection("session_owner")
	var doc struct {
		UserHash string `bson:"userHash"`
	}
	err := coll.FindOneAndUpdate(ctx, bson.M{"_id": sid},
		bson.M{"$setOnInsert": bson.M{"userHash": userHash, "claimedAt": time.Now()}},
		options.FindOneAndUpdate().SetUpsert(true).SetReturnDocument(options.After)).Decode(&doc)
	if mongo.IsDuplicateKeyError(err) { // two upserts raced; the other one won
		err = coll.FindOne(ctx, bson.M{"_id": sid}).Decode(&doc)
	}
	return doc.UserHash, err
}

// auditOwnerMismatch records an attempt to write to a session owned by someone else.
func (s *sink) auditOwnerMismatch(ctx context.Context, sid, userHash string) error {
	return s.ch.Exec(ctx, "INSERT INTO journey.audit (ts, actor, action, session_id, app, detail) VALUES (?, ?, ?, ?, ?, ?)",
		time.Now(), userHash, "ingest.owner_mismatch", sid, "", "records dropped: session belongs to another user")
}

func (s *sink) insertEvents(ctx context.Context, rows []eventRow) error {
	if len(rows) == 0 {
		return nil
	}
	b, err := s.ch.PrepareBatch(ctx, "INSERT INTO journey.events (event_id, session_id, ts, received_at, app, environment, type, name, severity, trace_id, span_id, duration_ms, route, attrs)")
	if err != nil {
		return err
	}
	for _, r := range rows {
		if err := b.Append(r.EventID, r.SessionID, r.TS, r.ReceivedAt, r.App, r.Environment, r.Type, r.Name, r.Severity, r.TraceID, r.SpanID, r.DurationMs, r.Route, r.Attrs); err != nil {
			return err
		}
	}
	return b.Send()
}

func (s *sink) insertChunks(ctx context.Context, entries []segment.Entry) error {
	if len(entries) == 0 {
		return nil
	}
	b, err := s.ch.PrepareBatch(ctx, "INSERT INTO journey.replay_chunks (session_id, app, seq, ts, s3_key, offset, length)")
	if err != nil {
		return err
	}
	for _, e := range entries {
		if err := b.Append(e.SessionID, e.App, e.Seq, time.UnixMilli(e.TS), e.Key, e.Offset, e.Length); err != nil {
			return err
		}
	}
	return b.Send()
}

// upsertSessions applies the per-batch aggregates to Mongo.
func (s *sink) upsertSessions(ctx context.Context, aggs map[string]*sessionAgg) error {
	if len(aggs) == 0 {
		return nil
	}
	var sessions, idents []mongo.WriteModel
	for sid, a := range aggs {
		apps := make([]string, 0, len(a.Apps))
		for k := range a.Apps {
			apps = append(apps, k)
		}
		addToSet := bson.M{"apps": bson.M{"$each": apps}}
		if len(a.Envs) > 0 {
			envs := make([]string, 0, len(a.Envs))
			for k := range a.Envs {
				envs = append(envs, k)
			}
			addToSet["envs"] = bson.M{"$each": envs}
		}
		upd := bson.M{
			"$addToSet": addToSet,
			"$inc":      bson.M{"errorCount": a.Errors, "eventCount": a.Events, "replayEventCount": a.ReplayEvents},
		}
		if a.MinTS > 0 {
			upd["$min"] = bson.M{"startedAt": a.MinTS}
			upd["$max"] = bson.M{"endedAt": a.MaxTS}
		}
		set := bson.M{}
		if a.UserHash != "" {
			set["userHash"] = a.UserHash
		}
		if a.HasReplay {
			set["hasReplay"] = true
		}
		if len(set) > 0 {
			upd["$set"] = set
		}
		if len(a.Steps) > 0 {
			upd["$push"] = bson.M{"steps": bson.M{"$each": a.Steps, "$slice": -500}}
		}
		sessions = append(sessions, mongo.NewUpdateOneModel().SetFilter(bson.M{"_id": sid}).SetUpdate(upd).SetUpsert(true))
		if a.Username != "" {
			idents = append(idents, mongo.NewUpdateOneModel().SetFilter(bson.M{"_id": sid}).SetUpsert(true).SetUpdate(bson.M{
				"$setOnInsert": bson.M{"username": a.Username},
				"$addToSet":    bson.M{"apps": bson.M{"$each": apps}},
			}))
		}
	}
	unordered := options.BulkWrite().SetOrdered(false)
	if _, err := s.db.Collection("sessions").BulkWrite(ctx, sessions, unordered); err != nil {
		return err
	}
	if len(idents) > 0 {
		if _, err := s.db.Collection("session_identity").BulkWrite(ctx, idents, unordered); err != nil {
			return err
		}
	}
	return nil
}

func (s *sink) loadCheckpoints(ctx context.Context) (map[string]string, error) {
	cur, err := s.db.Collection("checkpoints").Find(ctx, bson.M{})
	if err != nil {
		return nil, err
	}
	var docs []struct {
		ID  string `bson:"_id"`
		Seq string `bson:"seq"`
	}
	if err := cur.All(ctx, &docs); err != nil {
		return nil, err
	}
	out := map[string]string{}
	for _, d := range docs {
		out[d.ID] = d.Seq
	}
	return out, nil
}

func (s *sink) saveCheckpoint(ctx context.Context, shard, seq string) error {
	_, err := s.db.Collection("checkpoints").UpdateOne(ctx, bson.M{"_id": shard},
		bson.M{"$set": bson.M{"seq": seq, "updatedAt": time.Now()}}, options.UpdateOne().SetUpsert(true))
	return err
}
