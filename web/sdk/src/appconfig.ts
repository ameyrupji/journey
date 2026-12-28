/**
 * Application configuration: one JSON document per micro app, kept in Journey instead of in the code. An admin saves a new version ahead of a
 * deployment and makes it the active one during it; the SDK always gets the **active version**, and the app reads it within about a minute of the
 * change, with no rebuild or redeploy.
 *
 * The document is sent to every browser: it is never a secret. A browser gets only the version number and the document, nothing about who wrote it.
 */
export interface AppConfigState {
  /** The active version of the `default` configuration, or 0 when the app has none yet. */
  version: number;
  config: Record<string, unknown>;
  /** The app's other, named configurations (each with its own versions), by name; only those that are active. */
  configs: Record<string, NamedConfig>;
}

/** One named configuration of an app: the version that is active and its document. */
export interface NamedConfig {
  version: number;
  config: Record<string, unknown>;
}

/** The state of a configuration read by name: `default` (or no name) is the app's own document, a name that does not exist is an empty one (version 0). */
export function configOf(state: AppConfigState, name?: string): NamedConfig {
  if (!name || name === 'default') return { version: state.version, config: state.config };
  return state.configs[name] ?? { version: 0, config: {} };
}

const isDoc = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Reads ingest's answer: `{version, config}` and, when `names=all` was asked, `configs: { name: {version, config} }`. Undefined when it is not understood. */
export function parseAppConfig(body: { version?: unknown; config?: unknown; configs?: unknown }): AppConfigState | undefined {
  if (typeof body.version !== 'number' || !isDoc(body.config)) return undefined;
  const configs: Record<string, NamedConfig> = {};
  if (isDoc(body.configs)) {
    for (const [name, c] of Object.entries(body.configs)) {
      if (isDoc(c) && typeof c.version === 'number' && isDoc(c.config)) configs[name] = { version: c.version, config: c.config };
    }
  }
  return { version: body.version, config: body.config, configs };
}

/** The value at a path such as `cart.maxItems` or `shipping.tiers[0].min`, or undefined. Keys never contain dots or brackets, so a path is unambiguous. */
export function getPath(doc: unknown, path: string): unknown {
  let cur: unknown = doc;
  for (const part of path.split(/\.|(?=\[)/).filter(Boolean)) {
    const m = /^\[(\d+)\]$/.exec(part);
    if (m) {
      if (!Array.isArray(cur)) return undefined;
      cur = cur[Number(m[1])];
    } else {
      if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
      cur = (cur as Record<string, unknown>)[part];
    }
  }
  return cur;
}

/**
 * The value to use: the one in the configuration when it is the same kind as the fallback (a number where a number is expected), else the fallback.
 * So an element that is missing, not downloaded yet, or changed to the wrong kind can never break the app: it keeps working on its own default.
 */
export function valueOf<T>(value: unknown, fallback: T): T {
  if (value === undefined) return fallback;
  const kind = typeof fallback;
  if (kind === 'string' || kind === 'number' || kind === 'boolean') return typeof value === kind ? (value as T) : fallback;
  return value !== null && typeof value === 'object' && Array.isArray(value) === Array.isArray(fallback) ? (value as T) : fallback;
}
