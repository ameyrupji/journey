import type { Release } from '@journey/sdk';

/**
 * The rrweb module: which build of rrweb records the visitor's session. Each version is built on its own (web/modules) into `/modules/rrweb/<version>/rrweb.js`.
 * Which version a visitor gets is Journey's decision (Version Rollout, app "rrweb"), so a new rrweb can be tried on a few named people before everyone gets it.
 * With no answer, no rule that names a version, or a version that is not built or does not load, the SDK's own rrweb records: a recording never fails to start
 * because of a module.
 */
export interface RrwebModule {
  record: (options: never) => (() => void) | undefined;
  version: string;
}
export interface Loaded {
  /** The rrweb version that records, and where it came from: `release` (Journey named it) or `bundled` (the SDK's own). */
  version: string;
  source: 'release' | 'bundled';
  channel: string;
  reason: string;
}

interface Manifest {
  rrweb?: { latest: string; versions: Array<{ version: string }> };
}

async function builtVersions(): Promise<string[]> {
  try {
    const r = await fetch('/modules/manifest.json', { cache: 'no-store' });
    const m = r.ok ? ((await r.json()) as Manifest) : {};
    return m.rrweb?.versions.map((v) => v.version) ?? [];
  } catch {
    return [];
  }
}

/** The `record` function of the version Journey named for this visitor, or nothing (the SDK's own rrweb then records). `done` hears what was chosen. */
export async function loadRrweb(release: () => Promise<Release>, done: (l: Loaded) => void): Promise<RrwebModule['record'] | undefined> {
  const rel = await release().catch(() => undefined);
  const bundled = (): undefined => {
    done({ version: 'bundled', source: 'bundled', channel: rel?.channel ?? 'stable', reason: rel?.reason ?? 'default' });
    return undefined;
  };
  const want = rel?.version ?? '';
  if (!want || !/^[0-9][0-9A-Za-z.-]{0,39}$/.test(want) || !(await builtVersions()).includes(want)) return bundled();
  try {
    const mod = (await import(/* @vite-ignore */ `/modules/rrweb/${want}/rrweb.js`)) as RrwebModule;
    if (typeof mod.record !== 'function') return bundled();
    done({ version: mod.version, source: 'release', channel: rel?.channel ?? 'stable', reason: rel?.reason ?? 'default' });
    return mod.record;
  } catch (e) {
    console.warn(`[Maple] rrweb ${want} could not be loaded; the bundled one records`, e);
    return bundled();
  }
}
