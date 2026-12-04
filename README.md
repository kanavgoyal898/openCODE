# openCODE

[![CI](https://github.com/kanavgoyal898/openCODE/actions/workflows/ci.yml/badge.svg)](https://github.com/kanavgoyal898/openCODE/actions/workflows/ci.yml)
[![CodeQL](https://github.com/kanavgoyal898/openCODE/actions/workflows/codeql.yml/badge.svg)](https://github.com/kanavgoyal898/openCODE/actions/workflows/codeql.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Conventional Commits](https://img.shields.io/badge/Conventional%20Commits-1.0.0-fe5196.svg)](https://www.conventionalcommits.org)

**Watch the open-source repos you care about. Have Claude Code triage every new issue and PR, write a plan, and draft the comment, all before you write a line of code.**

> **Status: early development.** The core, the daemon, the CLI and the VS Code extension work. Approved drafts can be posted to GitHub, approved plans can be implemented in a local worktree, and an approved implementation can be opened as a PR. openCODE isn't published to npm or the Marketplace yet: install it from a checkout ([Install](#install)).

## What it does

- **Tracks** issues and PRs on the repositories you choose (ETag-efficient polling, with filters for labels, bots and keywords).
- **Alerts** you through VS Code notifications, or OS notifications when VS Code is closed.
- **Analyses** each item with the Claude Code CLI against a local mirror of the repo: summary, root-cause hypothesis, affected files, a step-by-step plan, risks, a test plan, and a draft comment or review.
- **Draft-only.** Nothing is posted and no code is written until you approve it. Approved implementations run in an isolated git worktree, and a PR is opened only when you approve that too.
- **Saves credits** with a persistent per-repo store. A repo "profile" is built once and refreshed incrementally. Analyses are cached by content hash. Follow-ups resume the Claude session. Model tiers (Haiku → Sonnet → Opus) and a daily budget cap keep spending down.
- **Lets you own the data.** You get full CRUD over repos, profiles, items, analyses, drafts and notes from both the VS Code extension and the CLI, plus JSON export and import.

## Requirements

- Node.js 24+
- [GitHub CLI](https://cli.github.com/), authenticated (`gh auth login`)
- [Claude Code](https://docs.claude.com/en/docs/claude-code), logged in (`claude`)
- VS Code 1.95+ (for the extension)

## Install

From a checkout (Node 24):

```bash
git clone https://github.com/kanavgoyal898/openCODE.git
cd openCODE
npm ci
npm run package                          # builds everything and writes opencode-<version>.vsix
npm install -g ./packages/cli            # puts `opencode` on your PATH (linked to this checkout)
code --install-extension opencode-*.vsix # the VS Code extension
opencode daemon install                  # optional: start the daemon at login
```

Then add a repository with `opencode add owner/name`, or use the **+** button in the openCODE sidebar.

- **The daemon** starts on demand whenever the CLI or the extension needs it. `opencode daemon install` instead runs it at login: launchd on macOS (`~/Library/LaunchAgents/dev.opencode.daemon.plist`), `systemd --user` on Linux. It restarts the daemon if it crashes, but `opencode daemon stop` still stops it. The service gets the `PATH` of the shell you installed it from, so it can find `git`, `gh` and `claude`. Re-run the install if those move, and remove the service with `opencode daemon uninstall`. Tokens are never written into the service file; the daemon asks `gh` at runtime.
- **Upgrading:** `git pull && npm ci && npm run package`, reinstall the `.vsix`, then `opencode daemon restart`. With the service installed, `daemon start` and `daemon restart` go through launchd/systemd, so the daemon stays supervised.
- **Data** lives in `~/.opencode` (set `OPENCODE_HOME` to move it, and the extension's `opencode.home` to match).

## Development

```bash
npm ci
npm run check       # lint + format check + build + tests (what CI runs)
```

To try the extension without installing it, open the repo in VS Code and press **F5**.

## Using the CLI

The CLI talks to a background daemon. The daemon starts automatically the first time you need it, and all data lives in `~/.opencode` (override with `OPENCODE_HOME`).

```bash
opencode add facebook/react            # watch a repo; already-open items go to the backlog
opencode inbox                         # new and changed items that need a look
opencode show facebook/react#123       # triage, latest plan, drafts and notes
opencode plan facebook/react#123       # plan + draft comment (cached: a repeat costs $0)
opencode plan facebook/react#123 --deep  # use the deep model (Opus)
opencode refine facebook/react#123 "smaller change, no new deps"
opencode draft edit 7                  # edit a draft in $EDITOR; your text is what gets posted
opencode cost                          # today's Claude spend vs. the daily budget
```

| Area              | Commands                                                                                                   |
| ----------------- | ---------------------------------------------------------------------------------------------------------- |
| Daemon            | `status`, `daemon start/stop/restart/status/logs`                                                          |
| Repos             | `add`, `remove [--purge]`, `repos`, `repo set` (poll interval, lazy, pause, labels, models), `poll`        |
| Items             | `inbox`, `backlog`, `items`, `show`, `track`, `set`, `ignore`, `done`                                      |
| Analysis          | `triage`, `plan [--deep \| --edit]`, `refine`, `process`, `history`, `cache clear`                         |
| Implementation    | `implement [--deep \| --restart]`, `changes [--diff \| --discard]`, `pr [--draft]`                         |
| Your data         | `drafts` / `draft show/edit/post/discard/rm`, `notes` / `note add/edit/rm`, `profile show/edit/rebuild/rm` |
| Settings and data | `cost`, `config get/set` (e.g. `config set budget.dailyUsd 10`), `db export/import/path`                   |

Items are referenced as `owner/name#12`, `owner/name/12` or a GitHub URL. Anything you edit (plans, drafts, profiles) is never silently overwritten by a later run. Nothing is ever posted to GitHub without an explicit approval.

To implement an approved plan, run `opencode implement <ref>`. Claude carries out **the plan as you approved it**; it never sees the raw issue text. The work happens in a separate git worktree on the branch `opencode/<kind>-<n>`, and the result is committed locally. Nothing is pushed. Before it starts, openCODE asks you to confirm, because Claude will edit files and run commands, including the repo's own build and test scripts, on your machine. Review the result with `opencode changes <ref> --diff` (or open the worktree), and throw it away with `changes --discard`. A second run needs `--restart`. Each run is capped by `budget.implementRunUsd` (default $3). See [ADR 0004](docs/adr/0004-implementation-runs-follow-the-approved-plan.md).

When you're happy with an implementation, run `opencode pr <ref>` (`--draft` opens it as a draft PR). It shows the PR description, which you can edit first with `opencode draft edit`, and asks for confirmation. It then forks the repo if you can't push to it, pushes `opencode/issue-<n>`, and opens the PR. Running it again updates the open PR to your current description instead of opening a duplicate. openCODE never overwrites a branch of the same name that it didn't push. In VS Code, use the **Open Pull Request…** CodeLens on the PR description draft or the item's menu.

To post a draft, run `opencode draft post <id>`. It prints the text and the target issue or PR, asks for confirmation (`--yes` skips the question), and then posts exactly that text: a comment, or a `COMMENT` review on a PR. If the draft changes in the meantime, nothing is posted. If an attempt's outcome is unknown, for example after a network error, openCODE won't post the draft again until you've checked GitHub and passed `--force`.

## Using the VS Code extension

Install the `.vsix` (see [Install](#install)), or press **F5** in a checkout to run it in an Extension Development Host. The extension needs the `opencode` CLI to start the daemon. If the CLI isn't on your PATH, set `opencode.cliPath`.

- **openCODE sidebar** (eye icon). It lists watched repos and their active issues and PRs, with each repo's **Backlog** and **Done & ignored** groups collapsed underneath. Right-click an item to **Plan**, **Refine**, **Triage**, **Implement…** (then **Show Implementation** for its diff or worktree), open its draft, star it, ignore it or mark it done. Right-click a repo to poll, pause, edit or rebuild its profile, or remove it.
- **Plans, drafts and profiles open as normal editors** (`opencode:` documents). Saving writes your version back to the database as a user edit, which later runs never overwrite. Draft editors have **Approve & Post…** and **Discard** CodeLenses. Posting asks you to confirm the exact text and the target issue or PR first.
- **Status bar.** It shows how many items you haven't seen and today's Claude spend, or tells you when the daemon is offline.
- **Notifications.** When a new relevant item has been analysed, a notification offers **Open Plan** and **Ignore**. Turn these off with `opencode.notifications`.
- **Settings:** `opencode.cliPath`, `opencode.home` (must match the daemon's `OPENCODE_HOME`) and `opencode.notifications`.

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md). AI agents must follow [AGENTS.md](AGENTS.md). In short: branch from `main`, use Conventional Commits, open a PR, and the PR is squash-merged once CI is green.

## License

[MIT](LICENSE)
