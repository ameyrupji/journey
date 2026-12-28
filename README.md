<p align="center"><img src="docs/assets/journey-logo.svg" alt="Journey" width="260"></p>

# Journey AWS

Captures user journeys across a website made of micro apps: rrweb session replays plus a timeline of front-end and
back-end events (traces, metrics, errors), searchable by username or session id. Runs on AWS (aws-emulator locally).

## Quick start

```bash
scripts/doctor.sh       # checks that Node, pnpm, Go, Docker, the AWS CLI, a JDK and Maven are installed
SEED=1 scripts/up.sh    # starts everything locally (no AWS account) with demo data; leave SEED out for an empty stack
scripts/down.sh         # stops it
```

Then open http://127.0.0.1:5173 (Journey UI) and http://127.0.0.1:5180 (demo shop). Full instructions, the sign-in (a username; `admin` can change settings),
the tests and fixes for common problems are in **[docs/setup.md](docs/setup.md)**.

## Where to read more

- Setup and tests on a new computer: [docs/setup.md](docs/setup.md)
- Architecture and decisions: [docs/architecture.md](docs/architecture.md)
- Deployment, what runs where in the two AWS accounts and their emulators: [docs/deployment.md](docs/deployment.md)
- Component contracts (APIs, data model): [docs/contracts.md](docs/contracts.md)
- Backlog (future work): [docs/backlog.md](docs/backlog.md)
- Go services (ingest, indexer, query-api): [services/](services/)
- Client SDK and Journey UI: [web/](web/)
- Terraform and local environment: [infra/](infra/) (see [infra/local/README.md](infra/local/README.md))
- Local end-to-end checks: `services/scripts/e2e.sh`, `integration/` (real browser; see [docs/setup.md](docs/setup.md))
- Demo data: `SEED=1 integration/stack.sh` (or `node integration/seed.mjs` on a running stack) fills the local stack with a few weeks of
  believable Maple Market traffic (three weeks, with three releases, errors of every kind and backend spans) through the real ingest path, so the Overview, Pages, Heat maps, Sessions, Issues and Performance pages have something
  to show. It is repeatable (`--seed=`), adjustable (`--days=`, `--scale=`) and does nothing when run twice (`--force` adds it again).
  The stack wipes its data on every start, so seed after starting it.

## Troubleshooting: machine is very slow, tests and Chrome time out

Symptoms: load average in the 20s or 30s, `fileproviderd` / `bird` / `mediaanalysisd` at the top of Activity Monitor,
vitest "worker timeout", Chrome or Puppeteer never launching, simple file edits taking minutes.

Cause: this project lives under `~/Documents`. When iCloud's "Desktop & Documents Folders" (or OneDrive) is on, the
file-sync daemon tries to upload every file we generate (tens of thousands in `node_modules`, plus Terraform provider
binaries and build output).

Fix (one time, recommended): keep generated folders out of sync.

```bash
# stop vite/dev servers first
scripts/nosync.sh                      # renames node_modules -> node_modules.nosync and symlinks it back
echo 'export TF_DATA_DIR="$HOME/.cache/journey-aws/terraform/$(basename "$PWD")"' >> ~/.zshrc
```

Better still: keep the project outside synced folders (for example `~/dev/journey-aws`).

There is no supported command to "pause" iCloud for a few hours. Pausing from System Settings is also not
available for Desktop & Documents, and turning that feature off changes where your files live, so do not do it
casually. `killall bird` only restarts the daemon, which then rescans. After a fix, give the machine 10 to 20 minutes to
finish the backlog; check `sysctl -n vm.loadavg` (should be below 8) before running the browser tests.

Never use `pkill -f 'Google Chrome'` to clean up test browsers: it closes your own Chrome. The browser test only
launches headless instances; stop leftovers with `pkill -f puppeteer_dev_chrome_profile`.

## License

[MIT](LICENSE): free to use, change and sell, with the copyright notice kept.
