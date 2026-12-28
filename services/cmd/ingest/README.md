# ingest

Accepts browser and backend telemetry, authenticates it, and writes batched records to Kinesis.

## Endpoints
`GET /healthz`, `POST /v1/replay`, `POST /v1/events`, `POST /v1/otlp/v1/traces` (see docs/contracts.md).

- Browser calls need `Authorization: Bearer <JWT>` and `X-Journey-Key`. OTLP needs only `X-Journey-Key`
  (collector, no end-user token), so OTLP events carry no `userHash`; the indexer keeps the identity from other
  records of the same session.
- Limits: replay 8 MiB decoded (records over 64 KiB are gzipped for Kinesis' 1 MiB limit), events 512 KiB / 500 events, OTLP 4 MiB (decoded). Gzip bombs are cut at the decoded limit (413).
- Per-subject token bucket rate limit (429).

## Environment
| Variable | Default | Notes |
|---|---|---|
| `PORT` | 8080 | |
| `KINESIS_STREAM` | required | |
| `APP_KEYS` | required | `key1=app1,key2=app2` |
| `USER_HASH_KEY` | required | HMAC key for username hashes (keep in Secrets Manager) |
| `JWT_HS256_SECRET` | | local dev |
| `JWT_JWKS_URL` | | prod (RS256) |
| `JWT_ISSUER`, `JWT_AUDIENCE` | | optional checks |
| `CORS_ORIGINS` | | comma separated allowlist for browser SDKs |
| `SERVICE_APPS` | | `claims-api=claims,billing-api=billing`: maps backend `service.name` to the owning micro app so grants apply to backend spans. Unmapped services keep their own name. |
| `RATE_LIMIT_RPS`, `RATE_LIMIT_BURST` | 50, 100 | per user subject |
| `AWS_*` | | standard SDK variables, `AWS_ENDPOINT_URL` for the emulator |

IAM: `kinesis:PutRecords`, `kinesis:PutRecord`, plus `kms:GenerateDataKey` for an encrypted stream.
