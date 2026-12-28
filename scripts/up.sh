#!/usr/bin/env bash
# Starts the whole local Journey stack and tells you where to open it. Safe to run again (it wipes the stack's data each time).
#   scripts/up.sh            empty stack
#   SEED=1 scripts/up.sh     with about three weeks of demo traffic (takes about ten minutes)
# Needs: scripts/doctor.sh says READY. Logs: /tmp/journey-stack/*.log (and dev-ui.log, dev-demo.log). Stop with scripts/down.sh.
set -uo pipefail
cd "$(dirname "$0")/.."
ROOT=$PWD
OUT=${OUT:-/tmp/journey-stack}; mkdir -p "$OUT"
die(){ echo "ERROR: $*" >&2; exit 1; }
"$ROOT/scripts/doctor.sh" >"$OUT/doctor.log" 2>&1 || { cat "$OUT/doctor.log"; die "something is missing (see above)"; }

# 1. The AWS emulator (account 1, the Journey account, port 9297), built once from infra/local/emulator.
if ! docker ps --format '{{.Names}}' | grep -qx journey-emulator; then
  docker image inspect aws-emulator >/dev/null 2>&1 || docker build -t aws-emulator infra/local/emulator || die "could not build the emulator image"
  docker rm -f journey-emulator >/dev/null 2>&1
  mkdir -p "$HOME/.aws/emulator"
  docker run -d --name journey-emulator --memory=2g --memory-swap=2g -p 127.0.0.1:9297:9297 -e HOME="$HOME" \
    -v "$HOME/.aws/emulator:$HOME/.aws/emulator" aws-emulator -p 9297 >/dev/null || die "could not start the emulator"
fi
source infra/local/env.sh
echo "waiting for the emulator…"
for i in $(seq 1 60); do aws sts get-caller-identity >/dev/null 2>&1 && break; sleep 2; done
aws sts get-caller-identity >/dev/null 2>&1 || die "the emulator did not come up: docker logs journey-emulator"

# 1b. The second emulator: the APPS account (port 9298), where Maple Market is deployed (scripts/deploy-maple-market.sh). It has its own
# state and credentials, so nothing in it is visible to the Journey account. host.docker.internal lets it name this machine.
if ! docker ps --format '{{.Names}}' | grep -qx journey-apps-emulator; then
  docker rm -f journey-apps-emulator >/dev/null 2>&1
  docker run -d --name journey-apps-emulator --memory=1g --memory-swap=1g --add-host=host.docker.internal:host-gateway -p 127.0.0.1:9298:9298 -e HOME="$HOME" \
    -v "$HOME/.aws/emulator:$HOME/.aws/emulator" aws-emulator -p 9298 >/dev/null || die "could not start the apps emulator"
fi
for i in $(seq 1 60); do ( EMULATOR_PORT=9298; source infra/local/env.sh; aws sts get-caller-identity >/dev/null 2>&1 ) && break; sleep 2; done
( EMULATOR_PORT=9298; source infra/local/env.sh; aws sts get-caller-identity >/dev/null 2>&1 ) || die "the apps emulator did not come up: docker logs journey-apps-emulator"

# 2. ClickHouse and Mongo.
docker compose -f infra/local/docker-compose.yml up -d || die "docker compose failed"
echo "waiting for ClickHouse and Mongo…"
for i in $(seq 1 60); do
  docker exec local-clickhouse-1 clickhouse-client -u journey --password journey -q "SELECT 1" >/dev/null 2>&1 \
    && docker exec local-mongo-1 mongosh --quiet --eval "db.runCommand({ping:1})" >/dev/null 2>&1 && break
  sleep 2
done

# 3. Dependencies of the web projects, and the two dev servers (Journey UI :5173, demo shop :5180).
( cd web && pnpm install --frozen-lockfile ) || die "pnpm install failed"
( cd integration && { [ -d node_modules/puppeteer-core ] || npm install --no-audit --no-fund; } ) || die "npm install in integration/ failed"
# The demo shop loads the SDK from web/sdk/dist: build it when a source is newer, or the shop would run an old SDK.
if [ ! -f web/sdk/dist/index.js ] || [ -n "$(find web/sdk/src -newer web/sdk/dist/index.js -print -quit)" ]; then
  ( cd web/sdk && pnpm build >/dev/null ) || die "building the SDK failed (web/sdk)"
fi
( cd web/apps && node build.mjs ) || die "building the micro frontends failed (web/apps/build.mjs)"
( cd web/modules && node build.mjs ) || die "building the rrweb versions failed (web/modules/build.mjs)"
pkill -f "vite.*--port 5173" 2>/dev/null; pkill -f "vite.*--port 5180" 2>/dev/null
# The subshells must not keep this script's output open (a caller that pipes it, such as `scripts/up.sh | tail`, would wait for the servers to end).
( cd web/ui && nohup env VITE_QUERY_API_URL=http://127.0.0.1:8081 pnpm exec vite --port 5173 --host 127.0.0.1 > "$OUT/dev-ui.log" 2>&1 < /dev/null & echo $! >> "$OUT/dev-pids" ) > /dev/null 2>&1
( cd web/demo && nohup pnpm exec vite --port 5180 --host 127.0.0.1 > "$OUT/dev-demo.log" 2>&1 < /dev/null & echo $! >> "$OUT/dev-pids" ) > /dev/null 2>&1

# A service left over from an earlier run would keep its port and the new build would never start: stop them first.
pkill -f "$OUT/" 2>/dev/null; pkill -f "sample-apps.*spring-boot" 2>/dev/null
for port in 8080 8081 5191 5192 5193; do
  pids=$(lsof -nP -tiTCP:$port -sTCP:LISTEN 2>/dev/null); [ -n "$pids" ] && kill $pids 2>/dev/null
done
sleep 2

# 4. The Go services and the sample backend (builds them the first time), then optional demo data.
( cd integration && ./stack.sh ) || die "integration/stack.sh failed (logs in $OUT)"

cat <<MSG

Journey is up.
  Journey UI   http://127.0.0.1:5173   (paste an access token: docs/setup.md, section 3)
  Demo shop    http://127.0.0.1:5180   (sends events as you click around)
  Query API    http://127.0.0.1:8081   Ingest http://127.0.0.1:8080
  Stop it:     scripts/down.sh          Browser tests: docs/setup.md
MSG
