# Journey web (SDK + UI)

pnpm workspace. Contracts: [../docs/contracts.md](../docs/contracts.md).

- `sdk/` `@journey/sdk`: browser SDK (rrweb replay, nav/error/http events, masked by default).
- `ui/` `@journey/ui`: React + Vite Journey UI (search, journey steps, timeline, replay).
- `demo/` `@journey/demo`: the Maple Market **shell**: sign-in, header, Journey, and the loader of the micro frontends (which version each visitor gets comes from Journey's Version rollout).
- `apps/catalog`, `apps/checkout`: the demo's **micro frontends**, one folder per version under `src/` and a `versions.json`; `apps/build.mjs` builds every version into `demo/public/mfe/<app>/<version>/` (a Module Federation remote each) and writes the manifest. `apps/contract` has the types they share with the shell.

```
pnpm install
pnpm dev:mock          # UI on fixture data, no backend; use the demo sign-in buttons
pnpm typecheck && pnpm test && pnpm build
node apps/build.mjs    # the demo's micro frontends (scripts/up.sh does it)
VITE_QUERY_API_URL=http://localhost:8081 pnpm --filter @journey/ui dev   # real query API
```

## SDK in a Module Federation host
```ts
import { initJourney } from '@journey/sdk';
const journey = initJourney({ ingestUrl, appKey: 'key-shell', getToken: () => auth.accessToken });
// remotes: getJourney()?.forApp('key-claims').track({ type: 'ui', name: 'open_claim' })
```
Share `@journey/sdk` and `rrweb` as singletons in the federation config. `initJourney` is also idempotent
across duplicated bundles (guarded by a `Symbol.for` global). Attach `journey.headers()` to your own
backend calls (fetch is patched automatically for same-origin and `propagateTo` targets).

### Which version of a micro app to run (Version rollout)
```ts
// after sign-in, in the shell
const r = await journey.forApp('key-catalog').release();
// r = { app: 'catalog', version: '1.2.0', channel: 'preview', reason: 'user', config: {...}, requestHeaders: { 'X-Release': 'preview' }, source: 'network' }
mount(r.version || newestBuilt);   // an empty version means "the app's own newest"
```
Journey decides (App Management > Version rollout): a default, named users and a percentage, per app and environment. The SDK asks once, keeps the
answer for its `ttl` (no call on most page loads), waits at most 1.5 s, falls back to the last answer or to `stable`, and keeps the release fixed for the
session. The channel's configuration can carry `journey.requestHeaders` (`X-Release: preview`): the SDK adds them to that micro app's backend calls so a
gateway can send them to a preview (or any other) backend. The session's metadata records `<app>_release_version` and `<app>_release_channel`. See `docs/contracts.md`.

**Environments.** Flags, dynamic content and application configuration are kept per environment. The `environment` option of `initJourney` (`production`, `staging`, `local` …) is sent on the three calls that fetch them (`/v1/flags`, `/v1/content`, `/v1/appconfig`, and the channel configuration that `release()` reads), so an app only gets what was defined for its own environment; an SDK with no `environment` sends nothing and gets production's. An environment with nothing defined gets nothing.

**Named configurations.** An app can have several named application configurations next to its own document (`default`), each with versions of its own, set up in App Management > App Configuration. The SDK downloads all of them in one call (`GET /v1/appconfig?names=all`, with the `environment`), refreshes them together and reads one by name:

```ts
journey.config('cart.maxItems', 10);              // the default document
journey.config('freeFrom', 50, 'shipping');       // the configuration called "shipping"
journey.forApp(KEYS.catalog).config('pageSize', 12, 'search'); // another micro app's
```

Without a name (or with `default`) it reads the app's own document; a name that does not exist, a path that is not there, or a value of another kind than the fallback gives the fallback. `configAll(appKey?, name?)` and `configVersion(appKey?, name?)` take the name too (on `forApp(key)`: `configAll(name?)`). The third argument of `journey.config` used to be an app key; use `journey.forApp(appKey).config(...)` for that.
