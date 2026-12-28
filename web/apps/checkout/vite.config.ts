import { defineConfig } from 'vite';
import { federation } from '@module-federation/vite';

/**
 * One version of the checkout micro frontend, built as a Module Federation remote. `MFE_VERSION` (set by ../build.mjs) picks the folder it is
 * built from (`src/<version>/index.ts`) and where it goes: `web/demo/public/mfe/checkout/<version>/`, served by the shell as `/mfe/checkout/<version>/`.
 * The container is named after the version (`checkout_2_0_0`), so the shell can have two versions of the app registered at once.
 * Nothing is shared with the shell (no framework, no SDK: the shell passes the Journey instance in), so a version is one self-contained bundle.
 */
const version = process.env.MFE_VERSION;
if (!version) throw new Error('MFE_VERSION is not set: build with `node web/apps/build.mjs`');

export default defineConfig({
  base: `/mfe/checkout/${version}/`,
  plugins: [federation({ name: `checkout_${version.replaceAll('.', '_')}`, filename: 'remoteEntry.js', exposes: { './App': `./src/${version}/index.ts` }, shared: {}, dts: false })],
  build: { target: 'esnext', outDir: `../../demo/public/mfe/checkout/${version}`, emptyOutDir: true, minify: false },
});
