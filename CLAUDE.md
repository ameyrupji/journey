# Journey AWS: rules for working in this repo

- **New machine?** Run `scripts/doctor.sh` (what is missing), then `scripts/up.sh` (whole local stack; `SEED=1` adds demo data), and read `docs/setup.md`
  (install list, the admin token for the UI, how to run every test, ports, fixes). `scripts/down.sh` stops it. The stack needs Docker, Go, Node 22+, pnpm,
  the AWS CLI, JDK 21 and Maven; no AWS account.

- **Every change to `web/ui` (a page, a component, a form, copy, CSS, a route) is checked with the `design-laws` skill before it is called done.**
  It walks the 20 design laws with evidence (a screenshot of the real UI, not only the code), fixes the gaps in the same change, and updates the
  line for that page in `docs/design-audit.md`. The skill is in `.claude/skills/design-laws/SKILL.md`.
- **Never put a row of action buttons (Edit, History, Delete, Compare, Activate …) in a table row, list item or card.** Put the actions of a row in a "⋯"
  menu (`web/ui/src/components/RowMenu.tsx`): at most two buttons per row, the destructive action last, in red, and asking first. This is enforced by
  `web/ui/test/design-guard.test.tsx` (it renders the list pages and scans the source), so a new page or row that breaks it fails the tests: fix the page,
  do not loosen the test. A new list page goes into the guard's `PAGES` list.
- Docs live in `docs/` (`contracts.md` is the reference for the API and the pages, `architecture.md` the design, `backlog.md` what is left). Change
  them in the same change as the code.
- Run the tests that fit the change: `go vet ./... && go test ./...` in `services/`, `npx tsc --noEmit && npx vitest run` in `web/ui/`, and for
  anything that touches the real stack the browser tests in `integration/` (`browser-test-seeded.mjs` on a seeded stack, `browser-test.mjs` on a
  fresh one; reseed with `SEED=1 ./stack.sh` before the seeded one). `./stack.sh stop` can leave processes behind: check the ports are free first.
