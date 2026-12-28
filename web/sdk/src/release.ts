/**
 * Which release of a micro app this signed-in person gets: a version of the app, and the channel (stable, green, canary …) whose application
 * configuration goes with it. Journey decides it on the server (Version rollout); the SDK asks once the person is signed in, keeps the answer for the
 * `ttl` the server gives (so most page loads make no call), never lets it change in the middle of a session, and never lets a slow or missing answer
 * hold the app up: after 1.5 s it uses the last answer it has, or falls back to the stable channel and the app's own newest version.
 *
 * The channel's configuration can carry `journey.requestHeaders` (for example `X-Release: green`): the SDK adds them to the calls it already
 * decorates with the session headers, so a gateway can send those calls to a blue or green backend.
 */
export interface Release {
  /** The micro app's name as Journey knows it (empty when no answer was had). */
  app: string;
  environment: string;
  /** The version of the micro app to run; empty means the app's own newest. */
  version: string;
  /** The channel: `stable` unless a rule says otherwise. */
  channel: string;
  /** Why: `user` (named), `percent` (inside the share), `default`. */
  reason: string;
  /** The channel's active application configuration document. */
  config: Record<string, unknown>;
  /** `config.journey.requestHeaders`, checked again here. */
  requestHeaders: Record<string, string>;
  /** `network` (just asked), `cache` (the last answer, still valid or the network could not be reached) or `default` (nothing to go on). */
  source: 'network' | 'cache' | 'default';
}

/** What is kept between page loads. */
interface Stored {
  app: string;
  at: number;
  ttl: number;
  version: string;
  channel: string;
  reason: string;
  config: Record<string, unknown>;
}

export const RELEASE_TIMEOUT_MS = 1500;
const DEFAULT_TTL_S = 300;
const HEADER_NAME = /^X-[A-Za-z0-9-]{1,40}$/;
const HEADER_VALUE = /^[\x20-\x7e]{0,100}$/;

/** `journey.requestHeaders` of a configuration document, keeping only what is safe to add to a request: X- names (never X-Journey-), plain text values, at most 5. */
export function requestHeadersOf(config: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const j = config && typeof config === 'object' ? (config as Record<string, unknown>).journey : undefined;
  const hs = j && typeof j === 'object' ? (j as Record<string, unknown>).requestHeaders : undefined;
  if (!hs || typeof hs !== 'object' || Array.isArray(hs)) return out;
  for (const [name, value] of Object.entries(hs as Record<string, unknown>)) {
    if (Object.keys(out).length >= 5) break;
    if (!HEADER_NAME.test(name) || name.toLowerCase().startsWith('x-journey-') || typeof value !== 'string' || !HEADER_VALUE.test(value)) continue;
    out[name] = value;
  }
  return out;
}

function fnv(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, '0');
}

/** A short hash of who the token is for (its `sub`), so the cache is per person without keeping a name in a key. */
export function personKey(token: string): string {
  try {
    const part = token.split('.')[1] ?? '';
    const json = atob(part.replace(/-/g, '+').replace(/_/g, '/'));
    const sub = (JSON.parse(json) as { sub?: unknown }).sub;
    return fnv(typeof sub === 'string' && sub ? sub : token);
  } catch {
    return fnv(token);
  }
}

function localStore(): Storage | undefined {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : undefined;
  } catch {
    return undefined;
  }
}

const SESSION_PREFIX = 'journey.release.session.';
const CACHE_PREFIX = 'journey.release.';

/** Forget what was fixed for the session (sign-out). */
export function clearReleases(storage: Storage | undefined): void {
  try {
    if (!storage) return;
    for (const k of Object.keys(storage)) if (k.startsWith(SESSION_PREFIX)) storage.removeItem(k);
  } catch {
    /* ignore */
  }
}

export interface ResolveDeps {
  appKey: string;
  environment?: string;
  getToken: () => string | undefined | Promise<string | undefined>;
  /** GET a JSON answer from ingest with the app key (and the bearer token when asked); undefined on any failure. */
  getJson: (path: string, appKey: string, o: { token?: string; signal?: AbortSignal }) => Promise<unknown | undefined>;
  session: Storage | undefined;
  now?: () => number;
  timeoutMs?: number;
}

const FALLBACK = (environment: string, source: Release['source'] = 'default'): Release => ({
  app: '',
  environment,
  version: '',
  channel: 'stable',
  reason: 'default',
  config: {},
  requestHeaders: {},
  source,
});

/** Resolve the release for the app of `deps.appKey`. Never throws, never takes longer than the timeout plus the time to read the cache. */
export async function resolveRelease(deps: ResolveDeps): Promise<Release> {
  const env = deps.environment || 'production';
  const now = deps.now ?? Date.now;
  let token: string | undefined;
  try {
    token = await deps.getToken();
  } catch {
    token = undefined;
  }
  // Nobody is signed in: there is nobody to target, so the app's own newest version on stable. Nothing is kept, so signing in later asks properly.
  if (!token) return FALLBACK(env);

  const person = personKey(token);
  const sessionKey = `${SESSION_PREFIX}${deps.appKey}.${env}.${person}`;
  const cacheKey = `${CACHE_PREFIX}${deps.appKey}.${env}.${person}`;
  try {
    const fixed = deps.session?.getItem(sessionKey);
    if (fixed) return JSON.parse(fixed) as Release; // decided once for this session: it does not change in the middle of it
  } catch {
    /* ignore */
  }

  const local = localStore();
  let stored: Stored | undefined;
  try {
    const raw = local?.getItem(cacheKey);
    if (raw) stored = JSON.parse(raw) as Stored;
  } catch {
    stored = undefined;
  }
  const fromStored = (s: Stored, source: Release['source']): Release => ({
    app: s.app ?? '',
    environment: env,
    version: s.version,
    channel: s.channel,
    reason: s.reason,
    config: s.config,
    requestHeaders: requestHeadersOf(s.config),
    source,
  });

  let release: Release;
  if (stored && now() - stored.at < stored.ttl * 1000) {
    release = fromStored(stored, 'cache');
  } else {
    const fresh = await ask(deps, env, token, now);
    if (fresh) {
      try {
        local?.setItem(cacheKey, JSON.stringify(fresh.stored));
      } catch {
        /* ignore */
      }
      release = fresh.release;
    } else {
      release = stored ? fromStored(stored, 'cache') : FALLBACK(env);
    }
  }
  try {
    deps.session?.setItem(sessionKey, JSON.stringify(release));
  } catch {
    /* ignore */
  }
  return release;
}

/** Ask Journey for the person's release and for that channel's configuration, within the timeout. Either failing is a failure: a release is only used together with its own configuration. */
async function ask(deps: ResolveDeps, env: string, token: string, now: () => number): Promise<{ release: Release; stored: Stored } | undefined> {
  const ctl = typeof AbortController !== 'undefined' ? new AbortController() : undefined;
  const timer = ctl ? setTimeout(() => ctl.abort(), deps.timeoutMs ?? RELEASE_TIMEOUT_MS) : undefined;
  try {
    const run = async (): Promise<{ release: Release; stored: Stored } | undefined> => {
      const a = (await deps.getJson(`/v1/release?environment=${encodeURIComponent(env)}`, deps.appKey, { token, signal: ctl?.signal })) as
        | { app?: unknown; version?: unknown; channel?: unknown; reason?: unknown; ttl?: unknown }
        | undefined;
      if (!a || typeof a.channel !== 'string' || typeof a.version !== 'string') return undefined;
      const c = (await deps.getJson(`/v1/appconfig?channel=${encodeURIComponent(a.channel)}${deps.environment ? `&environment=${encodeURIComponent(deps.environment)}` : ''}`, deps.appKey, { signal: ctl?.signal })) as
        | { config?: unknown }
        | undefined;
      if (!c || !c.config || typeof c.config !== 'object' || Array.isArray(c.config)) return undefined;
      const config = c.config as Record<string, unknown>;
      const ttl = typeof a.ttl === 'number' && a.ttl > 0 ? a.ttl : DEFAULT_TTL_S;
      const reason = typeof a.reason === 'string' ? a.reason : 'default';
      const app = typeof a.app === 'string' ? a.app : '';
      return {
        release: { app, environment: env, version: a.version, channel: a.channel, reason, config, requestHeaders: requestHeadersOf(config), source: 'network' },
        stored: { app, at: now(), ttl, version: a.version, channel: a.channel, reason, config },
      };
    };
    // the timeout also covers a getJson that ignores the signal
    return await Promise.race([run(), new Promise<undefined>((r) => ctl?.signal.addEventListener('abort', () => r(undefined)))]);
  } catch {
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
