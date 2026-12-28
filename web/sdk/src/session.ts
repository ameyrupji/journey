import { uuid } from './ids';
import { clearReleases } from './release';

const SESSION_KEY = 'journey.session_id';
const SEQ_KEY = 'journey.replay_seq';
const SAMPLE_KEY = 'journey.replay_sampled';

export function safeSessionStorage(): Storage | undefined {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : undefined;
  } catch {
    return undefined; // blocked storage (privacy mode, sandboxed frames)
  }
}

/** One id per browser session, minted by the host shell and reused by every micro app. */
export function getOrCreateSessionId(storage: Storage | undefined = safeSessionStorage(), override?: string): string {
  if (override) {
    try {
      storage?.setItem(SESSION_KEY, override);
    } catch {
      /* ignore */
    }
    return override;
  }
  try {
    const existing = storage?.getItem(SESSION_KEY);
    if (existing) return existing;
  } catch {
    /* ignore */
  }
  const id = uuid();
  try {
    storage?.setItem(SESSION_KEY, id);
  } catch {
    /* ignore */
  }
  return id;
}

/** Replay chunk sequence number, kept across page reloads within the session. */
export function nextReplaySeq(storage: Storage | undefined = safeSessionStorage()): number {
  let n = 0;
  try {
    n = Number(storage?.getItem(SEQ_KEY) ?? '0') || 0;
    storage?.setItem(SEQ_KEY, String(n + 1));
  } catch {
    /* ignore */
  }
  return n;
}

export function readSampleDecision(storage: Storage | undefined = safeSessionStorage()): boolean | undefined {
  try {
    const v = storage?.getItem(SAMPLE_KEY);
    return v === '1' ? true : v === '0' ? false : undefined;
  } catch {
    return undefined;
  }
}

export function writeSampleDecision(value: boolean, storage: Storage | undefined = safeSessionStorage()): void {
  try {
    storage?.setItem(SAMPLE_KEY, value ? '1' : '0');
  } catch {
    /* ignore */
  }
}

/** Merge `journey.session_id` into an existing W3C baggage header value. */
export function mergeBaggage(existing: string | null | undefined, sessionId: string): string {
  const kept = (existing ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('journey.session_id='));
  kept.push(`journey.session_id=${encodeURIComponent(sessionId)}`);
  return kept.join(',');
}

export function sessionHeaders(sessionId: string, existingBaggage?: string | null): Record<string, string> {
  return {
    'X-Journey-Session': sessionId,
    baggage: mergeBaggage(existingBaggage, sessionId),
  };
}

export function traceparent(traceId: string, spanId: string): string {
  return `00-${traceId}-${spanId}-01`;
}

/** Forget the session so the next init mints a new id (used when the user signs out). */
export function clearSession(storage: Storage | undefined = safeSessionStorage()): void {
  clearReleases(storage);
  for (const key of [SESSION_KEY, SEQ_KEY, SAMPLE_KEY]) {
    try {
      storage?.removeItem(key);
    } catch {
      /* ignore */
    }
  }
}
