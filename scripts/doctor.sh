#!/usr/bin/env bash
# Checks that this computer has what Journey AWS needs to run, and says how to get what is missing.
# Run it first on a new machine: scripts/doctor.sh. Exit code 0 = ready, 1 = something is missing.
cd "$(dirname "$0")/.." || exit 1
bad=0
ok(){ printf 'ok    %s\n' "$1"; }
no(){ printf 'MISSING  %s\n         -> %s\n' "$1" "$2"; bad=1; }
ver(){ "$@" 2>&1 | head -1; }
need(){ command -v "$1" >/dev/null 2>&1 && ok "$1: $(ver "$1" ${2:---version})" || no "$1" "$3"; }

need node --version "install Node 22 or newer (https://nodejs.org or nvm)"
if command -v node >/dev/null 2>&1; then
  [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 22 ] || no "node is older than 22" "install Node 22 or newer"
fi
need pnpm --version "corepack enable (comes with Node), or npm i -g pnpm; the version is pinned in web/package.json"
need go version "install Go $(awk '/^go /{print $2}' services/go.mod) or newer (https://go.dev/dl)"
need docker --version "install Docker Desktop (or Docker Engine + the compose plugin)"
docker info >/dev/null 2>&1 && ok "docker is running" || no "docker is not running" "start Docker Desktop / the docker service"
docker compose version >/dev/null 2>&1 && ok "docker compose: $(docker compose version --short 2>/dev/null)" || no "docker compose" "install the compose v2 plugin"
need aws --version "install the AWS CLI v2 (it is pointed at the local emulator, no AWS account needed)"
need java -version "install a JDK 21 or newer (builds and runs the sample backend)"
need mvn -v "install Maven 3.9 or newer"
need python3 --version "install Python 3 (used by services/scripts/e2e.sh)"
need curl --version "install curl"

chrome=${CHROME_PATH:-}
if [ -z "$chrome" ]; then
  for c in "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" /usr/bin/google-chrome /usr/bin/google-chrome-stable /usr/bin/chromium /usr/bin/chromium-browser; do
    [ -x "$c" ] && chrome=$c && break
  done
fi
[ -n "$chrome" ] && [ -x "$chrome" ] && ok "Chrome for the browser tests: $chrome" || no "Chrome (only for the browser tests in integration/)" "install Google Chrome, or set CHROME_PATH=/path/to/chrome"

for p in 8080 8081 5173 5180 5191 5192 5193 9297 9000 8123 27017; do
  if (command -v lsof >/dev/null 2>&1 && lsof -nP -iTCP:$p -sTCP:LISTEN >/dev/null 2>&1); then
    echo "note  port $p is in use (fine if it is this stack already running: scripts/down.sh stops it)"
  fi
done
[ $bad = 0 ] && echo "READY: scripts/up.sh starts everything." || echo "NOT READY: install what is MISSING above, then run this again."
exit $bad
