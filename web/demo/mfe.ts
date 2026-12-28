import { init, loadRemote, registerRemotes } from '@module-federation/runtime';
import type { Release } from '@journey/sdk';
import type { MfeManifest, MfeModule, MfeName } from '@maple/mfe-contract';

/**
 * Loading the micro frontends. Each version of each micro app is a Module Federation remote built on its own (web/apps) into `/mfe/<app>/<version>/`.
 * Which version a visitor gets is Journey's decision (Version rollout): after sign-in the shell asks `journey.forApp(<app key>).release()` and runs the
 * version it names (an empty version means the newest that was built), with the channel's configuration and request headers that go with it.
 * A version that is not built, or cannot be loaded, is replaced by the newest one that can, so a bad release never leaves a blank page.
 */
export const MFE_NAMES: MfeName[] = ['catalog', 'checkout'];

export type Source = 'release' | 'latest' | 'fallback';
export interface Resolved {
  app: MfeName;
  version: string;
  /** Why this version: Journey named it, it is the newest built (Journey named none, or one that is not built), or the one asked for failed to load. */
  source: Source;
  /** The channel Journey put this visitor on (stable, green …) and why (user, percent, default). */
  channel: string;
  reason: string;
}

export async function loadManifest(): Promise<MfeManifest> {
  try {
    const r = await fetch('/mfe/manifest.json', { cache: 'no-store' });
    return r.ok ? ((await r.json()) as MfeManifest) : {};
  } catch {
    return {};
  }
}

/** The version to run for an app: the one Journey named for this visitor, when it was built; else the newest built. */
export function resolveVersion(app: MfeName, manifest: MfeManifest, release?: Release): Resolved | undefined {
  const built = manifest[app];
  if (!built) return undefined;
  const channel = release?.channel ?? 'stable';
  const reason = release?.reason ?? 'default';
  const want = release?.version;
  if (want && built.versions.some((v) => v.version === want)) return { app, version: want, source: 'release', channel, reason };
  return { app, version: built.latest, source: 'latest', channel, reason };
}

const containerOf = (app: MfeName, version: string) => `${app}_${version.replaceAll('.', '_')}`;
let started = false;
const registered = new Set<string>();

async function loadVersion(app: MfeName, version: string): Promise<MfeModule> {
  if (!started) {
    init({ name: 'maple_shell', remotes: [], shared: {} });
    started = true;
  }
  const name = containerOf(app, version);
  if (!registered.has(name)) {
    registerRemotes([{ name, entry: `/mfe/${app}/${version}/remoteEntry.js`, type: 'module' }]); // the Vite plugin builds an ES module
    registered.add(name);
  }
  const mod = await loadRemote<{ default: MfeModule }>(`${name}/App`);
  if (!mod?.default?.mount) throw new Error(`${app} ${version} does not expose a mount function`);
  return mod.default;
}

/** Loads the wanted version, or (when it fails) the newest older version that loads. */
export async function loadApp(want: Resolved, manifest: MfeManifest): Promise<{ resolved: Resolved; mod: MfeModule } | undefined> {
  const tried = [want.version];
  try {
    return { resolved: want, mod: await loadVersion(want.app, want.version) };
  } catch (e) {
    console.warn(`[Maple] ${want.app} ${want.version} could not be loaded`, e);
  }
  const rest = [...(manifest[want.app]?.versions ?? [])].reverse().map((v) => v.version).filter((v) => !tried.includes(v));
  for (const version of rest) {
    try {
      return { resolved: { ...want, version, source: 'fallback' }, mod: await loadVersion(want.app, version) };
    } catch (e) {
      console.warn(`[Maple] ${want.app} ${version} could not be loaded`, e);
    }
  }
  return undefined;
}
