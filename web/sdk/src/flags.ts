/**
 * Feature flags and experiments. The variant of a flag is a pure function of the session id and the settings Journey publishes, so it is
 * sticky for a session without storing anything, and no request is made per visitor: the SDK downloads the settings of its app and
 * decides locally. The rule is the same as the Go package services/internal/flags (flags.Evaluate); both are tested against the same
 * vectors (see test/flags.test.ts there and in flags_test.go).
 */
export const BUCKETS = 10000;

export interface FlagVariant {
  key: string;
  weight: number;
}
/** What a browser is sent of a flag: what decides its variant. (Not the app, the name, who changed it or when.) */
export interface FlagDef {
  app?: string;
  key: string;
  name?: string;
  enabled: boolean;
  rollout: number;
  default: string;
  variants: FlagVariant[];
}
export interface LiveExperiment {
  id: string;
  layer?: string;
  start: number;
  width: number;
}
export interface LiveFlag {
  flag: FlagDef;
  experiment?: LiveExperiment;
}
export interface FlagResult {
  variant: string;
  /** The session took part (so an exposure is recorded): the flag is on, and the session is inside the rollout and the experiment's slice. */
  exposed: boolean;
  experiment?: string;
}

/** FNV-1a over the UTF-8 bytes of the string, 32 bits. */
export function hash(s: string): number {
  let h = 2166136261;
  const bytes = new TextEncoder().encode(s);
  for (const b of bytes) {
    h ^= b;
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/** Where a session falls for a purpose (a salt), from 0 to 9999. */
export const bucket = (salt: string, session: string): number => hash(`${salt}:${session}`) % BUCKETS;

export function evaluate(live: LiveFlag, session: string): FlagResult {
  const f = live.flag;
  const out: FlagResult = { variant: f.default, exposed: false };
  if (!f.enabled || !session) return out;
  let experiment = '';
  const x = live.experiment;
  if (x) {
    const b = x.layer ? bucket(`layer:${x.layer}`, session) : bucket(`exp:${x.id}`, session);
    if (b < x.start || b >= x.start + x.width) return out; // not in this experiment
    experiment = x.id;
  }
  if (bucket(`rollout:${f.key}`, session) >= (f.rollout * BUCKETS) / 100) return out;
  const total = f.variants.reduce((n, v) => n + v.weight, 0);
  let at = (bucket(`var:${f.key}${experiment ? `:${experiment}` : ''}`, session) / BUCKETS) * total;
  for (const v of f.variants) {
    if (at < v.weight) return { variant: v.key, exposed: true, ...(experiment ? { experiment } : {}) };
    at -= v.weight;
  }
  return { variant: f.variants[f.variants.length - 1]!.key, exposed: true, ...(experiment ? { experiment } : {}) };
}
