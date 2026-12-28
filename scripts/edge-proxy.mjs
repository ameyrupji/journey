#!/usr/bin/env node
// Opens a CloudFront copy that lives in an emulator in your browser. The emulator serves a distribution on its main port when the request
// carries the distribution's Host header, and its own address for it is only reachable inside its container, so this proxy adds that header
// and forwards everything else untouched. The emulator's CloudFront cannot reach a service on this machine either (it only serves origins
// inside the emulator), so the proxy also stands in for the distribution's API origins.
//
//   node scripts/edge-proxy.mjs [journey] [port]   the Journey UI (scripts/deploy-ui.sh local) in the Journey emulator (:9297).
//                                                  Default http://localhost:5174. /auth/* goes to the sample auth app (:5193), the
//                                                  demo sign-in; /api/* goes to the query API (:8081) with the prefix removed
//                                                  (--cloudfront-api sends /api through CloudFront, where it answers 502).
//   node scripts/edge-proxy.mjs maple [port]       Maple Market (scripts/deploy-maple-market.sh) in the apps emulator (:9298).
//                                                  Default http://127.0.0.1:5181. /api/... goes to catalog :5191, checkout :5192 or
//                                                  auth :5193, by the same path patterns as infra/terraform/sample-apps/site.tf.
import http from 'node:http';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const profile = args.includes('maple') ? 'maple' : 'journey';
const port = Number(args.find((a) => /^\d+$/.test(a)) ?? (profile === 'maple' ? 5181 : 5174));
const viaCloudfront = args.includes('--cloudfront-api');
const local = (p) => ({ host: '127.0.0.1', port: p });

const cfg = {
  journey: {
    emulator: Number(process.env.EMULATOR_PORT ?? 9297),
    tf: ['-chdir=infra/terraform/journey', 'output', '-state=localedge.tfstate', '-raw', 'edge_domain'],
    hint: 'scripts/up.sh, then scripts/deploy-ui.sh local',
    // [prefix, target, how many characters of the prefix to drop]
    routes: [
      ['/auth/', local(5193), 5],
      ...(viaCloudfront ? [] : [['/api/', local(8081), 4]]),
    ],
  },
  maple: {
    emulator: 9298,
    tf: ['-chdir=infra/terraform/sample-apps', 'output', '-state=apps.tfstate', '-raw', 'domain'],
    hint: 'scripts/up.sh, then scripts/deploy-maple-market.sh',
    routes: [
      ['/api/login', local(5193), 0],
      ['/api/products', local(5191), 0],
      ['/api/recommendations', local(5191), 0],
      ['/api/cart', local(5192), 0],
      ['/api/checkout', local(5192), 0],
    ],
  },
}[profile];

let domain = process.env.EDGE_DOMAIN ?? '';
if (!domain) {
  try {
    domain = execFileSync('terraform', cfg.tf, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    /* handled below */
  }
}
if (!domain) {
  console.error(`No distribution in the emulator. Run ${cfg.hint}.`);
  process.exit(1);
}

const emulator = { host: '127.0.0.1', port: cfg.emulator };
const forward = (req, res, target, secure, host, path = req.url) => {
  const mod = secure ? https : http;
  const up = mod.request({ ...target, method: req.method, path, headers: { ...req.headers, host }, ...(secure ? { rejectUnauthorized: false } : {}) }, (r) => {
    res.writeHead(r.statusCode ?? 502, r.headers);
    r.pipe(res);
  });
  up.on('error', (e) => {
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' });
    res.end(`Bad gateway: ${e.message}\n`);
  });
  req.pipe(up);
};

http
  .createServer((req, res) => {
    const url = req.url ?? '/';
    // the same prefix match as a CloudFront path pattern ending in *
    const hit = cfg.routes.find(([prefix]) => url.startsWith(prefix));
    if (hit) return forward(req, res, hit[1], false, `${hit[1].host}:${hit[1].port}`, url.slice(hit[2]) || '/');
    forward(req, res, emulator, true, domain);
  })
  .listen(port, '127.0.0.1', () => console.log(`${profile === 'maple' ? 'Maple Market' : 'Journey UI'} served by the emulator's CloudFront (${domain}): http://127.0.0.1:${port}`));
