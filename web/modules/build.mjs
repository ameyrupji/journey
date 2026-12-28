#!/usr/bin/env node
// Builds every version of the rrweb module listed in web/modules/rrweb/versions.json (oldest first), each as one ES module:
//   web/demo/public/modules/rrweb/<version>/rrweb.js   exports { record, version }
//   web/demo/public/modules/manifest.json              { rrweb: { latest, versions: [{ version, title, notes }] } } for what has been built
// The versions are npm aliases in modules/rrweb/package.json (rrweb-v2-1-7 → rrweb@2.1.7 …), so all of them are installed side by side.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const here = dirname(fileURLToPath(import.meta.url));
const mod = join(here, 'rrweb');
const out = join(here, '..', 'demo', 'public', 'modules');
const { build } = await import(createRequire(join(mod, 'package.json')).resolve('vite'));
const versions = JSON.parse(readFileSync(join(mod, 'versions.json'), 'utf8'));
const pkgOf = (v) => `rrweb-v${v.replaceAll('.', '-')}`;

for (const { version } of versions) {
  const target = pkgOf(version);
  if (!existsSync(join(mod, 'node_modules', target))) throw new Error(`rrweb ${version} is listed in versions.json but ${target} is not installed (add it to modules/rrweb/package.json, then pnpm install)`);
  console.log(`building rrweb ${version}`);
  await build({
    root: mod,
    configFile: false,
    logLevel: 'warn',
    define: { __RRWEB_VERSION__: JSON.stringify(version) },
    resolve: { alias: { 'rrweb-target': target } },
    build: {
      outDir: join(out, 'rrweb', version),
      emptyOutDir: true,
      minify: true,
      lib: { entry: join(mod, 'entry.ts'), formats: ['es'], fileName: () => 'rrweb.js' },
    },
  });
}

const built = versions.filter((v) => existsSync(join(out, 'rrweb', v.version, 'rrweb.js')));
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'manifest.json'), JSON.stringify({ rrweb: { latest: built.at(-1)?.version ?? '', versions: built } }, null, 2) + '\n');
console.log('manifest: rrweb', built.map((v) => v.version).join(', '));
