# Deployment: what runs where (AWS accounts and the emulators)

Two AWS accounts, as in [architecture.md](architecture.md) section 3, each on its own emulator locally. This page says what is deployed in
each, how to deploy it, how to look at it, and what the emulator cannot do. For installing the tools and running the tests, see
[setup.md](setup.md).

| | Journey account | Apps account |
|---|---|---|
| Emulator container, port | `journey-emulator`, `:9297` | `journey-apps-emulator`, `:9298` |
| Terraform root | `infra/terraform/journey` | `infra/terraform/sample-apps` |
| Deployed site | The Journey UI (`web/ui`) | Maple Market, the shell and the versioned micro frontends (`web/demo`, `web/apps`) |
| Deploy command | `scripts/deploy-ui.sh local` | `scripts/deploy-maple-market.sh` |
| Bucket, distribution | `journey-localedge-ui`, one CloudFront distribution | `maple-local-site`, one CloudFront distribution |
| State file | `infra/terraform/journey/localedge.tfstate` | `infra/terraform/sample-apps/apps.tfstate` |
| Open it in a browser | `node scripts/edge-proxy.mjs` → http://localhost:5174 | `node scripts/edge-proxy.mjs maple` → http://127.0.0.1:5181 |
| Console (read-only) | StackPort http://127.0.0.1:8090 | StackPort http://127.0.0.1:8091 |
| Day-to-day copy | Vite dev server, http://127.0.0.1:5173 | Vite dev server, http://127.0.0.1:5180 |

`scripts/up.sh` starts both emulators (and the rest of the local stack); `scripts/down.sh` stops them and the proxies. Emulator state is in
memory: recreating a container empties that account, and the deploy command builds it again. Both emulators report account
`000000000000` and cannot reach each other, so nothing in one is visible to the other. Use one from the CLI with
`source infra/local/env.sh` (Journey) or `EMULATOR_PORT=9298 source infra/local/env.sh` (apps).

## The Journey UI behind CloudFront

`infra/terraform/journey/edge.tf` (switched on by `enable_edge`; locally `envs/local-edge.tfvars` is added on top of `envs/local.tfvars`, with
names of their own, `journey-localedge-…`, so the local stack is untouched):

- one CloudFront distribution: what the SDK sends and reads (`/v1/replay*`, `/v1/events*`, `/v1/otlp/*`, `/v1/config*`, `/v1/flags*`, `/v1/content*`, `/v1/appconfig*` and `/v1/release*`, which tells a signed-in person which version and channel of a micro app to run) goes to the ingest load balancer, `/api/*` to the query API, and
  everything else to a private S3 bucket read through origin access control (a path without a dot opens `index.html`, so hash routes and
  deep links work). Nothing under `/api` and `/v1` is cached, and `Authorization` is forwarded;
- the web firewall (rate limit and AWS managed rules) and the secret shared with the load balancers (`X-Origin-Verify`).

**`/api`.** The UI is built with `VITE_QUERY_API_URL=/api` and calls the query API on its own address. The query API answers under `/api` as
well as without it (`apiPrefix` in `services/cmd/query-api/server.go`). The prefix exists because the SDK's ingest routes also use `/v1/flags`
and `/v1/content`, so the two services cannot share those paths. (A CloudFront function that removed the prefix was tried and dropped: the
emulator matches the route again after the rewrite, real CloudFront does not.)

**Sign-in.** The page asks for a username (the sample auth app signs a token, `POST /api/journey/login`; the user named `admin` may change
settings). The UI reaches it under `/auth`, which the proxy and the Vite server send to the auth app (`:5193`). Behind a real CloudFront
there is no `/auth` route: a real Journey signs in through the organisation's SSO.

**Deploy.** `scripts/deploy-ui.sh local` makes sure the edge exists (a targeted `terraform apply`), builds the UI, uploads it (files in
`assets/` have a hash in their name and are cached for a year; everything else is checked on each visit; source maps are left out) and clears
the cache. `scripts/deploy-ui.sh` without an argument does the same on real AWS, from the Terraform outputs of an applied `enable_edge = true`
stack (`ui_bucket`, `edge_distribution_id`); it refuses to run while `AWS_ENDPOINT_URL` points at an emulator. Production still needs the
ingest and query load balancer certificates to match the CloudFront origin names (`edge_origin_protocol_policy = "https-only"`), and the ingest
load balancer to accept only CloudFront (origin-verify header).

## Maple Market in the apps account

`infra/terraform/sample-apps/site.tf`: a private S3 bucket (`maple-local-site`) behind one CloudFront distribution, with the same rewrite
function for single-page paths. The distribution also routes the shop's API calls by path: `/api/login` to auth,
`/api/products*` and `/api/recommendations*` to catalog, `/api/cart*` and `/api/checkout*` to checkout. No web firewall, replication,
audit trail or keys: this account stands in for an application team's, not for Journey's.

**Deploy.** `scripts/deploy-maple-market.sh` builds every micro frontend version (`web/apps/build.mjs`) and the shell (`vite build` in
`web/demo`), applies the Terraform, uploads the site (hashed files in `assets/` cached for a year; `index.html`, `mfe/manifest.json` and each
`remoteEntry.js` checked on each visit) and clears the cache. Releasing a micro frontend version is a new folder under `web/apps/<app>/src`
and a deploy; an admin then moves people to it in Journey (App Management > Version rollout) with no further deployment.

**Tests.** `scripts/test-browser.sh maple` restarts the stack, deploys, starts the proxy and runs `integration/browser-test.mjs` against
`http://127.0.0.1:5181` instead of the dev server (`DEMO_URL=… node integration/browser-test.mjs` does the same by hand). The ingest
CORS list (`integration/stack.sh`) includes that origin.

## What the emulator cannot do

- **Origins outside the emulator.** Its CloudFront serves only origins inside the emulator. An origin on this machine answers 502 ("nothing
  in this emulator serves the configured origin"). So `scripts/edge-proxy.mjs` stands in for the API origins: for the Journey UI it sends
  `/api/*` to the query API (`:8081`, prefix removed) and `/auth/*` to the auth app; for Maple Market it sends the `/api/...` paths above to
  the three Spring Boot services (`:5191`, `:5192`, `:5193`) by the same patterns as `site.tf`. `--cloudfront-api` sends the Journey `/api`
  through CloudFront instead (502, which is how to see that the route exists). The static site itself (bucket, bucket policy, access control,
  rewrite function, cache headers) is served by the emulated CloudFront.
- **Containers.** ECS tasks cannot pull images, so the Go services and the Spring Boot services run on this machine, and the load balancers
  the Journey distribution points at have nothing behind them.
- **Its own address.** A distribution's address (`127.0.0.1:<port>`) is reachable only inside its container; the proxy reaches it through the
  emulator's main port with the distribution's `Host` header. `docker exec journey-emulator curl -sk https://127.0.0.1:<port>/` also works.
- **Accounts.** Two instances are two accounts, but both say `000000000000`, and there is no cross-account access between them.

## Telling the copies apart: the AWS badge

A copy published to AWS carries an orange **AWS** badge: in the Journey UI at the
top of the menu (and top left of the sign-in page), in Maple Market next to the name in the header. Hovering it says where it was published (the emulator or AWS, and which
account) and when it was built (UTC). The dev servers (`:5173`, `:5180`) show no badge. The deploy scripts set it at build time
(`VITE_DEPLOY_LABEL` and `VITE_DEPLOY_INFO`); a build without them, such as the dev server, has none. To tell two deploys of the same app apart, compare the build time in the hover text.

## Looking at it

- StackPort, a read-only console per account: `docker compose -f infra/local/stackport/docker-compose.yml up -d` (Journey, `:8090`) and
  `… docker-compose.apps.yml up -d` (apps, `:8091`). It lists the buckets, distributions and functions Terraform created.
- `terraform -chdir=infra/terraform/journey output -state=localedge.tfstate` and
  `terraform -chdir=infra/terraform/sample-apps output -state=apps.tfstate` print the bucket, distribution id and domain.
- If a deployed page looks old: the distribution cache is cleared on every deploy, but a browser may hold `assets/` files; they have new
  names on every build, so a hard reload is enough.

## Not done

Nothing here has been applied to a real AWS account. Still open (also in [backlog.md](backlog.md)): container images and EKS for the sample
backend, the OTel Collector in the apps account, SSO instead of the demo
sign-in, and the production sign-offs listed in [architecture.md](architecture.md) section 11.
