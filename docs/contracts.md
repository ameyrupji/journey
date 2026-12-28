# Journey AWS: component contracts

Shared by the Go services (`services/`), the client SDK and UI (`web/`), and Terraform (`infra/`).
If a contract must change, change this file first.

## Identity and auth

- **Browser/SDK to ingest**: `Authorization: Bearer <JWT>` (the user's token from the sample auth app) plus
  `X-Journey-Key: <app key>`. The ingest service maps the key to an **app name** (config `APP_KEYS`, e.g.
  `key-shell=shell,key-claims=claims`). The app name is never taken from the request body.
- **JWT**: RS256 via JWKS (`JWT_JWKS_URL`) in prod, HS256 (`JWT_HS256_SECRET`) for local dev. Claims used:
  `sub` (user id), `preferred_username` (username), `scope` (space-separated).
- **Query API authz** (JWT claims): `journey_apps` = list of micro apps the user may see **detail** for
  (`["*"]` = all). `journey_admin` = true for all detail. Any valid token may see the **skeleton**.
- **userHash** = lowercase hex `HMAC-SHA256(USER_HASH_KEY, lower(trim(preferred_username)))`. Used for search.
  The readable username is stored only in Mongo `session_identity` and returned only to users with detail access
  to at least one app in the session.
- **Server never trusts** `app`, `userHash`, `username` from request bodies.

## Ingest HTTP API (Go service `ingest`, port 8080)

| Method/Path | Body | Notes |
|---|---|---|
| `GET /healthz` | - | 200 `ok` |
| `POST /v1/replay` | `{"sessionId","seq","events":[<rrweb event>...]}` (gzip allowed, `Content-Encoding: gzip`) | max 8 MiB decoded. Records over 64 KiB are gzipped before Kinesis (1 MiB record limit); the indexer detects gzip by magic bytes |
| `POST /v1/events` | `{"sessionId","events":[JourneyEvent...]}` | max 512 KiB, max 500 events |
| `GET /v1/config` | - (header `X-Journey-Key`) | `{"capture": true\|false}`: whether capture is on for the app the key belongs to (see Capture switch below). 401 for an unknown key |
| `GET /v1/flags?environment=` | - (header `X-Journey-Key`) | `{"version", "flags": [{"flag": {key, enabled, rollout, default, variants}, "experiment?": {id, layer?, start, width}}]}`: the feature flags of the micro app the key belongs to **in the environment asked (production when absent; an environment with nothing defined serves `[]`; 400 for a bad name)**, each with the running experiment on it and its slice of the layer (see Flags, experiments and layers). **Only what decides a session's variant** (see What a browser is sent). `no-store`. 401 for an unknown key |
| `GET /v1/content?environment=` | - (header `X-Journey-Key`) | `{"version", "items": [{key, locale?, type, value, severity?, startsAt?, endsAt?}]}`: the dynamic content of the micro app the key belongs to **in the environment asked (production when absent; nothing defined serves `[]`)**: the items that are live or scheduled (not those that are off or have ended), **only what is needed to show them** (see What a browser is sent). `no-store`. 401 for an unknown key |
| `GET /v1/appconfig?channel=&environment=&name=&names=` | - (header `X-Journey-Key`) | `{"version", "config", "channel"}` (plus `name` when `?name=` was given, and `configs` when `?names=all` was given; see Named configurations below): the **active version** of the configuration of the micro app the key belongs to **in the environment asked (production when absent; nothing defined is version 0; a channel with no document falls back to stable of the same environment)**: its version number and its JSON document, nothing else (`{"version": 0, "config": {}}` when there is none; see Application Configuration Management). `no-store`. 401 for an unknown key. With a **service key** (a backend's own key, `SERVICE_KEYS`) it is the document of that **backend service** of its micro app instead (403 when the service belongs to no micro app): see "A micro app with several backends" |
| `GET /v1/release?environment=` | headers `X-Journey-Key` **and** `Authorization: Bearer <user JWT>` | `{"app", "environment", "version", "channel", "reason": "user"\|"percent"\|"default", "ttl": 300}`: **which release of the micro app this signed-in person gets** (see Version rollout below): the version of the app (`""` = the app's own newest) and the channel whose configuration goes with it (`stable` when nothing says otherwise). Only the caller's own answer is returned; the rules and the names in them never leave the server. `environment` defaults to `production`. Not cached by the network (`Cache-Control: no-store`); the SDK keeps it for `ttl` seconds. 401 without a key or token, 400 for a bad environment, 429 when called too often |
| `POST /v1/otlp/v1/traces` | OTLP/HTTP, **protobuf** (`Content-Type: application/x-protobuf`, what OpenTelemetry SDKs and collectors send by default) or JSON (`resourceSpans`); gzip allowed. Authenticated with `X-Journey-Key` only (no end-user token) | Session id from span attribute `journey.session_id` (or `session.id`); spans without it are dropped (202, counted). The OTLP span kind is kept as `attrs["span.kind"]` (`server`, `internal`, ...) |

Responses: `202 {"accepted":N}`; `400` bad body; `401` bad/missing auth; `413` too large; `429` rate limit.
Ingest also scrubs URLs (drops query string and fragment) in `attrs.url`/`attrs.path`.

### Capture switch (Journey configuration)
An admin can switch Journey capture off for an app suite (Maple Market is one suite; its micro apps are `shell`, `catalog`, `checkout`). The query API keeps the setting in Mongo (`settings`, `capture:<suite>`) and publishes
it as one small JSON object in the raw bucket, `config/capture.json` (`{ version, suites: { <suite>: { enabled, updatedAt } } }`: suite ids and a flag, no names). Ingest watches that object (`CAPTURE_POLL`, default 15 s) and
maps each app to its suite with `SUITE_APPS` (`shell=maple-market,...`). For an app whose suite is off, `POST /v1/events`, `/v1/replay` and `/v1/otlp/v1/traces` answer **`202 {"accepted":0,"capture":false}`** (accepted, not refused,
so nothing retries) with header `X-Journey-Capture: off`; every other answer carries `on`. Nothing is stored or forwarded, and data already captured is kept. The SDK learns this from the header and by asking `GET /v1/config`
every `configPollMs` (default 60 s, option `remoteConfig`): it stops recording and sending, drops what it queued, and starts again when capture is back on. An app that belongs to no suite is always captured.
The setting is changed with `GET /v1/settings/capture` and `PUT /v1/settings/capture/{suite}` (see Journey configuration below); a change is audited first and then published (502 if it is saved but could not be published).

**Stopping one kind of error.** The same published object carries, for each suite, `errorsOff`: the kinds of error that are no longer captured (`"javascript"`, `"api"`, `"backend"`; absent or empty means all are captured, and a
suite nobody has configured captures all). Ingest drops an event of a stopped kind before it is stored, and everything else in the request is kept: a **JavaScript** error is `type = error`, `name = js.error`; an **API call** error is
`name = http.request` with `severity = error` (a call that worked is kept, so Performance still counts it); a **Backend** error is a `trace` span named like a request (`POST /api/checkout`) with `severity = error`. A request whose events are
all of a stopped kind is answered `202 {"accepted":0}` (not an error, so nothing retries; the header stays `X-Journey-Capture: on`, because sessions are still captured). Stopping all capture stops errors too. Set with
`GET /v1/settings/errors` (`{ suites: [{ suite, javascript, api, backend, updatedBy, updatedAt }], canEdit }`, every kind on until changed) and `PUT /v1/settings/errors/{suite}` with any of `{ "javascript": bool, "api": bool, "backend": bool }`
(the kinds not named stay as they are; admins only; 400 for an empty or unknown body, 404 for an unknown app). It is audited first (`settings.errors`) and then published like the session switch (502 if it could not be published). This is
**not** the Issues setting: that one only hides a kind from the Issues page and still collects the events; this one stops collecting them, and what is not collected cannot be brought back.

### Backend telemetry (OpenTelemetry)
A backend joins a session when its spans carry `journey.session_id`. The browser SDK adds the session to calls to your own
backends (`X-Journey-Session` and W3C `baggage: journey.session_id=<id>`) together with a W3C `traceparent`. The backend
must (1) continue that trace, so the server span becomes a child of the browser's request span and the two can be paired
in the UI's API waterfall by trace id, and (2) tag its spans with the session id. Name server spans `"<METHOD> <path>"`,
never including the query string. The reference implementation is `sample-apps/maple-api` (Spring Boot, Micrometer
Tracing, OTLP/HTTP protobuf).

### Session integrity (enforced by the indexer)
- **Ownership.** The first user to write to a session id owns it (first writer wins, stored in Mongo `session_owner`,
  shared by every indexer). Records from any other user are dropped and one `ingest.owner_mismatch` row is written to the
  audit table per session. The user comes from the verified token at ingest, never from the request body. Ingest still
  answers 202 (it is stateless), so enforcement is asynchronous. Backend spans carry no user (they are authenticated by
  app key) and may join any session.
- **Caps.** A session keeps at most `MAX_SESSION_EVENTS` (default 10,000) journey events and `MAX_SESSION_REPLAY_EVENTS`
  (default 100,000) rrweb events. Events past the cap are dropped; once a replay chunk does not fit, later replay chunks
  are dropped too (a replay with holes cannot be played back).

### JourneyEvent (client and server events, same shape)
```json
{ "ts": 1732400000123,            // epoch ms
  "type": "nav|ui|trace|metric|error|log",
  "app": "claims",                // set by ingest from the key for browser events; from resource attr service.name for OTLP
  "environment": "production",    // optional: where the sending app runs (see Environments); lower-cased, [a-z0-9._-], at most 32, else dropped
  "name": "route_change|click|http.request|checkout.submit",
  "severity": "info|warn|error",  // default info
  "traceId": "hex32", "spanId": "hex16",   // optional
  "durationMs": 123,              // optional
  "attrs": {"url":"/claims/42","status":200, "message":"..", "stack":".."}  // fine-grained detail (restricted)
}
```
Skeleton-visible fields (all authenticated users): `ts,type,app,name,severity,durationMs`, for `nav` events
`attrs.route`, and for backend spans `attrs.service` (the real service name; it is not health data, and it is what the API
catalog labels). Everything else in `attrs`, `traceId`, `spanId` is **detail** (restricted per app).

## Kinesis record (ingest -> indexer)
Partition key = `sessionId`. Data = JSON:
```json
{ "v":1, "kind":"replay|event", "sessionId":"..", "app":"claims", "userHash":"..", "username":"..",
  "receivedAt": 1732400000456, "seq": 12,          // seq only for replay
  "events": [ ... ] }                                // rrweb events or JourneyEvents
```

## Storage (indexer writes)

**S3 raw bucket** (`journey-<env>-raw`): segment objects, many chunks per object (avoids per-chunk PUT cost):
`replay/app=<app>/dt=<YYYY-MM-DD>/seg-<uuid>.gz` = concatenation of independent gzip members, one per chunk.
Each chunk member decompresses to JSON `{"sessionId","seq","events":[...]}`.
Flush when 4 MiB buffered or 30 s elapsed. Encrypted with the app's KMS key where configured.

**ClickHouse** (schema in `infra/local/clickhouse/init.sql`, database `journey`):
- `events` (timeline: all JourneyEvents), ordered by `(session_id, ts)`. The column `environment` holds where the app ran (`''` when the event did not say).
- `replay_chunks` (session_id, app, seq, ts, s3_key, offset, length) for ranged GETs.
- `audit` (ts, actor, action, session_id, app, detail).

**MongoDB** (database `journey`):
- `sessions`: `{_id: sessionId, userHash, startedAt, endedAt, apps:[..], envs:["checkout:production", ..], steps:[{ts,app,route}], errorCount, eventCount, hasReplay}`;
  indexes: `userHash+startedAt desc`, `startedAt`, `apps`.
- `session_identity`: `{_id: sessionId, username, apps:[..]}`.
- `settings`: `environments` (`{apps: {<app>: ["production", "staging", ..]}}`, the order set in Journey configuration), `capture:<suite>` (`enabled`, `updatedBy`, `updatedAt`) and `issues:<suite>` (`javascript`, `api`, `backend`, `updatedBy`, `updatedAt`).
- `flags` (`_id` `app/key`), `layers` (`app/id`) and `experiments` (`id`): see Flags, experiments and layers. `content` (`_id` `app/id`): see Dynamic content. `app_config_versions` (`_id` `app/version`, every version, never changed or deleted) and `app_config_active` (`_id` `app`, the number of the active version): see Application Configuration Management.
- `issues`: `{_id: fingerprint, number, app, source, key, state, closedAt, closedBy, createdAt}` (the number and state of an issue; everything else is computed from the events) and `counters` (`{_id: "issues", n}`).
- `release_notes`: `{_id: release, notes, updatedBy, updatedAt}`: what changed in a release (see Release notes).
- `api_catalog_imported`, `api_catalog_overrides`: see the API catalog above.

**S3 raw bucket** also holds `config/capture.json`, the published capture switch (see Capture switch), `config/flags.json`, the published flags and running experiments (see Flags, experiments and layers), and `config/content.json`, the published dynamic content (see Dynamic content), and `config/appconfig.json`, the active version of the configuration of each app (see Application Configuration Management).

The indexer upserts Mongo with `$min startedAt`, `$max endedAt`, `$addToSet apps`, `$inc` counters (idempotent enough for
at-least-once; events are de-duplicated in ClickHouse by `event_id`).

## Query API (Go service `query-api`, port 8081)  `Authorization: Bearer <JWT>`

Every route also answers under an `/api` prefix (`GET /api/v1/overview` is `GET /v1/overview`). The Journey UI served from CloudFront calls it that way, because CloudFront sends `/api/*` to this service and the other `/v1` paths (the SDK's `/v1/flags`, `/v1/content`) to ingest or the UI bucket. Built with `VITE_QUERY_API_URL=/api` (`scripts/deploy-ui.sh`).

- `GET /v1/sessions?username=<u>|userHash=<h>|sessionId=<id>&from=<ms>&to=<ms>&limit=<=100&cursor=<opaque>&has=errors,clicks,rage,feedback` -> `{"sessions":[SessionSummary],"aggregates":{..},"nextCursor":".."}`.
  `username` is hashed server-side; exact match. Newest first, **a page at a time**: `limit` is 50 unless given (the Sessions page asks for 10), at most 100. `nextCursor` is present when there may be more; pass it back as `cursor`
  for the next page (a keyset on start time and id, so a page never repeats or skips a session). `has` is a list of what a session must have, and it must have **every one named** (AND): `errors` (an error count above 0, read
  from the session), `clicks` (at least one click), `rage` (at least one burst of rage clicks) and `feedback` (an NPS answer the caller may see: it follows the detail-access rule of the Feedback column). An unknown name or a bad
  cursor is 400. The filters are applied before the page is cut, so a page is full while matches last: sessions are read in batches and checked until the page is full (one more than the page is read, to know whether there is a next
  one), and one request looks through at most 2,000 sessions. A rare filter on a long history can therefore return fewer than `limit` (even none) with a `nextCursor`, which means "not looked through to the end: ask again from here".
  The numbers beside each session (stats, feedback) and `aggregates` are worked out only for the page returned, so the cost of a request does not grow with the length of the history.
- `GET /v1/sessions/{id}` -> `SessionSummary` + `steps` (skeleton) + `detailApps` (apps the caller may open in detail) + `username` (only if allowed).
- `GET /v1/sessions/{id}/timeline?cursor=<opaque>&limit=<=200&types=error,trace&app=` -> `{"events":[..],"nextCursor":".."}`;
  events for apps outside `detailApps` are **redacted to skeleton fields**.
- `GET /v1/sessions/{id}/replay?app=<app>` -> `{"chunks":[{"seq","ts","url"}]}`; 403 unless app in `detailApps`.
  `GET /v1/sessions/{id}/replay/{app}/{seq}` -> JSON array of rrweb events (decompressed).
- Every detail read (timeline detail fields, replay) writes a row to `audit`.
- **API catalog** (which app, team and category owns each backend service; **display only**, it never changes who can see a span):
  - `GET /v1/catalog/services` (any signed-in user) -> `{"services":[CatalogService]}`.
  - `PUT /v1/catalog/services/{service}/override` (admins only: the `journey_admin` claim). Body: any of `apiUrl`, `appId`, `appName`,
    `team`, `contact` (an email or a chat channel), `category` (at least one; unknown fields are refused; lengths 64 / 120 /
    120 / 200 / 80 characters). Fields left out keep their imported value. Returns the effective `CatalogService`.
  - `DELETE /v1/catalog/services/{service}/override` (admins only) -> 204, or 404 when there is no override.
  - Every edit writes an audit row first (`catalog.override.set` / `catalog.override.delete`, with the service and the
    **names** of the fields, never their values); if that row cannot be written, the edit is refused with 503.
  - `CatalogService`: `{"service","apiUrl?","appId?","appName?","team?","contact?","category?","imported":bool,"overridden":[field names],"updatedBy?","updatedAt?"}`.
  - Services match by exact name, ignoring case and surrounding spaces (no wildcards). A service counts as **mapped** once
    it has an `appId` or `appName`. The spans' service is `attrs.service`, or the span's `app` when ingest did not map it.
  - **API URL** (`apiUrl`): the API's base URL or path prefix (`/api/checkout` or `https://api.example.com/checkout`; anything else, such as `javascript:`, is refused; max 300). The UI joins it to backend spans: a span goes to the row for its service; if that service has no app, its path (from the span name `METHOD /path`) goes to the row whose URL path is its longest whole-segment prefix. A bare `/` never matches. The app pill on a span shows the app details (service, id, API URL, team, category, contact) on hover or keyboard focus.
  - Storage (Mongo): `api_catalog_imported` (replaced by each import; the import endpoint is not built yet) and
    `api_catalog_overrides` (hand edits, only the fields that were set). The effective entry is the import with the
    override's fields on top, so a re-import never erases a hand edit.
- **Analytics** (all read-only, any signed-in user unless noted; details in the sections below): `GET /v1/overview`, `GET /v1/pages`, `GET /v1/pages/detail`, `GET /v1/pages/sessions`, `GET /v1/heatmap` (needs access to the page's app),
  `GET /v1/content` and `GET /v1/app-config` (any signed-in user; writes and the history of a flag or an item, and every version, comparison and the audit log of a configuration, are admins only), `GET /v1/flags`, `GET /v1/layers`, `GET /v1/experiments` and `GET /v1/experiments/{id}` (with results; their writes are admins only), `GET /v1/release-notes` and `PUT /v1/release-notes/{release}` (admins), `GET /v1/performance`, `GET /v1/feedback` (scores: any signed-in user) and `GET /v1/feedback/responses` (comments: only apps the user has detail access to), `GET /v1/releases` (browser and device of a straggler are detail data), `GET /v1/issues` and `GET /v1/issues/{number}` (limited to apps with detail access), `PUT /v1/issues/{number}/state`
  (audited first), `GET /v1/settings/capture` and `PUT /v1/settings/capture/{suite}` (admins), `GET /v1/settings/errors` and `PUT /v1/settings/errors/{suite}` (admins), `GET /v1/settings/issues` and `PUT /v1/settings/issues/{suite}` (admins). The period for all of them is epoch milliseconds,
  `from` inclusive and `to` exclusive, in UTC.
- `GET /healthz`.
- CORS: `CORS_ORIGINS` allowlist (also on ingest, for browser SDKs on other origins).
- Session detail `eventCount`/`errorCount` are exact (ClickHouse, de-duplicated). Search-list counts come from Mongo and can over-count slightly after a crash replay.

SessionSummary: `{"sessionId","userHash","startedAt","endedAt","apps":[],"errorCount","eventCount","hasReplay"}`.

## Client SDK (`web/sdk`, package `@journey/sdk`)
`initJourney({ ingestUrl, appKey, appName, getToken, sessionId?, maskAllInputs: true, maskTextSelector: "*", sampleRate })`
- Session id minted once per browser session in the host shell (Module Federation singleton), stored in `sessionStorage`,
  sent on every backend call via headers `X-Journey-Session` and W3C `baggage: journey.session_id=<id>`.
- rrweb recording with **mask all text and inputs by default**, batched every 5 s or 200 events, gzip. On page hide it uses `fetch` with `keepalive` (uncompressed, pieces under 60 KB) because `sendBeacon` cannot send the Authorization header; `sendBeacon` is only a fallback.
- Emits `nav`, `ui` (clicks without text), `error` (window.onerror, unhandledrejection), and `http.request` events
  (method, scrubbed path, status, status text, duration, browser timing, and allow-listed headers only: never Authorization, cookies or custom headers). JSON request and response bodies are copied only when the app sets `captureBodies` (default off; sensitive keys masked, 2000 characters each). The Network tab shows these in a flyout (Headers, Payload, Response, Timing, Envelope) and, like all `attrs`, only to viewers with detail access to the app.
- Always keeps error sessions: buffer, and if `sampleRate` drops a session, upgrade to recorded on first error.
- `JourneyInstance.setMetadata({ plan: "pro" })` attaches up to 10 short facts to the session (shown in the UI header).
  Never put sensitive data in them. `endSession()` flushes and forgets the session id (sign-out).

### Browser telemetry events
All are ordinary `JourneyEvent`s; the detail-tier fields are in `attrs`, so users without access to the app see only the
skeleton (type, name, severity, duration).

| Event | Type / name | Attrs (detail tier) | Option (default) |
|---|---|---|---|
| Click | `ui` / `click` | `tag`, `id`, `testid`, `role`, `selector`, `x`, `y` (viewport position). Never text | `trackClicks` (on) |
| Form field edited | `ui` / `input` | `selector`, `inputType`. **Never the value** | `trackInputs` (on) |
| Session facts | `ui` / `session.start` | `browser`, `os`, `device`, `viewport`, `language`, `timezone`, `pixelRatio`. No IP, no fingerprint | `trackSessionInfo` (on) |
| App metadata | `ui` / `session.metadata` | the keys passed to `setMetadata` | on demand |
| Page timings | `metric` / `web.ttfb`, `web.fcp`, `web.lcp`, `web.page_load`, `web.longtask` | `durationMs` (skeleton). `web.cls` has `attrs.value` | `trackVitals` (on) |
| Console | `log` / `console.log\|info\|warn\|error\|debug` | `message` (up to 300 chars). `severity` is `error` / `warn` / `info`. Limited to 30 per second and 300 per session | `trackConsole` (**off**) |

- `flag.exposure` (`ui`): sent once per session per flag, the first time `journey.flag(key)` gives the session a variant while the flag is on and the session is inside the rollout and the experiment: `attrs.flag`, `attrs.variant` and, when it is in a running experiment, `attrs.experiment`.
  It is what experiments count. It is attributed to the micro app whose key was used.
- Added for the analytics pages (all page-scoped events carry `attrs.route`, the plain path; the indexer keeps a `route` column for plain paths on metric, error, ui, trace and nav events):
  `web.route_load` (a client-side page change until the new view is ready; `durationMs`), `web.cls` (`durationMs` is the shift score times 1000), `web.lcp` also sends `attrs.element`, `elementTag` and `lcpUrl`
  (the element that painted last, as a short path), `click` also sends `px`, `py`, `vw`, `vh`, `dh`, and `click.rage`, `click.dead` and `scroll.depth` (see Heat maps). `session.start` also carries `release` and
  `environment` (set with the `release` and `environment` options): the release is what the Performance, Issues and Releases pages group by.
- **Console capture is off by default** because console messages are free text and often contain sensitive data. Turn it on
  only for apps that keep sensitive data out of their logs.
- LCP and CLS settle over time, so they are sent once: at the first click or key press, when the page is hidden, or when
  the SDK stops.
- Events named `session.*` are about the session, not the journey: the UI does not list them as steps.
- A `log` event whose name starts with `console.` or `browser.` is a browser log (Frontend lane). Any other `log` is
  treated as a backend log (Backend lane).

## Journey UI (`web/ui`, React + Vite)
Login via OIDC (dev: the demo sign-in takes a username, no password, and the sample auth app returns the token), a journeys dashboard (search by username or session id, filters, KPIs, funnel,
session table) and a session page:
- **Header:** user, start time, browser / system / viewport, the app's metadata, outcome and experience score.
- **Player:** an rrweb replay (no browser bar above it), a scrubber with a marker for each notable
  moment (red for errors and rage clicks) and a "Rage click" badge on the replay while one happens. **Layers** sits
  directly under that scrubber: it opens one thin track per layer (Journey, Frontend, Backend) in the same style, with the
  markers dropping in from the main timeline (an animated split; it respects reduced-motion settings). Click a marker to
  jump there, or click empty track to seek. Below it is the playback bar (play, previous / next event, speed, skip inactivity).
- **Tabs below the player:**
  - **Breadcrumbs** (the first tab and the default): the activity feed, with page visits and their load timings, clicks, inputs,
    rage clicks, failed requests, errors and named steps such as `cart.add`. Search it, and click a row to jump the replay
    there; the row at the playhead follows playback. Next to it, the stored event (the "envelope") for the selected row.
    Rows whose detail the user cannot open show a lock instead of the element, message or request.
  - **Console** (levels and a keyword filter), **Network** (browser calls next to the server spans that served them, with
    All / Failed / Slow) and **Backend** (server spans plus the stored event). **Performance** (page timings and long tasks) is a collapsible section above the player, so the tabs below hold only the granular details.
  - **Backend** shows each service's app, team, category and contact from the API catalog. **Group by app** (off by default)
    gives one collapsible group per app (the header shows the app name, id and span counts; team, contact and category are in the popup that opens when the app name is hovered), and an **Unmapped services** group first for services the catalog has no app for.
    Filter by app, team or category; turn grouping off for a flat list with an app chip on each row. Network rows that have
    a server span carry the same app chip. If the catalog cannot be loaded, a notice says so and spans work as before.
    Admins (the `journey_admin` claim) also see a **Map** / **Edit** link beside each service: **Map** (a service that is not in the catalog) opens the page that adds it (`#/catalog/new?service=`), **Edit** the page that changes it (`#/catalog/edit?service=`).
    The Backend list rows do not repeat the user and session, which are the same for the whole session.
    **Rows of the Network and Backend waterfalls:** a colour dot for the status (green, amber for a 4xx, red for a failure; the number is written only for a failure), the request or span name in full, a small coloured badge for the app the API catalog assigns (hover or focus for its card), and on the right only the duration (amber when slow, red when failed). The rest (status, server time, the network overhead of a browser call, service, app) is the hover text of the row.

    **Backend waterfall:** the Backend tab opens on a waterfall like the Network one (`BackendWaterfall`): a row per span (traces with a duration; logs have none) with a bar on a shared time axis, request spans green and the calls inside them (database, cache, other services) blue, failed ones red and slow ones (500 ms or more) amber. Rows nest under their parent when the viewer may see the parent ids, with a twisty to collapse; the app filters, **Nest spans**, **Expand all** and **Collapse all** apply to it, and a row opens the same span details as the list. **Whole session** shows everything, **Follow selection** (the default once the spans cover more than 3 s) shows the part around the selection shrunk to the spans in it. Page changes are drawn as lines and the playhead as a blue line. A **Waterfall | List** switch (top left of the toolbar) shows the list instead. The window rules are shared with the Network waterfall (`web/ui/src/lib/waterfall.ts`).

    **Nested spans:** the Backend view lays spans out as a tree. A span's parent is `attrs.parentSpanId` (set from the OTLP parent span id) and its own id is `spanId`; a span whose parent is not in the list (the browser call, another service, a filter) is a root. Each span is followed by its children in start order and indented by depth; a parent has a twisty to collapse its children, and the toolbar has **Nest spans**, **Expand all** and **Collapse all**. Span ids and parents are detail, so a viewer without detail access sees the same spans as a flat list. A group's "failed" count is failed requests (server spans), not failed child spans.
  - **Left menu** (the « button hides it, and a floating ☰ shows it again), defined in `web/ui/src/lib/nav.ts`: **Monitor** (**Issues** `#/issues`, **Performance** `#/performance`, **Feedback** `#/feedback`, **Releases** `#/releases`, then Search and Alerts, which are not built yet), **Analytics** (**Overview** at `#/`, **Pages**, **Heat Maps**, **Sessions** at `#/sessions`, then Flows, not built yet). Built pages come first in each group, **Experiment** (**Experiment** `#/experiments`, **Layers** `#/layers`), **App Management** (**Feature Flags** `#/flags`, **Dynamic Content** `#/content`, **App Configuration** `#/app-config`, **Version Rollout** `#/rollouts`) and **Administration** (**API Catalog**, **Journey Configuration**). Built: Overview, Pages and page detail, Heat maps, Sessions, Issues and one issue, Performance, Releases, Feature Flag Management, Dynamic Content Management, Experiments and Layers, API catalog and Journey configuration, each described in its own section below. Search, Alerts and Flows open a "coming soon" page that says what they will hold. The active item is marked with a blue bar on its left, as on GitHub. Colours follow GitHub's Primer palette (light and dark).
  - **App and micro app list:** a button under the logo that opens a nested list (apps in `web/ui/src/lib/apps.ts`, micro apps in `lib/issues.ts`). **Maple Market** is open, with `shell`, `catalog` and `checkout` nested under it, and **clicking Maple Market itself shows all of its micro apps** (there is no separate "All micro apps" row; the button reads "All micro apps" under the name while none is picked); the other apps are locked ("no access") until a user's token grants them. The micro app picked here is the one **Issues, Performance, Feedback, Releases, Pages, Heat maps, Experiments, Feature flags, Dynamic content, App configuration and Layers** show, so those pages have no picker of their own (`lib/microapp.tsx`; kept in the browser as `journey.microapp`). Feature flags, Dynamic content, App configuration and Layers show one micro app at a time, so choosing the app (all of its micro apps) is off there and the first micro app is used when none is picked. A link with `?app=` (for example from an experiment to its flag) wins and moves the menu to that micro app; picking one in the menu removes `app`, `v`, `tab` and `flag` from the address (and, on Heat maps, the page, device and browser picked, which belong to the micro app that was shown; on a page's detail it goes back to the Pages list). **Pages** and **Heat maps** (its page picker) list only the pages of that micro app and say "Showing checkout only" (`GET /v1/pages?app=`); the Pages grid then leaves out the micro app badge on each row, since it would be the same on every one (with none picked, each page carries its badge). The Heat maps page picker likewise lists just the paths then (`/checkout`, not `/checkout · checkout`). Overview and Sessions do not filter by micro app. **Journey configuration does not use it**: that page is common to every app.
  - **Time range:** Overview, Pages, Page detail, Heat maps, Issues, Performance and Releases share one control, **Past 24 hours / Past 7 days / Custom**, kept in the address (`?range=`); Issues, Performance and Releases also offer **Past 30 days** and open on it (see The time range filter).
  - **Sessions page:** search and filters, and a grid with one row per session (session, started, duration, API p95, errors, page clicks, rage clicks, feedback and a playback link); a session opens under it. **Ten sessions load at first** and a **Load more sessions** button adds ten each time ("Showing N sessions", then "the end of the list"), so the backend never answers for all of them. One drop-down, **Has**, holds check boxes for **Errors, Page clicks, Feedback and Rage clicks** (`has=` in the address, e.g. `#/sessions?has=errors%2Crage`): a session must have every one ticked (AND), so ticking more narrows the list. When a filter finds nothing in the sessions looked at so far but older ones remain, the page offers **Look further back**. The first page refreshes every 5 seconds until more are loaded; after that the list stays where it is. Outcome, score, replay and path columns were removed.
  - **No top header.** The logo (the name set in the Journey font, `web/ui/src/fonts/`, 2.5rem) and the "mock data" flag are at the top of the left menu, which cannot be hidden (on a screen narrower than 900px it sits above the page); at the bottom are the signed-in name and role (with the account menu) and the theme toggle. The account menu: a round picture that opens **Settings** and **Sign out**. The picture is the `picture` claim when it is an `https://` URL, otherwise the first letter of the user's name (`preferred_username`, else `name`, else `sub`). **Settings** (`#/settings`) is read only: name, role, which apps' detail the token grants, when it expires, and the theme.
  - **API catalog** (`#/catalog`, in the left menu for everyone signed in) is a grid of every service in the catalog: service, app id,
    app name, team, contact, category and source (imported, edited fields, or added by hand). Search, team, category and "without an app"
    filters. Admins use **Add service** (a link to its own page, `#/catalog/new`) for a service that is not listed, and **Edit** on a row (a link to
    the service's own page, `#/catalog/edit?service=`: the service name fixed, the current values filled in, one primary **Save changes**, Cancel back to the grid, and back to
    the grid with "Saved {service}."). A row that has been changed (or added by hand) also has a **⋯ menu with Reset to imported** (**Remove mapping** for a service added by hand), which
    asks first. An old link `#/catalog?service=name` still works: it opens the edit page for a service that is in the catalog, or, when it is not, `#/catalog/new?service=name`. The server
    checks the claim on every write.
  - **No list holds a form for a new item.** Every "New …" action in the left menu is a link to a page of its own, which saves and goes back to the list with a note (`?saved=`):
    **New flag** `#/flags/new`, **New content** `#/content/new`, **New layer** `#/layers/new`, **New experiment** `#/experiments/new` (it goes on to the new experiment), **New version** /
    **Edit as a new version** / **Edit from this** `#/app-config/new?app=&base=` (the version it starts from) and **Add service** `#/catalog/new`. These pages (`pages/NewItemPage.tsx`, route
    `create`, menu item kept on the list it belongs to) are for admins; anyone else sees a note. Flags, content, layers and the configuration are made in the micro app picked in the left
    menu.
  - **Changing an existing item has a page of its own too**, in the same way (`?edited=` brings the list back with "Saved …"): **Edit** on a flag, `#/flags/edit?app=&key=` (the key fixed; note "Saved {name}. The SDK
    picks it up within about a minute."), on a content item, `#/content/edit?app=&id=` (the id is the key, or `key@language`; key and language fixed; "Saved {id}. Apps show it within about a minute."), on a layer,
    `#/layers/edit?app=&id=`, on an experiment, `#/experiments/edit?id=` (a **draft** gets the whole form with its id fixed; a started or ended experiment only its name and hypothesis, and the page says why; back to
    the experiment with "Saved {name}."), and on an API catalog service, `#/catalog/edit?service=`. Each page has a back link, a one-line note of the micro app, loading, "There is no …" and the 🔒 note for anyone who is not
    an admin, one primary Save button and Cancel back to where it came from; the list or experiment page holds no form for it (`flagEdit`, `contentEdit`, `layerEdit`, `experimentEdit` and `catalogEdit` routes, each kept
    under its list in the menu; another micro app picked in the menu while on one goes back to the list).
  - **Row actions are in a "⋯" menu**, not a row of buttons (`web/ui/src/components/RowMenu.tsx`): on **Dynamic content** and **Feature flags** each row has **Edit**, **History** (it reads **Hide history** while the history is open) and **Delete**, on **Layers** each card has **Edit** and **Delete**, at the top right, on the **Versions** tab of a configuration each version has **View**, **Changes**, **Compare with active**, **Edit from this** and **Activate**, and an API catalog row has an **Edit** link and, when the service has been changed, a menu with **Reset to imported**. **This is a rule, and a test holds it** (`web/ui/test/design-guard.test.tsx`): no row, list item or card has more than two action buttons, and no table cell in the source has more than two; a new list page is added to the test's list. The button is named "Actions for <the row>"; the menu opens under it (above it when there is no room), takes focus, moves with the arrow keys, Home and End, and closes with Escape (focus returns to the button), a click elsewhere, Tab or a scroll. **Delete** is last, red and set apart, and still asks first (**Delete it** / **Keep** take the place of the menu on that row). The API catalog keeps its single **Edit** button (a menu of one is worse than a button), and the buttons of a whole page (End experiment, Rename, New …) stay as buttons.
  - There is no separate Journey (steps) tab and no side panel: the path is shown as a chip in the header.
- **Rage click** (our own definition): 3 or more clicks on the same element, each within 1 second of the last. It needs the
  click's selector, so users without detail access to the app do not see rage clicks.
- Detail-tier text (selectors, console messages, request paths) is hidden behind a lock for apps the user cannot open.

## Local stack (`infra/local/docker-compose.yml`)
`clickhouse` (8123 http, 9000 native), `mongo` (27017). Emulator runs separately on 9297.
Services read config from env; see each service README.

## Pages (page analytics)

`GET /v1/pages?app=&from=&to=` (any signed-in user; `from` and `to` are epoch ms, default the last 7 days, at most 90) returns
`{ from, to, pages: [...], apps: [...], total }`: one row per page of an app, one per app, and one for everything. Each row has
`views`, `sessions`, `entries` (sessions that started on the page), `exits` (sessions that ended on it), `bounces` (sessions that saw only
this page), `avgTimeMs` over `avgTimeN` views that had a next page, `load` / `ttfb` / `fcp` / `lcp` / `cls` as `{ n, p50, p75, p95, p99 }`,
`jsErrors`, `errorSessions`, `apiCalls`, `apiErrors`, `apiP95Ms` and `clicks`. A row with `n: 0` has no samples (all its percentiles are 0).

- **Metrics follow Google Analytics (Pages and screens: views, sessions, engagement time) and Adobe Analytics (page views, visits, entries, exits,
  bounce rate = bounces / entries, exit rate = exits / views, time spent, which is not counted on the last page of a session; a gap over 30 minutes is not
  time on the page), plus load time at p50, p95 and p99 and Core Web Vitals at p75 (LCP good up to 2.5 s, poor over 4 s).** Sessions are
  counted once per page, so an app's sessions are not the sum of its pages'.
- **Load time** is `web.page_load` (a full load) and `web.route_load` (a client-side page change: from the route change until two frames are
  drawn and the calls it started are done, capped at 10 s). The first route of a page load is not timed twice.
- **Skeleton only.** Everything comes from `type`, `name`, `severity`, `duration_ms` and the `route` column, so every signed-in user may see it, like the
  other session statistics. The one number that is not an event duration is the layout shift: the SDK sends `web.cls` with `durationMs` = score x 1000.
- **The `route` column** now holds the page for `metric`, `error`, `ui` and `trace` events too, not only `nav`. The SDK adds `attrs.route` (path only, no
  query or fragment) to its automatic events, and the indexer keeps it only when it is a plain path (starts with `/`, no `?`, `#` or spaces, at most 200
  characters), so a custom event's free text can never reach this field. Web vitals use the page that was opened, even if the person has moved on by the
  time LCP settles. Events recorded before this change have no page, so only their views, entries, exits and time on page show.
- **Not measured yet:** users (a person can have several sessions, and the events table has no user column), and Interaction to Next Paint.
- The UI page is `#/pages` (`?app=&from=&to=`): headline tiles and one Pages table (each page shows the pill of the application it belongs to), sortable columns,
  numbers from fewer than 20 loads dimmed, and a "How these are measured" note.

## Overview (this period against the one before)

`GET /v1/overview?from=&to=&bucket=hour|day` (any signed-in user; epoch ms, `to` exclusive) returns `{ from, to, bucket, totals, buckets }` for every session in the period, not a
capped list. `bucket` defaults to `day`; an hourly period is at most 72 hours and a daily one at most 31 days (400 otherwise). `totals`: `sessions`, `converted` (sessions with a
`conversion` event), `withErrors` (sessions with a JavaScript error), `apiCalls`, `apiErrors` and `apiP95Ms`. `buckets`: one entry per hour or UTC day, `{ at, sessions }` (`at` is when the bucket
starts, epoch ms), with 0 for a quiet one; sessions are counted in the bucket they started in, while the totals count every session that has an event in the period. Skeleton fields only.

The page (`#/`) uses the same time range button as every page (see **The time range control** below) (`?range=30d` compares 30 days with the 30 before; the sessions chart marks each release deployed in the period with a dashed line, as Performance does) (`?range=24h`, `?range=custom&from=&to=`, or nothing for the past 7 days) and **always compares the period with the one
of the same length just before it**; there is no switch for that:

- **Past 24 hours**: 24 whole hours ending with the current one, against the 24 hours before them (48 to 24 hours ago), by the hour.
- **Past 7 days**: 7 whole UTC days ending with today, against the 7 days before, by the day.
- **Custom**: the days picked (both ends included, up to 31) against the same number of days before the first one, by the day, or by the hour when one day is picked. An open end is today and an open start is a week back.

The key numbers (sessions, conversion, API latency p95, API error rate, sessions with errors) each show their change against the earlier period, and a line chart plots sessions per hour or per day: the period as a solid blue line and the
period before it as a dotted grey one, point for point. A rise is green for sessions and conversion and red for errors and latency; a change under 1% is flat, and one from nothing is "new". All times are UTC.

## Page detail

`GET /v1/pages/detail?app=&route=&from=&to=` (same dates as `/v1/pages`; `route` must be a plain path) returns one page in depth: `page` (its row from
`/v1/pages`), `sessions` (the first ten that viewed it: `sessionId`, `viewedAt`, `loadMs`/`loadN`, `jsErrors`, `apiFailed`, and `browser`/`device`), `sessionsTotal` and `sessionsWithErrors`, `longTasks`
(`count`, `sessions`, `totalMs`, `p95Ms`) and `detail`. Unknown pages get 404, a bad route 400.

- **Skeleton, for everyone signed in:** the page row (views, sessions, load p50 to p99, TTFB, FCP, LCP, CLS, errors, API failures), the session list and the long tasks.
- **Detail, only with access to the page's app** (`detail: true`): `apis` (the API calls made from the page by method and path: `calls`, `errors`, `p50Ms`, `p95Ms`,
  `totalMs`, slowest first), and `devices`, `browsers`, `oses` (Mobile, Desktop, Tablet / Chrome, Safari... / Mac OS X, Windows...): for each, `sessions`, `views`, `load`,
  `lcp`, `errorSessions`, `apiCalls` and `apiErrors`. They come from the `session.start` facts and the request paths, which are attrs. Sessions without those facts are "Unknown".
- A long task is attributed to the page being shown when it happened (not the page that was opened).

The UI (`#/pages/detail?app=&route=&from=&to=`, opened by clicking a page in the Pages table; Pages stays highlighted in the menu): totals, "Where the time goes" (server
responds, first paint, main content, fully loaded at p50 to p99 with Google's rating, a bar at p75, and the long-task total), the slowest API calls, Devices, Browsers and
Operating systems tables (each with a one-line note on which is slowest at p95, only when each group has at least 20 loads), and the sessions with a playback link.

## The element behind slow rendering

The browser says which DOM element was the largest paint (LCP: the thing the page waits for before it looks loaded) and which elements moved in a layout shift. The SDK
reads them at once, because the browser drops the element if the node is later removed, and sends them as short paths: `web.lcp` gets `attrs.element` (such as
`main#app > section.hero > img.banner`: the element and up to three ancestors, stopping at one with an id), `attrs.elementTag`, `attrs.lcpUrl` (the image it showed,
without its query string) and `attrs.lcpSize`; `web.cls` gets `attrs.shiftElement` and `attrs.shiftValue` for the biggest shift not caused by a click or key press.
Elements are named only by tag, id, `data-testid` and the first two classes, never by text. Browsers that do not report it (Safari, Firefox) send none.

These are attrs, so they are detail data. `GET /v1/pages/detail` returns them, for people with access to the page's app, as `elements` (`element`, `tag`, `url`,
`count`, `slow` = how many took over 2.5 s, `p50Ms`, `p75Ms`, `p95Ms`; the ones that were slow most often first) and `shifts` (`element`, `count`, `p75`, `worst`).
The page detail shows them under "What is slow to render", and each session's Performance section shows the element next to its LCP and layout-shift timings.

### Sessions of a page, ten at a time

A page with many errors can have thousands of sessions, so the page detail carries only the first ten and the rest load on request.
`GET /v1/pages/sessions?app=&route=&from=&to=&limit=&offset=&errors=1` returns `{ sessions, total, withErrors, offset }`: `limit` defaults to 10 (at most 50), `offset`
to 0, and `errors=1` keeps only the sessions that had a JavaScript error or a failed API call on the page. Sessions with errors always come first, then the newest;
`total` and `withErrors` count every session of the page whatever the filter. Browser and device come only with access to the page's app. The UI shows
"showing 10 of N" and a "Load 10 more" button (it says how many are left), plus an "Only sessions with errors (N)" switch.

## Heat maps

Where people click and how far they scroll on one page. The SDK sends three kinds of event for it, all `ui` events with the page's `attrs.route`:


- `click` now also carries `px`, `py` (where on the page, not just the viewport), `vw`, `vh` (the viewport) and `dh` (the page height), so clicks from different screens line up.
- `click.rage` is sent once when the same element is clicked three times in quick succession (each within a second of the last).
- `click.dead` is sent when nothing happened 700 ms after a click on a button-like element: no change to the page, no new page, no request. Fields, labels and links are never flagged, because they respond in their own way.
- `scroll.depth` is sent once per page view, when the person leaves it (a client-side page change, the tab hidden, the SDK stopped): `maxPct` (the deepest point reached as a share of the page height, counting the first screen), `dh`, `vh`. `trackScroll: false` turns it off.

None of these are journey steps: the session view keeps them out of the journey lane, the feed and the scrubber's markers.

`GET /v1/heatmap?app=&route=&from=&to=&kind=click|rage|dead&device=&browser=` (dates as for `/v1/pages`) returns `totals` (`views`, `sessions`, `clicks`, `rage`, `dead`), `viewport`
(the typical `vw`, `dh`, `vh`), `cells` (`{ x, y, n }` on a grid of square cells, 40 across the page's width, counted down from the top of the page in the same cell size, up to 480 rows, for the chosen kind), `elements` (the most clicked, by the chosen kind: `element`, `tag`, `clicks`, `rage`, `dead`,
`sessions`, and `cx`/`cy`, where its clicks cluster: across as a share of the page width, and down from the top in page widths), `sessions` (the latest 10 with clicks, rage and dead ones first), `scroll` (`views`, `reach[k-1]` = views that got at least k x 10% down, `foldPct`, the
typical first screen) and `devices` / `browsers` (what was seen on the page, for the filter menus). **It needs access to the page's app (403 otherwise)**: elements and positions are attrs, which are detail data.

The UI (`#/heatmaps`, `?app=&route=&range=24h|7d|custom&from=&to=&kind=&device=&browser=&view=`) follows OpenReplay (a page picker, a time range of past 24 hours, past 7 days or custom, filters, rage and dead clicks as the "issues", and
the sessions behind the map), Adobe's Activity Map (the most clicked elements, ranked, with their share of the page's clicks) and Microsoft Clarity (click, rage and dead click maps and a scroll map with the typical fold). It has a **click map**
(coloured cells on a blank page the size of a typical visit, with the ten most clicked elements numbered), a **scroll map** (each tenth of the page coloured by the share of views that reached it) and an **Elements** table. The page itself is not drawn,
because the replay is masked and does not carry the SDK's element names; showing a real snapshot behind the map is a next step.

### The page behind a heat map

The page picker lists the pages of the micro app picked in the left menu (all apps when it is on the app itself). Picking a page puts `app` and `route` in the address but **never moves the menu**; only the menu changes the micro app here.

The click and scroll maps sit on a picture of the page: one of the sessions that clicked on it (the first of the latest three with a usable recording), replayed to the moment of its last click on the page and drawn the whole
page tall, scaled to the map. It is the recorded copy of the page, so **text and inputs are masked exactly as in every replay**, and it needs the same access as the replay (detail access to the app). The map takes the
picture's own shape, because spots are placed as shares of the page's width and height. The page's layout in that one session may differ a little from other visits (a different screen, a different state of the page); with a
device filter on, the picture comes from a session on that device. If no session has a recording (replay is sampled, or not recorded), the map is drawn on a blank page and says so. A switch, "Show the page behind the map", turns it off.

### The time range filter

Overview, Pages, Page detail, Heat maps, Issues, Performance and Releases share one control, **Past 24 hours / Past 7 days / Custom** (Issues, Performance and Releases add **Past 30 days** and open on it: `?range=30d`, the default, is left out of the address), in the address as `?range=24h`, `?range=custom&from=YYYY-MM-DD&to=YYYY-MM-DD`, or nothing for the past 7 days. The past 24 hours is worked out from the
moment the page loads; the past 7 days sends no dates (the server's default); a custom range includes both days, in UTC. A page opened from the Pages table keeps the range, and so does its back link.

Down the page, positions are counted from the top in page widths (a click 800 px down a 1000 px wide page is 0.8), not as a share of the page's height. A copy of the page that renders a little taller or shorter than the visit the click came from (a recording, another screen) then still lines up, because the top of the page is the anchor and a button 800 px down is 800 px down in both.

## Issues

The errors of an app, grouped like GitHub groups work: numbered items (`#12`) that are **open**, **closed** or **ignored**. An issue is one kind of error, found by a
fingerprint of (app, kind, normalised text); the same mistake from many sessions is one issue with many events. The grouping is worked out from the
captured events, so nothing is lost if the list is rebuilt; Mongo (`issues`, with a counter in `counters`) keeps only each issue's **number** and its
**state**. A number is given the first time an error shows in the list (oldest first) and never changes; a race can leave a gap, never a repeat.

Kinds (`source`): **`javascript`** (a `js.error` event: the text is the message), **`api`** (a failed `http.request`: the call and the kind of failure,
"GET /api/products failed with a server error (5xx)", so a 500 and a 503 from one call are one problem), **`backend`** (a failed server request span: the
span's name and its status message). Long numbers and uuids in a message become `<n>` and `<id>`, ids in a path become `:id`.

- `GET /v1/issues?state=open|closed|ignored|all&source=&app=&q=&sort=recent|frequent|newest&from=&to=` (dates as for `/v1/pages`; the past 7 days by default; the UI always
  sends them) returns `{ from, to, issues, counts: { open, closed, ignored } }`. Each issue: `number`, `title`, `source`, `app`, `state`, `regressed`, `firstSeen`,
  `lastSeen`, `occurrences` and `sessions` (in the period), and `closedAt`/`closedBy` or `ignoredAt`/`ignoredBy`. The issues are those with events in the period; `counts` cover the filters
  except the tab. `q` matches the title (any case) or `#number`. **A closed issue that happens again after it was closed is shown as open with
  `regressed: true`.** First and last seen are looked up over 90 days.
- `GET /v1/issues/{number}?from=&to=` returns `{ issue, bucket, buckets, recent, recentMore, deploys, releases }`: events per hour (a period up to 72 hours) or day (up to 31 days),
  the **10 latest events** (`at`, `sessionId`, `route`, `release`, `browser`, `device`) with `recentMore` saying whether there are more, `deploys` (the releases of the app first seen in the period, `release` and `firstSeen`,
  oldest first; the oldest release of all is left out because its first session is only where the data starts) and the releases the issue happened in (events and sessions, with each release's first date, oldest first).
- `GET /v1/issues/{number}/events?from=&to=&limit=&offset=` returns the next page of the latest events, `{ events, more, offset }` (10 by default, at most 50, newest first; same access rule as the issue).
- `PUT /v1/issues/{number}/state` `{ "state": "open" | "closed" | "ignored" }` closes, ignores or reopens it. **An ignored issue is one nobody plans to fix: it stays ignored however often it happens (it is never marked regressed) until someone reopens it, and it has its own tab.** Anyone with detail access to the issue's app may. The change is **audited
  first** (`issue.close` / `issue.ignore` / `issue.reopen`, with the app and `issue=#n`): if the audit row cannot be written, nothing changes (503).

**Access.** An error's text is detail data, so every issue belongs to an app and is shown only to callers with detail access to it (`journey_apps` or admin); the
list is limited to those apps in the query itself, and an issue number in another app is a 404 for read and change alike (it does not reveal that it exists).

**Which kinds become issues** is set per app suite in Administration > Journey configuration: `GET /v1/settings/issues` returns `{ suites: [{ suite, javascript, api,
backend, updatedBy, updatedAt }], canEdit }` (every kind is on until changed) and `PUT /v1/settings/issues/{suite}` takes any of `{ "javascript": bool, "api": bool,
"backend": bool }` (admins only, 403 otherwise; the kinds not named stay as they are; audited first as `settings.issues`). A switched-off kind is hidden from the Issues
page; its events are still captured and still show in each session. The apps of a suite come from `SUITE_APPS` (app=suite, as for ingest); an app with no suite has every
kind on.

The page (`#/issues`, `?range=24h|7d|30d|custom&from=&to=&state=closed&source=&app=&q=&sort=`) lists the issues the way GitHub does: **Open / Closed / Ignored** tabs with counts (the count is a pill, dark text on a light chip, white on blue for the selected tab), a
search box, filters for the kind of error and the micro app, a sort (last seen, most events, newest), and rows with a state icon, the title, a kind label, the app, `#number`,
when it was last and first seen, and its events and sessions in the period. It opens on **Past 30 days** (the range control also offers 24 hours, 7 days and Custom). An issue
(`#/issues/{number}`) shows its title and number, an Open / Closed / Ignored badge with **Ignore issue** and **Close issue** buttons (a **Reopen issue** button when it is closed or ignored), tiles (events, sessions, first and latest release), a
chart of events over time **with a dashed line and the version at each release deployed in the period** (so a rise after a deploy stands out), an **AI insights** card (a labelled demo: **Analyse this issue** shows a canned summary, likely cause and suggested fix built in the browser from the issue's numbers; no model or API is called), the latest events (10 at first, each linked to its session, and a **Load more** button for the next 10 until there are no more) and the releases it happened in.

## Performance

How fast and how reliable the app is over time, and what each **release** did to it. Skeleton fields plus the release name only, so every signed-in user may see it.
The release is a deployment fact (a version such as `2.4.1`), not user data: it is the `release` attribute of the session's `session.start` event, and it is used only to
group numbers.

`GET /v1/performance?from=&to=&bucket=hour|day&app=` (epoch ms, `to` exclusive; a period of at most 72 hours by the hour or 31 days by the day) returns:

- `totals`, `series` (one point per hour or UTC day, `at` the start, empty where nothing happened) and `byRelease` (every release that had sessions in the period, oldest
  deploy first). Each is the same set of numbers: `sessions`, `loadP50`/`loadP95` (full page loads), `lcpP75`, `fcpP75`, `ttfbP75`, `apiCalls`, `apiErrors`, `apiP95` (calls as the
  browser saw them), `serverP95` (the backend's own request spans: `type = trace` named like `POST /api/checkout`), `errorSessions`. Times are milliseconds and 0 means nothing
  was measured. The whole-period `totals` are their own query (a percentile is not a sum of percentiles).
- `releases`: the releases **deployed in the period**, to mark on the charts. A release's deploy time is when a session first ran it (over everything kept). The oldest release
  ever seen (the baseline) is left out: its first session is only where the data starts.
- A session's numbers count for its release, including the backend spans of that session.
- `byApp`: every micro app that sent something in the period, side by side (the same set of numbers, one row each, ordered by name). It **ignores** the `app` filter, so it is the table to compare micro apps in; a session that used two micro apps counts in both. `[]` when nothing was sent.
- The **micro app picked in the left menu** narrows the Performance, Releases, Feedback, Pages and Heat maps pages (they send `app=`, and say "Showing checkout only" under the title). Performance has a **By micro app** table under the key numbers, **shown only while all micro apps are shown** (choosing Maple Market in the menu; with one micro app picked it is left out, since the menu is the way to move between them): one row per micro app, the slowest or flakiest in each column in red (only among micro apps with 20 sessions or more, and at least 10% worse than the best), and its name is a button that picks that micro app.

The page (`#/performance`, same `?range=` as Issues, opening on Past 30 days) shows key numbers, four line charts (page load p50/p95, LCP and FCP p75, API response p95 as the browser
and as the backend saw it, error rates) with **a dashed vertical line and the version at each release deployed in the period**, and a **Releases** table that sets each release against
the one before: every number, with its change in green (better) or red (worse; lower is better for all of them, a change under 5% is not coloured), and a verdict: *Regression* when at
least two numbers are 10% or more worse and more are worse than better, *Improvement* the other way round, *About the same*, or *Too few sessions* when either release has fewer than
20. An hour or day with nothing measured is a gap in the line, not a drop to zero. The last hour or day is still filling up. All times are UTC.

The seed script (`integration/seed.mjs`, 21 days by default) tells this story on purpose: release 2.4.1 goes out nine days ago and is slower (1.3 times) with more failed calls (1.9 times)
and a new `TypeError` on the catalog page; 2.4.2 goes out three days ago and is faster (0.82 times) with fewer errors (0.7 times). Each rolls out over about 12 hours, so for a while some
sessions run the old release. Calls also leave a backend span (sent as OpenTelemetry), so backend issues and the backend response time have data. `integration/browser-test-seeded.mjs` checks
the two pages against it; the main `browser-test.mjs` expects a fresh stack.

## Feedback (NPS)

What users say when asked "How likely are you to recommend us to a friend or colleague?" (0 to 10): the **Net Promoter Score**, over time and by release.
**Promoters** answer 9 or 10, **passives** 7 or 8, **detractors** 0 to 6. **NPS** = % promoters minus % detractors, from -100 to 100 (one decimal; 0 with no answer, so read it with `responses`).

**The event.** An answer is an ordinary `JourneyEvent`: type `ui`, name `feedback.nps`, `attrs { score, comment? }`. The release comes from the session's `session.start`, like Performance.
**Ingest checks it** (`scrub.Feedback`): `score` must be a whole number from 0 to 10, or the event is dropped (the rest of the batch is kept); the `comment` is trimmed, cut to 500 characters, and **emails and runs of 5 or more digits are masked** (`[email]`, `[number]`), because free text may hold health information. The SDK masks the same way first.
**Who sees what.** The score is a number with no person in it, so the counts and NPS are open to every signed-in user, like the other statistics. **Comments are free text**: `GET /v1/feedback/responses` returns them only for apps the caller has detail access to (`canSeeComments` is false, with no comments, when there is none), each with its session so it can be opened.

**API.**
- `GET /v1/feedback?from=&to=&bucket=day|month&app=` (epoch ms, `to` exclusive; a daily period is at most 92 days, a monthly one at most 25 months; buckets are UTC days or months) returns `totals`, `scores` (how many gave 0 to 10), `series` (a point for every day or month, an empty one where nobody answered, each `{ at, responses, promoters, passives, detractors, nps, average }`), `releases` (every deploy inside the period, rated or not, to mark on the charts; the oldest release ever seen is not a deploy) and `byRelease` (every release with answers, oldest deploy first).
- `GET /v1/feedback/responses?from=&to=&app=&limit=&cursor=` returns `{ canSeeComments, responses, nextCursor? }`: the answers that have a comment, newest first, `{ at, app, score, comment, release, sessionId }`, **one page at a time** (`limit` 10 by default, 1 to 50, else 400). `nextCursor` is there when there are older ones, and is passed back as `cursor` (an opaque position: time and session), so a long period never loads all its comments at once.

**SDK.** `journey.feedback.nps(score, { comment })` records an answer (returns false and records nothing unless the score is a whole number from 0 to 10). `journey.feedback.prompt(options)` shows a small 0 to 10 survey (question, optional comment box, thank you) and records the answer; it does nothing when the visitor answered in the last `askAgainDays` (90) or closed it in the last `snoozeDays` (14), remembered in the browser per app key; `force: true` shows it anyway. `journey.forApp(appKey).feedback` is the same for a micro app. Text is always set as text, never HTML. The Maple Market demo uses both: it asks with `prompt()` after an order is placed, and it has a **Give feedback** tab stuck to the right edge of every page (`web/demo/feedback.ts`, markup in `index.html`). The tab shows while someone is signed in; clicking it slides a panel in from the right with the 0 to 10 question (one row of radio buttons, so the arrow keys work), an optional comment (500 characters, with the note not to write personal or health information) and **Send feedback**, which stays off until a score is chosen. Sending calls `forApp(<micro app of the page>).feedback.nps(score, { comment })`, so an answer given on the catalog counts for `catalog`; it then says thank you, and Close returns focus to the tab. Escape and the × close the panel, the panel opens empty each time, and the slide respects `prefers-reduced-motion`.

**The page** (`#/feedback`, under Monitor after Performance). The time range button (past 7 days, 30 days, 90 days, 6 months, 12 months; the default is 30 days, and the 7 days show the days only) and, at the right end of the tab bar, a By day / By month switch for the charts (days only for periods of up to 90 days; the demo data covers about 21 days, so the periods from 30 days up show the same numbers). Tiles: NPS, answers, % promoters, passives and detractors, average score. Charts, each with a dashed line and the version at every release deployed in the period (hover for the release notes, as on Performance): **NPS over time** (a line from -100 to 100 with a line at 0, gaps where nobody answered), **Answers over time** (stacked bars of promoters, passives and detractors) and **Scores** (how many gave each of 0 to 10). A **Releases** table sets each release against the one before: NPS with its change, promoters, detractors, average, and a verdict (Better or Worse at 5 points or more; "Too few answers" under 30 on either side). **Latest comments** as a grid, ten rows at a time with a **Load more comments** button (columns **Score**, **Comment**, **Micro app**, **Release**, **When** and a link to the session), or a note that they need detail access. Refreshes every minute; comments already loaded are kept. Each session in the **Sessions** grid has a **Feedback** column (the score, coloured as promoter, passive or detractor, or a dash) and the session page shows the score and what they said; both only for answers given in an app the caller has detail access to (the comment is on the session page only). `GET /v1/sessions` items and `GET /v1/sessions/{id}` carry `feedback: { score, comment?, at, app }` when there is one.
**Seed.** About 70% of the sessions that reach the confirmation page answer: 2.4.1 scores lower than 2.4.0, and 2.4.2 higher than both; some come with a comment.

## Releases

Which versions of the app are out there, how fast people moved to the newest, and **who is still on an older one**. In a single-page app a person who has the app open keeps
running the version they loaded, however many releases go out, until they reload; so after a release the older versions do not go quiet at once. This page makes that tail visible.

A session's release is the `release` attribute of its `session.start` event (a deployment fact; looked up over the week before the period, because a session can be open for days).
Counts are skeleton-level and open to every signed-in user.

`GET /v1/releases?from=&to=&bucket=hour|day&app=` (as for Performance) returns:

- `latest` and `deployedAt`: the release first seen most recently, and when. `releases` (newest first): `release`, `firstSeen` (its deploy time, over everything kept), `lastSeen`, `sessions` (started on it in
  the period), `active` (sent an event in the last 30 minutes) and `status` (`latest` or `outdated`).
- `adoption`: for every hour or day of the period, the sessions that sent an event in it, by release (`byRelease`). This is the stacked chart: after a deploy the older releases should shrink.
- `stragglers`: the sessions that sent events after the latest release went out while running an older one: `sessions` (up to 200, `capped` when there are more), `users` (distinct pseudonymous
  users among them) and `list` (every one found, up to 200, the most recently active first; the page shows ten at a time). Each has `sessionId`, `userHash` (the pseudonym the session list already shows), `release`, `app`, `startedAt`, `lastSeen`, `events`
  (since the deploy) and a `kind`: **`carried`** (it began before the latest release and the page was never reloaded) or **`served`** (it began more than 10 minutes after it and was still handed the old
  build, which points at a cache or service worker, not an open tab). **`browser` and `device` are detail data**: only for apps the caller has detail access to.

The page (`#/releases`, same `?range=` as Issues and Performance, opening on Past 30 days) shows key numbers (the latest release and when it went out, sessions active now on the latest and on older releases, the
share on the latest, and how many sessions and users are still on older ones), the stacked chart with a dashed line and the version at each deploy, a table of releases (Latest / Outdated), and the list of
sessions still on an older release, each linked to its session, with how it got there. The seed script leaves some sessions open across each deploy, so the list has both kinds.

## Journey configuration (Administration)

The page (`#/configuration`) is **common to every app on the platform**: it is not tied to the app picked under the Journey logo and names no single app. It has two sections, each switch for all apps. **Capture** holds everything Journey collects, in one section with one introduction ("Choose what Journey collects, for all apps…"): the **Session** switch and, under a small **Errors** heading, one switch per kind of error. **Issues** is separate, because it hides things instead of stopping them.


- **Capture > Session**: whether Journey captures sessions (with their replays, events and backend traces) at all. The page reads `GET /v1/settings/capture` (one entry per app suite) and, when an admin
  switches it, sends `PUT /v1/settings/capture/{suite}` for every suite that is not already in that state. If the suites differ (set one by one through the API) it shows "Capturing for N of M apps" and the
  switch reads Some; switching on turns all on. Turning it off asks first. Ingest applies it within about 15 seconds; nothing already captured is deleted.
- **Capture > Errors**: stop capturing JavaScript errors, API call errors or Backend errors, one switch each, from `GET /v1/settings/errors` and `PUT /v1/settings/errors/{suite}` (see Capture switch above). Turning a kind off asks first
  (the errors are not collected at all, and appear in no session, issue or count); turning it back on does not. Sessions, replays and everything else keep being captured, and while session capture is off the section says no error is captured either. Badges read Captured, Not captured or Captured for some apps.
- **Issues**: which kinds of error (JavaScript, API call, Backend) become issues, the same way, from `GET /v1/settings/issues` and `PUT /v1/settings/issues/{suite}`. This only hides a kind from the Issues page; the events are still collected.

Anyone signed in sees the state; only admins can change it (403 otherwise). The per-suite endpoints are unchanged, so a deployment can still set one app on its own through the API.

## Configuration (environment variables added by the analytics features)

| Service | Variable | Meaning |
|---|---|---|
| ingest | `S3_BUCKET` | where it reads `config/capture.json` (the capture switch) |
| ingest | `SUITE_APPS` | `app=suite` pairs (`shell=maple-market,catalog=maple-market,checkout=maple-market`): which suite each app belongs to, for the capture switch |
| ingest | `CAPTURE_POLL` | how often to re-read the capture switch (default `15s`) |
| ingest | `SERVICE_APPS` | `service=app` pairs: the micro app that owns each backend service (its spans, and which backends a micro app has a configuration for) |
| ingest | `SERVICE_KEYS` | `key=service` pairs (a secret): the key each backend reads its own configuration with (`GET /v1/appconfig`). Unset: no backend can |
| query-api | `SERVICE_APPS` | `service=app` pairs, as for ingest: the backends of each micro app, so the page offers them and a configuration can only be made for one of them |
| query-api | `CAPTURE_SUITES` | the suites that have a capture switch (default `maple-market`) |
| query-api | `SUITE_APPS` | `app=suite` pairs, so the Issues page can apply a suite's choice of error kinds; an app with no suite has every kind on |

Terraform (`infra/terraform/journey`): root variables `suite_apps` (app -> suite, set in `envs/*.tfvars`) and `capture_suites` (default `["maple-market"]`). The ingest module gets `raw_bucket` (becomes `S3_BUCKET`), `suite_apps`
(`SUITE_APPS`) and `capture_poll` (`CAPTURE_POLL`, default `15s`), and its task role may `s3:GetObject` on `config/capture.json` only. The query task gets `SUITE_APPS` and `CAPTURE_SUITES`, and its role may `s3:PutObject` on that one
key and `kms:GenerateDataKey` on the platform key. With no `raw_bucket`, ingest does not apply the switch and captures every app. The services module used to set `S3_RAW_BUCKET`, which no service reads; it now sets `S3_BUCKET`.

Terraform for **backend configuration** (`infra/terraform/journey`): every service in the root variable `service_apps` (service -> micro app, already used for ingest) gets **a key of its own**. The `secrets` module (`service_names`, taken from the keys of `service_apps`) generates one random key per service and keeps them as one Secrets Manager secret, `journey/<env>/service-keys` (`key=service,key=service`; the secret exists only when there is at least one service, because Secrets Manager keeps no empty secret). The root module hands that secret to the ingest task as the `SERVICE_KEYS` secret (so its execution role may read it, like `APP_KEYS`), and the query task gets `SERVICE_APPS` from `service_apps`. The keys are the output `backend_service_keys` (sensitive): `terraform output -json backend_service_keys`, and each goes only into that backend's own environment, as the `X-Journey-Key` it sends to `GET /v1/appconfig`; they are never put in a browser. Adding a service to `service_apps` adds its key on the next apply; one key can be rotated alone (`terraform apply -replace='module.secrets.random_password.service_key["payments-api"]'`) and the ingest task restarted to read the new secret. Like the other generated secrets, the keys are in Terraform state, which must be encrypted and access-controlled.

## Demo data and the two browser tests

`SEED=1 integration/stack.sh` (or `node integration/seed.mjs` on a running stack; the stack wipes its data on every start) fills the local stack through the real ingest path with 21 days of Maple Market traffic (about 2,000 sessions; `--scale=` changes that): weekday and weekend
volumes growing over time, a daily peak, desktop, mobile and tablet, an incident yesterday evening, and **three releases** (2.4.0, then 2.4.1 nine days ago, slower and with a new TypeError, then 2.4.2 three days ago, a fix) rolled out
over about 12 hours each. Calls also leave backend spans (OpenTelemetry), and some sessions that start shortly before a deploy stay open across it, so the Issues, Performance and Releases pages have a story to tell. It is repeatable
(`--seed=`), adjustable (`--days=`, `--scale=`) and refuses to run twice or on partial data (`--force` overrides). Every micro app runs in **several environments** (see Environments): the sessions above are production, and about 15% staging, 6% dev and 4% qa sessions are added with their own versions (staging and dev run ahead of production), so the Environment drop-down has something to switch between.

**Version rollout demo data** (`integration/seed-rollout.mjs`, run by `SEED=1` after the traffic, or on its own on a running stack): built on the real Maple Market versions (catalog 1.0.0, 1.1.0, 1.2.0; checkout 1.0.0, 2.0.0), through the real API as two admins (`ada.platform` proposes, `grace.release` approves), so the history and the audit trail are real. **catalog, production** needs two people: it went 1.0.0 → 1.1.0 with `jane.doe` on 1.2.0 · preview → a 50% share that was **rolled back** → 10% plus `raj.new` and `priya.shah`, and a change to 25% plus `sam.lee` is **waiting for a second approver**. **catalog, staging**: everyone on 1.2.0 · preview. **catalog, local** (the environment the Maple demo reports): `jane.doe` and `raj.new` get 1.2.0 on preview (the Sort by control, a cart limit of 12, the header `X-Release: preview` on their API calls) and everyone else 1.1.0 on stable (no sort, a limit of 10): sign in to Maple Market as one of them and as anyone else to see it. **checkout, production**: everyone on the classic 1.0.0, and `jane.doe` and `future.tester` on 2.0.0 (experiments and tools). **the recorder (rrweb-maple-market), production and local**: everyone on 2.2.2, `jane.doe` and `future.tester` on 2.4.0, `legacy.tester` on 2.1.7, and in production a 20% share of everyone else on 2.4.0 (see The recorder rollout). `node integration/seed-rollout.mjs --maple-checkout` makes the same rules apply to `local`, so Maple Market's checkout shows them (it is not in the default seed because the seeded browser test needs checkout 2.0.0 for its demo users). It also creates the `preview` channel of catalog and the `canary` channel of checkout, **in production and in local** (Application Configuration documents copied from that environment's stable one with a `journey` section; no rule sends anyone to canary yet). The history is one clean story: catalog in production has 5 versions (v1 to v5, v4 being the rollback) and an audit log with a row for each proposal, activation, rollback and policy change, in order; `--reset` wipes every rollout rule, every channel configuration and their audit rows from the local Mongo and ClickHouse first, so running it again gives the same history, never a second copy stacked on the first (a plain second run does nothing). It takes about a minute, because each write waits a second so the audit rows, which are stamped to the second, keep their order. It adds no sessions, so the pages that compare releases show nothing for the channels yet.

Two real-browser suites need different data: `integration/browser-test.mjs` (189 checks) expects a **fresh** stack (it counts what it records itself); `integration/browser-test-seeded.mjs` (132 checks: Issues, Performance, Feedback, Releases, Flags, Experiment, Layers, release notes, App Management, Application configuration) expects the **seeded** stack.

## Flags, experiments and layers (A/B testing)

Per **micro app** (`shell`, `catalog`, `checkout`), in the way Google Optimize and GA4 describe it. **Journey serves the flags**: admins define them, the SDK downloads the settings of its app and decides each session's variant locally, apps
read it with `journey.flag('key')`, and Journey measures what happens next.

**Flag**: `{ app, key, name, description, enabled, rollout, default, variants: [{ key, weight }] }` (2 to 6 variants; weights are relative; `rollout` is the percent of sessions that get the variants; `default` is served when the flag is off or a session is
outside the rollout). **Layer**: `{ app, id, name, description }`, a group of experiments that cannot overlap. **Experiment**: `{ app, id, name, hypothesis, flag, goal: { event, direction }, layer?, traffic, status: draft|running|ended, layerStart,
startedAt, endedAt }`. Keys and ids are lower case letters, digits, `-` and `_` (up to 63). The goal is an event name (`conversion`, `cart.add`, `checkout.submit`, `click.rage`, `js.error`, or any other); `direction` says whether more (`up`) or fewer
(`down`, for an error) sessions reaching it is better. `traffic` is a percent of the layer, or of all sessions with no layer.

**The rule** (`services/internal/flags`, mirrored by `web/sdk/src/flags.ts`; both are tested against the same vectors). `bucket(salt, session) = FNV-1a-32(salt + ":" + session) mod 10000`. For a session: if the flag is off, it gets the default and is not exposed.
If a running experiment is on the flag, the session must fall in the experiment's slice: `bucket("layer:" + layer, session)` (or `"exp:" + id` with no layer) in `[start, start + width)`, else it gets the default, not exposed. Then `bucket("rollout:" + key, session)` must be below
`rollout * 100`, else default. The variant is chosen by weight from `bucket("var:" + key [+ ":" + experiment], session)`. So the variant is **sticky for a session with no storage**, and the SDK and the server agree. (Assignment is by session id: a person who signs in again
is a new session and may get another variant. A stable visitor id would need storing something about the person; that is a decision, not built.)

**Layers.** Each running experiment owns a slice of its layer's 10,000 buckets, `layerStart` to `layerStart + width`, **fixed when it starts** (first fit, so ending another experiment never moves a running one). A session is in at most one experiment of a layer.
Starting an experiment that does not fit returns 409 ("the layer has no room"); the room an ended experiment leaves can be reused (by one that fits in one gap).

**Publishing.** Writes go to Mongo and then the query API publishes `config/flags.json` (`{ version, apps: { app: [{ flag, experiment: { id, layer, start, width } }] } }`; no personal data); ingest polls it (`CAPTURE_POLL`) and serves `GET /v1/flags`.
A write that is saved but cannot be published answers 502 with what was saved. Every write is audited first (`flag.save`, `flag.delete`, `layer.save`, `layer.delete`, `experiment.save`, `experiment.start`, `experiment.end`, `experiment.delete`; 503 if the audit row cannot be written).

**SDK.** `journey.flag(key, fallback?, appKey?)` (and `journey.forApp(appKey).flag(key, fallback?)`) returns the variant, or `fallback` (default `'control'`) until the settings have arrived or when the flag does not exist; `flagsReady()` resolves when they have; `onFlags(cb)`
is called when they change (re-read every `configPollMs`). The first time a session is given a variant by a flag that is on and the session is exposed, it sends `flag.exposure` (once per flag per session). The demo app uses `place-order-button` on its checkout page
(`control`: "Place order", `green`: "Complete purchase").

**API.**
- `GET /v1/flags?app=&environment=` (production when absent; the response also says `environment`; any signed-in user; optional `from`/`to` still select the period of the `exposures`, which the Feature Flag Management page no longer sends or shows: the counts are in the experiment results) `{ flags: [flag + exposures: [{ key, sessions }] + experiment?: { id, status, name }], canEdit }`. `PUT /v1/flags/{app}/{key}?environment=` and `DELETE /v1/flags/{app}/{key}?environment=` (admins; a flag is kept per environment; **409** when the variants would change while an experiment runs on the key in any environment, and for a copy in a new environment with other variants than the running ones; deleting is refused while an experiment that is not over uses the key). History: `GET /v1/flags/{app}/{key}/history?environment=` (that environment's rows; production also reads rows from before environments).
  A flag with a **running experiment keeps its variants, weights and default** (409), and cannot be deleted while an experiment that is not over uses it (409).
- `GET /v1/layers?app=` `{ layers: [layer + experiments + used], canEdit }`, `PUT` and `DELETE /v1/layers/{app}/{id}` (admins; a layer with an experiment that is not over cannot be deleted).
- `GET /v1/experiments?app=` (newest first, with `sessions` exposed so far), `GET /v1/experiments/{id}` `{ experiment, flag, canEdit, results?, daily? }` (no results for a draft), `PUT /v1/experiments/{id}` (a draft changes fully; once started only the name and
  hypothesis), `POST /v1/experiments/{id}/start` (needs the flag to exist and be on, no other running experiment on that flag, and room in the layer) and `/end`, `DELETE /v1/experiments/{id}` (a draft only; an experiment that ran keeps its results). Start and end take an optional
  `{ "at": <epoch ms> }` (not in the future, at most 90 days back) for a test that began or ended before Journey knew of it; the seed uses it.

**Results** (Bayesian, as Google Optimize reported them). A session is counted once, in the variant of its first `flag.exposure` for the experiment (between `startedAt` and `endedAt`), and reaches the goal if it has an event of the goal's name at or after that moment. For each
variant: `sessions`, `goals`, `rate`, the **modeled improvement** against the baseline (the flag's default variant) with a 95% interval (`improvement`, `low`, `high`), the **probability to beat the baseline** and the **probability to be the best**. Each rate has a Beta posterior
(flat prior); the probabilities are counted over 20,000 draws from a fixed seed, so the same data always gives the same numbers. A **winner** is called when a variant has at least 95% probability to be best and every variant has at least 100 sessions (`enoughData`); fewer sessions
means "too early to call". A **sample ratio mismatch** check (chi-square of the session counts against the weights, `srmP`, `srm` when below 0.001) flags a broken split, and the page then refuses to trust the result. `daily` gives sessions and goals per variant per UTC day of first exposure,
for the goal rate over time chart. Counts are skeleton-level (a flag key, a variant and a count, no text): open to every signed-in user.

**The pages.** **Flags** (`#/flags?app=`): a table per app with state, rollout, variants and their shares (the default marked), the experiment on it, and for admins a switch, **Edit** (opens the flag's own page, `#/flags/edit`), History, Delete and **New flag** (key follows the name, variants and weights, a default, rollout).
**Experiment** (`#/experiments?app=&status=`): All / Running / Draft / Ended tabs with counts; **New experiment** makes a draft (flag, goal presets or any event, better when more or fewer, layer, traffic). **An experiment** (`#/experiments/{id}`): a verdict (winner, no clear winner yet, too early to call, the split looks wrong,
or not started), the variants table with baseline and winner marked, the modeled improvement as a number with its interval drawn around zero, the probabilities, the goal rate over time, the flag, and for admins Start / End (after asking) / **Edit** (a link to the experiment's own edit page, `#/experiments/edit?id=`, for every status: the whole form for a draft, only name and hypothesis once started) and Delete for a draft.
**Layers** (`#/layers?app=`): a card per layer with how much running experiments use (a bar with a slice for each) and the experiments in it. **A layer has no percentage of its own:** it is 100% of the sessions, and each experiment in it takes a share of it, set on the experiment (its Traffic, while it is a draft; the experiment form shows how much of each layer is free, and the share is fixed when the experiment starts). The page says so. For admins each card has a **⋯ menu with Edit and Delete** (Delete last, red, asking first). **Edit opens its own page**, like New layer does (`#/layers/edit?app=&id=`, under Layers in the menu): a back link "← Layers", the layer's **name and description** (`PUT /v1/layers/{app}/{id}`, which updates a layer that exists), the **id shown and fixed** (experiments refer to the layer by it), **Save changes** as the one primary button (off until something changed and the name is not empty; Cancel goes back), and a panel "Traffic in this layer" that repeats where the percentages are set and lists the layer's experiments with their share and a link to each. Saving returns to the list with "Saved {name}." (`?edited=`); the layer's experiments and traffic are never touched, and every save is audited (`layer.save`). Another micro app picked in the menu while on the edit page goes back to the list (that app has no such layer); anyone who is not an admin gets the lock note.

**Seed.** `integration/seed.mjs` creates 5 flags, 2 layers and 5 experiments through this API (started and ended in the past with `at`) and assigns its sessions with the same rule: `order-button-test` (green wins, +40%), `free-shipping-test` (too early), `recs-layout-test` (no difference), Flags are kept per environment, so the seed creates the same 5 flags in **production** (what the Journey pages show first) and in **local** (the environment the Maple Market demo reports, so the demo finds them); layers and experiments belong to the app and are created once.
`trust-badge-test` (ended), `search-box-test` (a draft). `integration/browser-test-seeded.mjs` checks the pages and the real demo app end to end (the SDK's variant for a session equals the shared rule, and one exposure is recorded).

## Release notes

What changed in a release, written by an admin and shown wherever a chart marks the release: the **version label on the dashed line** of the Performance charts, the Releases chart and an issue's events chart. Notes are plain text about the software, kept per release name
(`2.4.1`, or a tag such as `v2.4.1-rc.1+build5`), and open to every signed-in user like the release name itself. They must not contain personal data; the editor says so.

- `GET /v1/release-notes` (any signed-in user) returns `{ notes: [{ release, notes, updatedBy, updatedAt }], canEdit }`.
- `PUT /v1/release-notes/{release}` `{ "notes": "text" }` (admins only, 403 otherwise): at most 4,000 characters, trimmed, with line ends made `\n`; empty text removes the notes. The change is **audited first** as `release.notes` with the release and the **length**, never the text (503 if the audit row
  cannot be written). The release must look like a version or tag (letters, digits, `.`, `_`, `+`, `-`; up to 64).

**In the UI.** Hovering (or focusing, with the keyboard) a version label opens a **popover** with the release, when it first ran, and the notes cut to about five lines or 240 characters at a word, with **Read more** when there is more (a short text shows whole, with Open release; a release with no
notes shows "No release notes yet" and, for admins, Add notes). The popover stays open while the pointer is on it, so the button can be reached, and closes when the pointer leaves or the page changes. **Read more, a click on the label, or Enter goes to the page of the release** (there is no flyout). A version with
notes is underlined with a dotted line. The notes are loaded once and again whenever the page changes (so an edit by someone else shows up). Text is shown as text with its line breaks, never as HTML.

**The page of a release** (`#/releases/{release}`, under Releases in the menu). **Wherever a grid lists releases, the release name links to this page**: the Releases grid and the sessions still on an older release (Releases), the Releases grid (Performance), and the By release grid and the Release column of the latest events (an issue); the grids have no notes column:
- A header with the release and whether it is the Latest or Outdated, and tiles for how it ran (first deployed, sessions started, active now, last event) from `GET /v1/releases` over the past 30 days; a release no session ran lately says so, and its notes can still be written.
- **Release notes**: all of the text with who last changed it and when. Admins get **Edit notes** (or **Add notes**): a text box with a character count, Save notes and Cancel, and a reminder that the text is plain text about the software with nothing about a person; saving an empty box removes the notes.
  `#/releases/{release}?edit=1` opens straight in the editor (that is where Add notes in the popover goes).
- **Pull from GitHub (Preview)**: a button, shown to admins next to Edit notes in the Release notes section; the page has no repository fields. It is a demonstration of a planned integration and is **built as UI only**. Which repository to use is set in
  **Administration > Journey configuration > GitHub** (below). With no repository set, the button says so and links to that page. With one set, it lists sample merged pull requests for the release (title, number, author, a label: feature, fix, performance, chore),
  and **Use as release notes** writes them into the editor, grouped by kind and ending with a link to the repository's merged pull requests, for the admin to change and save. **Nothing is connected or fetched**: the list is sample data from `web/ui/src/lib/githubdemo.ts` (the same release always
  gets the same sample), and the page says so. The real integration would replace that function with a call that reads the GitHub release or the pull requests between two tags (not built; see `docs/backlog.md`).

**Journey configuration > GitHub (Preview).** A section of the Journey configuration page (common to every app) with one box, the **repository** (`owner/repo`, checked), and Save and Remove. **No tag is asked for**: GitHub does not need one to find a repository's merged pull requests.
It says it is a preview. **The setting is kept in this browser only** (`localStorage`, `journey.preview.github`): there is no server side yet, so nothing is stored or sent, and a different browser has to set it again. Only admins can change it.

## App Management

A section of the left menu (`App Management`) for changing how an app behaves, what it says and how it is set up **without a deployment**: **Feature flags** (`#/flags`), **Dynamic content** (`#/content`) and **App configuration** (`#/app-config`). Both are per micro app, written by admins, kept in Mongo, published to the bucket and served to the SDK by ingest, so a change
reaches apps within about a minute (the SDK re-reads every `configPollMs`; ingest re-reads the bucket every `CAPTURE_POLL`).

### Feature Flag Management (`#/flags`)

The Flags page (it moved from the Experiment group) is now Feature Flag Management: enable, disable or gradually roll out a feature, test it in an experiment, and switch it off when it causes trouble. The flags themselves, their variants and how a session gets one are in Flags, experiments and layers.

The page works **in one environment** (picker at the right of the header, "in the staging environment" in the heading line, `?env=` in the address when it is not the app's first one, carried by New flag, Edit and Back). An environment with no flags says "Nothing in {env} yet" with how to create or copy. **Copy to…** in the ⋯ menu opens a dialog that names the flag, lets an admin pick another environment of the app, says whether the key is already there (it is then replaced, after asking) and saves with the normal PUT.

The page has **no time range** (as Dynamic Content and App Configuration have none): the table is Flag, State, Rollout, Variants (chips with shares, the default marked), Experiment and the ⋯ menu. The per-variant "sessions shown" counts were removed; they are in the experiment's results.

- **Gradual rollout**: for admins, each enabled flag shows its rollout as a bar and a row of steps, **5%, 25%, 50%, 100%**, one click each (`PUT /v1/flags/{app}/{key}` with the new `rollout`, the rest unchanged). The page says the change reaches apps within about a minute with no deployment. A flag with a running experiment keeps its variants but its rollout can still change.
- **Kill switch**: turning an enabled flag **off asks first** ("Turn off X for everyone?": every session gets the default within about a minute); turning it on does not ask.
- **Change history** (admins only): **History** opens the changes to a flag, newest first (up to 20), read from the audit trail: when, who, and what (On or Off, rollout, variants). `GET /v1/flags/{app}/{key}/history` returns `{ history: [{ at, actor, action, detail }] }`; **403 for anyone but an admin, because it names who made each change**.
  The audit rows are `flag.save` (`flag=<key> enabled=<bool> rollout=<n> default=<variant> variants=<key>:<weight>,...`) and `flag.delete`.

### Dynamic Content Management (`#/content`)

Update the text of an app in real time: banners, notifications, messages, labels and other text, so business and product teams can change wording without engineering.

**Item**: `{ app, key, locale?, type, value, severity?, enabled, startsAt?, endsAt? }`. The **key** is lower case letters, digits, `.`, `-` and `_` (up to 63), such as `promo-banner` or `catalog.heading`. **Type**: `banner` (a strip across the top, such as an announcement), `notification` (a short alert), `message` (a longer message),
`label` (a button, heading or field name) or `text`. A banner or a notification also has a **severity** (`info`, `success`, `warning`, `error`: how it looks; other types have none). The **value** is **plain text** of at most 1,000 characters: apps show it as text, never as HTML, and the pages do the same. It is written by staff and must say nothing about a person.
**Locale** (optional) is a language such as `fr` or `fr-CA`: the same key can have a text for each language, and the item with no locale is used for visitors whose language has none of its own. **Schedule**: `startsAt` and `endsAt` (epoch ms, optional) make an item live from one moment up to, not including, the other. **Enabled** switches it on or off.
An item's id in the API is its key, and `@locale` after it when it has a locale (`catalog.heading@fr`).

**Status** of an item at a time: `off` (switched off), `scheduled` (not yet started), `live`, or `expired` (ended).

**The rule** (`services/internal/content` `Pick`, mirrored by `web/sdk/src/content.ts`; both tested against the same cases): among the **live** items with the key, the one in the visitor's language (`fr-CA` before `fr`, case ignored), else the one with no locale; none if there is none.

**API.**
- `GET /v1/content?app=&environment=` (production when absent; any signed-in user) `{ environment, items: [item + id + status], canEdit, now }`.
- `PUT /v1/content/{app}/{id}` (admins only, 403 otherwise): the body is the item; the app comes from the path; the **id must be the key and `@locale`** (400 if not); the value is trimmed and made `\n` line ends; a type with no look has its severity dropped, and a banner or notification defaults to `info`. `DELETE /v1/content/{app}/{id}` (admins).
  Every write is **audited first** (`content.save` with `item=<id> type=<type> enabled=<on|off>`, never the text; `content.delete`; 503 if the audit row cannot be written), then published to `config/content.json`; saved but not published answers 502.
- `PUT`/`DELETE /v1/content/{app}/{id}?environment=` write one environment's item. `GET /v1/content/{app}/{id}/history?environment=` (admins only): the changes to an item from the audit trail, as for a flag.
- The published setting (`{ version, apps: { app: [public item] } }`) has only the items that are live or scheduled, in the small form a browser gets (see What a browser is sent); ingest serves the items of the app of the key at `GET /v1/content`.

**SDK.** `journey.content(key, fallback = '', appKey?)` returns the text live now in the visitor's language (the `locale` option, default `navigator.language`), or `fallback` until the content has arrived or when there is none; `journey.contentItem(key)` returns the whole item (type, value, severity) for a banner or notification;
`contentReady()` resolves when the content has been downloaded; `onContent(cb)` is called when it changes (a new download, or an item going live or ending by its schedule: checked every 5 s). `journey.forApp(appKey).content(...)` asks for a micro app's own content. The demo app shows `site-banner` (a banner under the header, coloured by its severity) and `catalog.heading` (the catalog's heading, in French for a French visitor).

**The page.** A micro app selector, **search** by key or text, tabs by type with counts (All, Banners, Notifications, Messages, Labels, Texts), and a row for each item: its id, type, app, **status** badge, language, a **preview** of how it will look (banners and notifications in their colour), when it is live, and who changed it and when.
For admins: **New content** (key, type, language, look, text with a character count, start and end, switched on, and a live preview), a switch, **Edit** (opens the item's own page, `#/content/edit`; the key and language cannot change), **History** and **Delete** (after asking). Others see the content read-only.

**Seed.** `integration/seed.mjs` creates 7 items through this API: a live banner (`site-banner`), a scheduled one (`maintenance`), an expired one (`old-promo`), the catalog heading in English and French, a switched-off message and a notification. `integration/browser-test-seeded.mjs` checks the API, the ingest endpoint, the pages and the real demo app (a change in Journey reaches the demo without a deployment). The same 7 items are created in **production** and in **local** (content is kept per environment, and the Maple Market demo runs in local).

### What a browser is sent

Flags, content and the configuration are read by the SDK in every visitor's browser, so ingest sends **only what the browser needs** and nothing about how it was administered. The admin pages read the full records from the query API (which needs a signed-in user); the published setting in the bucket, which only ingest reads, is already in the small form.

| | Sent to the browser | Not sent |
|---|---|---|
| **Content item** | `key`, `locale`, `type`, `value`, `severity`, `startsAt`, `endsAt` | the app (the key of the request says it), `enabled` (only items that are live or coming are sent), who changed it and when |
| **Flag** | `key`, `enabled`, `rollout`, `default`, `variants` (and the running experiment's `id`, `layer`, `start`, `width`) | the app, the name, the description, who changed it and when; an experiment's name, hypothesis and goal |
| **Configuration** | the number of the active version and its JSON document | every other version, the notes, who saved or activated any version, when, and what each element's history is |

A test of each package and a browser test check these exact field sets, so a field added later is not sent by accident.

### Application Configuration Management (`#/app-config`)

Store and manage the configuration of an app outside its code: a limit, a timeout, a switch, a list of options. It is **always one JSON document per micro app**, and **every edit is a new version**. Exactly one version is **active**, and browsers always get the active version: so a new version can be saved ahead of a deployment (a draft), made active during it, and an earlier one made active again to roll back. Nothing needs a rebuild or redeployment; an app has the new configuration within about a minute.

**Versions.** A version is immutable (`{ app, version, doc, note?, base, createdBy, createdAt, counts, changes, activations }`) and is never changed or deleted (up to 500 per app). Its **status** is *active* (what browsers get), *draft* (saved, never made active) or *inactive* (was active and has been replaced). `base` is the version it was edited from; `changes` is the difference from the previous version, element by element (`added`, `changed` with before and after, `removed`); `activations` lists every time it was made active, with who and when. A document identical to the latest version is refused (409).
**The document** is a JSON object (up to 20,000 bytes, 8 levels deep, 1,000 elements, text up to 1,000 characters, lists up to 200 items). Keys are letters, digits, `-` and `_` (up to 64), and a path is written `shipping.tiers[0].rate`.
**Never secrets.** The active version is sent to every browser that opens the app, so a password, token or key must never be stored here. The page says so, and **a key that looks like a secret is refused** (`secret`, `passw`, `token`, `credential`, `private`, `api-key`, `apikey`, `auth-key`, `signing`). This is a guard against a slip, not a scanner of values.

**Channel selector.** Above the document (and above the list of configurations of an app with backends) a **Channel** drop-down, stable first, then the app's other channels (`GET /v1/app-config/channels`). Everything below it is about the channel picked: its versions, its active version, its audit log, its backends (`?channel=preview` on every call, and in the address: `#/app-config?app=catalog&channel=preview`; stable is left out of the address). A channel with no active version says that people in it get the stable configuration until it has one. Admins also get **New channel**: a name (a short lower case word, not `stable`, not one that exists) and **Create from stable**, which saves the stable active document as version 1 of the new channel as a **draft** (note "Copied from stable") and opens it. The new version editor says which channel it writes to, and explains the reserved `journey` section (`requestHeaders` and `apiBaseUrl`).

**Where each element came from.** For a version, the API returns for every path in its document: `introducedIn`/`introducedAt`/`introducedBy` (the version that added it, a removed and re-added element counts as introduced again) and `updatedIn`/`updatedAt`/`updatedBy`/`updates` (the last version that changed it; a group counts as updated when anything inside it did). It is worked out from the changes of the versions up to that one, so it is the same for a version however old it is.

**A micro app with several backends.** Besides its browser document, a micro app can have **a configuration for each backend service it owns** (the services mapped to it in `SERVICE_APPS`, for example `checkout-api` and `payments-api` for `checkout`). A backend's document is separate in every way: its own version numbers (from 1), its own active version, drafts, comparison, provenance and audit trail, so a change for one backend is never rolled out with another's, and a micro app's browser document is not touched. It is kept under the scope `app/service` (the browser document is just `app`), and published to the same file ingest reads.
- **Who reads it.** A backend calls `GET /v1/appconfig` with **its own service key** (`X-Journey-Key`, from `SERVICE_KEYS=key=service`) and gets `{version, config}` for its document, refreshed like the browser's (about a minute). A service key never gets the browser's document, and **the app key, which is in every browser, never gets a backend's**: that is why a backend has a key of its own. A service that belongs to no micro app is refused (403) and an unknown key is 401.
- **Who can see it in Journey.** Admins only (a backend's document can hold internal settings): a normal user gets 403 and is not told what backends there are. It is still plain text kept in Mongo, so the same rule applies: a key that looks like a secret is refused, and no password, token or key belongs in it.
- **API.** Every endpoint below takes `?service=checkout-api`: `GET /v1/app-config?app=checkout&service=payments-api` (404 for a service that is not one of that app's backends, 400 for a bad name), `POST /v1/app-config/checkout/versions?service=…`, `GET …/versions/{n}?service=…`, `POST …/versions/{n}/activate?service=…` and `GET …/audit?service=…`. **`GET /v1/app-config/targets?app=`** (admins only, 403 otherwise, so a normal user is not told what backends there are) lists what the app has a configuration for, in the asked `environment` and `channel`: the browser's default configuration first, then its named configurations by name, then the backends by name: `{ app, channel, environment, targets: [{ service, name, version, latest, versions, savedAt, savedBy }] }` (`service` empty for a browser configuration and `name` `default` for the app's own document and for every backend's;  `version` the active version, 0 for none; `latest` the newest version saved, above `version` when a draft is waiting; `versions` how many; `savedAt`/`savedBy` for the newest). The audit trail records the scope (`checkout/payments-api`) as the app.
- **The page.** `#/app-config?app=` shows an admin a micro app that has backends as **a grid of its configurations**, one row each (`Configuration` with *what browsers get* or *backend*, **Active version** with a *None active* badge, **Newest version** with a *Draft waiting* badge, **Last saved** with who and when, and **Open**), the browser first. The grid shows 25 rows at a time with **Show more** and has a **Find a backend** search box from 8 rows up, so it stays a list however many backends there are. Opening a row goes to **`#/app-config/view?app=&service=`** (no `service`: the browser document), a page of its own whose **title says which one it is** (*Browser configuration of checkout*, *Backend payments-api of checkout*) with a **← Application Configuration Management** link back to the grid, and everything about it: the grid of the document, **Versions**, **Audit log**, **New version** and make-active. There the warning says the document is never sent to a browser, and the messages name the backend ("payments-api gets it within about a minute"). A micro app with no backends, and anyone who is not an admin, skips the grid and sees the one browser document at `#/app-config` as before. The new-version page is `#/app-config/new?app=&service=&base=` and returns to that configuration's page. Switching micro app in the left menu drops the backend.
- **Local stack.** `integration/stack.sh` gives `checkout` two backends (`checkout-api`, `payments-api`) with the service keys `svc-checkout-api` and `svc-payments-api`; the seed gives them a document each, and `payments-api` also a draft.

**API.**
- `GET /v1/app-config?app=` (any signed-in user): `{ app, canEdit, active: { version, config } }`. **Admins also get** `versions` (newest first, each with its status, note, who saved it, when, counts and activations) and `latest`.
- `GET /v1/app-config/{app}/versions/{n}[?against=m]` (admins only): the version with its document, `changes` and `provenance`; with `against`, also `compare` (the changes from version `m` to `n`).
- `POST /v1/app-config/{app}/versions` (admins only, 403 otherwise): `{ doc, note?, base?, activate? }` saves a new version (a draft, or active at once with `activate`). **Audited first** as `config.version` (`version`, `base`, `added`, `changed`, `removed`; 503 if the audit row cannot be written), then, if activated, published (502 if saved but not published).
- `POST /v1/app-config/{app}/versions/{n}/activate` (admins only): makes version `n` the active one (also to roll back; 409 if it already is). Audited first as `config.activate` (`version`, `previous`).
- `GET /v1/app-config/{app}/audit` (admins only): every version saved and every activation of the app, newest first, with who and when.

**What browsers are sent** is only `{ version, config }` of the active version (see What a browser is sent): never the other versions, notes, names or dates.

**SDK.** `journey.config(path, fallback)` returns the element at a path of the active document (`'cart.maxItems'`, `'shipping.tiers[0].rate'`), **typed like the fallback**: the value when it exists and is of the same kind as the fallback, otherwise the fallback, so an app keeps working on its own default until the configuration arrives and if a version ever has the wrong kind. `journey.configAll()` returns the whole document, `configVersion()` the number of the active version, `configReady()` resolves when it is downloaded, `onConfig(cb)` is called when it changes (re-read every `configPollMs`); `journey.forApp(appKey).config(...)` asks for a micro app's own. The demo app limits its cart with `journey.forApp(catalogKey).config('cart.maxItems', 20)`.

**The page.** A micro app selector and three tabs (for admins; everyone else sees only the active version).
- **Configuration**: a version picker (`v3 · Active`) and a switch between **JSON** (the document as it is) and **Grid with audit information** (**Grid** for someone who is not an admin): a table with a row for every key (`ConfigGrid`, `web/ui/src/components/ConfigGrid.tsx`), the columns **Key**, **Kind** (group, list, text, number, yes or no, null) and **Value**, and for admins **Introduced** (the version that added it, by whom and when) and **Last changed** (the version that last changed it, by whom and when; a dash when it never changed). Groups and lists open and close on a toggle beside the key (the first level starts open, deeper ones folded) and **Expand all** / **Collapse all** do the rest; a group's row says how many keys it holds. The address keeps `view=json` for the JSON view; the grid is the default. **Edit as a new version** and **Make this version active** (after asking).
- **The editor** (for a new version): a **Pretty editor** (change values in place, rename keys, change what kind an element is, add and remove keys and list items) or a **JSON editor** (text, checked as it is typed), a note (up to 300 characters), and a live summary of what the new version changes compared with the one it is based on. **Save as new version** (a draft) or **Save and make active**.
- **Versions**: every version with its status, who and when, note, what it changed, when it was made active, and actions: View, Changes, Compare with active, Edit from this, Activate (after asking; an earlier one rolls back).
- **Audit log**: who saved or activated which version and when.

**Seed.** `integration/seed.mjs` creates catalog v1 and v2 (both made active; the demo reads `cart.maxItems` = 10) and v3 (a draft ready for a deployment), and a first version for `shell` and `checkout`. It also creates two **named configurations**: `search` for `catalog` (`{suggestions: {enabled, minLength}, pageSize: 12}`, two versions, the second, with suggestions on, active) and `shipping` for `checkout` (`{freeFrom: 50, methods: [standard, express]}`, one version, active). Every version, and which one is active, is created in both **production** and **local** (configuration is kept per environment; the demo runs in local), for the browser documents and for the backends.


### Version rollout (`#/rollouts`) and channels

Which **release** of a micro app a signed-in person gets: a **version** of the app (as its build names it, `1.2.0`; empty means the app's own newest) and a **channel**. A channel is a named audience track, `stable` by default and others such as `preview`, `canary` or `beta`; each channel has its **own application configuration** (so a preview environment can have other backend URLs and request headers), kept in the same App Configuration pages under a channel selector. A rule can send people to a new version, a new channel, or both, so moving users to a new version and to a blue/green backend is one decision. Rules are for admins only because they name people; everyone else only ever receives their own answer (`GET /v1/release`).

**Rules** (per micro app and **per environment**, any environment, production being the expected one): `{ default: {version?, channel}, users: { "<username>": {version?, channel} }, percent?: { value 0..100, version?, channel } }`. A person gets, in this order: the release named for their **username** (not case sensitive; up to 500 names; admins see and type real names), else the **percent** share of everyone else (chosen by a hash of the app, environment and username, so the same person is always on the same side, raising the percentage only adds people, and apps bucket differently), else the **default**. Signed-out visitors are never targeted (the shell is always stable: only micro apps loaded after sign-in are).

**Approval.** Each app in each environment keeps the rules in force and at most one change waiting. A change that gives more people a different release (a new default, a named user added or moved, a percentage raised or pointed elsewhere) **waits for approval**; one that only narrows (users removed, a lower percentage, nothing else different) and a **rollback** to the rules before the last change **take effect at once**, because making an incident smaller never waits. `required` says how many different people a change needs, the proposer included: **1** (the default, for testing) lets the proposer approve their own change; **2** is the two-person rule (the proposer plus one other); up to 3. A new proposal replaces the one waiting. Every step is in the audit trail. Two admins changing the same record at once get a 409 for the second.

Query API (all admins; 403 for others):
| Endpoint | Meaning |
|---|---|
| `GET /v1/rollouts?app=` | `{app, environments: [{env, users, percent, waiting}]}`: where the app has rules |
| `GET /v1/rollouts/{app}/{env}` | `{app, env, you, record: {active, activeAt, activeBy, version, versions, previous?, pending?: {rules, by, at, note, again?, approvals: [{by, at}]}, required, rev}}`; **`version`** is the number of the rules in force and **`versions`** every set of rules that has been in force, newest first (up to 30): `{version, rules, at, by, note?, via: "approved"\|"narrowed"\|"rolled back", proposedBy?, approvedBy?: [..], again?}` (`again` is the version it put back) (a new record when there are no rules yet) |
| `PUT /v1/rollouts/{app}/{env}` | body `{rules, note?}`: propose. `{activated, record}`; 400 for bad names, versions, channels or percent, or rules already in force |
| `POST .../approve`, `.../reject`, `.../rollback` | approve the waiting change (`{activated, record}`: activated once enough people have approved), drop it, or put back the rules from before the last change; 409 when there is nothing to approve or reject, you already approved, or nothing to roll back |
| `PUT .../policy` | body `{required: 1..3}` |
| `POST .../versions/{n}/use` | body `{note?}`: **put the rules of an earlier version back**. It is a proposal like any other: it takes effect at once when it only narrows what people get, and otherwise waits for approval (`{activated, record}`). 404 when there is no such version, 400 when it is the rules already in force |
| `GET .../history` | the audit rows (`rollout.propose`, `.approve`, `.activate`, `.reject`, `.rollback`, `.policy`), newest first |

The active rules are published to `config/rollout.json` (ingest reads it like the other settings) and are not sent to browsers.

**Environments in Application Configuration.** Every App Configuration endpoint takes `?environment=` (production when absent; responses of `GET /v1/app-config`, `/targets` and `/channels` say `environment`). Internally the scope gets a `~env` suffix after the channel (`checkout/payments-api@preview~staging`; production has none, and `~production` is not a valid scope), so versions, active version, history, audit and the published `apps` keys are separate per environment, and the audit detail starts `env=<env> `.

**Channels in Application Configuration.** Every App Configuration endpoint takes `?channel=preview` (stable when absent): a channel has its own versions, active version, history and audit, for the browser document and for each backend service (`GET /v1/app-config?app=checkout&service=payments-api&channel=preview`). Saving a first version in a channel creates it. `GET /v1/app-config/channels?app=` lists them (stable first). `GET /v1/app-config/targets?app=&channel=` lists the documents in a channel. A channel that has no active document of its own is served the stable one (`GET /v1/appconfig?channel=` says which it served in `channel`). Internally a channel is a suffix on the scope: `checkout@preview`, `checkout/payments-api@preview`.

**The `journey` section of a document.** The one part of a configuration document that Journey itself reads: `"journey": { "requestHeaders": { "X-Release": "preview" }, "apiBaseUrl": "https://preview.api.example.com" }`. `requestHeaders` (up to 5; names `X-…` and never `X-Journey-…`; values printable ASCII up to 100 characters; so never `Authorization` or cookies) are added by the SDK to the calls it already decorates with the session headers, so a gateway can send them to a preview (or any other) backend. `apiBaseUrl` is for the app to read (https, or http on localhost): a document that can point an app's API calls elsewhere is as powerful as a deployment, so it is validated and audited like one. Anything else under `journey` is refused.

**SDK.** `journey.release()` (and `journey.forApp(appKey).release()`) resolves the release once the person is signed in and returns `{app, environment, version, channel, reason, config, requestHeaders, source}`: it calls `GET /v1/release`, then `GET /v1/appconfig?channel=` for that channel, and keeps both in `localStorage` for the answer's `ttl` seconds. Inside the ttl the cached answer is used with no call; after it the SDK asks again (waiting at most 1.5 s) and, if Journey cannot be reached, uses the last answer it has, and with none at all falls back to `{version: "", channel: "stable"}` (`source`: `network`, `cache` or `default`). The release is fixed for the session once resolved (sessionStorage), so a person never changes channel mid-session. The SDK adds `requestHeaders` to the calls it already decorates, only for the micro app they belong to (a call's path is mapped to an app key by `resolveAppKey`, as for events), and records the release in the session's metadata (`release_version` and `release_channel` for the host app, `<app>_release_version` and `<app>_release_channel` for a micro app with its own key, `newest` when the version is empty), so the pages can compare channels. A caller's own header of the same name wins. A person who is not signed in yet gets `stable` and nothing is cached, so the next call after sign-in asks properly.


**The page** (`#/rollouts`, App Management after App configuration; works on one micro app at a time, the one picked in the menu, and the environment in the environment picker, `production` by default; `?app=` in a link wins). For admins only: anyone else sees "🔒 Only admins can see or change who gets which version." (the API answers 403). Top to bottom: the header (the environment picker, and **Propose a change**, a link to the page described below, which is the primary action only while nothing waits for approval), the waiting change if there is one (it stays above the tabs so it is never hidden), and three tabs, **Rules**, **Versions (N)** and **Audit log**, the tab kept in the address (`?tab=versions`, `?tab=audit`; Rules is the default and left out). After a proposal the list opens with its note (`?saved=now` or `?saved=waits`).
- **Waiting for approval** (only when a change is waiting): who proposed it and when, their note, what it does line by line ("2 users (raj, bo) get 1.2.0 · preview", "10% of everyone else get 1.2.0 · preview"), how many approvals it has ("0 of 1 approval so far. It needs 2 people, the proposer included") and who approved. A change proposed from the Versions tab says which version it puts back ("puts back v3"). **Approve** is the page's one primary action while something waits; **Reject** drops it. A proposer cannot approve their own change when two or more people are needed (the button is off, with the reason), and nobody approves twice.
- **Rules tab, in force in {environment}**: the version in force ("Version v5, in force since …"), when and by whom, the default ("Everyone else": version · channel, or the split when a percentage is set) and the named users as a table (username, what they get as "1.2.0 · preview"; a "⋯" menu per row with **Remove from the list**, which asks first and takes effect at once). Nothing named says so; no rules yet says what to do next. A **⋯** menu on the panel has **Roll back to the earlier rules** (only when there are earlier rules; asks first; says it also drops a change that is waiting).
- **Versions tab**: every set of rules that has been in force, newest first (`record.versions`, up to 30), as a grid like the versions of an application configuration: the version ("v6"), a status badge (**Active** for the one in force, **Earlier** for the others), when and by whom with the note, the rules in one line ("default 1.1.0 · stable, 3 named users"), and how it got there ("Proposed by ada, approved by bo", "narrowed by ada, in force at once", "Rolled back by bo to v3", "Put back v2: …"). A "⋯" menu per row: **View** (the default and the named users of that version, opened under the grid), and, for the earlier ones, **Compare with active** (what using those rules instead of the ones in force would change, line by line) and **Use these rules again**. Using rules again asks first and says what will happen (**it takes effect at once** when it only narrows what people get, otherwise **it waits for N people**, and it says it replaces a change that is waiting), then makes a proposal like any other (`POST …/versions/{n}/use`) and the result is a **new version**, so nothing is ever edited or deleted. One of View and Compare is open at a time. No rules yet says so. A record from before versions were kept shows what is in force and the rules before it.
- **Rules tab, approvals needed**: a select, 1 to 3 people, with the explanation (1 lets the proposer approve themselves, for testing; 2 is the two-person rule; narrowing and rollback never wait).
- **Audit log tab**: the audit trail for the app in the environment, newest first (when, who, what). It is read when the tab is opened.

**The Propose a change page** (`#/rollouts/new?app=&env=`): like the other "New …" pages (new flag, new content) it has a page of its own, opened under Version rollout in the left menu, with a way back above it (**← Version rollout**), a header that says where (the micro app and the environment, `env` in the address, the environment picker's choice when it is absent) and one form that starts from the rules in force, so the person only says what is different. Two groups, each with a line that says what it is. **Everyone else**: the release everyone signed in gets unless they are named (a version, empty meaning the app's newest, and a channel). **Named users**: people who always get the release chosen here whatever the default is, such as testers trying a new version first (usernames, one per line or comma separated, and the version and channel they get). Then a note. The **share of everyone else** (a percentage of the people who are not named, by a hash of the username) is **hidden for now**: the API and the rules still support it (`SHARE_IN_EDITOR` in `RolloutPage.tsx` shows it again), a share already in force is still shown in the rules in force with a note that the page does not change it, and it is kept when a user is added. Versions are free text with the versions already in the rules as suggestions; channels come from the app's channels, stable first. Below the fields the page says what will happen (**takes effect at once** when it only narrows, otherwise **waits for N people**) and lists what the change does; the button reads "Narrow now" or "Propose change" and is the one primary action of the page, next to Cancel; it stays off while nothing is different or something is wrong (bad usernames, versions and channels are refused with the reason before anything is sent). After it saves, the page goes back to the list with the note (`?saved=now` or `?saved=waits`). Non-admins get the lock note and no form.

**The Edit Rule page** (`#/rollouts/edit?app=&env=`, with `&user=<name>` for a named user, without it for Everyone else): changing one existing rule has a page of its own, opened from the ⋯ menu of a named user (**Edit**) or of the "In force" panel (**Edit everyone else**), under Version Rollout in the left menu. It starts from the rules in force, shows the version and channel of that one rule, lists what the change does, and sends the whole rule set as a proposal (`PUT /v1/rollouts/{app}/{env}`), so approval is as for Propose a change: a change that only narrows takes effect at once (the button says **Narrow now**), one that gives more people a new release waits (**Propose change**). Then it goes back to the list with the same note. Admins only; a named user who is no longer in the rules gets a note instead of a form.

**The recorder (rrweb) rollout** (`web/modules`, `web/demo/modules.ts`, Journey Configuration > Recorder): the shell's session recorder has releases of its own, **per app and environment**, managed under **Journey Configuration** (a platform setting, next to Capture), not in the micro-app picker. The rules are those of Version Rollout (a default, named users, and **a share of everyone else**, switched on here), with the same approval, history, audit log and policy; they are stored as the rollout app `rrweb-<app>` (for Maple Market `rrweb-maple-market`, the key `key-rrweb` in ingest's `APP_KEYS`). **The section**: a table per app with a row per environment (everyone else, the share, how many are named, In force or Waiting for approval) and a ⋯ menu, **Manage rollout**, that opens `#/configuration/recorder?app=<app>&env=<environment>`: the Version Rollout page for the recorder (**Recorder Rollout**: Rules, Versions and Audit log tabs, an environment select, **Propose a change** at `#/configuration/recorder/new`, and Edit pages at `#/configuration/recorder/edit` with `user=<name>`, nothing for everyone else, or `rule=share` for the share). There are no channels. Admins only. Three versions are built side by side (`web/modules/rrweb/versions.json`; npm aliases of rrweb 2.1.7 the earlier release, 2.2.2 the one the SDK and the Journey player ship with, and 2.4.0 the latest) into `web/demo/public/modules/rrweb/<version>/rrweb.js` (an ES module exporting `record` and `version`) with a `manifest.json`; `node web/modules/build.mjs` builds them (`scripts/up.sh` and `scripts/deploy-maple-market.sh` run it). The SDK option `loadRecorder: () => Promise<RecordFn | undefined>` chooses the build of rrweb that records the page; nothing returned, or a failure, and the rrweb bundled with the SDK records, so a bad module never stops a recording. The shell asks `journey.forApp('key-rrweb').release()` after sign-in and loads the version named; **no answer, no version in the rule, or a version that is not built means the bundled rrweb**, not "the newest" as for micro apps. It sets `data-rrweb` on the page and sends `rrweb` with the session, and the session header in Journey shows `rrweb_release_version`, so a session can be traced to the rrweb that recorded it, and a new rrweb's recordings can be replayed in the Journey player (2.2.2) before everyone gets it. Demo rules: in `local` everyone 2.2.2, `jane.doe` and `future.tester` 2.4.0, `legacy.tester` 2.1.7; `production` the same plus a 20% share of everyone else on 2.4.0 (chosen by a hash of the username).

### Environments in App Management (Feature Flags, Dynamic Content, App Configuration)

Like Monitor, Analytics and Version Rollout, these three pages work **in one environment** at a time (production, staging, dev, local ... as listed per micro app in Journey Configuration), picked with the same environment picker. **Everything is separate per environment**: a flag, a content item or a configuration document belongs to one app **and one environment**, the same key can exist in several environments with different values, nothing is inherited, and an **environment with nothing defined serves nothing**: no flags, no content and an empty configuration (`{version: 0, config: {}}`). To start a new environment from another one, an admin **copies** items across (see the pages below).

**The `environment` parameter.** Every Feature Flags, Dynamic Content and App Configuration API of the query API takes `?environment=<name>` (`^[a-z0-9][a-z0-9-]{0,31}$`), and so do the SDK-facing GETs of ingest (`GET /v1/flags`, `GET /v1/content`, `GET /v1/appconfig`). **When it is absent the environment is `production`**, so a caller that does not know about environments keeps working on production, and all data that existed before environments is production. The SDK sends the `environment` it was initialised with on these three calls (and sends nothing when it has none). A bad name is a 400.

**Storage and publishing.** Production keeps the ids it always had (`app/key`, `app/key@language`, the scope `checkout`), so nothing is migrated; another environment adds its name (`app/staging/key`, a scope `checkout~staging`; with a channel and a backend: `checkout/payments-api@preview~staging`). The published files (`config/flags.json`, `config/content.json`, `config/appconfig.json`) carry the environment of each entry (an entry without one is production) and ingest keeps one list per app **and environment**. Audit rows say `env=<name>` in their detail, and the history endpoints take `?environment=` and show that environment's rows.

**Experiments and layers stay per app.** An experiment names a flag by its key and runs on that flag **in every environment where the flag exists and is on**; the running experiment is attached to each such flag when ingest serves it. Creating an experiment needs the flag key to exist in at least one environment; a flag that a draft or running experiment uses cannot be deleted in any environment, and its variants cannot be changed while the experiment runs, as before. Exposures already carry the environment of the session.

**Copying between environments** is done by the page: it reads the item (or the active configuration document) of this environment and writes it into the other one with the normal PUT or POST (a flag or content item replaces the one with that key there, after asking; a configuration is saved as a new version of that environment, a draft or active as asked). There is no separate copy endpoint.

**The pages** keep working on one micro app at a time (the one picked in the menu) and now also on one environment: the environment picker is at the right of the page header (as on Version Rollout), the heading line says "in {environment}", every call carries `environment`, and the address keeps it when it is not the first environment of the app (`?env=staging`); the New and Edit pages of these items carry it too (`#/flags/new?app=&env=`, `#/flags/edit?app=&env=&key=`). Each page offers **Copy to another environment**: on a flag or content row in its ⋯ menu, and for a configuration in the versions or the active document's actions; it opens a small dialog that asks which environment, says whether it will replace an item that is already there, and then does it. A page for an environment with nothing says so ("Nothing in {environment} yet. Create one, or copy from another environment") instead of an empty table.

### Named configurations (Application Configuration)

An app can have **several named configurations**, like Dynamic Content has several items: for example `checkout-limits`, `shipping` and `ui-theme` next to the one it always had. Each is its own JSON document with **its own versions, active version, history, channels and environments**, and the browser reads all of them. The app's existing document is the configuration named **`default`** (nothing is migrated; `default` is reserved and is what everything that does not name a configuration means). Backend services keep exactly one document each and have no names.

**Names.** `^[a-z0-9][a-z0-9-]{0,39}$`, `default` reserved, at most 20 named configurations per app. A configuration exists as soon as a first version has been saved under its name (as a channel does), and, like versions, is never deleted.

**Scope.** `app[:name][/service][@channel][~env]`, where `:name` and `/service` exclude each other (`checkout:limits@preview~staging` is the `limits` configuration of checkout, in the `preview` channel, in staging; `default` is written with no `:name`). `ValidScope`, `SplitScope` and the channel and environment helpers understand it.

**Query API.** Every App Configuration endpoint takes `?name=` (absent or `default` is the default document; a bad name is a 400; `name` together with `service` is a 400 "a backend service has one configuration"). `POST /v1/app-config/{app}/versions?name=checkout-limits` with the document saves version 1 and so creates the configuration (the "no changes from the version before" refusal does not apply to a first version). `GET /v1/app-config/targets?app=` lists every configuration of the app in the environment and channel: rows `{service, name, version, latest, versions, savedAt, savedBy}`, the browser's `default` first, then the named ones by name, then the backends. `GET /v1/app-config/names?app=&environment=&channel=` lists the names that have a version (any signed-in user; `default` first). The audit and history of a configuration are its own.

**Decisions of the backend.** The limit of 20 counts the named configurations that have a version in the same environment in any channel (the default one is not counted, a new version of an existing name never is, and another environment has its own twenty); the 21st is a 409 "an app has at most 20 named configurations in an environment". `GET /v1/app-config/targets` and `GET /v1/app-config/names` list a name when it has a version in the asked environment **and channel** (so in a channel that has no document of it, it is not listed, though ingest serves its stable document there). Every response about one configuration says its `name` (`GET /v1/app-config`, a version, the activate answer, the targets rows; a version in a list carries `name` too); its audit rows are filed under its own scope (`checkout:limits`, `checkout:limits@preview~staging`) with `name=<n>` after `env=<e>` in the detail, so its history is its own. A service key that asks ingest for `?name=` other than `default`, or for `?names=`, gets a 400 "a backend service has one configuration" (a backend never gets the browser's names), and an app key that passes a service name as `?name=` just gets version 0. `?name=` with an invalid name and `?names=` with anything but `all` are 400s. `?names=all` always carries `configs` (`{}` when there are none), and `?name=` answers with `name` even when it is `default`.

**Ingest and the SDK.** `GET /v1/appconfig?name=checkout-limits` answers with that document (`{version, config, channel, name}`, in the environment and channel asked for, falling back to the stable channel of the same configuration in the same environment; version 0 and `{}` when it does not exist). `GET /v1/appconfig?names=all` answers as without it and adds `configs: { "<name>": {version, config} }` with every named configuration of the app that is active (the same channel fallback for each). The published `appconfig.json` carries the named scopes. The SDK asks with `names=all`, keeps all of them, refreshes them together, and reads one with `journey.config(path, fallback, name?)` (and `journey.forApp(key).config(path, fallback, name?)`): without a name it reads `default`, with a name that does not exist or a path that is not there it gives the fallback, typed like the fallback as before.

**The pages.** `#/app-config?app=` shows **a grid of the app's configurations** whenever it has more than one (named ones, or backends): one row each, the default first ("Browser", *what browsers get*), then the named ones (*browser configuration*) by name, then the backends (*backend*), with the active version, the newest version (*Draft waiting* when it is newer), who saved it and when, and Open (links carry `name` or `service`, `env` and `channel`); a **Find a configuration** box from 8 rows up and 25 rows at a time. The page header has a **New configuration** button (admins, primary) that opens its own page, `#/app-config/new-config?app=&env=&channel=`: a **Name** (the rule above, with the reason when it is not valid), the starter **document** in the same editor as a new version (starting from `{}`), a note, **Create configuration** as the primary button (it saves version 1 and makes it active, like the first version of any configuration), Cancel, a back link "← App Configuration"; then it opens the new configuration's page, `#/app-config/view?app=&name=&made=<name>`, with a "Created {name}." note. The name is checked live (lower case letters, digits and dashes, up to 40; not `default`; not taken; at most 20 per app) and **Create configuration** stays disabled, with the reason beside it, until the name and the document are valid. `#/app-config/view?app=&name=` is one configuration: the heading names it ("Browser configuration of catalog" for `default`, otherwise the name), the tabs, channel bar and environment picker work as before and every call carries `name` (a named configuration's line says "A configuration of catalog, read by browsers"; **New version** and **Edit from this** open `#/app-config/new?app=&name=&base=` and return to the same configuration; **New channel** copies that configuration's stable document; **Copy to…** copies it under the same name). An app with only its default document and no backends still opens straight onto that document, with the same New configuration button in the header.

## The time range control

One component on every page with a time range (Overview, Pages, Heat maps, Issues, an issue, Performance, Releases; Feedback has its own list): a button with a clock icon at the **right edge of the page header**, saying the range in force ("Past 7 days", or the two dates of a custom range). It opens a panel with **Quick ranges** (Past 24 hours, Past 7 days, Past 30 days) on the right and an **Absolute time range** (From and To dates, **Apply time range**, refused when the end is before the start) on the left, and closes on a pick, on Escape or on a click outside. The choice is in the address (`?range=24h|7d|30d|custom&from=&to=`; the page's own default is left out). Components: `RangePicker` (ranges) and `PeriodPicker` (a page's own list, Feedback) in `web/ui/src/components/RangePicker.tsx`; tests use `openRange`, `pickRange` and `rangeButton` from `test/helpers.tsx`.

## Releases of other micro apps on a chart

On the pages whose charts mark releases and that follow the micro app picked in the left menu (**Performance**, **Feedback**; **an issue** uses the app of the issue), a drop-down **Show releases** (with a tag icon, like the environment and time range buttons) sits left of the time range button when one micro app is on screen. It lists the micro apps as check boxes: the app on screen first, badged **current** and ticked from the start (its own releases are marked, as before), then the others. Unticking the current app hides its own release lines. The button says just "Releases" at the default and "Releases: shell + catalog" otherwise; "Only <app>" returns to the default. Each other app ticked adds that app's releases to every chart as **dashed lines in its own colour** (purple for the first, orange for the second), with the version label on a **row of its own above the labels of the app on screen** (one row per app added, so the versions of different apps never write over each other; the chart makes room above its plot). A line is nudged a little sideways so a release two apps share is still seen twice. Hovering a version still opens its release notes (the popover names the app); the legend lists "catalog releases" and so on. The choice is in the address: no `rel` is the default (only the current app); once `rel` is there it is the whole list (`?rel=shell,catalog,checkout`, the current app included), and `rel=-` means none. With all micro apps on screen the drop-down is not shown, since every release is marked already. Micro apps ship on their own, so each reports **its own version** in the `appRelease` attribute of its `route_change` events (checkout `3.4.0`), next to the release of the whole site on `session.start`. `GET /v1/app-releases?from=&to=` (any signed-in user, at most 400 days) answers `{"apps":{"checkout":[{"release":"3.4.0","firstSeen":…}]}}`: for each micro app the versions first seen in the period, oldest first, leaving out the oldest version the app ever reported (it was running before capture began). The charts mark these for the app on screen too, in place of the releases of the whole site; an app that reports no `appRelease` falls back to the site's releases and cannot be added. Overview and the Releases page do not have it: Overview shows every app, and the Releases chart is the adoption of the releases of one set. Components: `ReleaseOverlayPicker`, `useReleaseOverlay`, `OverlayLegend` (`components/ReleaseOverlay.tsx`), `lib/overlay.ts`, and the `extra` prop of `ReleaseMarkers`.

## CSAT, CES and task completion (more feedback, next to NPS)

Three more questions a micro app can ask, recorded as `ui` events like `feedback.nps`. Ingest keeps only the attributes below (`services/internal/scrub/feedback.go`); any other value drops the attribute, and a bad `score`, `task` or `outcome` drops the event. A `comment` is cut to 500 characters and masked (emails, runs of 5+ digits) in the browser and again by ingest.

| Event | Attributes | Meaning |
|---|---|---|
| `feedback.csat` | `score` whole 1..5, `subject?`, `comment?` | **Customer satisfaction**: "How satisfied were you with ...?" 1 very unsatisfied, 5 very satisfied. CSAT = % of answers that are 4 or 5. |
| `feedback.ces` | `score` whole 1..7, `task?`, `comment?` | **Customer effort**: "It was easy to ..." 1 strongly disagree, 7 strongly agree. Shown as the average (higher = easier) and the % easy (5 to 7). |
| `feedback.task` | `task` id, `outcome` `completed` \| `partial` \| `failed`, `durationMs?` (0..3,600,000), `comment?` | **Task completion**: whether the visitor could do what they came to do (checkout, find a product ...). Completion rate = completed / all. |

`subject` and `task` are short ids: `^[a-z0-9][a-z0-9._-]{0,63}$`.

SDK: `journey.feedback.csat(score, { subject, comment })`, `.ces(score, { task, comment })`, `.task(task, outcome, { durationMs, comment })` (each returns false and records nothing for an invalid value), and `journey.feedback.prompt({ kind: 'csat' | 'ces' | 'task' | 'nps' })` for the small survey (default `nps`; its question, scale and labels follow the kind; the answered / closed memory is kept per kind).

API: `GET /v1/feedback/surveys?from=&to=&bucket=day|month&app=` (same checks as `GET /v1/feedback`; open to every signed-in user: it holds numbers only, no comments):

```json
{ "from": 0, "to": 0, "bucket": "day",
  "csat":  { "responses": 0, "average": 0, "satisfied": 0, "csat": 0, "scores": [0,0,0,0,0],
             "series": [{ "at": 0, "responses": 0, "satisfied": 0, "average": 0 }] },
  "ces":   { "responses": 0, "average": 0, "easy": 0, "easyRate": 0, "scores": [0,0,0,0,0,0,0],
             "series": [{ "at": 0, "responses": 0, "easy": 0, "average": 0 }] },
  "tasks": { "responses": 0, "completed": 0, "partial": 0, "failed": 0, "completionRate": 0, "avgMs": 0,
             "series": [{ "at": 0, "responses": 0, "completed": 0 }],
             "byTask": [{ "task": "checkout", "responses": 0, "completed": 0, "partial": 0, "failed": 0, "completionRate": 0, "avgMs": 0 }] } }
```
`scores[i]` counts score `i + 1`. Averages and rates have one decimal and are 0 when there are no answers; `series` has one point for every day or month of the period (empty where nobody answered, as in `GET /v1/feedback`); `avgMs` is the mean `durationMs` of completed tasks that have one (0 if none); `byTask` is the 20 busiest tasks, most answers first.

The Feedback page (`#/feedback`) has four tabs, **NPS** (as before), **CSAT**, **CES** and **Task completion**, kept in `?tab=` (`csat`, `ces`, `tasks`; NPS is the default and leaves the address clean). The time range, the "Show releases" drop-down and the micro app picked in the menu apply to all four. Each tab has tiles, a chart over time with the releases marked, the spread of the scores (CSAT, CES), and for Task completion a **By task** table. The comments grid stays on the NPS tab (the comments of the other questions are kept but not shown yet).

## Environments

A micro app can run in several environments (production, staging, qa, dev …). Every event says which one it came from, and a page shows **one environment of each micro app at a time**.

- **Where an event gets it.** Browser events carry `environment` (the SDK stamps the `environment` option of `initJourney` on every event; one event can say another, for a micro app that runs somewhere else). Backend spans carry it as the OpenTelemetry resource attribute `deployment.environment.name` (or `deployment.environment`). Ingest lower-cases it and keeps it only when it is a short plain name (`[a-z0-9._-]`, at most 32; otherwise it is dropped, so free text never reaches a query). The indexer writes it to the `environment` column of `events` and adds `"app:environment"` to `envs` of the session in Mongo.
- **The order.** Journey configuration has an **Environments** section, per micro app: it shows only the app picked in the left menu (the first when all are shown), with the list of its environments (the app is named by the menu, not repeated in the section) from production (the highest) down to the lowest, moved with a row's ⋯ menu (Move up, Move down; admins; saved at once), extended with "Add environment" for one that has not reported yet, and a name no data has come from (a typo) can be removed from the same menu, after asking. `GET /v1/settings/environments` (any signed-in user) answers `{"apps":{"checkout":{"environments":["production","staging","dev"],"saved":["production"],"seen":["production","staging","dev"]}},"canEdit":true}`: `environments` is the saved order followed by the environments seen in the data (last 400 days), the ones nobody ranked from the highest to the lowest by name (production, then pre-production and staging, then qa and test, then dev, then local); `saved` is what an admin saved, `seen` the ones the data shows (only a name outside `seen` can be removed). `PUT /v1/settings/environments/{app}` with `{"environments":["staging","production"]}` (admins only, at most 12, each a plain name, none twice; audited as `settings.environments`) saves the order and answers like the GET.
- **What a page shows.** The **Environment** drop-down sits at the top right, **left of the time range** (it is part of `RangePicker` and `PeriodPicker`, so every page with a time range has it). With one micro app on screen it lists that app's environments, the highest first (marked "highest"); with all micro apps it has one line per app, since each is in an environment of its own, and the button says the name when they are all the same and "per app" when not. Until someone picks, each app is in its highest environment. The pick is kept per app in the browser (`journey.env`), and is dropped when the environment is no longer in the list. Only one environment of an app can be shown at a time. Changing it loads the page again; the button is not shown when no app reports an environment.
- **How a call is narrowed.** The UI adds `env=checkout:staging,shell:production` to the calls computed from events (overview, pages, heatmap, issues, performance, feedback, releases, app-releases; not settings, configuration or one session's own events). The query API turns it into a ClickHouse table filter for the call (`additional_table_filters` on `journey.events`), so every read of the events, sub-queries and joins included, is narrowed the same way: an app with a pick keeps only that environment **and the events that never said one** (older data is not hidden); an app without a pick is not narrowed. Names that are not plain are dropped. `GET /v1/sessions` also takes `env`: a session is in when one of its apps ran in the environment picked for it (sessions without `envs` stay in).
- **Demo data.** The seed (`integration/seed.mjs`) puts the existing sessions in production and adds about 15% staging, 6% dev and 4% qa sessions (qa only exists for catalog; shell and checkout run a qa session in staging). The lower environments run newer versions than production (staging checkout 3.5.1 against 3.4.0 in production, site release 2.5.0 against 2.4.2), are quieter and fail more often. Components: `EnvProvider`, `useEnvironments` (`lib/environments.tsx`), `EnvPicker` (`components/EnvPicker.tsx`), `EnvironmentsConfig` (`components/EnvironmentsConfig.tsx`).

**Detail pages and the pickers.** A detail page (a session, an issue, a release, an experiment, one app configuration, one page) belongs to the micro app and the environment that were shown. When the person picks another micro app in the menu, or another environment, the UI moves them back to the list the detail opened from (`DETAIL_PARENT` in `web/ui/src/lib/route.ts`), which then shows the new choice.

**Session details panel (Breadcrumbs, Console, Network, Backend).** The panel is never shorter than 460px, so a session with few calls or spans (and its flyout) is still readable. A button at the right of the tab bar (vertical arrows, `aria-pressed`, "Make the session details taller") gives the panel the height of the screen, scrolls it into view and lets its lists use the room; the same button ("… shorter") puts it back. The Network call and Event envelope flyouts keep only their Close button (✕ or Escape).
