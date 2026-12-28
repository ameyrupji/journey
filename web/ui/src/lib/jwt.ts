export interface Claims {
  sub?: string;
  preferred_username?: string;
  journey_apps?: string[];
  journey_admin?: boolean;
  exp?: number;
  [k: string]: unknown;
}

function b64urlDecode(s: string): string {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + pad);
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

function b64urlEncode(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  bytes.forEach((b) => (bin += String.fromCharCode(b)));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Read claims for display and UX only. The query API verifies the signature; never trust this for authorization. */
export function parseClaims(token: string): Claims | undefined {
  const part = token.split('.')[1];
  if (!part) return undefined;
  try {
    return JSON.parse(b64urlDecode(part)) as Claims;
  } catch {
    return undefined;
  }
}

export function isExpired(claims: Claims | undefined, nowMs = Date.now()): boolean {
  return claims?.exp !== undefined && claims.exp * 1000 <= nowMs;
}

/** Unsigned token for the mock backend only. */
export function makeDevToken(claims: Claims): string {
  return `${b64urlEncode('{"alg":"none","typ":"JWT"}')}.${b64urlEncode(JSON.stringify(claims))}.dev`;
}
