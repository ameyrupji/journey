import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  build: { sourcemap: true, target: 'es2022' },
  // The demo sign-in (the sample auth app) under /auth, as scripts/edge-proxy.mjs does for the CloudFront copy.
  server: { proxy: { '/auth': { target: 'http://localhost:5193', rewrite: (p) => p.replace(/^\/auth/, '') } } },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./test/setup.ts'],
    include: ['test/**/*.test.{ts,tsx}'],
    css: false,
    env: { VITE_MOCK: '1' },
  },
});
