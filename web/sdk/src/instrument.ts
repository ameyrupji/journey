import { randomHex } from './ids';
import type { FetchTracker } from './routeload';
import { mergeBaggage, sessionHeaders, traceparent } from './session';
import { DEFAULT_REDACT, headerMap, previewBody, requestBodyText, resourceTiming, responseBodyText } from './capture';
import { scrubUrl, truncate } from './scrub';
import { selectorOf } from './telemetry';
import type { ClientEvent } from './types';

type Emit = (event: ClientEvent, path?: string) => void;

/** Navigation: initial load, history.pushState/replaceState, popstate, hashchange. */
export function trackNavigation(emit: Emit): () => void {
  let last = '';
  const report = () => {
    const route = scrubUrl(location.href);
    if (route === last) return;
    last = route;
    emit({ type: 'nav', name: 'route_change', attrs: { route } }, route);
  };
  const origPush = history.pushState;
  const origReplace = history.replaceState;
  history.pushState = function (...args: Parameters<History['pushState']>) {
    const r = origPush.apply(this, args);
    report();
    return r;
  };
  history.replaceState = function (...args: Parameters<History['replaceState']>) {
    const r = origReplace.apply(this, args);
    report();
    return r;
  };
  window.addEventListener('popstate', report);
  window.addEventListener('hashchange', report);
  report();
  return () => {
    history.pushState = origPush;
    history.replaceState = origReplace;
    window.removeEventListener('popstate', report);
    window.removeEventListener('hashchange', report);
  };
}

/** window.onerror and unhandled promise rejections. */
export function trackErrors(emit: Emit): () => void {
  const onError = (e: ErrorEvent) => {
    emit(
      {
        type: 'error',
        name: 'js.error',
        severity: 'error',
        attrs: {
          message: truncate(String(e.message ?? ''), 500),
          stack: truncate(String(e.error?.stack ?? ''), 2000),
          source: e.filename ? scrubUrl(e.filename) : undefined,
          line: e.lineno,
        },
      },
      scrubUrl(location.href),
    );
  };
  const onRejection = (e: PromiseRejectionEvent) => {
    const reason = e.reason as { message?: string; stack?: string } | string | undefined;
    emit(
      {
        type: 'error',
        name: 'js.unhandled_rejection',
        severity: 'error',
        attrs: {
          message: truncate(typeof reason === 'string' ? reason : String(reason?.message ?? reason ?? ''), 500),
          stack: truncate(typeof reason === 'object' ? String(reason?.stack ?? '') : '', 2000),
        },
      },
      scrubUrl(location.href),
    );
  };
  window.addEventListener('error', onError);
  window.addEventListener('unhandledrejection', onRejection);
  return () => {
    window.removeEventListener('error', onError);
    window.removeEventListener('unhandledrejection', onRejection);
  };
}

export interface ClickOptions {
  /** Told about every fetch, so a click that starts a request counts as answered. */
  tracker?: FetchTracker;
  /** How long to wait for the page to react to a click before calling it dead. Default 700 ms. */
  deadMs?: number;
}

/** Elements that react to a click without changing the page's markup (a checkbox ticks, a field takes focus). */
const RESPONDS_ITSELF = /^(input|select|textarea|label|option|summary|details|video|audio)$/;
const RAGE_CLICKS = 3;
const RAGE_GAP_MS = 1000;

/**
 * Clicks, without text content (text may be sensitive): tag, id, data-testid, role, a selector, where in the viewport (x, y)
 * and where on the page (px, py, with the viewport and document sizes, so clicks from different screens line up on a heat map).
 * Two more events say how the click went: `click.rage` when the same element is clicked three times in quick succession,
 * and `click.dead` when nothing at all happened after a click (no change to the page, no new page, no request).
 */
export function trackClicks(emit: Emit, o: ClickOptions = {}): () => void {
  const deadMs = o.deadMs ?? 700;
  let mutations = 0;
  const observer = typeof MutationObserver === 'function' ? new MutationObserver((m) => { mutations += m.length; }) : undefined;
  observer?.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
  const runs = new Map<string, { last: number; run: number }>();
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const onClick = (e: MouseEvent) => {
    const el = (e.target as Element | null)?.closest?.('a,button,[role],input,select,textarea,[data-testid]');
    if (!el) return;
    const tag = el.tagName.toLowerCase();
    const selector = selectorOf(el);
    const attrs = {
      tag,
      id: el.id || undefined,
      testid: el.getAttribute('data-testid') || undefined,
      role: el.getAttribute('role') || undefined,
      selector,
      x: Math.round(e.clientX),
      y: Math.round(e.clientY),
      px: Math.round(e.pageX),
      py: Math.round(e.pageY),
      vw: window.innerWidth,
      vh: window.innerHeight,
      dh: document.documentElement.scrollHeight,
    };
    const path = scrubUrl(location.href);
    emit({ type: 'ui', name: 'click', attrs }, path);

    const now = Date.now();
    const prev = runs.get(selector);
    const run = prev && now - prev.last <= RAGE_GAP_MS ? prev.run + 1 : 1;
    runs.set(selector, { last: now, run });
    if (runs.size > 100) runs.delete(runs.keys().next().value as string);
    if (run === RAGE_CLICKS) emit({ type: 'ui', name: 'click.rage', attrs: { ...attrs, count: run } }, path); // once per burst, when it reaches three

    if (!RESPONDS_ITSELF.test(tag) && !(el instanceof HTMLAnchorElement && el.getAttribute('href'))) {
      const before = { mutations, href: location.href, fetches: o.tracker?.started ?? 0 };
      const t = setTimeout(() => {
        timers.delete(t);
        const answered = mutations !== before.mutations || location.href !== before.href || (o.tracker?.started ?? 0) !== before.fetches;
        if (!answered) emit({ type: 'ui', name: 'click.dead', attrs }, path);
      }, deadMs);
      timers.add(t);
    }
  };
  document.addEventListener('click', onClick, { capture: true });
  return () => {
    document.removeEventListener('click', onClick, { capture: true });
    observer?.disconnect();
    for (const t of timers) clearTimeout(t);
    timers.clear();
  };
}

export interface FetchInstrumentOptions {
  sessionId: string;
  nativeFetch: typeof fetch;
  shouldPropagate: (absoluteUrl: string) => boolean;
  isIngestUrl: (absoluteUrl: string) => boolean;
  emit: Emit;
  /** Copy JSON request and response bodies (masked, 2000 characters) into the event. `true` = every call, or only URLs that match. Default off. */
  captureBodies?: boolean | Array<string | RegExp>;
  /** Told about every call, so client-side page loads can wait for them. */
  tracker?: FetchTracker;
  /** Extra body keys to mask, on top of the built-in list (passwords, tokens, names, emails, ...). */
  redactKeys?: RegExp;
  /** Headers to add to a call to your own backend, by its URL (the release's `requestHeaders`: X-Release: green). Never replaces one the caller set. */
  extraHeaders?: (absoluteUrl: string) => Record<string, string>;
}

/**
 * Wrap window.fetch: add session headers and a W3C traceparent to calls to your own backends, and emit
 * an `http.request` event: method, scrubbed path, status, duration, allow-listed headers and browser timing. Bodies only when `captureBodies` is on.
 */
export function instrumentFetch(o: FetchInstrumentOptions): () => void {
  const wrapped: typeof fetch = async (input, init) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    let abs: string;
    try {
      abs = new URL(rawUrl, location.href).href;
    } catch {
      return o.nativeFetch(input, init);
    }
    if (o.isIngestUrl(abs)) return o.nativeFetch(input, init);

    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const traceId = randomHex(16);
    const spanId = randomHex(8);
    let nextInit = init;
    if (o.shouldPropagate(abs)) {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      const base = sessionHeaders(o.sessionId, headers.get('baggage'));
      for (const [k, v] of Object.entries(base)) headers.set(k, v);
      if (!headers.has('traceparent')) headers.set('traceparent', traceparent(traceId, spanId));
      for (const [k, v] of Object.entries(o.extraHeaders?.(abs) ?? {})) if (!headers.has(k)) headers.set(k, v);
      nextInit = { ...init, headers };
    }

    const path = scrubUrl(abs);
    o.tracker?.start();
    const start = performance.now();
    const startedAt = start;
    const bodies = o.captureBodies === true || (Array.isArray(o.captureBodies) && o.captureBodies.some((p) => (typeof p === 'string' ? abs.startsWith(p) || path.startsWith(p) : p.test(abs))));
    const redact = o.redactKeys ? new RegExp(`${DEFAULT_REDACT.source}|${o.redactKeys.source}`, 'i') : DEFAULT_REDACT;
    const reqHeaders = new Headers(nextInit?.headers ?? (input instanceof Request ? input.headers : undefined));
    const reqBody = bodies ? previewBody(requestBodyText(nextInit?.body) ?? '', reqHeaders.get('content-type') ?? 'application/json', redact) : undefined;
    const detail = (extra: Record<string, unknown>): Record<string, unknown> => ({
      method,
      path,
      ...extra,
      requestHeaders: headerMap(reqHeaders),
      ...(reqBody ? { requestBody: reqBody } : {}),
    });
    try {
      const res = await o.nativeFetch(input, nextInit).finally(() => o.tracker?.end());
      const status = res.status;
      const durationMs = Math.round(performance.now() - start);
      const finish = (responseBody?: string) =>
        o.emit(
          {
            type: 'trace',
            name: 'http.request',
            severity: status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info',
            traceId,
            spanId,
            durationMs,
            attrs: detail({
              status,
              statusText: res.statusText || undefined,
              responseHeaders: headerMap(res.headers),
              timing: resourceTiming(abs, startedAt),
              ...(responseBody ? { responseBody } : {}),
            }),
          },
          path,
        );
      if (bodies) void responseBodyText(res).then((t) => finish(t ? previewBody(t, res.headers.get('content-type'), redact) : undefined));
      else finish();
      return res;
    } catch (e) {
      o.emit(
        {
          type: 'trace',
          name: 'http.request',
          severity: 'error',
          traceId,
          spanId,
          durationMs: Math.round(performance.now() - start),
          attrs: detail({ status: 0, error: truncate(String((e as Error)?.message ?? e), 200) }),
        },
        path,
      );
      throw e;
    }
  };
  const prev = window.fetch;
  window.fetch = wrapped;
  return () => {
    if (window.fetch === wrapped) window.fetch = prev;
  };
}

export { mergeBaggage };
