import type { Feedback } from './feedback';
import type { ContentItem } from './content';
import type { Release } from './release';
import type { RecordFn } from './recorder';
export type EventType = 'nav' | 'ui' | 'trace' | 'metric' | 'error' | 'log';
export type Severity = 'info' | 'warn' | 'error';

/**
 * An event as sent by the browser. `app` is deliberately absent: the ingest service derives it
 * from the app key, never from the body (docs/contracts.md).
 */
export interface ClientEvent {
  ts?: number;
  type: EventType;
  name: string;
  severity?: Severity;
  traceId?: string;
  spanId?: string;
  durationMs?: number;
  /** Where the app runs. Left out, it is the `environment` option of `initJourney`; set it for a micro app that runs somewhere else. */
  environment?: string;
  attrs?: Record<string, unknown>;
}

export interface WireEvent extends ClientEvent {
  ts: number;
}

export type TokenProvider = () => string | undefined | Promise<string | undefined>;

export interface JourneyOptions {
  /** Base URL of the ingest service, e.g. https://ingest.example.com (no trailing slash needed). */
  ingestUrl: string;
  /** Key that identifies the (host) app to ingest. Sent as `X-Journey-Key`. */
  appKey: string;
  /** Optional label added to events as `attrs.clientApp`. Ingest still decides the real app name. */
  appName?: string;
  /** Returns the user's OAuth token. Called for every request. */
  getToken: TokenProvider;
  /** The version of your app that is running, such as `2.4.1` or a git sha. Sent with the session and with every error, like Sentry's release. */
  release?: string;
  /** Where it runs: `production`, `staging`, `local`. Sent on every event (the `environment` field), so Journey can show one environment of an app at a time. */
  environment?: string;
  /** Build or variant of the release (a build number, `canary`). */
  dist?: string;
  /** Reuse an existing session id (default: minted once per browser session). */
  sessionId?: string;
  /** Mask all form inputs in the recording. Default true. */
  maskAllInputs?: boolean;
  /** CSS selector of elements whose text is masked. Default `*` (everything). */
  maskTextSelector?: string;
  /** CSS selector of elements that are not recorded at all. */
  blockSelector?: string;
  /** Fraction of sessions whose replay is recorded (0..1). Sessions that hit an error are always kept. Default 1. */
  sampleRate?: number;
  /**
   * Follow the capture switch an admin sets in Journey (Administration > Journey configuration). When capture is switched off
   * for the app the SDK stops recording and sending, drops what it has queued, and starts again when it is switched back on.
   * It learns this from ingest's answers and by asking every `configPollMs`. Default true.
   */
  remoteConfig?: boolean;
  /** How often to ask whether capture is on, in ms. Default 60 000. */
  configPollMs?: number;
  /** The visitor's language for dynamic content, such as `fr-CA`. Default: the browser's. */
  locale?: string;
  /** Record replay at all. Default true. */
  record?: boolean;
  /**
   * Chooses the build of rrweb that records the page, so a new version can be tried on some people first (Version rollout). Return its `record` function;
   * return nothing, or fail, and the rrweb bundled with the SDK records instead. It runs once, when recording starts.
   */
  loadRecorder?: () => Promise<RecordFn | undefined>;
  flushIntervalMs?: number;
  maxBatchEvents?: number;
  /** Gzip request bodies when CompressionStream is available. Default true. */
  gzip?: boolean;
  /** Extra origins (or patterns) that should receive session headers on fetch. Same-origin always does. */
  propagateTo?: Array<string | RegExp>;
  /** Map a request/route path to another app key, for micro apps with their own key. */
  resolveAppKey?: (path: string) => string | undefined;
  trackNavigation?: boolean;
  trackErrors?: boolean;
  trackClicks?: boolean;
  /** How far down each page people scroll (`scroll.depth`), for scroll maps. Default true. */
  trackScroll?: boolean;
  /** Which form field changed and its type (never the value). Default true. */
  trackInputs?: boolean;
  /**
   * Console output as `log` events. Default FALSE: console messages are free text and often contain sensitive data.
   * Enable only for apps that keep sensitive data out of their logs.
   */
  trackConsole?: boolean;
  /** Page timings, web vitals and long tasks as `metric` events. Default true. */
  trackVitals?: boolean;
  /** One `session.start` event with browser, system and screen facts. Default true. */
  trackSessionInfo?: boolean;
  instrumentFetch?: boolean;
  /**
   * Copy JSON request and response bodies (sensitive keys masked, 2000 characters each) into `http.request` events, so the
   * Network tab can show Payload and Response. Default FALSE: bodies can hold patient data. `true` = every call;
   * a list = only URLs that start with / match. Headers are always limited to a safe allow-list.
   */
  captureBodies?: boolean | Array<string | RegExp>;
  /** Extra JSON keys to mask in captured bodies (a RegExp tested against each key), added to the built-in list. */
  redactKeys?: RegExp;
  debug?: boolean;
}

export interface AppChannel {
  /** A value of this micro app's active configuration (of the named one with `name`). See `JourneyInstance.config`. */
  config<T extends string | number | boolean | object>(path: string, fallback: T, name?: string): T;
  configAll(name?: string): Record<string, unknown>;
  configVersion(name?: string): number;
  configReady(): Promise<void>;
  /** The text of a content item of this micro app. See `JourneyInstance.content`. */
  content(key: string, fallback?: string): string;
  contentItem(key: string): ContentItem | undefined;
  contentReady(): Promise<void>;
  /** The variant of a flag of this micro app. See `JourneyInstance.flag`. */
  flag(key: string, fallback?: string): string;
  /** Resolves when this micro app's flags have been downloaded (or could not be). */
  flagsReady(): Promise<void>;
  /** Emit an event attributed to this micro app's key. */
  track(event: ClientEvent): void;
  /** NPS feedback attributed to this micro app. See `JourneyInstance.feedback`. */
  feedback: Feedback;
  /** Which release of this micro app the signed-in person gets. See `JourneyInstance.release`. */
  release(): Promise<Release>;
}

export interface JourneyInstance {
  readonly sessionId: string;
  /** Emit an event (host key unless `appKey` is given). */
  track(event: ClientEvent, appKey?: string): void;
  /** Channel for a micro app that has its own key. */
  forApp(appKey: string): AppChannel;
  /** Headers to attach to your own backend calls so traces join this session. */
  headers(existing?: HeadersInit): Record<string, string>;
  /** Short facts about the session for the header (for example `{ plan: 'pro' }`). Up to 10 keys; never sensitive data. */
  setMetadata(meta: Record<string, string | number | boolean>): void;
  /**
   * The variant of a feature flag for this session, such as `'green'`. Until the settings have been downloaded (and for a flag that does not
   * exist or is off) it is `fallback`. The first time a session is given a variant by a flag that is on, an exposure is recorded
   * (`flag.exposure`), which is what experiments count. Flags belong to a micro app: pass its key as `appKey`, or use `forApp(appKey).flag`.
   */
  flag(key: string, fallback?: string, appKey?: string): string;
  /** Resolves when the flags of the host app (or of the micro app with `appKey`) have been downloaded (or could not be). */
  flagsReady(appKey?: string): Promise<void>;
  /** Called whenever the flag settings change (they are re-read every `configPollMs`). Returns a function that stops listening. */
  onFlags(cb: () => void): () => void;
  /**
   * Dynamic content: the text of the item `key` that is live now, in the visitor's language (`locale` option, default the browser's), or
   * `fallback` (default empty) until the content has been downloaded or when there is none. Show it as text, never as HTML.
   */
  content(key: string, fallback?: string, appKey?: string): string;
  /** The whole item (type, text, severity) for a banner or notification, or undefined. */
  contentItem(key: string, appKey?: string): ContentItem | undefined;
  /** Resolves when the content of the host app (or of the micro app with `appKey`) has been downloaded (or could not be). */
  contentReady(appKey?: string): Promise<void>;
  /** Called whenever the content changes (re-read every `configPollMs`, and items go live or end by their schedule). Returns a function that stops listening. */
  onContent(cb: () => void): () => void;
  /**
   * A value of the application configuration kept in Journey, by its path in the JSON document (`cart.maxItems`, `shipping.tiers[0].min`): the value,
   * or `fallback` until the configuration has been downloaded, when there is no such element, or when it is not the same kind as the fallback (so a wrong
   * edit cannot break the app). Always the **active version**. Never store secrets there: it goes to every browser.
   *
   * An app can have several **named configurations** (`checkout-limits`, `shipping` ...), each with its own versions: `config('freeFrom', 50, 'shipping')` reads
   * from the one called `shipping`. Without a name (or with `default`) it reads the app's own document. A name that does not exist gives the fallback. All of
   * them are downloaded together. For another micro app use `forApp(appKey).config(path, fallback, name?)`.
   */
  config<T extends string | number | boolean | object>(path: string, fallback: T, name?: string): T;
  /** The whole active configuration document of the app, or of the named configuration `name` (an empty object until it has been downloaded). */
  configAll(appKey?: string, name?: string): Record<string, unknown>;
  /** The number of the active version (0 when none, or before it has been downloaded); of the named configuration `name` when given. */
  configVersion(appKey?: string, name?: string): number;
  /** Resolves when the configuration of the host app (or of the micro app with `appKey`) has been downloaded (or could not be). */
  configReady(appKey?: string): Promise<void>;
  /** Called whenever the active configuration changes (a new version was made active; re-read every `configPollMs`). Returns a function that stops listening. */
  onConfig(cb: () => void): () => void;
  /**
   * More feedback: `feedback.csat(1..5, { subject, comment })` (satisfaction), `feedback.ces(1..7, { task, comment })` (effort) and `feedback.task(task, 'completed' | 'partial' | 'failed', { durationMs })`
   * (task completion); `feedback.prompt({ kind: 'csat' | 'ces' | 'task' })` shows the small survey for each.
   * Feedback (NPS): `feedback.nps(score, { comment })` records an answer to "how likely are you to recommend us?" (0 to 10), and `feedback.prompt()` shows a
   * small survey that records it, at most once every 90 days per visitor. Answers appear on the Feedback page by day, month and release.
   */
  feedback: Feedback;
  /**
   * Which release of a micro app the signed-in person gets (Version rollout): the `version` to run (empty = the app's newest), the `channel` (stable, green …)
   * and that channel's `config`, with `requestHeaders` the SDK adds to your backend calls. Call it after sign-in. It answers from the cache while the answer is
   * still valid, waits at most 1.5 s for Journey otherwise, and falls back to the last answer or to `stable`, so it never holds the app up. The release is fixed for
   * the session. The session's metadata gets `release_version` and `release_channel` (`<app>_release_version` for a micro app with its own key).
   */
  release(appKey?: string): Promise<Release>;
  isRecording(): boolean;
  flush(): Promise<void>;
  /** Flush, stop recording and forget the session id, so the next `initJourney` starts a new session (sign-out). */
  endSession(): Promise<void>;
  stop(): void;
}
