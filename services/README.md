# Journey AWS: Go services

One Go module, three services (see [../docs/contracts.md](../docs/contracts.md) for all wire contracts):

| Service | Port | Role |
|---|---|---|
| [`ingest`](cmd/ingest/README.md) | 8080 | HTTP in, validates and writes records to Kinesis |
| [`indexer`](cmd/indexer/README.md) | - | Kinesis consumer: ClickHouse events, S3 replay segments, Mongo sessions |
| [`query-api`](cmd/query-api/README.md) | 8081 | Session search, timeline, replay; redaction and audit |

Shared packages in `internal/`: `auth` (JWT HS256 + JWKS), `userhash`, `scrub`, `redact`, `otlp`, `segment`,
`producer` (Kinesis batching), `store` (ClickHouse, Mongo), `awsx` (SDK clients), `model`, `config`.

```
make test      # unit tests (race detector)
make build     # bin/ingest bin/indexer bin/query-api
make docker    # linux/arm64 images (distroless)
make e2e       # needs the emulator and `docker compose up` in infra/local
```

AWS clients honor `AWS_ENDPOINT_URL` and `AWS_CA_BUNDLE` (use `source ../infra/local/env.sh` for the emulator).
S3 uses path-style addressing automatically when a custom endpoint is set.

## Design notes
- **App identity** comes from the `X-Journey-Key` header, never from request bodies.
- **Replay storage**: the indexer packs many chunks into one S3 object (independent gzip members). ClickHouse stores
  `(s3_key, offset, length)` per chunk, and the query API fetches one chunk with a ranged GET. This keeps S3 PUT count low.
- **Delivery is at-least-once.** ClickHouse `events` and `replay_chunks` use ReplacingMergeTree (duplicates collapse),
  but Mongo counters (`eventCount`, `errorCount`) can over-count when a batch is replayed after a crash.
- **Checkpoints** advance only when no replay chunk is buffered, so a crash replays at most `SEGMENT_MAX_AGE` of data.
- **Scaling the indexer**: static shard partitioning with `SHARD_INDEX` / `SHARD_COUNT` (no lease coordination yet).
