# Backlog

Decisions already made that are deliberately deferred, and the open backlog. Newest first.

## To explore: one request for flags, content and configuration (2026-12-10)

Discussed, not decided. The browser SDK makes up to four separate `GET` calls per micro app, each with the app key: `/v1/config` (capture switch), `/v1/flags`, `/v1/content` and `/v1/appconfig`. They are lazy (an app that never calls `content()` never fetches it) and all repeat every `configPollMs` (60 s) while the tab is visible, so a shell with three micro apps can make about ten requests on load and ten a minute, per visitor.
- [ ] **Decide where the load is:** page load, polling, or ingest at scale. That decides which option below. Also: how many micro apps a typical page loads (with one or two, batching across apps buys little).
- [ ] **Option 1 (recommended): `GET /v1/bootstrap?include=flags,content,config`** returns `{capture, flags, content, appconfig}` with one ETag and a per-section error, so one failing part does not lose the rest. The old endpoints stay (backends keep using `GET /v1/appconfig` with a service key; the SDK falls back to them against an older ingest). Include the capture switch.
- [ ] **Option 2: batch across micro apps** (`POST /v1/bootstrap` with a list of keys): one call for a shell with several apps. Probably the bigger saving, as that is where the multiplier is.
- [ ] **Option 3: ETag and `304 Not Modified` on the four existing endpoints.** Smallest change; most of the polling saving, none of the load-time saving.
- Trade-offs to keep in mind: browsers reuse one HTTP/2 connection, so the gain is server load and tail latency, not bandwidth; a combined payload couples parts that change on their own and grows with content in many locales (the caller must say which parts it wants); one snapshot means a flag and the content that depends on it are from the same moment.

## Environments: what is left (2026-12-06)

Built: the `environment` on every event, the order per micro app in Journey configuration, the Environment drop-down next to the time range, and demo data in four environments (see `docs/contracts.md`, Environments).
- [x] **Remove an environment** (2026-12-08): a saved name no data has come from (a typo) has Remove in its row's ⋯ menu, after asking. One the data shows cannot be removed, since it would come back; `GET /v1/settings/environments` returns `seen` for this.
- [ ] **Not every page follows it.** The Sessions list, a session's own page, Feature flags, Experiments, Dynamic content and Application configuration do not narrow by environment: flags, content and configuration are the same in every environment (an app configuration per environment is the next step, see below), and a session is opened whole. The query API accepts `env` on `GET /v1/sessions`, but the page has no drop-down yet.
- [ ] **A micro app that reports no environment** is not listed, and its events (`environment` empty) show in every environment of the app, so old data is not hidden. Once every SDK sends it, the empty case could be treated as the highest.
- [ ] **The environment list is read from the last 400 days of events** on each call to `GET /v1/settings/environments` (a grouped read of `events`). Fine for now; cache it or keep a small table when it shows in a profile.
- [ ] **The seeded lower environments are a share of the production sessions' days**, not a model of a release pipeline (staging is ahead of production by one or two versions).

## Analytics pages: what is left (2026-11-30)

Built: Overview, Pages, page detail, Heat maps, Sessions, Issues, Performance, Releases, Journey configuration (see `docs/contracts.md`). Still to do:
- [x] **Terraform for the capture switch** (2026-12-01): ingest env and read access, query-api write access, `suite_apps` and `capture_suites`. `terraform validate` passes; not planned against real AWS or the emulator.
- [ ] **Sessions: no total, and the click, rage and feedback filters read ClickHouse in batches.** The list is paged with a keyset cursor and shows "Showing N", never "N of M". `has=errors` is a Mongo condition, but `clicks`, `rage` and `feedback` are checked in
  batches of events (at most 2,000 sessions per request), so a rare filter over a long history can need several "Look further back" clicks. Next steps: an index on `sessions(startedAt, _id)` (and `errorCount`), and the click, rage and feedback facts kept on the
  session document when it is built, so every filter is one indexed query.
- [ ] **Backend configuration: a client.** A micro app can have a configuration per backend service (see `docs/contracts.md`); the local stack and Terraform (`service_apps` -> a key per service, `SERVICE_KEYS`) have it. Backends read their document by polling `GET /v1/appconfig` with their service key; there is no client library (a Spring Boot starter that polls, caches and reloads would be the next step), and rotating a key means restarting ingest to read the new secret.
- [ ] **Issues are read-only analytics.** Next steps: assignee, comments, linking an issue to a release or a ticket, alerts when a new issue appears or a closed one comes back, and merging two issues. The grouping is
  by normalised text (not a stack trace), so two causes with the same message are one issue. Backend issues split by status message. First and last seen are looked up over 90 days.
- [ ] **Issue numbers can have gaps** (a number is taken before the insert, and a race loses it). Never a repeat. A unique index on `number` would make that a guarantee, not a habit.
- [ ] **Releases: a deploy is when a session first ran the release.** It is not read from the CI system. The oldest release in the data is treated as the baseline, not a deploy. Sending a deploy marker (version, time, commit) to Journey
  would be exact. Stragglers are compared with the latest release only, and the list is the 50 most recent of at most 200. A "reload to update" prompt, driven by this page, is a product decision, not built.
- [ ] **Performance has no comparison with the previous period.** A micro app has no timings of its own beyond the page it landed on: the SDK does not yet measure how long a micro app takes to load or a route change inside the page (`microapp.load`, `route.change`). Percentiles use t-digest (approximate). A release is judged only with 20 sessions on each side; the thresholds (10% swing, two numbers) are a first guess.
- [ ] **Mock mode (`VITE_MOCK`) has small fixtures**, not the seeded story, so Issues, Performance and Releases look thin there.
- [ ] **Journey configuration** switches all apps together by calling the per-suite endpoints one by one: a failure half way leaves some apps changed (the page then shows "Some" and reloads what is saved). A single platform-wide endpoint would be atomic.
- [ ] **A/B testing, next steps.** Assignment is by **session id**, so a person who signs in again may get another variant; a stable visitor id (or the user hash, assigned server-side) would fix it, but stores something about the person: decide first.
  Results use one goal (an event a session has or has not) and a Beta-Binomial model; not built: a continuous goal (such as page load), several goals per experiment, segments (device, browser), a minimum run time or sample-size planner, sequential-testing guards against stopping early,
  and targeting rules (only mobile, only a release). Flags have no environments, no scheduled changes and no history of changes in the UI (the audit trail has them). `experiment.end` leaves the flag serving as set: there is no "roll out the winner" button yet. A flag key
  that is renamed is a new flag. The demo uses one flag; a React hook (`useFlag`) would help real apps.
- [ ] **Release notes** are plain text, one set per release name for the whole platform (not per app), with no history of earlier versions in the UI (the audit trail records each change and its length). Markdown, links to the pull requests or tickets, and a "what changed since the last release" feed from the source repository are not built. **GitHub**: Journey configuration has a UI-only GitHub section (a repository, kept in the browser) and the release page a Pull from GitHub button (sample data, nothing fetched). To build it for real: store the connection on the server (it is browser-only now), a way to connect a repository (a GitHub App with read-only access to pull requests and releases, its key kept in Secrets Manager), a query API endpoint that returns the merged pull requests between a release's tag and the one before (or the GitHub release body), a rule that maps a Journey release to the pull requests or GitHub release to read (by tag, by date range, or by a label), rate-limit and error handling, and a decision on whether imported text may be saved without review (pull request titles can contain anything).
- [ ] **App Management, next steps.** Dynamic content: no approval step before an item goes live (a second admin could review it), no versions to roll back to in the UI (the history lists changes but not the old text: the audit trail records the type and state, not the text, on purpose), no targeting (by app version, user group or percentage), no rich text or images, and no import or export of translations.
  The SDK shows no content until it has been downloaded, so an app should pass a fallback. Feature flags: scheduled rollouts (5% now, 50% tomorrow), automatic roll-back when errors rise after a rollout (Issues and Performance have the numbers), and targeting rules are not built.
- [ ] **Feedback, next steps.** Only NPS (0 to 10): no CSAT or free-form surveys, no targeting (ask only on a page, a flag or a segment), no per-app or per-segment filter on the page, and no custom period. A comment is masked for emails and long digit runs only: names and addresses can still get through, which is why comments are limited to people with detail access. A visitor who picks a score and closes the survey before sending is not counted. The month view is by UTC month.
- [ ] **Application configuration, next steps.** No environments (a configuration for production and another for staging), no per-user or per-percentage values, no approval step before a version is made active, no schema to check a document against, no import or export, and no way to schedule a version to become active at a time (a deploy pipeline can call `POST .../activate`, and nothing does yet). Versions are never deleted (up to 500 per app, then saving is refused). Only the last version's text is compared for "no changes", so saving an old version again as a new one is allowed. The check for secret-looking keys is a guard against a slip, not a scanner of values: a secret stored under an innocent key would be sent to every browser.
  Server-side apps (the Spring Boot services) cannot read this configuration yet: only the browser SDK does. A small client for them would reuse `GET /v1/appconfig` with the service's key.
- [ ] **Menu items still "coming soon":** Search, Alerts, Flows.
- [x] **Local dev runner** (2026-12-08): `scripts/test-browser.sh` runs both browser suites in order, restarting the stack with the data each needs.

## Audit backlog (ponytail-audit, 2026-11-26)

Findings from a whole-repo audit (assumed load: many users, up to the 100K events/s goal, handling health-related data).
Numbers are stable, so refer to them as "fix 2 and 5". Tick the box and add the date when one is done.
Finding 1 was reproduced on the local stack (an event with `ts` = 9e15 was accepted and the session started in the year
~287,000); its test data was removed afterwards.

### Must fix
- [ ] **1. Client timestamps are trusted.** `services/cmd/ingest/server.go:L281-290`, `services/internal/otlp/otlp.go`.
  Any user can post a far-future `ts`, which pins a fake session to the top of the "newest 100" dashboard (hiding real
  ones) and keeps it "live" forever. *Fix:* use the receipt time when `ts` is more than 24 h old or 5 min ahead (one
  helper used by the events and OTLP paths), with a test.
- [ ] **2. The back-end span endpoint uses a public key.** `services/cmd/ingest/server.go:L308-316`. Browsers send the app
  key, so anyone can copy it and post fake spans into any session id. Spans carry no user, so they also bypass the
  ownership check, and they share one rate-limit bucket (`"otlp:"+key`) that a flood can exhaust. *Fix:* a separate secret
  key list for backends (for example `OTLP_KEYS`, in Secrets Manager); keep `APP_KEYS` browser-only.
- [ ] **3. Prod accepts HS256 tokens signed with a shared secret.** `infra/terraform/journey/ingest.tf` (`ingest_secrets`),
  `infra/terraform/journey/indexer_query.tf` (`indexer_query_query_secrets`). Terraform gives ingest and the query API `JWT_HS256_SECRET` in every environment, so
  anyone who can read it can forge `journey_admin: true` tokens and skip the SSO. *Fix:* pass it only when `use_emulator`
  is true (the code already refuses HS256 when the secret is empty).
- [ ] **4. Detail reads can succeed without an audit record.** `services/cmd/query-api/server.go:L126-135`. If the audit
  insert fails, the error is only logged and the data is still returned (HIPAA audit-trail gap). *Fix:* `audit` returns
  its error and detail endpoints answer 503 before sending data when it fails.

### Should fix
- [ ] **5. No issuer or audience check in prod.** `services/cmd/ingest/main.go:L35`. The code supports `JWT_ISSUER` and
  `JWT_AUDIENCE`, but Terraform never sets them, so a valid token from another app on the same SSO is accepted. *Fix:*
  add `jwt_issuer` and `jwt_audience` variables and pass them as env vars.
- [ ] **6. An SSO key-endpoint outage becomes a full outage after an hour.** `services/internal/auth/auth.go:L97-147`.
  Keys are refreshed under a lock with a 5 s timeout and old keys are not reused on failure, so every request queues. *Fix:*
  on refresh failure keep using the cached keys, and fetch outside the lock.
- [ ] **7. The span endpoint sends one session at a time.** `services/cmd/ingest/server.go:L333-360`. Each session waits
  for the 20 ms producer batch before the next, so a 300-session export takes 6 s or more and collectors time out. *Fix:*
  send the per-session records concurrently (capped at about 16) and return when all finish.
- [ ] **8. Paths and span names can carry identifiers and everyone sees them.** `web/sdk/src/instrument.ts`,
  `services/internal/redact/redact.go`, `sample-apps/maple-api/src/main/java/com/maple/api/SpanNaming.java`. A route
  like `/patients/123456/claims` or a span `GET /claims/98765` is visible to users without access to that app. *Fix:* the
  SDK turns numeric, UUID and long-hex path segments into `:id` by default; the Spring example names spans with the
  route template.
- [ ] **9. One audit row per request (up to about 50 per session view).** `services/cmd/query-api/server.go:L130`.
  Many small ClickHouse inserts cause "too many parts" errors, which then trigger finding 4. *Fix:* add
  `SETTINGS async_insert=1, wait_for_async_insert=1` to the audit insert.
- [ ] **10. The SDK drops a batch after about 3.5 s of failures.** `web/sdk/src/transport.ts:L47-88`. A lost replay chunk
  can leave a replay that does not play correctly. *Fix:* put the batch back in the buffer (capped, dropping the oldest)
  and retry on the next interval.
- [ ] **11. Replay chunks are cached in the browser for 5 minutes.** `services/cmd/query-api/server.go:L476`
  (`private, max-age=300`). After sign-out, the next person on that browser could fetch the same URL from the cache
  without a server access check. *Fix:* `Cache-Control: no-store`.
- [ ] **12. The UI stops at 6,000 events, the server allows 10,000.** `web/ui/src/lib/useAllEvents.ts:L6`. Sessions with
  6,001 to 10,000 events show incomplete charts. *Fix:* `MAX_PAGES = 50`.
- [ ] **13. The indexer's crash-safety rule has no test.** `services/cmd/indexer/main.go` (`handle`, `tick`). Nothing
  fails if someone saves the Kinesis checkpoint before replay segments are in S3. *Fix:* make `sink` an interface (about
  6 lines) and add one test: no checkpoint until `tick` flushes the segments.

### Nice to have
- [ ] **14. Delete the `sendBeacon` fallback.** `web/sdk/src/transport.ts:L93-95`. It cannot send `Authorization`, so
  ingest always answers 401 and the data is silently lost.
- [ ] **15. Merge the two copies of the CORS middleware.** `services/cmd/ingest/server.go:L84`,
  `services/cmd/query-api/server.go:L74`. One shared function that takes the allowed methods and headers.
- [ ] **16. Delete unused code.** `IdentityOf` in `services/cmd/indexer/process.go:L44` and `ErrClosed` in
  `services/internal/producer/producer.go:L51`.

Left out of the numbered list (smaller): a global lock and full-map scan in the ingest rate limiter, noisy Kinesis
throttling logs in the indexer, the dev-only unsigned-token helper in the UI bundle, and the single-node ClickHouse
(already under "Other known gaps"). Expected lean saving from 14 to 16: about 35 lines, no dependencies.

Not covered by the audit: most Terraform beyond searches for open networks, wildcard permissions and JWT settings (ALB,
WAF, CloudFront, the ClickHouse start-up script), most UI components and styles, the SDK recorder/sampling/session code,
the demo app and `integration/` scripts. No load test was run.

## Version rollout: what is left (2026-12-13)

Built: rules per app and environment (default, named users, a percentage), channels in Application Configuration (blue/green: backend URLs and request headers), approval (one person now, the two-person rule is a setting), `GET /v1/release`, the SDK's `release()` with caching, and Maple Market using it. See `docs/contracts.md`, "Version rollout".

- [ ] **The percentage share is hidden in the page.** The rules, the API, ingest and the tests support "a share of everyone else" (a percentage of the people who are not named, by a hash of the username). The Version rollout page does not offer it (`SHARE_IN_EDITOR` in `web/ui/src/pages/RolloutPage.tsx`), and the demo data does not use it. Show it again when a gradual rollout is wanted; the editor group is already written.
- [ ] **Announced versions.** The rollout page takes a version as free text (with the versions already used as suggestions). The app or its CI should announce each build (`POST /v1/versions`, or Journey reading the app's manifest) so the page offers a list, warns about a version nobody has built, and shows which versions exist.
- [ ] **Health next to the controls, and automatic rollback.** The SDK already tags sessions with `release_version` and `release_channel`. Show errors, API latency and NPS of the new release against stable on the rollout page, and roll back by itself when a release is clearly worse (a rollback is already immediate and unapproved).
- [ ] **Segments and schedules.** Targets other than a username or a percentage: groups from the identity provider's claims, patterns such as `*@company.com`, "at 09:00 on Monday". Named users are exact (not case sensitive) matches today.
- [ ] **Experiments on versions.** Run a version or channel as an A/B experiment with a goal, using Experiments and Layers, instead of a plain percentage.
- [ ] **Backends choosing their own channel.** A backend can read `GET /v1/appconfig?channel=` with its service key, but nothing tells it which channel a request is on except the header the SDK adds. Document or build the convention (read `journey.requestHeaders` back from the request) and decide whether the gateway or the service routes.
- [ ] **Signed-out visitors and the shell** are always on stable: only micro apps loaded after sign-in can be targeted.
- [ ] **Approval details.** Changes are approved by anyone with the admin claim; per-app owners (`journey_apps`) are not consulted yet, there is no "who may approve" list and no expiry of a waiting change. Raising the number of people needed (`PUT .../policy`) is not itself approved.
- [ ] **Where the rules live.** The usernames are stored in plain text in Mongo (admins need to read them) and published to the bucket as `config/rollout.json` (private, read only by ingest). They count as identifiers: include them in the DR and retention reviews.

## Deferred on purpose

- **S3 Object Lock (COMPLIANCE) on the skeleton bucket.** The Terraform exists (`skeleton_object_lock_enabled`,
  `skeleton_object_lock_days`) but is **off in prod** (`infra/terraform/journey/envs/prod.tfvars`). Compliance mode
  cannot be shortened or removed once objects are written, so turn it on only after deciding the retention period
  (HIPAA needs at least 6 years) and the per-user erasure approach for the skeleton. Do it before real PHI is stored.
- **Backend span to micro-app access.** Structure is in place: ingest takes `SERVICE_APPS`
  (`claims-api=claims,...`, Terraform `service_apps`) and stores mapped spans under the micro app, keeping the real
  service name in `attrs.service`. Still to do: a single source of truth for the mapping (a service registry or a
  Terraform-managed config shared by ingest and the query API instead of an env var), validation that every backend
  service is mapped (alert on unmapped `service.name`), support for a service shared by several micro apps, and a UI
  view that groups spans by service inside a micro app. Until a service is mapped, its spans belong to an app named
  after the service and only users with access to all apps can see their detail.

## API catalog: what is left after phases 1 and 2

Built: the Mongo model (imported rows plus hand overrides), `GET` / `PUT` / `DELETE` under `/v1/catalog/services`, the
service name as skeleton, and the Backend view (grouping, filters, unmapped group, app chips). Decisions taken: per
service, exact name, display only, admins edit, contacts visible to every signed-in user. Still to do:
- [x] **Edit in the UI (phase 3).** Done as a grid page (`#/catalog`): search, filters, in-place row edits, Add service, reset to imported. The grid lists only services
  that already have a catalog row; services seen in spans but never mapped are reached through the Backend view link or Add service
  until phase 4 records them (`services_seen`).
- [ ] **Import and an API catalog page (phase 4).** `POST` an import (JSON or CSV with `service,appId,appName,team,contact,category`)
  into `api_catalog_imported`; a searchable list showing imported vs overridden fields, the last import time, and
  services seen recently that have no entry (this needs the indexer to record the services it sees, for example in a
  small `services_seen` collection). Until then the imported collection can only be filled directly in Mongo.
- [ ] **Adapter for the real catalog (phase 5).** Which catalog is used (Backstage, an API gateway, spreadsheets, ...) is
  still open. Write a scheduled sync for it once known; until then a generic file import is the plan.
- [ ] **Alert on unmapped services.** A CloudWatch metric for spans from services with no entry (the Backend view only
  shows them in a group today).
- [ ] **`SERVICE_APPS` still holds the access mapping.** The catalog is display only, so which micro app a service's spans
  belong to (and so who can see their detail) is still the ingest environment variable. Keep the two in step by hand for
  now, or decide later to derive access from the catalog.
- [ ] Wildcard service names (`checkout-*`) and per-endpoint mapping were left out on purpose; revisit if services share
  names or one gateway serves several apps.

## To explore later

- **More of the OpenReplay-style session view.** The session page now has the header chips, browser frame, tick
  scrubber, Activity panel, and Console / Network / Performance tabs (design ideas only; OpenReplay's core is AGPL-3.0, so
  no code was copied). Built since: **heat maps** with rage and dead clicks, scroll depth and a recorded page behind the map. Not built yet: **Speed Index / Visually Complete** (we show
  FCP and LCP instead), long animation frames, store state (Redux and similar) and **network request bodies**. Bodies are
  deliberately not captured (HIPAA); keep it that way unless there is a field-level allowlist.
- **Console capture is off by default** (`trackConsole`). If it is turned on for a real app, review what that app logs
  first; messages are detail-tier but stored as plain text.
- **IP-based location** (OpenReplay shows a city). Not captured on purpose; the header shows time zone and language only.

- **aws-emulator-ui** (https://github.com/Shubham-Bhayaje/aws-emulator-ui): unofficial Next.js console for the AWS
  Emulator. Revisit once it has matured (when reviewed it was about a week old: 2 stars, no tests, no CI). Why it is
  interesting: a Kinesis data viewer (`GetRecords` with Trim Horizon / Latest / Sequence Number iterators plus a
  `PutRecord` tool), S3 upload and download, a KMS encrypt/decrypt tester, CloudWatch Logs live tail. StackPort
  (`infra/local/stackport`) is what we use today and has no Kinesis record view. Before trying it: skim its dependencies,
  run it with `npm run dev` against the existing `journey-emulator` container (not its `start.sh` or Docker Compose, which
  start a second emulator on 9297 and mount the Docker socket), and clone it outside iCloud. It needs a restart after
  each emulator restart because the emulator regenerates `ca.pem`.

## Other known gaps

- Ingest and query ALBs are locked to CloudFront (prefix list plus `X-Origin-Verify` header) only when the edge is on;
  verify against a real distribution once a certificate and domain exist. Rotate the secret by tainting
  `random_password.origin_verify`.
- ClickHouse is a single node (no replicas or Keeper). DR, ClickHouse-on-EC2 and the S3 replication config pass
  `terraform validate` only; the emulator could not run them.
- Prod has never been planned against real AWS (needs credentials, an ACM certificate, `TF_VAR_mongo_uri`).
- Mongo `eventCount`/`errorCount` in search results can over-count after a crash replay; session detail is exact.
- Username search is exact match only. Partial or fuzzy search needs an encrypted search index.
- Dynatrace deep links from timeline events (trace id is already stored).
- Per-user erasure of detail-tier data (replay and event payloads) while keeping the skeleton.
- Multiple indexer instances use static shard partitioning (`SHARD_INDEX`/`SHARD_COUNT`), no lease coordination.
- Load test at 10K and 100K events/sec and replace the cost table in `docs/architecture.md`.
- Session ownership relies on the first writer. A user who learns a session id *before* its owner writes could claim it;
  session ids are random UUIDs minted in the browser, so this is a guessing attack, but consider having ingest mint or
  sign the session id. `session_owner` documents are never removed (add a TTL that matches skeleton retention).
- Backend spans are authenticated by app key only, so a service holding a key can attach spans to any session id. Fine for
  trusted services; consider signing the session id into the baggage if services are less trusted.
- Per-session cap counters in Mongo are at-least-once (a replayed Kinesis batch counts twice), like `eventCount`.
- **The app or its CI should announce its versions to Journey** (for example `POST /v1/versions` with the app's key), so the Version rollout page can offer the versions that exist instead of free text. Today an admin types the version, and a version that was never built makes the shell fall back to its newest.
- Sample apps: Maple Market's site (the shell and the versioned micro frontends) is deployed to the apps-account emulator behind CloudFront
  (`scripts/deploy-maple-market.sh`, `infra/terraform/sample-apps`), and the browser suite runs against it (`scripts/test-browser.sh maple`).
  `sample-apps/maple-api` (Spring Boot) is not deployed: the emulator cannot run its containers or reach the host from CloudFront, so it
  runs on the host and `scripts/edge-proxy.mjs maple` routes `/api`. Still to do: container image, EKS manifests, the OTel Collector in
  front of ingest, a real SSO/OAuth sign-in instead of the demo `/api/login`.

- The SDK does not send `appRelease` yet (only the seed does): each micro app's `init` should add its own `release` to its `route_change` events. Overview and the Releases page do not have the releases-of-other-apps overlay.
