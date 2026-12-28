#!/usr/bin/env bash
# Starts the Journey backend locally: ingest :8080, query-api :8081 and indexer, against the emulator (:9297),
# ClickHouse and Mongo from infra/local. Prints PIDs to $OUT/pids. Stop with ./stack.sh stop.
set -uo pipefail
cd "$(dirname "$0")"
OUT=${OUT:-/tmp/journey-stack}; mkdir -p "$OUT"
if [ "${1:-}" = stop ]; then [ -f "$OUT/pids" ] && xargs kill < "$OUT/pids" 2>/dev/null; rm -f "$OUT/pids"; exit 0; fi
source ../infra/local/env.sh
export JWT_HS256_SECRET=dev-secret USER_HASH_KEY=dev-user-hash-key
export CORS_ORIGINS=http://127.0.0.1:5173,http://127.0.0.1:5180,http://localhost:5173,http://localhost:5180,http://127.0.0.1:5181,http://localhost:5181
STREAM=journey-it BUCKET=journey-it
( cd ../services && go build -o "$OUT/ingest" ./cmd/ingest && go build -o "$OUT/indexer" ./cmd/indexer && go build -o "$OUT/query-api" ./cmd/query-api ) || exit 1
# Start from an empty stream, like the stores below: otherwise the indexer re-reads records from earlier runs into the freshly wiped stores.
if aws kinesis describe-stream-summary --stream-name $STREAM >/dev/null 2>&1; then
  aws kinesis delete-stream --stream-name $STREAM --enforce-consumer-deletion >/dev/null 2>&1
  for i in $(seq 1 30); do aws kinesis describe-stream-summary --stream-name $STREAM >/dev/null 2>&1 || break; sleep 1; done
fi
aws kinesis create-stream --stream-name $STREAM --shard-count 2
aws s3api head-bucket --bucket $BUCKET >/dev/null 2>&1 || aws s3api create-bucket --bucket $BUCKET >/dev/null
for i in $(seq 1 30); do [ "$(aws kinesis describe-stream-summary --stream-name $STREAM --query StreamDescriptionSummary.StreamStatus --output text 2>/dev/null)" = ACTIVE ] && break; sleep 1; done
docker exec local-clickhouse-1 clickhouse-client -u journey --password journey -q "ALTER TABLE journey.events ADD COLUMN IF NOT EXISTS environment LowCardinality(String) DEFAULT '' AFTER app" 2>&1 | head -2
docker exec local-clickhouse-1 clickhouse-client -u journey --password journey -q "TRUNCATE TABLE journey.events; TRUNCATE TABLE journey.replay_chunks; TRUNCATE TABLE journey.audit" 2>&1 | head -2
docker exec local-mongo-1 mongosh --quiet journey --eval "db.dropDatabase()" >/dev/null
# The backends of each micro app (service=app), and the key each backend reads its configuration with (key=service). checkout has two backends.
SVC_APPS=catalog-api=catalog,checkout-api=checkout,payments-api=checkout
SVC_KEYS=svc-catalog-api=catalog-api,svc-checkout-api=checkout-api,svc-payments-api=payments-api
CH="CLICKHOUSE_ADDR=127.0.0.1:9000 CLICKHOUSE_USER=journey CLICKHOUSE_PASSWORD=journey CLICKHOUSE_DB=journey MONGO_URI=mongodb://127.0.0.1:27017 MONGO_DB=journey"
: > "$OUT/pids"
env $CH KINESIS_STREAM=$STREAM APP_KEYS=key-shell=shell,key-claims=claims,key-billing=billing,key-catalog=catalog,key-checkout=checkout,key-rrweb=rrweb-maple-market SERVICE_APPS=$SVC_APPS SERVICE_KEYS=$SVC_KEYS S3_BUCKET=$BUCKET SUITE_APPS=shell=maple-market,catalog=maple-market,checkout=maple-market CAPTURE_POLL=2s PORT=8080 "$OUT/ingest" > "$OUT/ingest.log" 2>&1 & echo $! >> "$OUT/pids"
env $CH KINESIS_STREAM=$STREAM S3_BUCKET=$BUCKET "$OUT/indexer" > "$OUT/indexer.log" 2>&1 & echo $! >> "$OUT/pids"
env $CH S3_BUCKET=$BUCKET SERVICE_APPS=$SVC_APPS SUITE_APPS=shell=maple-market,catalog=maple-market,checkout=maple-market PORT=8081 "$OUT/query-api" > "$OUT/query.log" 2>&1 & echo $! >> "$OUT/pids"
# Sample backend (Spring Boot, one jar in three roles): catalog :5191, checkout :5192, auth :5193.
# The first two export OpenTelemetry spans to ingest with their micro app's key. See sample-apps/maple-api.
JAR=../sample-apps/maple-api/target/maple-api-0.1.0.jar
# build the jar when it is missing or any source is newer than it
{ [ -f "$JAR" ] && [ -z "$(find ../sample-apps/maple-api/src ../sample-apps/maple-api/pom.xml -newer "$JAR" -print -quit)" ]; } || ( cd ../sample-apps/maple-api && mvn -q -DskipTests package ) || exit 1
for role in catalog checkout auth; do
  java -jar "$JAR" --spring.profiles.active=$role > "$OUT/$role-api.log" 2>&1 & echo $! >> "$OUT/pids"
done
sleep 3
for u in 8080 8081; do curl -sf http://127.0.0.1:$u/healthz >/dev/null && echo "up :$u" || { echo "DOWN :$u"; tail -3 "$OUT"/*.log; }; done
for u in 5191 5192 5193; do
  for i in $(seq 1 40); do curl -sf http://127.0.0.1:$u/actuator/health >/dev/null && break; sleep 1; done
  curl -sf http://127.0.0.1:$u/actuator/health >/dev/null && echo "up :$u" || { echo "DOWN :$u"; tail -5 "$OUT"/*-api.log; }
done

# Demo API catalog (which app, team and category owns a backend service; display only). Only checkout-api is mapped, so the
# Backend view shows one mapped app and one "Unmapped services" group (catalog-api). Real catalogs will be imported later.
ADMIN=$(node -e 'const c=require("crypto"),b=o=>Buffer.from(JSON.stringify(o)).toString("base64url");const h=b({alg:"HS256",typ:"JWT"}),p=b({sub:"seed",preferred_username:"seed",exp:Math.floor(Date.now()/1000)+300,journey_admin:true});console.log(h+"."+p+"."+c.createHmac("sha256","dev-secret").update(h+"."+p).digest("base64url"))')
curl -sf -X PUT http://127.0.0.1:8081/v1/catalog/services/checkout-api/override -H "Authorization: Bearer $ADMIN" -H 'Content-Type: application/json' \
  -d '{"apiUrl":"/api/checkout","appId":"APP-2001","appName":"Checkout","team":"Payments Platform","contact":"#payments-oncall","category":"billing"}' >/dev/null && echo "seeded catalog: checkout-api" || echo "could not seed the API catalog"
# A second catalog row, keyed by URL: catalog-api's GET /api/recommendations spans join to it (catalog-api itself stays unmapped).
curl -sf -X PUT http://127.0.0.1:8081/v1/catalog/services/recommendations-api/override -H "Authorization: Bearer $ADMIN" -H 'Content-Type: application/json' \
  -d '{"apiUrl":"/api/recommendations","appId":"APP-3001","appName":"Recommendations","team":"Recommendations","category":"personalization"}' >/dev/null && echo "seeded catalog: recommendations-api" || echo "could not seed recommendations-api"
# Optional: SEED=1 ./stack.sh also fills the fresh stores with a fortnight of believable traffic (see seed.mjs; SEED_ARGS="--days=21 --scale=2").
if [ -n "${SEED:-}" ]; then node seed.mjs ${SEED_ARGS:-} && node seed-rollout.mjs; fi
