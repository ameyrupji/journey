#!/usr/bin/env bash
# Builds the Journey UI and publishes it behind CloudFront: syncs web/ui/dist to the UI bucket, then clears the CDN cache.
#   scripts/deploy-ui.sh local   the AWS emulator (needs scripts/up.sh running). Creates the edge first if it is not there: a CloudFront
#                                distribution, the UI bucket and the load balancers it points at, with names of their own
#                                (journey-localedge-...) and a state file of their own (infra/terraform/journey/localedge.tfstate).
#   scripts/deploy-ui.sh         real AWS (needs real credentials; reads the Terraform outputs of infra/terraform/journey, which must be
#                                applied with enable_edge = true). Or give UI_BUCKET and DISTRIBUTION_ID yourself.
# The UI is built to call the query API under /api on its own address (CloudFront sends /api/* to the query API), so it needs no setting.
set -euo pipefail
cd "$(dirname "$0")/.."
tf=infra/terraform/journey

if [ "${1:-}" = "local" ]; then
  # shellcheck disable=SC1091
  source infra/local/env.sh
  aws sts get-caller-identity >/dev/null 2>&1 || { echo "The emulator is not running: scripts/up.sh" >&2; exit 1; }
  state=localedge.tfstate
  # The emulator keeps everything in memory: a recreated one is empty, and a state file from before describes resources that are gone.
  if [ -f "$tf/$state" ] && ! aws s3api head-bucket --bucket journey-localedge-ui >/dev/null 2>&1; then
    echo "The emulator was recreated: starting the edge from scratch."
    rm -f "$tf/$state" "$tf/$state.backup"
  fi
  [ -d "$tf/.terraform" ] || terraform -chdir="$tf" init -input=false >/dev/null
  echo "Making sure the edge exists in the emulator..."
  terraform -chdir="$tf" apply -auto-approve -input=false -no-color -state="$state" \
    -var-file=envs/local.tfvars -var-file=envs/local-edge.tfvars \
    -target=aws_cloudfront_distribution.edge -target=aws_s3_bucket_policy.ui | grep -E "^(Apply complete|Error)" || true
  out(){ terraform -chdir="$tf" output -state="$state" -raw "$1" 2>/dev/null || true; }
else
  case "${AWS_ENDPOINT_URL:-}" in *localhost*|*127.0.0.1*) echo "AWS_ENDPOINT_URL points at the emulator: use 'scripts/deploy-ui.sh local', or unset it to deploy to AWS." >&2; exit 1;; esac
  out(){ terraform -chdir="$tf" output -raw "$1" 2>/dev/null || true; }
fi

UI_BUCKET="${UI_BUCKET:-$(out ui_bucket)}"
DISTRIBUTION_ID="${DISTRIBUTION_ID:-$(out edge_distribution_id)}"
if [ -z "$UI_BUCKET" ] || [ -z "$DISTRIBUTION_ID" ]; then
  echo "No UI bucket or distribution found. Apply $tf with enable_edge = true (envs/prod.tfvars) first, or set UI_BUCKET and DISTRIBUTION_ID." >&2
  exit 1
fi

echo "Building the UI..."
# The app shows an "AWS" badge (and where, and when it was built) so a deployed copy is not taken for the dev server.
built="$(date -u '+%Y-%m-%d %H:%M UTC')"
label="AWS"
if [ "${1:-}" = "local" ]; then info="Published to AWS (the emulator, Journey account), built $built"; else info="Published to AWS, built $built"; fi
( cd web/ui && VITE_QUERY_API_URL=/api VITE_DEPLOY_LABEL="$label" VITE_DEPLOY_INFO="$info" pnpm build )

echo "Uploading to s3://$UI_BUCKET ..."
# Files in assets/ have a hash in their name: cache them for a year. Everything else (index.html) is checked on each visit.
aws s3 sync web/ui/dist "s3://$UI_BUCKET" --delete --exclude "assets/*" --exclude "*.map" --cache-control "no-cache"
aws s3 sync web/ui/dist/assets "s3://$UI_BUCKET/assets" --delete --exclude "*.map" --cache-control "public,max-age=31536000,immutable"

echo "Clearing the CDN cache..."
aws cloudfront create-invalidation --distribution-id "$DISTRIBUTION_ID" --paths "/index.html" "/" >/dev/null
domain="$(out edge_domain)"
echo "Deployed to distribution $DISTRIBUTION_ID${domain:+ ($domain)}."
