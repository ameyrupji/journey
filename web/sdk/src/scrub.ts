const URL_KEYS = new Set(['url', 'path', 'route', 'href', 'source']);

function currentHref(): string {
  return typeof location !== 'undefined' && location.href ? location.href : 'http://localhost/';
}

/**
 * Drop query string and fragment (they often carry identifiers). Same-origin URLs become a bare
 * path; cross-origin URLs keep the origin so the call is still understandable.
 */
export function scrubUrl(input: string, base: string = currentHref()): string {
  try {
    const baseUrl = new URL(base);
    const u = new URL(input, baseUrl);
    return u.origin === baseUrl.origin ? u.pathname : `${u.origin}${u.pathname}`;
  } catch {
    return input.split(/[?#]/)[0] ?? '';
  }
}

export function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/** Scrub URL-like attributes in place of a copy. */
export function scrubAttrs(attrs: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!attrs) return attrs;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(attrs)) {
    out[k] = URL_KEYS.has(k) && typeof v === 'string' ? scrubUrl(v) : v;
  }
  return out;
}
