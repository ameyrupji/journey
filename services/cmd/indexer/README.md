# indexer

Reads every Kinesis shard (`GetRecords` polling) and writes:
- ClickHouse `journey.events` (rows) and `journey.replay_chunks` (S3 pointers),
- S3 segment objects `replay/app=<app>/dt=<date>/seg-<uuid>.gz` (flush at 4 MiB or 30 s),
- Mongo `sessions` and `session_identity` (bulk upserts), `checkpoints`.

Checkpoints are saved per shard, only when no replay chunk is buffered. Restart resumes after the checkpoint.

## Environment
| Variable | Default | Notes |
|---|---|---|
| `KINESIS_STREAM`, `S3_BUCKET` | required | |
| `CLICKHOUSE_ADDR` | 127.0.0.1:9000 | native protocol |
| `CLICKHOUSE_DB/USER/PASSWORD` | journey / journey / journey | |
| `MONGO_URI`, `MONGO_DB` | mongodb://127.0.0.1:27017, journey | connection string only (MongoDB is external) |
| `SEGMENT_MAX_BYTES`, `SEGMENT_MAX_AGE` | 4194304, 30s | |
| `START_POSITION` | TRIM_HORIZON | or `LATEST` for shards without a checkpoint |
| `SHARD_INDEX`, `SHARD_COUNT` | 0, 1 | run N instances, each owns shards where `shardNumber % N == index` |
| `S3_KMS_KEY`, `APP_KMS_KEYS` | | SSE-KMS key arn; `APP_KMS_KEYS=claims=arn,billing=arn` for per-app keys |

IAM: `s3:PutObject` (and `kms:GenerateDataKey` if keys are set), `kinesis:ListShards`, `GetShardIterator`, `GetRecords`.
