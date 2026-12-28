#!/usr/bin/env bash
# Runs the browser tests against the real local stack, restarting it with the data each suite needs.
#   scripts/test-browser.sh           both: a fresh stack for browser-test.mjs, then a seeded one for browser-test-seeded.mjs (about 15 minutes)
#   scripts/test-browser.sh fresh     only the suite for an empty stack
#   scripts/test-browser.sh seeded    only the suite for a seeded stack (the seeding takes about ten minutes)
#   scripts/test-browser.sh maple     the suite for an empty stack, with Maple Market served from CloudFront in the apps-account emulator
#                                     (scripts/deploy-maple-market.sh, scripts/edge-proxy.mjs maple) instead of the dev server on :5180
# Each start wipes the stack's data. Leaves the last stack running; stop it with scripts/down.sh.
set -uo pipefail
cd "$(dirname "$0")/.."
what=${1:-all}
case "$what" in all|fresh|seeded|maple) ;; *) echo "usage: scripts/test-browser.sh [all|fresh|seeded|maple]" >&2; exit 2;; esac
fail=0
if [ "$what" = maple ]; then
  echo "== fresh stack, Maple Market from the apps account: browser-test.mjs"
  scripts/up.sh && scripts/deploy-maple-market.sh || exit 1
  pkill -f "edge-proxy.mjs maple" 2>/dev/null; sleep 1
  node scripts/edge-proxy.mjs maple > /tmp/edge-proxy-maple.log 2>&1 &
  proxy=$!; sleep 2
  DEMO_URL=http://127.0.0.1:5181 node integration/browser-test.mjs || fail=1
  kill $proxy 2>/dev/null
elif [ "$what" != seeded ]; then
  echo "== fresh stack: browser-test.mjs"
  scripts/up.sh && node integration/browser-test.mjs || fail=1
fi
if [ "$what" = all ] || [ "$what" = seeded ]; then
  echo "== seeded stack: browser-test-seeded.mjs"
  SEED=1 scripts/up.sh && node integration/browser-test-seeded.mjs || fail=1
fi
[ $fail = 0 ] && echo "ALL BROWSER SUITES PASSED" || echo "A BROWSER SUITE FAILED (see above)"
exit $fail
