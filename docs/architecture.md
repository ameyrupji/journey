# Journey AWS: Architecture Decision Record

Status: Draft for review (2026-11-23)

## 1. Goal

Journey AWS captures user journeys across a website made of multiple micro apps (React, Module Federation). It records session replays (rrweb) and front-end and back-end events (traces, metrics, errors), and shows them as a scrollable timeline. Users can find sessions by session/correlation ID or by username.

Test apps: a React shell with micro apps, a Spring Boot backend, and a sample OAuth app (enter a username, get redirected to the React app). Today these run on CloudFront and EKS, with Dynatrace for backend telemetry.

## 2. Requirements and decisions

| Topic | Decision |
|---|---|
| Scale | 100K+ events/sec peak |
| Compliance | HIPAA (BAA, HIPAA-eligible services only) |
| Cost | As low as possible; storage and stream dominate |
| Availability | Multi-AZ. Start active-passive across regions; active-active later if cost allows |
| Retention | Replays and event detail: 1 year. Skeleton, audit logs: long-term (6+ years) in S3 Glacier |
| Live replay | Not needed. Sessions are viewable after a short delay |
| Backend telemetry | OpenTelemetry (OTLP) direct. Dynatrace deep links are a later nice-to-have via trace ID |
| Auth | Own SSO with OAuth/OIDC. Sample auth app for dev |
| Journey backend | Go. Ingest service runs on ECS Fargate (Graviton, ARM64). Rust only if profiling shows a need |
| Query API, indexer, ClickHouse hosting | Query API and indexer on ECS Fargate (ARM64), ClickHouse on EC2 (single node for now; replicas and Keeper are future work) |
| Timeline/search store | ClickHouse |
| Session lookup store | MongoDB (enterprise license), external to the Journey account. Local container for testing |
| IaC | Terraform (`local` env on aws-emulator, `prod` env on AWS) |
| Local emulator | https://github.com/aws/aws-emulator (via Docker on macOS) |
| Erasure | Nice to have: delete detail-tier data per user, keep the skeleton |

## 3. Account boundaries

Two AWS accounts:

- **Journey account:** everything in Journey AWS (ingest, Kinesis, S3, ClickHouse, Query API, UI, KMS). MongoDB is outside this account (see below).
- **Apps account:** the sample apps (React shell and micro apps on CloudFront, Spring Boot on EKS, sample auth app). This stands in for your real application accounts.

Consequences:

- **No shared AWS resources.** The apps never write to Journey's Kinesis or S3 directly. They send data over HTTPS to the public ingest endpoint (CloudFront/WAF, then ALB), the same way a real browser would. This keeps Journey independent of how many app accounts exist later.
- **Backend telemetry path:** the OTel Java agent sends OTLP to an OTel Collector in the apps account, which forwards to the Journey ingest endpoint over HTTPS. Browser data goes directly to the ingest endpoint.
- **Ingest authentication:** each app account/app gets credentials (a client ID or API key per app, plus the user's OAuth token for browser data). The ingest service validates them and derives the app name server-side, so a client cannot spoof which micro app its data belongs to.
- **Auth app:** the OAuth issuer lives in the apps account. Journey's Query API trusts its JWKS endpoint (issuer, audience and scope claims).
- **HIPAA:** both accounts sit under the same AWS Organization and BAA. Replays contain the app's user data, so the apps account is in scope too.
- **Deployment:** what runs where, locally and on AWS, and how to deploy it: [deployment.md](deployment.md).
- **Terraform:** separate roots and state per account (`journey/` and `sample-apps/`), each with `local` and `prod` environments. The `journey/` root has no modules: one file per part (`network.tf`, `storage.tf`, `ingest.tf` …, see `infra/terraform/journey/README.md`). The `sample-apps` root outputs nothing Journey depends on, except the issuer URL and per-app credentials, which are passed as configuration.
- **Local emulator:** we run two emulator instances, or one instance with two account IDs if it supports that. Part of the emulator fidelity check.

## 4. Architecture

```
===== APPS ACCOUNT =====
Browser (React shell + micro apps via Module Federation)
  rrweb + OTel-web, batched, gzip, sendBeacon
  session_id minted in the shell
        |                         Spring Boot on EKS
        |                         OTel Java agent -> OTel Collector (apps acct)
        |                         session_id via header + baggage
        |                                            |
        | HTTPS                                      | HTTPS
===== JOURNEY ACCOUNT =====
        v                                            v
   CloudFront / WAF  <-------------------------------+
        v
   ALB -> Ingest service (Go, stateless)
          validate JWT, limits, scrub URLs
                     |
        +------------+-------------+
        v                          v
  Kinesis Data Streams        OTel Collector
  (replay chunks, events)     (traces/metrics/logs) -> same stream
        |
        +--> Indexer (Go consumer, Fargate): packs replay chunks into segment objects in S3
        |        (detail tier, per-app prefix, per-app KMS key; 1 object per ~4 MiB, not per chunk)
        |    and writes the timeline -> ClickHouse (timeline, skeleton)
                                   -> MongoDB, external (session lookup, user-hash index)
                                                    |
                                      Query API (Go) -> Journey UI
                                      enforces tier + per-app access
```

### Component notes

- **Client SDK:** Initialized once in the Module Federation host. Remotes tag events with their micro-app name. rrweb masks all text and inputs by default, with an allowlist for safe elements. Network payload bodies are never captured, only method, path, status and timing. URLs are scrubbed of query strings.
- **Ingest service:** Stateless Go service on ECS Fargate (Graviton), behind the ALB, in private subnets across multiple AZs. Autoscaling uses target tracking on CPU and ALB request count per task. Fargate avoids running nodes or a Kubernetes cluster for Journey. Validates the token, enforces size and rate limits, and writes to Kinesis. Partition key is session ID, so a session stays ordered.
- **Kinesis:** Provisioned shards with autoscaling. At sustained volume this is cheaper than On-Demand.
- **S3 (detail tier):** Replay chunks are written as batched, compressed objects, partitioned by date, app and session. Lifecycle: Standard, then Infrequent Access at 30 days, then expiry at 365 days.
- **ClickHouse:** Holds the timeline (events, traces, errors) and the skeleton. Hot data on local disks, older data tiered to S3. Self-managed on EC2 inside the BAA scope (it needs local disks, which Fargate does not provide).
- **MongoDB (replaces DynamoDB):** Session lookup by session ID, and by HMAC of username (secondary index). Uses your Enterprise license: encryption at rest and auditing are Enterprise features, which helps with HIPAA. It is not deployed in the Journey account. It is an external dependency that Journey reaches through a connection string (URI, credentials and TLS settings passed as configuration, with private connectivity such as PrivateLink or peering in prod). For this testing phase we only start a MongoDB container locally and connect to it. Journey Terraform therefore creates no MongoDB resources. Its HA, backups and DR belong to whoever owns that MongoDB, and we need to confirm it is covered by the HIPAA BAA before real data goes in.
- **Query API:** Validates the JWT, then applies tier rules (section 6). Besides sessions it serves the analytics pages, all computed from ClickHouse `events`: Overview, Pages (with page detail, the element behind slow rendering and heat maps), **Performance** (page and API speed over time, with each release marked and compared), **Feedback** (NPS from `feedback.nps` events by day or month and by release; comments need detail access and are masked for emails and long numbers at ingest), **Releases** (adoption by release, and who is still on an older one: a single-page app keeps the version it loaded until it is reloaded), and **Issues** (errors grouped by fingerprint into numbered, open or closed items; Mongo keeps only the number and state). Skeleton fields are open to every signed-in user; anything built from text or attributes (issue titles, a straggler's browser and device, heat maps) needs detail access to the app. Details: `docs/contracts.md`.
- **Flags and experiments (A/B testing):** admins define feature flags, layers and experiments per micro app in the query API (Mongo), which publishes the running settings to S3 (`config/flags.json`) the way the capture switch travels; ingest serves them (`GET /v1/flags`) and the SDK decides each session's variant locally with a deterministic hash rule (sticky per session, no per-visitor request, nothing stored). Exposures are `flag.exposure` events; the query API counts them against a goal event and reports Bayesian results (probability to beat the baseline and to be the best, a 95% winner rule, a sample ratio check). Layers keep experiments on the same page from overlapping.
- **App Management (feature flags and dynamic content):** the same publish-and-serve path as the flags above carries **dynamic content** (banners, notifications, messages and labels, per micro app, with a language and a schedule): the query API keeps the items in Mongo, publishes `config/content.json`, ingest serves `GET /v1/content`, and the SDK picks the live item in the visitor's language with a deterministic rule. An admin changes a flag's rollout or a text and apps show it within about a minute, with no deployment. Changes are audited first, and an admin can read the history of a flag or an item from the audit trail. Flags, content and configuration are kept **per environment** (`?environment=`, production when absent, old data is production, an environment with nothing defined serves nothing); experiments and layers stay per app and run on the flag in every environment where it exists.
- **Application configuration:** the configuration of a micro app is one JSON document, and every edit is an immutable version in Mongo (`app_config_versions`), with one marked active (`app_config_active`). Only the active version travels the same path as flags and content: `config/appconfig.json`, ingest `GET /v1/appconfig` (`{version, config}`), and `journey.config('path', fallback)` in the SDK, typed like the fallback so a wrong edit cannot break the app. A version can be saved ahead (a draft), made active during a deployment, and an earlier one made active to roll back. Who changed what is kept in the versions (a diff for each) and in the audit log; for each element the admin page works out the version that introduced it and the one that last changed it. A micro app can also have a configuration for each of its backend services, kept and published per scope (`app/service`) and read by the backend with its own service key (the app key is in every browser, so it never reaches a backend's document). Everything a browser is sent (flags, content, configuration) is trimmed to what it needs: no names, dates or notes. The configuration reaches every browser, so it is never a secret and keys that look like one are refused. An app can have several **named configurations** (`checkout:limits` next to the `default` one, which is the document that always existed): each is its own document with its own versions, active version, audit trail, channels and environments, created by saving its first version (at most 20 per app and environment), published in the same `config/appconfig.json` under its own scope, and served by ingest with `?name=` or, all together with the default one, `?names=all` (one request for an SDK); a backend service still has exactly one document.
- **Version rollout and channels:** which release of a micro app a signed-in person runs is decided by Journey, per app and per environment (`internal/rollout`). The rules (a default, named users, a percentage of the rest) and the approval workflow live in Mongo (`rollout_rules`, one JSON document per app and environment, saved with a revision so two admins cannot overwrite each other); the **active** rules are published like the settings above (`config/rollout.json`) and ingest evaluates them on the server for the caller only (`GET /v1/release`, which needs the app key and the person's token; the names in the rules never reach a browser). The answer is a **version** and a **channel**. A channel is a suffix on an Application Configuration scope (`checkout@preview`), so a blue/green environment is one more configuration document (other backend URLs in `journey.apiBaseUrl`, extra request headers in `journey.requestHeaders` that the SDK adds to its backend calls so a gateway can route on them). The SDK caches the answer for its ttl, falls back to the last answer or to stable when Journey cannot be reached (so Journey is in the app's load path but never blocks it for more than 1.5 s), and fixes the release for the session. A change that gives more people a new release needs approval (one approval now, for testing; the two-person rule is a setting per app and environment), while narrowing and rollback are immediate; every step is audited. Every set of rules that comes into force is kept as a numbered **version** on the record (the last 30, with who proposed and approved it, the note and how it got there), so an admin can look at earlier rules, compare them with the ones in force and put one back (a proposal like any other: at once when it only narrows, otherwise it waits for approval).
- **Capture switch:** an admin can switch capture off for an app suite in Journey configuration. The query API keeps the setting in Mongo and publishes a small JSON object to S3 (`config/capture.json`); ingest polls it and answers a switched-off suite with 202 and nothing stored, and the SDK stops recording (it reads the `X-Journey-Key` answer or `GET /v1/config`). It stops collection at the edge, with no redeploy; what was captured stays. The same object lists, per suite, the kinds of error switched off (`errorsOff`: JavaScript, API call or Backend), and ingest drops those events while still keeping the session. Ingest, the indexer and the query API are separate images and services, so the setting travels through S3, not memory.

## 5. Data model

**Skeleton (visible to every authenticated user)**: session ID, user hash, journey start/end, list of steps (app, route, timestamp, duration, outcome), error flag.

**Detail tier (per micro app)**: replay chunks, event payloads, trace spans, error stacks, and the display username.

**Analytics state (Mongo, no personal data):** issue numbers and open/closed state, the capture switch and the choice of which error kinds become issues, and the API catalog. The release name (a version such as `2.4.1`) is a deployment fact taken from each session's start event and used only to group numbers.

**Environments:** every event carries the environment its micro app ran in (`production`, `staging` …), a plain name and not personal data, kept in its own ClickHouse column and on the Mongo session (`envs`). Journey configuration holds the order of each app's environments, production first. A page shows one environment of each app (the highest by default): the query API narrows all reads of `events` for a call with one ClickHouse table filter (`additional_table_filters`), so no query is written per environment. See `docs/contracts.md`, Environments.

**Username search:** The username is an identifier under HIPAA. We store a keyed hash (HMAC) as the lookup key. The display value is stored only in the access-controlled detail tier. Search is exact match. Partial or fuzzy search is deferred.

## 6. Access model

- Every request carries an OAuth token. Claims include the micro apps the user may see in detail.
- The skeleton is shown to any authenticated user, including steps in apps they cannot open.
- Detail data for an app is returned only if the token has that app's scope.
- Defense in depth: separate S3 prefixes and a KMS key per app, so a bug in the query API alone does not expose data.

## 7. HIPAA controls

- Signed AWS BAA; only HIPAA-eligible services.
- Encryption in transit (TLS) and at rest (KMS, per-app keys).
- CloudTrail, S3 access logs, and application audit logs of every replay view, kept long-term.
- Minimum necessary: masking by default, no payload bodies, scrubbed URLs.
- Note: aws-emulator is not for security testing. These controls are verified in a real AWS account.

## 8. Availability and DR

- Multi-AZ for ingest (Fargate tasks across AZs), Kinesis, ClickHouse replicas and S3. MongoDB availability is owned outside Journey.
- Passive region: S3 cross-region replication, warm ingest stack, ClickHouse backups to S3. Route 53 failover.
- Active-active is mostly a routing change, because ingest only writes locally. We decide after we see the replication costs.

## 9. Cost estimate (rough, to be validated)

Assumptions: about 200 bytes per event after batching and compression, average load about 30% of peak, replay data dominates.

| Peak events/sec | Compressed data per day (avg) | Main cost drivers |
|---|---|---|
| 1K | ~5 GB | Negligible compute; storage is small |
| 10K | ~50 GB | Small Kinesis, 2 to 3 ingest Fargate tasks, small ClickHouse |
| 100K | ~500 GB | Storage steady state about 180 TB per year of replays; stream, ClickHouse and cross-region replication are the next items |

A fuller estimate at 100k, 200k and 500k events/sec, per month and per year, is in [cost-analysis.md](cost-analysis.md).

Biggest levers, in order: sampling of non-error sessions (always keep error sessions), client-side compression, S3 lifecycle tiers, provisioned (not On-Demand) Kinesis, Graviton instances. I'll replace this table with real numbers from a load test.

## 10. Build order

1. Terraform skeleton and local environment on aws-emulator. Check which services work.
2. Sample apps: auth app, React shell with two micro apps, Spring Boot backend with OTel.
3. Client SDK (rrweb + OTel-web) and ingest service to S3.
4. Indexer, ClickHouse, MongoDB lookups.
5. Query API with tiered access.
6. Journey UI: session search, replay player, scrollable timeline.
7. Load test at 10K and 100K events/sec, then tune cost.

Built since (outside the original order): the left-menu app with Overview, Pages, Heat maps, Sessions, Issues, Performance and Releases; the Journey configuration page and the capture switch; the API catalog; a seed script and a seeded browser test.

## 11. Open items

- Production MongoDB: owner, connectivity from the Journey account, BAA coverage, and its DR.
- Emulator results (checked): Kinesis, KMS, S3 lifecycle/Object Lock/SSE-KMS, IAM, ECS Fargate services, autoscaling and Secrets Manager work. Firehose is not used (the indexer writes S3 segments itself). The emulator can't pull images from public registries from inside its container, so Fargate tasks run at 0 locally. EC2 and S3 cross-region replication were unreliable on it, so ClickHouse and DR are validated only with `terraform validate`.
- Production sign-offs needed: S3 Object Lock COMPLIANCE on the skeleton bucket is on in prod tfvars and is irreversible; the ingest ALB still allows 0.0.0.0/0 and needs an origin-verify header or CloudFront prefix list; ClickHouse is a single node.
- The Journey UI is served from CloudFront (`scripts/deploy-ui.sh`, `infra/terraform/journey/edge.tf`). Applied to the emulator (`scripts/deploy-ui.sh local`: UI, SPA routes and cache headers checked through the distribution; the load balancers have no services behind them), not to a real account. Maple Market is deployed to a second emulator, the apps account (`scripts/deploy-maple-market.sh`, `infra/terraform/sample-apps`): the site in S3 behind CloudFront, with the three Spring Boot services still on the host because the emulator cannot run containers or reach the host from CloudFront.
- Backend spans carry the service name as `app` (e.g. `claims-api`), which does not match the micro-app grant (`claims`), so a claims-only user cannot see those spans' detail. Needs a service-to-micro-app mapping.
- Whether ClickHouse is self-managed on EC2 or uses ClickHouse Cloud (check HIPAA/BAA coverage).
- Exact HIPAA retention for event timeline details beyond 1 year.
- Dynatrace deep link format.


## Maple Market, the demo: a shell and versioned micro frontends

`web/demo` is the **shell**: sign-in, the header, the feedback tab, the one `initJourney` for the page, the loader of micro frontends. The catalog (`/catalog`) and
the checkout (`/checkout`, `/confirmation`) are **micro frontends**: `web/apps/catalog` and `web/apps/checkout`, built on their own, **one bundle per version**, loaded by the shell at run time.

The shell's session recorder, **rrweb, has releases of its own** (`web/modules`), per app and environment, managed under Journey Configuration > Recorder: several rrweb versions are built side by side and Journey's rollout rules (named people and a share of everyone else, stored as the rollout app `rrweb-<app>`) say which one records each person's session, so a new rrweb is tried on a few people first. The SDK's `loadRecorder` option takes the chosen build and falls back to the bundled rrweb. See contracts.md, "The recorder (rrweb) rollout".

```
shell (web/demo) ── GET /mfe/manifest.json ──► the versions that were built (written by web/apps/build.mjs)
      │          └─ journey.forApp(<app key>).release() ─► the version and channel Journey says this visitor gets (Version rollout)
      └─ Module Federation runtime: /mfe/<app>/<version>/remoteEntry.js  →  mount(el, ctx)
```

- **A version is a folder** (`web/apps/<app>/src/<version>/index.ts`, listed in `versions.json` with a title and notes). `node web/apps/build.mjs` builds each into `web/demo/public/mfe/<app>/<version>/` as a Module Federation remote (`@module-federation/vite`); the container is named after the version (`catalog_1_2_0`), so two versions can be registered at once. A released version is never edited again: a change is a new folder.
- **The contract** (`web/apps/contract`, types only): a remote exposes `./App` with `mount(el, ctx)`, which returns `{ update(path), unmount() }`. `ctx` carries the page's Journey instance, the app's channel (`forApp(key)`: flags, content, configuration, feedback), `track`, the shell's cart, `navigate` and `note`. Nothing is shared at build time (no framework, no SDK), so an old version keeps working with a newer shell while the contract is the same.
- **Which version:** Journey decides (App Management > Version rollout, see contracts.md): per micro app and environment, rules with a default, named users (matched by username, not case sensitive) and a percentage of everyone else, each giving a **version** and a **channel**. After sign-in the shell asks the SDK, `journey.forApp(<app key>).release()`, once per app: the SDK calls ingest (`GET /v1/release`, then `GET /v1/appconfig?channel=`), caches the answer for its `ttl` (so most page loads make no call), waits at most 1.5 s, falls back to the last answer or to the newest build on `stable`, and keeps the release fixed for the session. The shell runs the version it is given (an empty version means the newest built; a version that was never built, or that fails to load, is replaced by the newest older one that loads). The shell writes the versions it served into the Journey session (`catalog_mfe`, `checkout_mfe`; the SDK adds `<app>_release_version` and `<app>_release_channel`) and records a `mfe.mount` event whose `source` says why (`release`, `latest` or `fallback`) and whose `channel` says which. There is no admin page in Maple Market and no registry in its backend: who gets a new version is an admin's decision in Journey, with approval, an audit trail and a rollback.
- **Channels (for example a blue/green backend):** each channel has its own application configuration in Journey. The one for `preview` can carry `"journey": {"requestHeaders": {"X-Release": "preview"}}`: the SDK adds those headers to the calls it already decorates for that micro app (`/api/products` belongs to the catalog), so a gateway can send them to a green backend, and `apiBaseUrl` for an app that should call another host. A named user sent to `1.2.0` on `green` therefore gets the new catalog and the green backend in one decision. Maple Market's own services do nothing with the header here; it shows in the calls.
- **Versions in the demo:** catalog 1.0.0 (products), 1.1.0 (+ recommendations), 1.2.0 (+ sort by price); checkout 1.0.0 (plain form), 2.0.0 (the `place-order-button` experiment and the developer tools). Not module-federated here, on purpose: React or any framework could be shared the usual way (`shared` in the federation config) without changing the contract.
