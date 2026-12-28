#!/usr/bin/env bash
# End-to-end check of ingest -> Kinesis -> indexer -> ClickHouse/S3/Mongo -> query API.
# Needs: emulator on :9297 (infra/local), `docker compose up` (ClickHouse, Mongo), Go, python3, curl.
# Creates its own stream and bucket and removes them afterwards.
set -uo pipefail
cd "$(dirname "$0")/.."
source ../infra/local/env.sh
SUF=$RANDOM
STREAM=journey-e2e-$SUF; BUCKET=journey-e2e-$SUF
OUT=$(mktemp -d); PIDS=()
SECRET=e2e-secret; UHK=e2e-user-hash-key
freeport(){ python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])'; }
ING=127.0.0.1:$(freeport); QRY=127.0.0.1:$(freeport)
pass=0; failn=0
check(){ if [ "$2" = "$3" ]; then echo "PASS  $1"; pass=$((pass+1)); else echo "FAIL  $1 (got '$2', want '$3')"; failn=$((failn+1)); fi; }
cleanup(){ for p in "${PIDS[@]:-}"; do kill "$p" 2>/dev/null; done; [ -z "${KEEP:-}" ] && aws kinesis delete-stream --stream-name $STREAM --enforce-consumer-deletion >/dev/null 2>&1
  aws s3 rb s3://$BUCKET --force >/dev/null 2>&1; docker exec local-mongo-1 mongosh --quiet journey --eval "db.checkpoints.deleteMany({})" >/dev/null 2>&1; rm -rf "$OUT"; }
trap cleanup EXIT

jwt(){ python3 - "$SECRET" "$@" <<'PY'
import sys,hmac,hashlib,base64,json,time
secret,user,apps=sys.argv[1],sys.argv[2],sys.argv[3]
b=lambda x:base64.urlsafe_b64encode(x).rstrip(b'=')
h=b(json.dumps({"alg":"HS256","typ":"JWT"}).encode())
c={"sub":user,"preferred_username":user,"exp":int(time.time())+3600,"journey_apps":[a for a in apps.split(',') if a]}
p=b(json.dumps(c).encode())
s=b(hmac.new(secret.encode(),h+b'.'+p,hashlib.sha256).digest())
print((h+b'.'+p+b'.'+s).decode())
PY
}

echo "== build"
go build -o $OUT/ingest ./cmd/ingest && go build -o $OUT/indexer ./cmd/indexer && go build -o $OUT/query-api ./cmd/query-api || exit 1
echo "== resources"
aws kinesis create-stream --stream-name $STREAM --shard-count 2 || exit 1
aws s3api create-bucket --bucket $BUCKET >/dev/null || exit 1
docker exec local-mongo-1 mongosh --quiet journey --eval "db.dropDatabase()" >/dev/null
docker exec local-clickhouse-1 clickhouse-client -u journey --password journey -q "TRUNCATE TABLE journey.events; TRUNCATE TABLE journey.replay_chunks; TRUNCATE TABLE journey.audit" 2>&1 | head -2
for i in $(seq 1 30); do [ "$(aws kinesis describe-stream-summary --stream-name $STREAM --query StreamDescriptionSummary.StreamStatus --output text 2>/dev/null)" = ACTIVE ] && break; sleep 1; done

export KINESIS_STREAM=$STREAM S3_BUCKET=$BUCKET USER_HASH_KEY=$UHK JWT_HS256_SECRET=$SECRET
LOG_LEVEL=debug APP_KEYS=key-claims=claims,key-billing=billing PORT=${ING#*:} $OUT/ingest >$OUT/ingest.log 2>&1 & PIDS+=($!)
LOG_LEVEL=debug SEGMENT_MAX_AGE=3s $OUT/indexer >$OUT/indexer.log 2>&1 & PIDS+=($!)
CORS_ORIGINS=http://localhost:5173 PORT=${QRY#*:} $OUT/query-api >$OUT/query.log 2>&1 & PIDS+=($!)
for i in $(seq 1 30); do curl -sf http://$ING/healthz >/dev/null && curl -sf http://$QRY/healthz >/dev/null && break; sleep 1; done

JANE=$(jwt Jane.Doe ""); ADMIN=$(jwt admin "*"); CLAIMS=$(jwt carl "claims"); NONE=$(jwt nobody "")
SID=e2e-session-$SUF
now=$(python3 -c 'import time;print(int(time.time()*1000))')
echo "== ingest"
post(){ curl -s -o /dev/null -w '%{http_code}' -X POST "$@"; }
# Bodies are built in variables first: bash 3.2 (macOS) mangles JSON quoting inside "$( )".
B1=$(printf '{"sessionId":"%s","events":[{"ts":%s,"type":"nav","name":"route_change","attrs":{"route":"/claims/42?ssn=1"}},{"ts":%s,"type":"error","name":"submit failed","severity":"error","traceId":"abc","attrs":{"message":"sensitive detail"}}]}' "$SID" "$now" "$((now+50))")
B2=$(printf '{"sessionId":"%s","events":[{"ts":%s,"type":"nav","name":"route_change","attrs":{"route":"/billing"}},{"ts":%s,"type":"ui","name":"click","attrs":{"target":"pay"}}]}' "$SID" "$((now+100))" "$((now+120))")
R0=$(printf '{"sessionId":"%s","seq":0,"events":[{"type":2,"timestamp":%s,"data":{"node":"snapshot"}}]}' "$SID" "$now")
RB=$(printf '{"sessionId":"%s","seq":0,"events":[{"type":2,"timestamp":%s,"data":{"node":"billing"}}]}' "$SID" "$((now+100))")
OT=$(printf '{"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"claims-api"}}]},"scopeSpans":[{"spans":[{"traceId":"abc","spanId":"s1","name":"POST /claims","startTimeUnixNano":"%s000000","endTimeUnixNano":"%s000000","attributes":[{"key":"journey.session_id","value":{"stringValue":"%s"}}],"status":{"code":2,"message":"db timeout"}}]}]}]}' "$((now+60))" "$((now+90))" "$SID")
H_JSON='Content-Type: application/json'
check "events (claims) accepted" "$(post http://$ING/v1/events -H "Authorization: Bearer $JANE" -H 'X-Journey-Key: key-claims' -H "$H_JSON" -d "$B1")" 202
check "events (billing) accepted" "$(post http://$ING/v1/events -H "Authorization: Bearer $JANE" -H 'X-Journey-Key: key-billing' -H "$H_JSON" -d "$B2")" 202
check "replay chunk 0 (claims) accepted" "$(post http://$ING/v1/replay -H "Authorization: Bearer $JANE" -H 'X-Journey-Key: key-claims' -H "$H_JSON" -d "$R0")" 202
printf '{"sessionId":"%s","seq":1,"events":[{"type":3,"timestamp":%s,"data":{"source":1}}]}' "$SID" "$((now+10))" | gzip > $OUT/r1.gz
check "replay chunk 1 (gzip) accepted" "$(post http://$ING/v1/replay -H "Authorization: Bearer $JANE" -H 'X-Journey-Key: key-claims' -H 'Content-Encoding: gzip' --data-binary @$OUT/r1.gz)" 202
check "replay chunk 0 (billing) accepted" "$(post http://$ING/v1/replay -H "Authorization: Bearer $JANE" -H 'X-Journey-Key: key-billing' -H "$H_JSON" -d "$RB")" 202
check "otlp spans accepted (key only)" "$(post http://$ING/v1/otlp/v1/traces -H 'X-Journey-Key: key-claims' -H "$H_JSON" -d "$OT")" 202
check "no auth rejected" "$(post http://$ING/v1/events -H 'X-Journey-Key: key-claims' -d '{}')" 401

echo "== wait for indexer (segment flush ~3s)"
for i in $(seq 1 40); do
  n=$(docker exec local-clickhouse-1 clickhouse-client -u journey --password journey -q "SELECT count() FROM journey.replay_chunks WHERE session_id='$SID'" 2>/dev/null)
  e=$(docker exec local-clickhouse-1 clickhouse-client -u journey --password journey -q "SELECT count() FROM journey.events WHERE session_id='$SID'" 2>/dev/null)
  [ "${n:-0}" = 3 ] && [ "${e:-0}" = 5 ] && break; sleep 1
done
check "clickhouse events" "$e" 5
check "clickhouse replay_chunks" "$n" 3

q(){ curl -s -H "Authorization: Bearer $1" "http://$QRY$2"; }
j(){ python3 -c "import sys,json;d=json.load(sys.stdin);print($1)" 2>/dev/null; }
echo "== query"
check "no token -> 401" "$(curl -s -o /dev/null -w '%{http_code}' http://$QRY/v1/sessions)" 401
check "search by username (any casing)" "$(q $NONE "/v1/sessions?username=JANE.doe" | j "len(d['sessions'])")" 1
check "search by sessionId" "$(q $NONE "/v1/sessions?sessionId=$SID" | j "d['sessions'][0]['sessionId']")" $SID
check "search unknown user" "$(q $NONE "/v1/sessions?username=ghost" | j "len(d['sessions'])")" 0
S=$(q $NONE /v1/sessions/$SID)
check "summary apps" "$(echo "$S" | j "sorted(d['apps'])")" "['billing', 'claims', 'claims-api']"
check "summary errorCount (error event + failed span)" "$(echo "$S" | j "d['errorCount']")" 2
check "summary hasReplay" "$(echo "$S" | j "d['hasReplay']")" True
check "skeleton steps scrubbed + ordered" "$(echo "$S" | j "[s['route'] for s in d['steps']]")" "['/claims/42', '/billing']"
check "no-access user: detailApps empty" "$(echo "$S" | j "d['detailApps']")" "[]"
check "no-access user: username hidden" "$(echo "$S" | j "'username' in d")" False
check "claims user: detailApps" "$(q $CLAIMS /v1/sessions/$SID | j "d['detailApps']")" "['claims']"
check "claims user: username visible" "$(q $CLAIMS /v1/sessions/$SID | j "d.get('username')")" Jane.Doe

T=$(q $NONE "/v1/sessions/$SID/timeline")
check "timeline (skeleton) event count" "$(echo "$T" | j "len(d['events'])")" 5
check "timeline skeleton: attrs/traceId stripped" "$(echo "$T" | j "[bool(e.get('attrs') or e.get('traceId')) for e in d['events'] if e['name']!='route_change']")" "[False, False, False]"
check "timeline skeleton keeps nav route" "$(echo "$T" | j "[e['attrs']['route'] for e in d['events'] if e['type']=='nav']")" "['/claims/42', '/billing']"
TC=$(q $CLAIMS "/v1/sessions/$SID/timeline")
check "claims user sees claims error detail" "$(echo "$TC" | j "[e['attrs']['message'] for e in d['events'] if e['name']=='submit failed']")" "['sensitive detail']"
check "claims user: billing click still redacted" "$(echo "$TC" | j "[e.get('attrs') for e in d['events'] if e['name']=='click']")" "[None]"
check "claims user sees backend span trace id (claims-api not granted -> hidden)" "$(echo "$TC" | j "[e.get('traceId','') for e in d['events'] if e['name']=='POST /claims']")" "['']"
P1=$(q $ADMIN "/v1/sessions/$SID/timeline?limit=2")
C=$(echo "$P1" | j "d['nextCursor']")
check "pagination page 1" "$(echo "$P1" | j "len(d['events'])")" 2
check "pagination page 2+3 complete" "$(q $ADMIN "/v1/sessions/$SID/timeline?limit=10&cursor=$C" | j "len(d['events'])")" 3
check "types filter" "$(q $ADMIN "/v1/sessions/$SID/timeline?types=error" | j "[e['name'] for e in d['events']]")" "['submit failed']"

echo "== replay"
check "replay list without access -> 403" "$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $NONE" "http://$QRY/v1/sessions/$SID/replay?app=claims")" 403
check "replay list wrong app -> 403" "$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $CLAIMS" "http://$QRY/v1/sessions/$SID/replay?app=billing")" 403
check "replay chunk without access -> 403" "$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $CLAIMS" "http://$QRY/v1/sessions/$SID/replay/billing/0")" 403
check "replay list (claims)" "$(q $CLAIMS "/v1/sessions/$SID/replay?app=claims" | j "[c['seq'] for c in d['chunks']]")" "[0, 1]"
check "replay list (no app filter) only allowed apps" "$(q $CLAIMS "/v1/sessions/$SID/replay" | j "sorted(set(c['app'] for c in d['chunks']))")" "['claims']"
check "replay chunk 1 content (gzip ingest)" "$(q $CLAIMS "/v1/sessions/$SID/replay/claims/1" | j "d[0]['data']['source']")" 1
check "replay chunk 0 content via ranged S3 get" "$(q $ADMIN "/v1/sessions/$SID/replay/billing/0" | j "d[0]['data']['node']")" billing
check "S3 segments written (objects)" "$([ "$(aws s3api list-objects-v2 --bucket $BUCKET --prefix replay/ --query 'length(Contents)' --output text)" -ge 1 ] && echo yes)" yes

echo "== audit"
sleep 1
A=$(docker exec local-clickhouse-1 clickhouse-client -u journey --password journey -q "SELECT groupUniqArray(action) FROM journey.audit" 2>/dev/null)
echo "audit actions: $A"
for a in timeline.detail replay.list replay.read session.identity; do check "audit has $a" "$(echo "$A" | grep -c "$a")" 1; done
check "no audit for skeleton-only reads" "$(docker exec local-clickhouse-1 clickhouse-client -u journey --password journey -q "SELECT count() FROM journey.audit WHERE actor='nobody'")" 0

echo "== checkpoints / restart (no duplicate rows)"
sleep 3
CP=$(docker exec local-mongo-1 mongosh --quiet journey --eval "db.checkpoints.countDocuments({})" 2>/dev/null | tail -1)
check "checkpoints saved for shards" "$([ "${CP:-0}" -ge 1 ] && echo yes)" yes
kill ${PIDS[1]}; sleep 2
SEGMENT_MAX_AGE=3s $OUT/indexer >$OUT/indexer2.log 2>&1 & PIDS[1]=$!
sleep 6
check "restart does not re-read checkpointed records" "$(docker exec local-clickhouse-1 clickhouse-client -u journey --password journey -q "SELECT count() FROM journey.events FINAL WHERE session_id='$SID'")" 5
check "mongo eventCount unchanged after restart" "$(q $NONE /v1/sessions/$SID | j "d['eventCount']")" 5

echo; echo "passed=$pass failed=$failn"
if [ $failn -gt 0 ]; then echo "--- logs"; tail -40 $OUT/ingest.log $OUT/indexer.log $OUT/query.log; fi
exit $failn
