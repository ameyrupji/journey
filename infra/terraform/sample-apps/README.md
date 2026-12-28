# sample-apps (apps account)

Terraform root for the second AWS account, the one a product team would own: **Maple Market** (the shell and micro frontends in
`web/demo` and `web/apps`) in a private S3 bucket behind one CloudFront distribution. Separate state from `../journey`, and on its own
emulator instance (`journey-apps-emulator`, port 9298, started by `scripts/up.sh`), so nothing in it is visible to the Journey account.
It is a test bed, not a copy of Journey's setup: no web firewall, no replication, no audit trail, no encryption keys.

| File | What it holds |
|---|---|
| `site.tf` | The site bucket (private, read through origin access control), the SPA rewrite function, and the distribution with the API routes |
| `variables.tf`, `providers.tf`, `versions.tf`, `outputs.tf` | The usual |
| `envs/local.tfvars` | The emulator: the backend is `host.docker.internal` on ports 5191 to 5193, plain HTTP |

The distribution routes `/api/login` and `/api/registry*` to auth, `/api/products*` and `/api/recommendations*` to catalog, `/api/cart*`
and `/api/checkout*` to checkout, and everything else to the bucket (a path without a dot opens `index.html`).

**What the emulator cannot do.** Its CloudFront serves only origins inside the emulator, so an origin on this machine answers 502 ("nothing in
this emulator serves the configured origin"), and ECS tasks cannot pull images, so the Spring Boot services cannot run inside it. They run
on the host (`scripts/up.sh`), and `node scripts/edge-proxy.mjs maple` stands in for the API origins, with the same path patterns as
`site.tf`. The static site (bucket, bucket policy, OAC, SPA function, cache headers) is served by the real emulated CloudFront.

Use it: `scripts/up.sh`, then `scripts/deploy-maple-market.sh` (builds, applies this root, uploads, clears the cache), then
`node scripts/edge-proxy.mjs maple` and open http://127.0.0.1:5181. The browser suite against it: `scripts/test-browser.sh maple`.

What is deployed where, and how: [../../../docs/deployment.md](../../../docs/deployment.md).
