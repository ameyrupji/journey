#!/usr/bin/env bash
# Builds Maple Market (the micro frontends and the shell, web/apps and web/demo) and publishes it behind CloudFront in the APPS account:
# the second emulator (port 9298, container journey-apps-emulator, started by scripts/up.sh). Creates the bucket and distribution first
# if they are not there (infra/terraform/sample-apps, state file apps.tfstate next to it).
# The shop's API calls (/api/...) go through the distribution to the three backend services running on this machine (:5191-:5193).
# Open it with: node scripts/edge-proxy.mjs maple        (http://127.0.0.1:5181)
set -euo pipefail
cd "$(dirname "$0")/.."
tf=infra/terraform/sample-apps
export EMULATOR_PORT=9298
# shellcheck disable=SC1091
source infra/local/env.sh
aws sts get-caller-identity >/dev/null 2>&1 || { echo "The apps emulator is not running on :9298: scripts/up.sh" >&2; exit 1; }
for p in 5191 5192 5193; do curl -sf "http://127.0.0.1:$p/actuator/health" >/dev/null || echo "warning: nothing answers on :$p (the backend), so the shop's API calls will fail" >&2; done

# The emulator keeps everything in memory: a recreated one is empty, and a state file from before describes resources that are gone.
if [ -f "$tf/apps.tfstate" ] && ! aws s3api head-bucket --bucket maple-local-site >/dev/null 2>&1; then
  echo "The apps emulator was recreated: starting the site from scratch."
  rm -f "$tf/apps.tfstate" "$tf/apps.tfstate.backup"
fi
[ -d "$tf/.terraform" ] || terraform -chdir="$tf" init -input=false >/dev/null
echo "Making sure the site exists in the apps account..."
terraform -chdir="$tf" apply -auto-approve -input=false -no-color -state=apps.tfstate -var-file=envs/local.tfvars | grep -E "^(Apply complete|Error)" || true
out(){ terraform -chdir="$tf" output -state=apps.tfstate -raw "$1" 2>/dev/null || true; }
bucket="$(out site_bucket)"; dist="$(out distribution_id)"
[ -n "$bucket" ] && [ -n "$dist" ] || { echo "No site bucket or distribution: see the Terraform output above." >&2; exit 1; }

echo "Building the micro frontends and the shell..."
node web/apps/build.mjs >/dev/null
node web/modules/build.mjs >/dev/null
# The shop shows an "AWS" badge (and where, and when it was built) so a deployed copy is not taken for the dev server.
VITE_DEPLOY_LABEL="AWS" VITE_DEPLOY_INFO="Published to AWS (the emulator, apps account), built $(date -u '+%Y-%m-%d %H:%M UTC')" \
  bash -c 'cd web/demo && pnpm exec vite build --logLevel warn'

echo "Uploading to s3://$bucket ..."
# Hashed files in assets/ never change: a year. Everything else (index.html, the manifest, each remoteEntry.js) is checked on each visit.
aws s3 sync web/demo/dist "s3://$bucket" --delete --exclude "assets/*" --exclude "*.map" --cache-control "no-cache" --quiet
aws s3 sync web/demo/dist/assets "s3://$bucket/assets" --delete --exclude "*.map" --cache-control "public,max-age=31536000,immutable" --quiet
aws cloudfront create-invalidation --distribution-id "$dist" --paths "/*" >/dev/null
echo "Deployed Maple Market to distribution $dist ($(out domain)) in the apps account."
