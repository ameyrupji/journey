// Command indexer consumes Kinesis, writes ClickHouse events, S3 replay segments and Mongo session documents.
package main

import (
	"bytes"
	"context"
	"log/slog"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/kinesis/types"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	s3types "github.com/aws/aws-sdk-go-v2/service/s3/types"

	"journeyaws/services/internal/awsx"
	"journeyaws/services/internal/config"
	"journeyaws/services/internal/segment"
	"journeyaws/services/internal/store"
)

type indexer struct {
	log     *slog.Logger
	sink    *sink
	writer  *segment.Writer
	pending []segment.Entry // uploaded but not yet recorded in ClickHouse
	lastSeq map[string]string
	dirty   map[string]bool
	cp      func(ctx context.Context, shard, seq string) error

	guard    *guard
	reported map[string]bool // sessions whose owner mismatch was already audited (one audit row per session)
}

func (x *indexer) handle(ctx context.Context, b batch) {
	if b.closed || len(b.payloads) == 0 {
		return
	}
	recs, bad := decode(b.payloads)
	retry(ctx, x.log, "session guard", func() error { return x.guard.prepare(ctx, recs) })
	res := transformRecords(recs, x.guard)
	res.Bad += bad
	x.reportDrops(ctx, res)
	x.log.Debug("batch", "shard", b.shard, "records", len(b.payloads), "rows", len(res.Rows), "chunks", len(res.Chunks), "bad", res.Bad, "sessions", len(res.Aggs))
	if res.Bad > 0 {
		x.log.Warn("undecodable records skipped", "count", res.Bad)
	}
	retry(ctx, x.log, "insert events", func() error { return x.sink.insertEvents(ctx, res.Rows) })
	retry(ctx, x.log, "upsert sessions", func() error { return x.sink.upsertSessions(ctx, res.Aggs) })
	for _, c := range res.Chunks {
		if err := x.writer.Add(segment.Chunk{SessionID: c.SessionID, App: c.App, Seq: c.Seq, TS: c.TS}, c.Raw); err != nil {
			x.log.Error("segment add", "err", err)
		}
	}
	x.lastSeq[b.shard] = b.lastSeq
	x.dirty[b.shard] = true
}

// reportDrops logs what the session guard rejected and writes one audit row per session with an owner mismatch.
func (x *indexer) reportDrops(ctx context.Context, res batchResult) {
	if res.DroppedEvents > 0 || res.DroppedReplay > 0 {
		x.log.Warn("session cap reached, data dropped", "events", res.DroppedEvents, "replay_chunks", res.DroppedReplay)
	}
	if res.DroppedOwner == 0 {
		return
	}
	x.log.Warn("records from a user who does not own the session were dropped", "records", res.DroppedOwner, "sessions", len(res.Mismatch))
	if len(x.reported) > 10_000 {
		x.reported = map[string]bool{}
	}
	for sid, hash := range res.Mismatch {
		if x.reported[sid] {
			continue
		}
		x.reported[sid] = true
		if err := x.sink.auditOwnerMismatch(ctx, sid, hash); err != nil {
			x.log.Error("audit owner mismatch", "err", err, "session", sid)
		}
	}
}

// tick flushes due segments, records their pointers and advances checkpoints once nothing is buffered.
func (x *indexer) tick(ctx context.Context, force bool) {
	if force || x.writer.Due() {
		entries, err := x.writer.Flush(ctx, true)
		if err != nil {
			x.log.Error("segment flush", "err", err)
		}
		x.pending = append(x.pending, entries...)
	}
	if len(x.pending) > 0 {
		if err := x.sink.insertChunks(ctx, x.pending); err != nil {
			x.log.Error("insert replay_chunks", "err", err)
			return
		}
		x.pending = nil
	}
	if !x.writer.Empty() {
		return // buffered chunks not yet durable: do not checkpoint
	}
	for shard := range x.dirty {
		if err := x.cp(ctx, shard, x.lastSeq[shard]); err != nil {
			x.log.Error("checkpoint", "shard", shard, "err", err)
			continue
		}
		delete(x.dirty, shard)
	}
}

func retry(ctx context.Context, log *slog.Logger, what string, f func() error) {
	d := 500 * time.Millisecond
	for ctx.Err() == nil {
		err := f()
		if err == nil {
			return
		}
		log.Error(what, "err", err, "retry_in", d)
		select {
		case <-time.After(d):
		case <-ctx.Done():
			return
		}
		d = min(d*2, 15*time.Second)
	}
}

func main() {
	lvl := slog.LevelInfo
	if config.Str("LOG_LEVEL", "info") == "debug" {
		lvl = slog.LevelDebug
	}
	log := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: lvl}))
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	stream, bucket := config.Str("KINESIS_STREAM", ""), config.Str("S3_BUCKET", "")
	if stream == "" || bucket == "" {
		log.Error("KINESIS_STREAM and S3_BUCKET are required")
		os.Exit(1)
	}
	cfg, err := awsx.Config(ctx)
	if err != nil {
		log.Error("aws config", "err", err)
		os.Exit(1)
	}
	ch, err := store.OpenClickHouse(config.Str("CLICKHOUSE_ADDR", "127.0.0.1:9000"), config.Str("CLICKHOUSE_DB", "journey"),
		config.Str("CLICKHOUSE_USER", "journey"), config.Str("CLICKHOUSE_PASSWORD", "journey"))
	if err != nil {
		log.Error("clickhouse", "err", err)
		os.Exit(1)
	}
	mc, db, err := store.OpenMongo(ctx, config.Str("MONGO_URI", "mongodb://127.0.0.1:27017"), config.Str("MONGO_DB", "journey"))
	if err != nil {
		log.Error("mongo", "err", err)
		os.Exit(1)
	}
	defer mc.Disconnect(context.Background())
	if err := store.EnsureIndexes(ctx, db); err != nil {
		log.Error("mongo indexes", "err", err)
		os.Exit(1)
	}
	snk := &sink{ch: ch, db: db}

	s3c := awsx.S3(cfg)
	kmsKeys := config.Map("APP_KMS_KEYS") // app=arn; falls back to S3_KMS_KEY
	defKey := config.Str("S3_KMS_KEY", "")
	appOf := func(key string) string { // replay/app=<app>/dt=...
		const p = "replay/app="
		rest := key[len(p):]
		for i := range rest {
			if rest[i] == '/' {
				return rest[:i]
			}
		}
		return rest
	}
	put := func(ctx context.Context, key string, data []byte) error {
		in := &s3.PutObjectInput{Bucket: aws.String(bucket), Key: aws.String(key), Body: bytes.NewReader(data), ContentType: aws.String("application/gzip")}
		k := kmsKeys[appOf(key)]
		if k == "" {
			k = defKey
		}
		if k != "" {
			in.ServerSideEncryption = s3types.ServerSideEncryptionAwsKms
			in.SSEKMSKeyId = aws.String(k)
		}
		_, err := s3c.PutObject(ctx, in)
		return err
	}

	x := &indexer{
		log: log, sink: snk, lastSeq: map[string]string{}, dirty: map[string]bool{}, cp: snk.saveCheckpoint,
		// Per-session caps (journey events and rrweb events). Generous for real sessions, tight enough to bound a runaway one.
		guard:    newGuard(snk, int64(config.Int("MAX_SESSION_EVENTS", 10_000)), int64(config.Int("MAX_SESSION_REPLAY_EVENTS", 100_000))),
		reported: map[string]bool{},
		writer:   segment.New(config.Int("SEGMENT_MAX_BYTES", 4<<20), config.Dur("SEGMENT_MAX_AGE", 30*time.Second), put),
	}

	cps, err := snk.loadCheckpoints(ctx)
	if err != nil {
		log.Error("load checkpoints", "err", err)
		os.Exit(1)
	}
	start := types.ShardIteratorTypeTrimHorizon
	if config.Str("START_POSITION", "TRIM_HORIZON") == "LATEST" {
		start = types.ShardIteratorTypeLatest
	}
	c := &consumer{
		k: awsx.Kinesis(cfg), stream: stream, start: start, idx: config.Int("SHARD_INDEX", 0), cnt: config.Int("SHARD_COUNT", 1),
		out: make(chan batch, 8), log: log, started: map[string]bool{}, cps: cps,
	}
	if err := c.discover(ctx); err != nil {
		log.Error("list shards", "err", err)
		os.Exit(1)
	}
	log.Info("indexer started", "stream", stream, "bucket", bucket, "checkpoints", len(cps))

	tick := time.NewTicker(time.Second)
	disc := time.NewTicker(60 * time.Second)
	defer tick.Stop()
	defer disc.Stop()
	for {
		select {
		case b := <-c.out:
			x.handle(ctx, b)
			if x.writer.Due() {
				x.tick(ctx, false)
			}
		case <-tick.C:
			x.tick(ctx, false)
		case <-disc.C:
			if err := c.discover(ctx); err != nil {
				log.Error("list shards", "err", err)
			}
		case <-ctx.Done():
			fctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			x.tick(fctx, true)
			cancel()
			log.Info("indexer stopped")
			return
		}
	}
}
