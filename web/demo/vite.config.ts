import { defineConfig } from 'vite';

// The micro frontends are built into public/mfe/<app>/<version>/ by web/apps/build.mjs and served from here as /mfe/... .
// Each micro app has its own Spring Boot backend (sample-apps/maple-api). The browser calls /api on the demo's own
// origin, so the Journey SDK propagates its session headers; this proxy fans the calls out to the right service.
export default defineConfig({
  server: {
    proxy: {
      '/api/login': 'http://127.0.0.1:5193', // auth (the shell's backend)
      '/api/products': 'http://127.0.0.1:5191', // catalog
      '/api/recommendations': 'http://127.0.0.1:5191',
      '/api/cart': 'http://127.0.0.1:5192', // checkout
      '/api/checkout': 'http://127.0.0.1:5192',
    },
  },
});
