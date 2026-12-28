import { parseAppConfig, type AppConfigState } from './appconfig';
import type { ContentItem } from './content';
import type { LiveFlag } from './flags';
import type { TokenProvider } from './types';

export interface TransportOptions {
  ingestUrl: string;
  getToken: TokenProvider;
  /** The browser's original fetch, captured before instrumentation. */
  fetchImpl: typeof fetch;
  gzip: boolean;
  debug?: boolean;
  retries?: number;
  retryBaseMs?: number;
  /** Told whenever an answer from ingest says whether capture is on for this app (the X-Journey-Capture header). */
  onCapture?: (on: boolean) => void;
  /** Where the app runs. Flags, content and configuration are kept per environment, so it goes on those three calls; left out, ingest means production. */
  environment?: string;
}

const KEEPALIVE_LIMIT = 60_000; // browsers cap keepalive bodies at 64 KiB

export async function gzipString(text: string): Promise<Uint8Array | undefined> {
  if (typeof CompressionStream === 'undefined' || typeof Blob === 'undefined' || typeof Response === 'undefined') {
    return undefined;
  }
  try {
    const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return undefined;
  }
}

export class Transport {
  private readonly base: string;

  constructor(private readonly o: TransportOptions) {
    this.base = o.ingestUrl.replace(/\/+$/, '');
  }

  isIngestUrl(url: string): boolean {
    return url.startsWith(this.base);
  }

  /** Look at an answer for the capture header: ingest says "off" when an admin has switched capture off for the app. */
  private seen(res: Response): void {
    const v = res.headers?.get?.('X-Journey-Capture');
    if (v === 'off') this.o.onCapture?.(false);
    else if (v === 'on') this.o.onCapture?.(true);
  }

  /** `?environment=…` for the calls that are answered per environment, or nothing when the SDK has none (ingest then means production). */
  private envQuery(): string {
    return this.o.environment ? `?environment=${encodeURIComponent(this.o.environment)}` : '';
  }

  /** The feature flags and running experiments of the app, asked of ingest; undefined when they cannot be had (offline, an old ingest). */
  async fetchFlags(appKey: string): Promise<LiveFlag[] | undefined> {
    try {
      const res = await this.o.fetchImpl(`${this.base}/v1/flags${this.envQuery()}`, { method: 'GET', headers: { 'X-Journey-Key': appKey }, cache: 'no-store' });
      if (!res.ok) return undefined;
      const body = (await res.json()) as { flags?: unknown };
      return Array.isArray(body.flags) ? (body.flags as LiveFlag[]) : undefined;
    } catch {
      return undefined;
    }
  }

  /** The dynamic content of the app, asked of ingest; undefined when it cannot be had (offline, an old ingest). */
  async fetchContent(appKey: string): Promise<ContentItem[] | undefined> {
    try {
      const res = await this.o.fetchImpl(`${this.base}/v1/content${this.envQuery()}`, { method: 'GET', headers: { 'X-Journey-Key': appKey }, cache: 'no-store' });
      if (!res.ok) return undefined;
      const body = (await res.json()) as { items?: unknown };
      return Array.isArray(body.items) ? (body.items as ContentItem[]) : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * The active application configuration of the app: the `default` document and every named configuration (`names=all`), asked of ingest for this
   * environment; undefined when it cannot be had (offline, an old ingest).
   */
  async fetchAppConfig(appKey: string): Promise<AppConfigState | undefined> {
    try {
      const res = await this.o.fetchImpl(`${this.base}/v1/appconfig?names=all${this.o.environment ? `&environment=${encodeURIComponent(this.o.environment)}` : ''}`, { method: 'GET', headers: { 'X-Journey-Key': appKey }, cache: 'no-store' });
      if (!res.ok) return undefined;
      return parseAppConfig((await res.json()) as { version?: unknown; config?: unknown; configs?: unknown });
    } catch {
      return undefined;
    }
  }

  /** A JSON answer from ingest for this app's key (and, when asked, the person's bearer token); undefined on any failure (offline, an error status, not JSON). */
  async getJson(path: string, appKey: string, o: { token?: string; signal?: AbortSignal } = {}): Promise<unknown | undefined> {
    try {
      const headers: Record<string, string> = { 'X-Journey-Key': appKey };
      if (o.token) headers.Authorization = `Bearer ${o.token}`;
      const res = await this.o.fetchImpl(`${this.base}${path}`, { method: 'GET', headers, cache: 'no-store', signal: o.signal });
      if (!res.ok) return undefined;
      return await res.json();
    } catch {
      return undefined;
    }
  }

  /** Whether capture is switched on for the app, asked of ingest directly; undefined when it cannot be asked (offline, an old ingest). */
  async captureEnabled(appKey: string): Promise<boolean | undefined> {
    try {
      const res = await this.o.fetchImpl(`${this.base}/v1/config`, { method: 'GET', headers: { 'X-Journey-Key': appKey }, cache: 'no-store' });
      if (!res.ok) return undefined;
      const body = (await res.json()) as { capture?: unknown };
      return typeof body.capture === 'boolean' ? body.capture : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * POST a JSON body. Returns true when accepted. Retries network errors, 429 and 5xx with backoff;
   * never retries other 4xx. With `unload`, sends uncompressed via fetch keepalive (headers such as
   * Authorization are impossible with sendBeacon), falling back to sendBeacon only if keepalive fails.
   */
  async post(path: string, body: unknown, appKey: string, opts: { unload?: boolean } = {}): Promise<boolean> {
    const json = JSON.stringify(body);
    const url = `${this.base}${path}`;
    const headers: Record<string, string> = { 'Content-Type': 'application/json', 'X-Journey-Key': appKey };
    let token: string | undefined;
    try {
      token = await this.o.getToken();
    } catch {
      token = undefined;
    }
    if (token) headers.Authorization = `Bearer ${token}`;

    if (opts.unload) return this.postUnload(url, json, headers);

    let payload: BodyInit = json;
    if (this.o.gzip && json.length > 1024) {
      const zipped = await gzipString(json);
      if (zipped) {
        payload = zipped as unknown as BodyInit;
        headers['Content-Encoding'] = 'gzip';
      }
    }

    const retries = this.o.retries ?? 3;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await this.o.fetchImpl(url, { method: 'POST', headers, body: payload });
        this.seen(res);
        if (res.ok) return true;
        if (res.status !== 429 && res.status < 500) {
          this.log(`rejected ${path}: ${res.status}`);
          return false;
        }
      } catch (e) {
        this.log(`network error ${path}`, e);
      }
      if (attempt < retries) await sleep((this.o.retryBaseMs ?? 500) * 2 ** attempt);
    }
    return false;
  }

  private async postUnload(url: string, json: string, headers: Record<string, string>): Promise<boolean> {
    if (json.length <= KEEPALIVE_LIMIT) {
      try {
        const res = await this.o.fetchImpl(url, { method: 'POST', headers, body: json, keepalive: true });
        this.seen(res);
        return res.ok;
      } catch {
        /* fall through to beacon */
      }
    }
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      return navigator.sendBeacon(url, new Blob([json], { type: 'application/json' }));
    }
    return false;
  }

  private log(msg: string, err?: unknown): void {
    if (this.o.debug) console.debug(`[journey] ${msg}`, err ?? '');
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
