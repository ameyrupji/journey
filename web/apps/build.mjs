#!/usr/bin/env node
// Builds every version of the micro frontends (or of one: `node build.mjs catalog`) and writes the manifest the shell reads.
//   web/apps/<app>/versions.json   the versions, oldest first (version, title, notes)
//   web/apps/<app>/src/<version>/  the source of that version (a version is a folder: a released version is never edited again)
//   web/demo/public/mfe/<app>/<version>/remoteEntry.js   the build (a Module Federation remote)
//   web/demo/public/mfe/manifest.json                    what has been built
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, '..', 'demo', 'public', 'mfe');
const APPS = ['catalog', 'checkout'];
const only = process.argv[2];
if (only && !APPS.includes(only)) {
  console.error(`unknown micro app "${only}" (${APPS.join(', ')})`);
  process.exit(2);
}

for (const app of only ? [only] : APPS) {
  const versions = JSON.parse(readFileSync(join(here, app, 'versions.json'), 'utf8'));
  for (const { version } of versions) {
    if (!existsSync(join(here, app, 'src', version, 'index.ts'))) throw new Error(`${app} ${version} is listed in versions.json but has no src/${version}/index.ts`);
    console.log(`building ${app} ${version}`);
    execFileSync('pnpm', ['exec', 'vite', 'build', '--logLevel', 'warn'], { cwd: join(here, app), stdio: 'inherit', env: { ...process.env, MFE_VERSION: version } });
  }
}

const manifest = {};
for (const app of APPS) {
  const versions = JSON.parse(readFileSync(join(here, app, 'versions.json'), 'utf8')).filter((v) => existsSync(join(out, app, v.version, 'remoteEntry.js')));
  if (versions.length) manifest[app] = { latest: versions[versions.length - 1].version, versions };
}
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log('manifest:', Object.entries(manifest).map(([a, m]) => `${a} ${m.versions.map((v) => v.version).join(', ')}`).join('; '));
