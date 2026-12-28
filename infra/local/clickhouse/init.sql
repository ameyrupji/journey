CREATE DATABASE IF NOT EXISTS journey;

CREATE TABLE IF NOT EXISTS journey.events (
  event_id     String,
  session_id   String,
  ts           DateTime64(3),
  received_at  DateTime64(3),
  app          LowCardinality(String),
  environment  LowCardinality(String) DEFAULT '',  -- where the sending app runs (production, staging …); '' = not reported
  type         LowCardinality(String),
  name         String,
  severity     LowCardinality(String),
  trace_id     String,
  span_id      String,
  duration_ms  Nullable(UInt32),
  route        String,
  attrs        String  -- JSON, detail tier
) ENGINE = ReplacingMergeTree
PARTITION BY toYYYYMM(ts)
ORDER BY (session_id, ts, event_id)
TTL toDateTime(ts) + INTERVAL 1 YEAR DELETE;

CREATE TABLE IF NOT EXISTS journey.replay_chunks (
  session_id String,
  app        LowCardinality(String),
  seq        UInt32,
  ts         DateTime64(3),
  s3_key     String,
  offset     UInt64,
  length     UInt64
) ENGINE = ReplacingMergeTree
PARTITION BY toYYYYMM(ts)
ORDER BY (session_id, app, seq)
TTL toDateTime(ts) + INTERVAL 1 YEAR DELETE;

CREATE TABLE IF NOT EXISTS journey.audit (
  ts         DateTime64(3) DEFAULT now64(3),
  actor      String,
  action     LowCardinality(String),
  session_id String,
  app        LowCardinality(String),
  detail     String
) ENGINE = MergeTree
ORDER BY (ts, actor);

-- A stack created before environments existed gets the column here (idempotent).
ALTER TABLE journey.events ADD COLUMN IF NOT EXISTS environment LowCardinality(String) DEFAULT '' AFTER app;
