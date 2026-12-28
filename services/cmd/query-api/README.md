# query-api

Serves the Journey UI. Every route needs a valid JWT. All authenticated users get the **skeleton**; detail needs
`journey_apps` (list, `"*"` = all) or `journey_admin: true` in the token.

| Route | Notes |
|---|---|
| `GET /v1/sessions?username=\|userHash=\|sessionId=&from&to&limit` | username is hashed server-side, exact match |
| `GET /v1/sessions/{id}` | summary, ordered `steps`, `detailApps`, `username` (only with detail access) |
| `GET /v1/sessions/{id}/timeline?cursor&limit&types&app` | events outside the caller's detail apps are redacted to skeleton fields |
| `GET /v1/sessions/{id}/replay?app=` | 403 without access to the app; without `app`, lists only allowed apps |
| `GET /v1/sessions/{id}/replay/{app}/{seq}` | rrweb events (JSON array), via S3 ranged GET |

Detail reads (`timeline.detail`, `replay.list`, `replay.read`, `session.identity`) are written to `journey.audit`.

## Environment
| Variable | Default | Notes |
|---|---|---|
| `PORT` | 8081 | |
| `S3_BUCKET`, `USER_HASH_KEY` | required | key must match ingest |
| `JWT_HS256_SECRET` / `JWT_JWKS_URL`, `JWT_ISSUER`, `JWT_AUDIENCE` | | as ingest |
| `CORS_ORIGINS` | | comma separated allowlist |
| `CLICKHOUSE_*`, `MONGO_URI`, `MONGO_DB` | | as indexer |

IAM: `s3:GetObject` (+ `kms:Decrypt` for encrypted segments).
