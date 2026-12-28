import type { TimelineEvent } from '../api/types';
import { callInfo } from './lanes';

export type KV = Array<[string, string]>;

export interface NetDetail {
  method?: string;
  path?: string;
  status?: number;
  statusText?: string;
  requestHeaders: KV;
  responseHeaders: KV;
  /** Request and response bodies as the SDK captured them (masked JSON), pretty-printed when valid. */
  payload?: string;
  response?: string;
  /** Milliseconds by phase; only the phases the SDK or server reported. */
  timing: Array<{ label: string; ms: number }>;
  traceId?: string;
  /** True when the browser call carried none of the extra detail (an older SDK, or bodies off). */
  hasExtras: boolean;
}

const asKV = (v: unknown): KV =>
  v && typeof v === 'object' && !Array.isArray(v) ? Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, String(x)] as [string, string]).sort((a, b) => a[0].localeCompare(b[0])) : [];

/** Pretty-print a captured body; text that is not JSON is shown as it came. */
export function prettyBody(v: unknown): string | undefined {
  if (typeof v !== 'string' || v === '') return undefined;
  try {
    return JSON.stringify(JSON.parse(v), null, 2);
  } catch {
    return v;
  }
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** What the Network flyout shows for a waterfall row: the browser call first, then what the server span adds. */
export function netDetail(client?: TimelineEvent, server?: TimelineEvent): NetDetail {
  const ca = client?.attrs ?? {};
  const sa = server?.attrs ?? {};
  const info = callInfo((client ?? server)!);
  const t = (ca.timing && typeof ca.timing === 'object' ? ca.timing : {}) as Record<string, unknown>;
  const timing: NetDetail['timing'] = [];
  const add = (label: string, ms?: number) => ms !== undefined && timing.push({ label, ms });
  add('DNS lookup', num(t.dnsMs));
  add('Connecting', num(t.connectMs));
  add('TLS', num(t.tlsMs));
  add('Waiting (server think time)', num(t.waitMs));
  add('Download', num(t.downloadMs));
  const total = client?.durationMs;
  const srv = server?.durationMs;
  if (total !== undefined) add('Total in the browser', total);
  if (srv !== undefined) add('Server span', srv);
  if (total !== undefined && srv !== undefined) add('Network and queueing (browser − server)', Math.max(0, total - srv));
  const extra = ['requestHeaders', 'responseHeaders', 'requestBody', 'responseBody', 'timing', 'statusText'].some((k) => ca[k] !== undefined);
  return {
    method: info.method,
    path: info.path,
    status: info.status,
    statusText: typeof ca.statusText === 'string' ? ca.statusText : undefined,
    requestHeaders: asKV(ca.requestHeaders ?? sa.requestHeaders),
    responseHeaders: asKV(ca.responseHeaders ?? sa.responseHeaders),
    payload: prettyBody(ca.requestBody ?? sa.requestBody),
    response: prettyBody(ca.responseBody ?? sa.responseBody),
    timing,
    traceId: client?.traceId ?? server?.traceId,
    hasExtras: extra,
  };
}
