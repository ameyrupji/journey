import { truncate } from './scrub';

/**
 * What the SDK may copy from a request. HIPAA first: header NAMES are allow-listed (never Authorization, Cookie, Set-Cookie or
 * custom headers), and bodies are only read when the app opts in with `captureBodies`.
 */
export const SAFE_HEADERS = new Set([
  'accept', 'accept-language', 'cache-control', 'content-encoding', 'content-length', 'content-type', 'etag', 'if-none-match',
  'location', 'retry-after', 'server', 'vary', 'x-request-id', 'x-correlation-id', 'traceparent',
]);
export const MAX_BODY_CHARS = 2000;
const MAX_READ_BYTES = 200_000; // never buffer a large download just to show a preview
const TEXTUAL = /json|text|xml|x-www-form-urlencoded|graphql/i;

/** Keys whose value is replaced in a captured JSON body, at any depth. Apps can add their own with `redactKeys`. */
export const DEFAULT_REDACT = /pass(word)?|secret|token|authorization|auth|cookie|session|ssn|social|card|cvv|cvc|iban|account|routing|dob|birth|mrn|patient|diagnos|email|phone|address|name/i;
const MASK = '[redacted]';

export function headerMap(h: Headers | undefined): Record<string, string> | undefined {
  if (!h) return undefined;
  const out: Record<string, string> = {};
  h.forEach((v, k) => {
    const key = k.toLowerCase();
    if (SAFE_HEADERS.has(key)) out[key] = truncate(v, 200);
  });
  return Object.keys(out).length ? out : undefined;
}

export function redactValue(v: unknown, redact: RegExp, depth = 0): unknown {
  if (depth > 6) return MASK;
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => redactValue(x, redact, depth + 1));
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, 100)) out[k] = redact.test(k) ? MASK : redactValue(x, redact, depth + 1);
    return out;
  }
  return v;
}

/** A text body ready to send: JSON is parsed and its sensitive keys masked; anything else is dropped (form posts, GraphQL text, XML). */
export function previewBody(text: string, contentType: string | null | undefined, redact: RegExp): string | undefined {
  if (!text || !contentType || !/json/i.test(contentType)) return undefined;
  try {
    return truncate(JSON.stringify(redactValue(JSON.parse(text), redact)), MAX_BODY_CHARS);
  } catch {
    return undefined; // invalid or cut-off JSON can't be masked safely
  }
}

export function requestBodyText(body: BodyInit | null | undefined): string | undefined {
  if (typeof body === 'string' && body.length <= MAX_READ_BYTES) return body;
  return undefined;
}

export async function responseBodyText(res: Response): Promise<string | undefined> {
  const type = res.headers.get('content-type') ?? '';
  const len = Number(res.headers.get('content-length') ?? 0);
  if (!TEXTUAL.test(type) || len > MAX_READ_BYTES) return undefined;
  try {
    const t = await res.clone().text();
    return t.length <= MAX_READ_BYTES ? t : undefined;
  } catch {
    return undefined;
  }
}

/** Browser timing for one request (DNS, connect, wait, download), from the Resource Timing entry for the URL. */
export function resourceTiming(absUrl: string, startedAt: number): Record<string, number> | undefined {
  try {
    const entries = performance.getEntriesByName(absUrl, 'resource') as PerformanceResourceTiming[];
    const e = [...entries].reverse().find((x) => x.startTime >= startedAt - 5);
    if (!e) return undefined;
    const r = (n: number) => Math.max(0, Math.round(n));
    const t: Record<string, number> = {};
    if (e.domainLookupEnd > e.domainLookupStart) t.dnsMs = r(e.domainLookupEnd - e.domainLookupStart);
    if (e.connectEnd > e.connectStart) t.connectMs = r(e.connectEnd - e.connectStart);
    if (e.secureConnectionStart > 0) t.tlsMs = r(e.connectEnd - e.secureConnectionStart);
    if (e.responseStart > e.requestStart) t.waitMs = r(e.responseStart - e.requestStart);
    if (e.responseEnd > e.responseStart) t.downloadMs = r(e.responseEnd - e.responseStart);
    if (e.transferSize) t.transferBytes = e.transferSize;
    return Object.keys(t).length ? t : undefined;
  } catch {
    return undefined;
  }
}
