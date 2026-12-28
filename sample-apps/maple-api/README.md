# maple-api

Sample Spring Boot backend for the Journey demo (the "Maple Market" shop in `web/demo`). It shows how a backend sends
telemetry to Journey: OpenTelemetry spans, continued from the browser's trace and tagged with the Journey session.

One jar, three roles, each its own process with its own OpenTelemetry service name (like separate micro-app backends):

| Role (`--spring.profiles.active=`) | Port | Service name | Endpoints | Journey app key |
|---|---|---|---|---|
| `catalog` | 5191 | `catalog-api` | `GET /api/products`, `GET /api/recommendations` | `key-catalog` |
| `checkout` | 5192 | `checkout-api` | `POST /api/cart`, `POST /api/checkout` (`?fail=1` forces a 503; otherwise ~12% fail) | `key-checkout` |
| `auth` | 5193 | `auth-api` | `POST /api/login` (any username, no password; demo only), `POST /api/journey/login` (the same for the Journey UI: eight hours, and `admin` gets `journey_admin`),  (only the user `admin`) | none (no spans exported) |

## How it reaches Journey

```
browser SDK --fetch + traceparent + X-Journey-Session + baggage--> this service
this service --OTLP/HTTP protobuf, gzip, X-Journey-Key--> Journey ingest /v1/otlp/v1/traces
```

- `SessionFilter` reads the session id from `X-Journey-Session` (or the `baggage` header), tags the request's server span
  with `journey.session_id`, and adds `http.method`, `http.route`, `http.status_code`. A 5xx marks the span as an error.
- `SpanNaming` names server spans `POST /api/checkout`, which is how Journey lists them and pairs them with the
  browser's call (by trace id). The query string is never part of a name or attribute.
- `Telemetry` creates child spans (database, cache, payments, ...) that carry the session too. They nest like real work: `run(...)` wraps work in a span, and spans started inside it become its children (for example `inventory.reserve` > `db.query stock`, `payments.authorize` > `POST demo-pay`, a CLIENT span for the call to the provider). `TracingTest` checks the parent of each span.
- `TelemetryConfig` registers the W3C trace-context and baggage propagators (Spring Boot's default ended up as a no-op)
  and exports finished spans every 500 ms.
- Ingest maps `service.name` to a micro app (`SERVICE_APPS=catalog-api=catalog,checkout-api=checkout`), so spans appear
  under the app and keep the real service name in `attrs.service`.

## Run and test

```sh
mvn test                      # 8 tests: tracing, session tagging, protobuf export format, sign-in token
mvn -DskipTests package
java -jar target/maple-api-0.1.0.jar --spring.profiles.active=catalog
```

`integration/stack.sh` builds the jar and starts all three roles next to the Journey services. Settings are in
`application.yml` (`JOURNEY_INGEST_URL`, `JOURNEY_KEY_CATALOG`, `JOURNEY_KEY_CHECKOUT`, `JWT_HS256_SECRET`).

## Using this in a real service

Copy the three ideas, not the demo endpoints: continue the incoming `traceparent`, tag spans with the session id, and
name server spans `METHOD /path`. In production run an OpenTelemetry Collector next to the service and export to ingest
from there, with the micro app's key as the `X-Journey-Key` header.

## Deployment details on every trace

`application.yml` sets OpenTelemetry resource attributes (`management.opentelemetry.resource-attributes`): service version
(the release), environment, container name and image, host, runtime and git revision. Set `MAPLE_RELEASE`, `MAPLE_ENV`,
`CONTAINER_NAME`, `CONTAINER_IMAGE`, `GIT_SHA` and `HOSTNAME` in the deployment. Journey ingest keeps an allow-list of these
on each request span, and the Backend tab shows them as a "Service" block.

## Which version of each micro frontend

Not decided here. Maple Market's shell asks Journey (`journey.forApp(<key>).release()`, see `docs/architecture.md`), whose Version rollout rules say which version and channel each signed-in person gets. This service only signs the demo's tokens (`/api/login`, `/api/journey/login`).
