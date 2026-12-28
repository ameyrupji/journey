#!/usr/bin/env bash
# Stops what scripts/up.sh started: the Go services, the sample backend, the two dev servers, ClickHouse, Mongo and the two emulators.
cd "$(dirname "$0")/.." || exit 1
OUT=${OUT:-/tmp/journey-stack}
( cd integration && ./stack.sh stop ) 2>/dev/null
pkill -f "$OUT/" 2>/dev/null
pkill -f "vite.*--port 5173" 2>/dev/null; pkill -f "vite.*--port 5180" 2>/dev/null
rm -f "$OUT/dev-pids"
docker compose -f infra/local/docker-compose.yml down 2>/dev/null   # data volumes are kept; stack.sh wipes them on the next start anyway
docker rm -f journey-emulator journey-apps-emulator >/dev/null 2>&1
pkill -f edge-proxy.mjs 2>/dev/null
echo "stopped."
