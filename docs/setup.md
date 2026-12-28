# Setup: run Journey AWS on a new computer

Everything runs locally: no AWS account is needed (an AWS emulator in Docker stands in for Kinesis, S3, KMS and the rest). This page is
written so a person, or an AI agent such as Claude Code, can go from a fresh download to a running, tested stack without asking anyone.

## 1. What to install

| Tool | Version | Used for |
|---|---|---|
| Node.js | 22 or newer | the UI, the SDK, the demo shop, the browser tests |
| pnpm | 11.2.2 (pinned in `web/package.json`; `corepack enable` installs it) | the `web/` workspace |
| Go | 1.27 or newer (see `services/go.mod`) | the three services: ingest, indexer, query-api |
| Docker with Compose v2 | recent | the AWS emulator, ClickHouse and MongoDB |
| AWS CLI v2 | any | `integration/stack.sh` creates the local stream and bucket with it (no account, it talks to the emulator) |
| JDK 21+ and Maven 3.9+ | | builds and runs the sample backend (`sample-apps/maple-api`) |
| Python 3, curl | | `services/scripts/e2e.sh` |
| Google Chrome (or Chromium) | | only for the browser tests; set `CHROME_PATH` if it is not in the usual place |
| Terraform | 1.5+ | only to look at or apply `infra/terraform` (not needed to run locally) |

Works on macOS and Linux (Intel or Apple silicon). On Windows use WSL2.

**Check the machine first:** `scripts/doctor.sh` lists what is missing and how to install it. It exits 0 when ready.

## 2. Start it

```bash
scripts/up.sh                # empty stack, about a minute the first time (builds the emulator image, the Go services, the sample backend)
SEED=1 scripts/up.sh         # the same plus about three weeks of demo traffic (about ten minutes) and the Version rollout demo. Flags, content and configuration (the default documents, a named `search` configuration for catalog and a named `shipping` one for checkout, and the backends') are kept per environment: they are seeded in production (what the Journey pages show first) and in local (where the Maple Market demo runs), the Version rollout rules and channels in production, staging and local
node integration/seed-rollout.mjs   # only the Version rollout demo, on a running stack (about a minute; --reset wipes the rollout data and starts over, --maple-checkout makes Maple Market's checkout follow the production rules)
```

`scripts/up.sh` runs, in order: the emulator container `journey-emulator` (:9297), ClickHouse and MongoDB (`infra/local/docker-compose.yml`),
`pnpm install`, `node web/apps/build.mjs` (builds every version of the demo's micro frontends) and `node web/modules/build.mjs` (every rrweb version the shell can record with), the two dev servers (UI :5173, demo shop :5180), then `integration/stack.sh` (builds and starts ingest :8080, indexer,
query-api :8081 and the three sample backends :5191 to :5193). **Every start wipes the stack's data**: the stores, the stream, the settings.
Logs are in `/tmp/journey-stack/` (`ingest.log`, `indexer.log`, `query.log`, `dev-ui.log`, `dev-demo.log`, `*-api.log`).
Stop everything with `scripts/down.sh`.

**Two AWS accounts, two emulators.** `scripts/up.sh` starts `journey-emulator` (:9297, the Journey account) and `journey-apps-emulator` (:9298, the apps account). `scripts/deploy-ui.sh local` publishes the Journey UI behind CloudFront in the first (`node scripts/edge-proxy.mjs` opens it at http://localhost:5174), `scripts/deploy-maple-market.sh` publishes Maple Market in the second (`node scripts/edge-proxy.mjs maple`, http://127.0.0.1:5181; `scripts/test-browser.sh maple` runs the fresh-stack browser suite against it). What each contains, the routes, the proxy and what the emulator cannot do: **[deployment.md](deployment.md)**.

## 3. Use it

- **Journey UI** http://127.0.0.1:5173 (the Vite dev server `scripts/up.sh` starts; the browser tests use it), or the CloudFront copy at http://localhost:5174 (section 2, `scripts/deploy-ui.sh local` then `node scripts/edge-proxy.mjs`). The sign-in page asks for a username only, as Maple Market does: the sample auth app (`POST /api/journey/login`, reached under `/auth`) signs a token for any name, with no password. The user named `admin` can change settings (the token carries `journey_admin`); anyone else can look. Demo only: a real Journey signs in through the organisation's SSO.

  To call the API by hand, mint an admin token (24 hours) with the shared dev secret `dev-secret` (`JWT_HS256_SECRET` in `integration/stack.sh`; a development default, never use it anywhere real):

  ```bash
  node -e 'const c=require("crypto"),b=o=>Buffer.from(JSON.stringify(o)).toString("base64url");const h=b({alg:"HS256",typ:"JWT"}),p=b({sub:"admin",preferred_username:"admin",exp:Math.floor(Date.now()/1000)+86400,journey_admin:true});console.log(h+"."+p+"."+c.createHmac("sha256","dev-secret").update(h+"."+p).digest("base64url"))'
  ```

  The browser tests put such a token in `sessionStorage` (`journey.ui.token`) instead of using the form. A token without `journey_admin` sees the pages but cannot change settings. `journey_apps` (a list of micro apps) limits who can open the replay detail.
  A token without `journey_admin` sees the pages but cannot change settings. `journey_apps` (a list of micro apps) limits who can open the replay detail.
- **Demo shop** http://127.0.0.1:5180: click around; its events appear in the UI within seconds. It is a shell with two micro frontends (catalog, checkout), each built in several versions. Which version of each micro app a person gets is decided in Journey (App Management > Version rollout: rules per app and environment, with approval; the demo reports the environment `local`), not in the shop; see `docs/architecture.md`, Maple Market.
- **UI without a backend:** `cd web && pnpm install && pnpm dev:mock` shows the UI on fixture data (use its demo sign-in buttons).

## 4. Run the tests

Run the ones that fit the change (the project rules are in `CLAUDE.md`).

```bash
cd services && go vet ./... && go test ./...            # Go; no stack needed
cd web && pnpm install
cd web/sdk && npx tsc --noEmit && npx vitest run        # SDK
cd web/ui  && npx tsc --noEmit && npx vitest run        # UI (add --pool=vmThreads if it is slow)
```

Browser tests drive a real Chrome against the running stack. **They need different data, and each needs a fresh stack:**

```bash
scripts/test-browser.sh                    # both suites in order, restarting the stack in between (about 15 minutes); also `fresh` or `seeded` alone
scripts/up.sh && node integration/browser-test.mjs                  # fresh stack, 189 checks
SEED=1 scripts/up.sh && node integration/browser-test-seeded.mjs    # seeded stack, 132 checks
```

`CHROME_PATH=/path/to/chrome` overrides the browser location. `SHOTS=<dir>` sets where screenshots go. The tests launch their own headless Chrome:
never `pkill -f 'Google Chrome'` (it closes yours); stop leftovers with `pkill -f puppeteer_dev_chrome_profile`.
`services/scripts/e2e.sh` is a smaller end-to-end check of ingest to query API (needs the emulator and compose, not the dev servers).

## 5. Ports

| Port | What |
|---|---|
| 5173 | Journey UI (Vite dev server) |
| 5180 | demo shop (Vite) |
| 8080 / 8081 | ingest / query API |
| 5191, 5192, 5193 | sample backends: catalog, checkout, auth |
| 9297 | AWS emulator |
| 9000, 8123 | ClickHouse (native, HTTP) |
| 27017 | MongoDB |
| 8090 | StackPort console for the Journey account (optional, `infra/local/stackport/docker-compose.yml`) |
| 8091 | StackPort console for the apps account (optional, `infra/local/stackport/docker-compose.apps.yml`) |
| 9297, 9298 | the emulators: Journey account, apps account |
| 5174, 5181 | the CloudFront copies, through `scripts/edge-proxy.mjs`: Journey UI, Maple Market |

If a start fails, look for a port in use (`lsof -nP -iTCP:8081 -sTCP:LISTEN`) and run `scripts/down.sh`. `integration/stack.sh stop` alone can leave
processes behind; `pkill -f /tmp/journey-stack/` finishes the job.

## 6. When something goes wrong

| Symptom | Fix |
|---|---|
| `scripts/up.sh` stops at the emulator | `docker logs journey-emulator`; build the image yourself with `docker build -t aws-emulator infra/local/emulator` (needs internet; it fetches the emulator package for your CPU) |
| `aws: command not found` or credential errors in `stack.sh` | install the AWS CLI; the credentials come from `source infra/local/env.sh`, which `up.sh` does for you, and exist only while the emulator runs |
| `container local-clickhouse-1 not found` | start the databases with `docker compose -f infra/local/docker-compose.yml up -d` (the project name is fixed to `local`) |
| the UI shows a sign-in page again | the token expired (eight hours): sign in again |
| the machine is very slow, Chrome times out (macOS) | the project is in an iCloud-synced folder: see the troubleshooting section of the README |
| `pnpm: command not found` | `corepack enable`, or `npm i -g pnpm@11.2.2` |
| the seeded browser test fails on a stack that was used before | it needs a freshly seeded stack: `SEED=1 scripts/up.sh` |

## 7. Where things are

`README.md` (overview) · `docs/architecture.md` (design and decisions) · `docs/contracts.md` (APIs, data model, pages: the reference) ·
`docs/backlog.md` (the backlog: what is left) · `docs/design-audit.md` (UI laws per page) · `docs/cost-analysis.md` · `services/README.md` · `web/README.md` ·
`infra/local/README.md` · `sample-apps/maple-api/README.md`. Project rules for contributors and agents: `CLAUDE.md`.
