import { createFeedback } from './feedback';
import { Batcher, splitBySize } from './batcher';
import { instrumentFetch, trackClicks, trackErrors, trackNavigation } from './instrument';
import { Recorder } from './recorder';
import { FetchTracker, measureRouteLoad } from './routeload';
import { cleanMetadata, describeClient, trackConsole, trackInputs, trackScroll, trackVitals, type ScrollTracker } from './telemetry';
import { ReplaySampler } from './sampling';
import { scrubAttrs, scrubUrl } from './scrub';
import { clearSession, getOrCreateSessionId, nextReplaySeq, safeSessionStorage, sessionHeaders } from './session';
import { Transport } from './transport';
import { configOf, getPath, valueOf, type AppConfigState } from './appconfig';
import { pick as pickContent, status as statusOf, type ContentItem } from './content';
import { evaluate, type LiveFlag } from './flags';
import { resolveRelease, type Release } from './release';
import type { AppChannel, ClientEvent, JourneyInstance, JourneyOptions, WireEvent } from './types';

const GLOBAL_KEY = Symbol.for('journey.sdk.instance');
export const SDK_VERSION = '0.1.0'; // keep in step with package.json
const MAX_REPLAY_BYTES = 7_500_000; // ingest rejects > 8 MiB decoded (large DOM snapshots compress well)
const MAX_EVENTS_BYTES = 450_000; // ingest rejects > 512 KiB

/** Where the visitor came from, as an origin only: the path and query can carry identifiers. */
function referrerOrigin(): string | undefined {
  try {
    return document.referrer ? new URL(document.referrer).origin : undefined;
  } catch {
    return undefined;
  }
}

function definedOnly<T extends object>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}

type G = typeof globalThis & { [GLOBAL_KEY]?: JourneyInstance };

/** The instance created by the host shell, if any. Micro apps call this instead of initJourney. */
export function getJourney(): JourneyInstance | undefined {
  return (globalThis as G)[GLOBAL_KEY];
}

/**
 * Start Journey. Idempotent: calling it again (for example from a Module Federation remote that
 * bundled its own copy) returns the existing instance, so there is one recorder per page.
 */
export function initJourney(options: JourneyOptions): JourneyInstance {
  const existing = getJourney();
  if (existing) return existing;

  const o = {
    maskAllInputs: true,
    maskTextSelector: '*',
    sampleRate: 1,
    record: true,
    flushIntervalMs: 5000,
    maxBatchEvents: 200,
    gzip: true,
    trackNavigation: true,
    trackErrors: true,
    trackClicks: true,
    trackScroll: true,
    trackInputs: true,
    trackConsole: false,
    trackVitals: true,
    trackSessionInfo: true,
    instrumentFetch: true,
    captureBodies: false,
    remoteConfig: true,
    configPollMs: 60_000,
    debug: false,
    ...definedOnly(options),
  };
  if (o.captureBodies) console.warn('[journey] request and response bodies are captured (sensitive keys masked); make sure only non-PHI calls are included (HIPAA).');
  if (!o.maskAllInputs || o.maskTextSelector !== '*') {
    console.warn('[journey] masking has been loosened; make sure no sensitive data is on screen (HIPAA).');
  }

  const storage = safeSessionStorage();
  const sessionId = getOrCreateSessionId(storage, o.sessionId);
  const nativeFetch: typeof fetch = window.fetch.bind(window);
  // Capture can be switched off for the app by an admin; setCapture is called with what ingest says (see the end of this function).
  let captureOff = false;
  let applyCapture: (on: boolean) => void = () => {};
  const transport = new Transport({
    ingestUrl: o.ingestUrl,
    getToken: o.getToken,
    fetchImpl: nativeFetch,
    gzip: o.gzip,
    debug: o.debug,
    environment: o.environment,
    onCapture: o.remoteConfig ? (on) => applyCapture(on) : undefined,
  });

  const sendEvents = (appKey: string) => (events: WireEvent[]) => {
    const groups = splitBySize(events, MAX_EVENTS_BYTES);
    return Promise.all(groups.map((g) => transport.post('/v1/events', { sessionId, events: g }, appKey))).then(() => {});
  };
  const eventBatchers = new Map<string, Batcher<WireEvent>>();
  const batcherFor = (appKey: string): Batcher<WireEvent> => {
    let b = eventBatchers.get(appKey);
    if (!b) {
      b = new Batcher<WireEvent>({ maxItems: o.maxBatchEvents, intervalMs: o.flushIntervalMs, flush: sendEvents(appKey) });
      eventBatchers.set(appKey, b);
    }
    return b;
  };

  const replayBatcher = new Batcher<unknown>({
    maxItems: o.maxBatchEvents,
    intervalMs: o.flushIntervalMs,
    flush: (events) => {
      const groups = splitBySize(events, MAX_REPLAY_BYTES);
      return Promise.all(
        groups.map((g) => transport.post('/v1/replay', { sessionId, seq: nextReplaySeq(storage), events: g }, o.appKey)),
      ).then(() => {});
    },
  });

  const sampler = new ReplaySampler(o.sampleRate, storage);
  const recorder = new Recorder(
    { maskAllInputs: o.maskAllInputs, maskTextSelector: o.maskTextSelector, blockSelector: o.blockSelector },
    (e) => replayBatcher.add(e),
    o.loadRecorder,
  );
  const startRecordingIfAllowed = () => {
    if (o.record && sampler.shouldRecord) recorder.start();
  };

  const track = (event: ClientEvent, appKey: string = o.appKey) => {
    if (captureOff) return; // an admin has switched capture off for this app
    // Errors carry the release and environment (what Sentry groups by); other events get them once, on session.start.
    const where = event.type === 'error' ? { release: o.release, environment: o.environment, dist: o.dist } : {};
    const wire: WireEvent = {
      ...event,
      ts: event.ts ?? Date.now(),
      severity: event.severity ?? 'info',
      ...((event.environment ?? o.environment) ? { environment: event.environment ?? o.environment } : {}),
      attrs: scrubAttrs({ ...(o.appName ? { clientApp: o.appName } : {}), ...where, ...event.attrs }),
    };
    batcherFor(appKey).add(wire);
    if (event.type === 'error' && sampler.upgradeOnError()) startRecordingIfAllowed();
  };
  // The page an event happened on (path only, no query or fragment): what lets Journey build page analytics.
  const PAGE_EVENTS = new Set(['metric', 'error', 'ui', 'trace']);
  const emitAuto = (event: ClientEvent, path?: string) => {
    const withPage = PAGE_EVENTS.has(event.type) && event.attrs?.route === undefined ? { ...event, attrs: { route: location.pathname, ...event.attrs } } : event;
    track(withPage, (path && o.resolveAppKey?.(path)) || o.appKey);
  };
  const tracker = new FetchTracker();
  // A client-side page change is timed like a page load: until the view is drawn and its calls have finished.
  let firstRoute = true;
  let scroll: ScrollTracker | undefined;
  const emitNav = (event: ClientEvent, path?: string) => {
    if (event.type === 'nav' && !firstRoute) scroll?.flush(location.pathname); // report the page being left before the new one starts
    emitAuto(event, path);
    if (event.type !== 'nav') return;
    if (firstRoute) {
      firstRoute = false; // the first route is the page load itself (web.page_load)
      return;
    }
    const route = event.attrs?.route;
    const at = event.ts ?? Date.now();
    measureRouteLoad(tracker, (durationMs) =>
      emitAuto({ type: 'metric', name: 'web.route_load', ts: at, durationMs, attrs: { route: typeof route === 'string' ? scrubUrl(route) : location.pathname } }, path),
    );
  };

  const cleanups: Array<() => void> = [];
  // The release of each micro app (Version rollout): resolved once after sign-in, and its request headers added to that app's backend calls.
  const releaseHeaders = new Map<string, Record<string, string>>();
  const releases = new Map<string, Promise<Release>>();
  const releaseFor = (appKey: string): Promise<Release> => {
    let p = releases.get(appKey);
    if (!p) {
      p = resolveRelease({
        appKey,
        environment: o.environment,
        getToken: o.getToken,
        getJson: (path, key, opt) => transport.getJson(path, key, opt),
        session: storage,
      }).then((r) => {
        releaseHeaders.set(appKey, r.requestHeaders);
        // the session says which release and channel it ran: the host app's under release_*, a micro app's under <app>_release_*
        const prefix = appKey === o.appKey ? 'release' : `${r.app || appKey}_release`;
        track({ type: 'ui', name: 'session.metadata', attrs: cleanMetadata({ [`${prefix}_version`]: r.version || 'newest', [`${prefix}_channel`]: r.channel }) });
        return r;
      });
      // a person who was not signed in yet gets asked again when they are: only a real answer is kept
      p.then((r) => {
        if (r.source === 'default' && r.reason === 'default') releases.delete(appKey);
      });
      releases.set(appKey, p);
    }
    return p;
  };
  if (o.trackScroll) {
    scroll = trackScroll(emitAuto);
    cleanups.push(scroll.stop);
  }
  if (o.trackNavigation) cleanups.push(trackNavigation(emitNav));
  if (o.trackErrors) cleanups.push(trackErrors(emitAuto));
  if (o.trackClicks) cleanups.push(trackClicks(emitAuto, { tracker }));
  if (o.trackInputs) cleanups.push(trackInputs(emitAuto));
  if (o.trackConsole) cleanups.push(trackConsole(emitAuto));
  if (o.trackVitals) cleanups.push(trackVitals(emitAuto));
  if (o.trackSessionInfo) {
    emitAuto(
      {
        type: 'ui',
        name: 'session.start',
        attrs: {
          ...describeClient(),
          release: o.release,
          environment: o.environment,
          dist: o.dist,
          sdk: 'journey-sdk',
          sdkVersion: SDK_VERSION,
          referrer: referrerOrigin(),
          colorScheme: typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
        },
      },
      scrubUrl(location.href),
    );
  }
  if (o.instrumentFetch) {
    const patterns = o.propagateTo ?? [];
    cleanups.push(
      instrumentFetch({
        sessionId,
        nativeFetch,
        isIngestUrl: (u) => transport.isIngestUrl(u),
        shouldPropagate: (u) =>
          new URL(u).origin === location.origin ||
          patterns.some((p) => (typeof p === 'string' ? u.startsWith(p) : p.test(u))),
        emit: emitAuto,
        captureBodies: o.captureBodies,
        tracker,
        redactKeys: o.redactKeys,
        // the release's request headers go with the calls of the micro app they belong to (a path maps to an app key as for events)
        extraHeaders: (u) => releaseHeaders.get((o.resolveAppKey?.(new URL(u).pathname) || o.appKey)) ?? {},
      }),
    );
  }

  const flushAll = async (unload = false) => {
    if (unload) {
      // Fire-and-forget with keepalive; compression is async and may not finish during unload.
      for (const [appKey, b] of eventBatchers) {
        const items = b.drain();
        for (const g of splitBySize(items, 50_000)) void transport.post('/v1/events', { sessionId, events: g }, appKey, { unload: true });
      }
      for (const g of splitBySize(replayBatcher.drain(), 50_000)) {
        void transport.post('/v1/replay', { sessionId, seq: nextReplaySeq(storage), events: g }, o.appKey, { unload: true });
      }
      return;
    }
    await Promise.all([...eventBatchers.values()].map((b) => b.flush()).concat([replayBatcher.flush()]));
  };
  const onPageHide = () => void flushAll(true);
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') void flushAll(true);
  };
  window.addEventListener('pagehide', onPageHide);
  document.addEventListener('visibilitychange', onVisibility);

  startRecordingIfAllowed();

  // The capture switch. Off: stop recording, forget what is queued and send nothing more. On again: start recording again.
  applyCapture = (on: boolean) => {
    if (on !== captureOff) return; // no change
    captureOff = !on;
    if (captureOff) {
      recorder.stop();
      for (const b of eventBatchers.values()) b.drain();
      replayBatcher.drain();
      if (o.debug) console.debug('[journey] capture is switched off for this app');
    } else {
      startRecordingIfAllowed();
      if (o.debug) console.debug('[journey] capture is switched on for this app');
    }
  };
  // Feature flags: the settings of each micro app's key are downloaded once, then re-read with the capture check.
  const flagSettings = new Map<string, LiveFlag[]>();
  const flagLoads = new Map<string, Promise<void>>();
  const exposed = new Set<string>();
  const flagListeners = new Set<() => void>();
  const loadFlags = (appKey: string, again = false): Promise<void> => {
    if (!again && flagLoads.has(appKey)) return flagLoads.get(appKey)!;
    const p = transport.fetchFlags(appKey).then((list) => {
      if (!list) return;
      const changed = JSON.stringify(flagSettings.get(appKey)) !== JSON.stringify(list);
      flagSettings.set(appKey, list);
      if (changed) flagListeners.forEach((cb) => cb());
    });
    flagLoads.set(appKey, p);
    return p;
  };
  const flagFor = (appKey: string, key: string, fallback = 'control'): string => {
    if (!flagLoads.has(appKey)) void loadFlags(appKey);
    const live = flagSettings.get(appKey)?.find((l) => l.flag.key === key);
    if (!live) return fallback;
    const r = evaluate(live, sessionId);
    const id = `${appKey}/${key}`;
    if (r.exposed && !exposed.has(id)) {
      exposed.add(id);
      track({ type: 'ui', name: 'flag.exposure', attrs: { flag: key, variant: r.variant, ...(r.experiment ? { experiment: r.experiment } : {}) } }, appKey);
    }
    return r.variant;
  };
  // Dynamic content: downloaded the same way, with the item that is live now picked in the visitor's language.
  const contentSettings = new Map<string, ContentItem[]>();
  const contentLoads = new Map<string, Promise<void>>();
  const contentListeners = new Set<() => void>();
  const locale = () => o.locale ?? (typeof navigator !== 'undefined' ? navigator.language : '') ?? '';
  const loadContent = (appKey: string, again = false): Promise<void> => {
    if (!again && contentLoads.has(appKey)) return contentLoads.get(appKey)!;
    const p = transport.fetchContent(appKey).then((list) => {
      if (!list) return;
      const changed = JSON.stringify(contentSettings.get(appKey)) !== JSON.stringify(list);
      contentSettings.set(appKey, list);
      if (changed) contentListeners.forEach((cb) => cb());
    });
    contentLoads.set(appKey, p);
    return p;
  };
  const contentItemFor = (appKey: string, key: string): ContentItem | undefined => {
    if (!contentLoads.has(appKey)) void loadContent(appKey);
    return pickContent(contentSettings.get(appKey) ?? [], key, locale(), Date.now());
  };
  // an item that goes live or ends by its schedule changes what the app should show, without a download
  const scheduleTimer = setInterval(() => {
    const now = Date.now();
    const key = (i: ContentItem) => `${i.key}/${i.locale ?? ''}/${statusOf(i, now)}`;
    const seen = JSON.stringify([...contentSettings.values()].map((l) => l.map(key)));
    if (seen !== lastSchedule) {
      if (lastSchedule !== undefined) contentListeners.forEach((cb) => cb());
      lastSchedule = seen;
    }
  }, 5_000);
  let lastSchedule: string | undefined;
  // Application configuration: the active version of the app's JSON document, downloaded the same way.
  const configByApp = new Map<string, AppConfigState>();
  const configLoads = new Map<string, Promise<void>>();
  const configListeners = new Set<() => void>();
  const loadConfig = (appKey: string, again = false): Promise<void> => {
    if (!again && configLoads.has(appKey)) return configLoads.get(appKey)!;
    const p = transport.fetchAppConfig(appKey).then((state) => {
      if (!state) return;
      const before = configByApp.get(appKey);
      configByApp.set(appKey, state);
      if (!before || before.version !== state.version || JSON.stringify(before.config) !== JSON.stringify(state.config) || JSON.stringify(before.configs) !== JSON.stringify(state.configs)) configListeners.forEach((cb) => cb());
    });
    configLoads.set(appKey, p);
    return p;
  };
  const configFor = (appKey: string): AppConfigState => {
    if (!configLoads.has(appKey)) void loadConfig(appKey);
    return configByApp.get(appKey) ?? { version: 0, config: {}, configs: {} };
  };
  let configTimer: ReturnType<typeof setInterval> | undefined;
  if (o.remoteConfig) {
    const check = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void transport.captureEnabled(o.appKey).then((on) => {
        if (on !== undefined) applyCapture(on);
      });
      for (const k of flagLoads.keys()) void loadFlags(k, true);
      for (const k of contentLoads.keys()) void loadContent(k, true);
      for (const k of configLoads.keys()) void loadConfig(k, true);
    };
    check();
    configTimer = setInterval(check, Math.max(5_000, o.configPollMs));
  }

  const instance: JourneyInstance = {
    sessionId,
    track,
    forApp: (appKey: string): AppChannel => ({ release: () => releaseFor(appKey), track: (event) => track(event, appKey), feedback: createFeedback((e) => track(e, appKey), appKey), flag: (key, fallback) => flagFor(appKey, key, fallback), flagsReady: () => loadFlags(appKey), content: (key, fallback = '') => contentItemFor(appKey, key)?.value ?? fallback, contentItem: (key) => contentItemFor(appKey, key), contentReady: () => loadContent(appKey), config: (path, fallback, name) => valueOf(getPath(configOf(configFor(appKey), name).config, path), fallback), configAll: (name) => configOf(configFor(appKey), name).config, configVersion: (name) => configOf(configFor(appKey), name).version, configReady: () => loadConfig(appKey) }),
    feedback: createFeedback((e) => track(e), o.appKey),
    release: (appKey = o.appKey) => releaseFor(appKey),
    flag: (key, fallback, appKey = o.appKey) => flagFor(appKey, key, fallback),
    flagsReady: (appKey = o.appKey) => loadFlags(appKey),
    content: (key, fallback = '', appKey = o.appKey) => contentItemFor(appKey, key)?.value ?? fallback,
    contentItem: (key, appKey = o.appKey) => contentItemFor(appKey, key),
    contentReady: (appKey = o.appKey) => loadContent(appKey),
    config: (path, fallback, name) => valueOf(getPath(configOf(configFor(o.appKey), name).config, path), fallback),
    configAll: (appKey = o.appKey, name) => configOf(configFor(appKey), name).config,
    configVersion: (appKey = o.appKey, name) => configOf(configFor(appKey), name).version,
    configReady: (appKey = o.appKey) => loadConfig(appKey),
    onConfig: (cb) => {
      configListeners.add(cb);
      return () => configListeners.delete(cb);
    },
    onContent: (cb) => {
      contentListeners.add(cb);
      return () => contentListeners.delete(cb);
    },
    onFlags: (cb) => {
      flagListeners.add(cb);
      return () => flagListeners.delete(cb);
    },
    headers: (existing) => {
      const baggage = new Headers(existing).get('baggage');
      return sessionHeaders(sessionId, baggage);
    },
    setMetadata: (meta) => track({ type: 'ui', name: 'session.metadata', attrs: cleanMetadata(meta) }),
    isRecording: () => recorder.active,
    flush: () => flushAll(false),
    endSession: async () => {
      await flushAll(false).catch(() => {});
      instance.stop();
      clearSession(storage);
    },
    stop: () => {
      recorder.stop();
      cleanups.forEach((c) => c());
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onVisibility);
      if (configTimer) clearInterval(configTimer);
      clearInterval(scheduleTimer);
      void flushAll(false);
      delete (globalThis as G)[GLOBAL_KEY];
    },
  };
  if (o.remoteConfig) {
    void loadFlags(o.appKey); // so the first flag() or content() call usually has its answer
    void loadContent(o.appKey);
    void loadConfig(o.appKey);
  }
  (globalThis as G)[GLOBAL_KEY] = instance;
  return instance;
}
