# Installed Claude skills and plugins

A record of every third-party skill or plugin added to this project: where it came from, exactly which version was
installed, what it does, and how to remove it. Add a row and a log entry whenever something new is installed.

All third-party skills were read before installing (their `SKILL.md` files, scripts and hooks were checked for network
calls, shell execution and obfuscation). Installs are **project scope**: they live in `.claude/` in this repo and affect
only sessions opened in this folder. A new Claude Code session is needed before newly installed skills appear.

**These third-party skills are not committed** (`.gitignore` skips them): after cloning, install them again from the sources
below at the pinned commits. Skills we wrote ourselves (for example `design-laws`) live in `.claude/skills/` and are committed.

## Summary

| Name | Kind | Source (pinned commit) | License | Location | Status |
|---|---|---|---|---|---|
| founder-skill (11 skills) | Skills | [Jakeschincariol/founder-skill](https://github.com/Jakeschincariol/founder-skill) @ `fd9385b0cfe1b96bebce3898fbd506d73eff5a9d` (v1.0, 2026-10-06) | MIT | `.claude/skills/founder-*` | Installed 2026-11-26 |
| napkin | Skill (always active) | [blader/napkin](https://github.com/blader/napkin) @ `27fa60a895de4383b26a539136bc983155cb979c` (v6.0.0, 2026-02-20) | MIT | `.claude/skills/napkin` | Installed 2026-11-26 |
| ponytail (6 skills) | Skills only (its hooks are not installed) | [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail) @ `ebd8654c2c627f721eb8f9c0d1bd4090a29f9e10` (plugin v5.3.3, 2026-11-22) | MIT | `.claude/skills/ponytail*` | Installed 2026-11-26 |
| awesome-design-md | Reference files (not a skill) | [VoltAgent/awesome-design-md](https://github.com/VoltAgent/awesome-design-md) @ `fcc70284932276d085f01ef9f83edde90b1258cb` (2026-10-28) | MIT | `.claude/reference/awesome-design-md/` | Installed 2026-11-26 |
| claude-mem | Plugin (global hooks + background worker) | [thedotmack/claude-mem](https://github.com/thedotmack/claude-mem) @ `ad682a38da4cdbd2076451f595adc7db512a626c` (v17.0.2, 2026-11-26) | Apache-2.0 | n/a | **Not installed: waiting for confirmation** (see below) |

## Details

### founder-skill
Eleven startup-planning skills: `founder-board`, `founder-brand`, `founder-cfo`, `founder-competitors`,
`founder-consumer`, `founder-launch`, `founder-marketing`, `founder-offer`, `founder-ops`, `founder-plan`,
`founder-pricing`. Four include small local Python calculators (`unit_economics.py`, `panel.py`, `compile.py`,
`van_westendorp.py`) that make no network calls.
- `founder-consumer` starts a panel of buyer sub-agents (default 100, `--quick` for 20), which uses a lot of tokens.
- Not relevant to the Journey codebase itself; it is for business planning.
- The repo's own tests and plugin manifest were not copied.

### napkin
Keeps a per-repo runbook at `.claude/napkin.md` that Claude reads at the start of every session and updates with
recurring gotchas and your directives (max 10 per category, each with a "Do instead" line). The skill says it is always
active. Expect Claude to create and edit `.claude/napkin.md` in this repo. Anything written there is plain text in the
project folder, so do not put secrets or PHI in it.

### ponytail
"Lazy senior dev" mode: smallest complete change, reuse before writing, and a closing line on what was skipped.
Installed skills: `ponytail`, `ponytail-audit`, `ponytail-debt`, `ponytail-gain`, `ponytail-help`, `ponytail-review`.
- The plugin also has Claude hooks (session start, prompt tracking, an optional task-board ledger under
  `~/.config/ponytail/` and an optional webhook, off by default). **Those hooks were not installed**, so ponytail only
  applies when invoked or when Claude matches a coding task. `ponytail-gain` and `ponytail-debt` rely on data the hooks
  collect and will have little to show.
- To get the full plugin later (hooks included): `/plugin marketplace add DietrichGebert/ponytail`, then
  `/plugin install ponytail@ponytail`. That installs at user scope, so remove the project copies first to avoid duplicates.

### awesome-design-md
*Not in the repository* (`.claude/reference/` is git-ignored: it is a third-party copy). To get it back: clone [VoltAgent/awesome-design-md](https://github.com/VoltAgent/awesome-design-md) into `.claude/reference/awesome-design-md`.

84 brand design descriptions (`design-md/<brand>/DESIGN.md`, for example `stripe`, `linear.app`, `vercel`, `mongodb`,
`clickhouse`, `notion`). It is a collection, not a skill. To use one, copy that brand's `DESIGN.md` next to the app it
should style (for example `web/ui/DESIGN.md`) and ask Claude to build or restyle the UI to match. Note: brand names and
styles belong to their owners; use them as inspiration for the Journey UI, not to imitate a company's product.

### claude-mem (pending)
A memory plugin, not a skill. It was reviewed but **not installed**, because it works very differently from the others:
- It installs **global** hooks (setup, session start, prompt submit, after every tool call) that apply to every project
  on this machine, plus a background worker service (Bun) with a local web viewer.
- It records what Claude reads, edits and runs, and stores it in `~/.claude-mem` (SQLite and a vector index). Its README
  says an AI model summarises that activity, and that **anonymous usage analytics are on by default**
  (`npx claude-mem telemetry disable` turns them off). Cloud sync is opt-in. Screenshots are kept by default.
- This project is HIPAA-driven. Nothing real is stored in it today, but a tool that persistently captures all tool
  output should be a deliberate choice, with telemetry off and `<private>` tags for anything sensitive.
- Installing it: `npx claude-mem install` (interactive), or `/plugin marketplace add thedotmack/claude-mem` then
  `/plugin install claude-mem`, then restart Claude Code.

## How to remove

Project-scope items are plain folders, so removing them is deleting the folder and the line in the table above.
- founder-skill: delete `.claude/skills/founder-*`
- napkin: delete `.claude/skills/napkin` (and `.claude/napkin.md` if it was created)
- ponytail: delete `.claude/skills/ponytail*`
- awesome-design-md: delete `.claude/reference/awesome-design-md`

## How to update
Re-clone the source repo, review the diff since the pinned commit, copy the changed folders over, and update the
commit in the table and the log below.

## Log

| Date | Action | Notes |
|---|---|---|
| 2026-11-26 | Installed founder-skill (11 skills) | Reviewed all `SKILL.md` files and the four Python scripts. |
| 2026-11-26 | Installed napkin v6.0.0 | Reviewed in full. Always-active; writes `.claude/napkin.md`. |
| 2026-11-26 | Installed ponytail skills (6) | Hooks and plugin manifest deliberately not installed. |
| 2026-11-26 | Added awesome-design-md as reference | 84 brand `DESIGN.md` files; not a skill. |
| 2026-11-26 | claude-mem reviewed, not installed | Global hooks, background worker, telemetry on by default. Waiting for confirmation. |
