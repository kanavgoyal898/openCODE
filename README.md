# openCODE

[![CI](https://github.com/kanavgoyal898/openCODE/actions/workflows/ci.yml/badge.svg)](https://github.com/kanavgoyal898/openCODE/actions/workflows/ci.yml)
[![CodeQL](https://github.com/kanavgoyal898/openCODE/actions/workflows/codeql.yml/badge.svg)](https://github.com/kanavgoyal898/openCODE/actions/workflows/codeql.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Conventional Commits](https://img.shields.io/badge/Conventional%20Commits-1.0.0-fe5196.svg)](https://www.conventionalcommits.org)

**Watch the open-source repos you care about. Have Claude Code triage every new issue and PR, write a plan, and draft the comment, all before you write a line of code.**

openCODE is a local tool for open-source contributors and maintainers. You tell it which GitHub repositories to watch. When an issue or pull request is opened or updated, it alerts you and runs the [Claude Code CLI](https://docs.claude.com/en/docs/claude-code) in headless mode against a local copy of the repository. For each item you get:

- a summary of what is being asked or changed;
- a plan of action: root-cause hypothesis, affected files, steps, risks and a test plan;
- a draft comment or PR review, ready to edit.

Nothing is posted to GitHub and no code is written until you approve it. When you do approve, openCODE can post your edited draft, implement the approved plan in an isolated git worktree, and open the pull request for you.

You use it from the **terminal dashboard** (`opencode`: a full-screen, live view of every issue and PR with its plan and drafts), the one-shot **`opencode` commands**, or **VS Code**. All of them talk to a small **local daemon** that does the polling, analysis and bookkeeping.

> **Status: 1.0.** It isn't published to npm or the VS Code Marketplace yet; install it from a checkout ([Install](#install)).

## Contents

- [What it does](#what-it-does)
- [How it works](#how-it-works)
- [Requirements](#requirements)
- [Install](#install)
- [Using the dashboard](#using-the-dashboard)
- [Using the CLI](#using-the-cli)
- [Using the VS Code extension](#using-the-vs-code-extension)
- [Configuration](#configuration)
- [For developers](#for-developers)
  - [Repository tour](#repository-tour)
  - [Setting up a development environment](#setting-up-a-development-environment)
  - [Running from source without touching your real data](#running-from-source-without-touching-your-real-data)
  - [Everyday commands](#everyday-commands)
  - [Testing](#testing)
  - [Debugging](#debugging)
  - [Making common changes](#making-common-changes)
  - [Safety rules you must not break](#safety-rules-you-must-not-break)
- [Troubleshooting](#troubleshooting)
- [Contributing](#contributing)
- [License](#license)

## What it does

- **Tracks** issues and PRs on the repositories you choose. Polling is ETag-based, so an unchanged repo costs no GitHub rate limit. Filters cover labels, bots, draft PRs and keywords.
- **Alerts** you through VS Code notifications, or OS notifications when VS Code is closed.
- **Analyses** each item with the Claude Code CLI against a local mirror of the repo. You get a summary, a root-cause hypothesis, affected files, a step-by-step plan, risks, a test plan, and a draft comment or review.
- **Draft-only.** Nothing is posted and no code is written until you approve it. Approved implementations run in an isolated git worktree, and a PR is opened only when you approve that too.
- **Saves credits** with a persistent per-repo store:
  - A repo "profile" is built once and refreshed incrementally.
  - Analyses are cached by content hash, so asking again for the same thing costs $0.
  - Follow-ups resume the Claude session.
  - Model tiers (Haiku for triage, Sonnet for plans, Opus only on request) and a daily budget cap keep spending down.
- **Lets you own the data.** You get full create/read/update/delete over repos, profiles, items, analyses, drafts and notes from both the extension and the CLI, plus JSON export and import. Your edits are never silently overwritten.

## How it works

```
 ┌──────────────┐   JSON-RPC over a unix socket    ┌──────────────────────────────────────────┐
 │ VS Code      │◀────────────────────────────────▶│ opencode daemon (one per machine)        │
 │ extension    │   ~/.opencode/opencode.sock      │                                          │
 └──────────────┘                                  │  scheduler ── polls GitHub (Octokit)     │
 ┌──────────────┐                                  │  job queue ── runs `claude -p` analyses  │
 │ opencode CLI │◀────────────────────────────────▶│  store ────── SQLite ~/.opencode/*.db    │
 └──────────────┘                                  │  mirrors ──── git clones + worktrees     │
                                                   └───────────┬──────────────┬───────────────┘
                                                               │              │
                                                     GitHub API (gh auth)   Claude Code CLI
```

- **The daemon owns all state** ([ADR 0002](docs/adr/0002-daemon-owns-state.md)). The VS Code extension and the CLI are thin clients: they never open the database themselves. This keeps native modules such as `better-sqlite3` out of VS Code's Electron runtime, and it guarantees exactly one poller. The daemon starts on demand the first time either client needs it.
- **Claude runs through the Claude Code CLI** (`claude -p --output-format json`), using your existing Claude login ([ADR 0003](docs/adr/0003-claude-cli-headless-draft-only.md)). openCODE never sees an API key. Analysis runs get read-only tools only.
- **GitHub access** uses the token from `gh auth token` (or `GITHUB_TOKEN`) at runtime. It is never stored or logged.

### The life of one item

1. **Poll.** Every `pollIntervalSec` (default 5 minutes), the scheduler asks GitHub for issues and PRs updated since the last poll. When you first add a repo, the items already open go to the **backlog** without being analysed, so a big repo doesn't use up credits on day one.
2. **Filter (free).** Rule-based filters drop bots, draft PRs, excluded labels and keywords before any Claude call.
3. **Triage (cheap).** A short Haiku run decides whether the item is relevant and estimates its category and difficulty.
4. **Plan.** For relevant items, a Sonnet run in a fresh worktree of the repo writes the plan and, if useful, a draft comment or review. The prompt includes the cached **repo profile**, so Claude doesn't re-explore the codebase each time.
5. **Cache.** Every analysis is stored with a hash of everything that went into it: the item's title, body, labels, state and head SHA; its comments; the repo profile version; your notes; the model; and the prompt version. If none of that changed, the stored result is reused for free. Switching models or editing a note means a new, paid run.
6. **Alert.** The daemon notifies connected clients. VS Code shows a notification and updates the sidebar and status bar.
7. **You decide:**
   - edit the draft and **post** it;
   - **refine** the plan with your own instructions;
   - **implement** it, which runs Claude with edit tools in an isolated worktree and commits locally;
   - **open a PR** from the result;
   - **ignore** the item.

Each step that touches GitHub asks you to confirm the exact text first and is recorded in an audit log.

The full design is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), and the reasons behind key decisions are in [docs/adr/](docs/adr/).

## Requirements

| Tool                                                                  | Why                                                      | Check              |
| --------------------------------------------------------------------- | -------------------------------------------------------- | ------------------ |
| [Node.js 24+](https://nodejs.org/) (see `.nvmrc`)                     | Runs the daemon and the CLI                              | `node -v`          |
| [GitHub CLI](https://cli.github.com/), authenticated                  | Provides the GitHub token at runtime and git credentials | `gh auth status`   |
| [Claude Code](https://docs.claude.com/en/docs/claude-code), logged in | Does the analysis (`claude -p`)                          | `claude --version` |
| git 2.40+                                                             | Repo mirrors and worktrees                               | `git --version`    |
| [VS Code](https://code.visualstudio.com/) 1.95+ (optional)            | For the extension                                        | `code --version`   |

macOS and Linux are fully supported. The daemon uses a unix socket, and `opencode daemon install` supports launchd and systemd.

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

If `code` isn't on your PATH, install the `.vsix` from VS Code instead: open the Command Palette and run **Extensions: Install from VSIX…**.

Then add a repository with `opencode add owner/name`, or use the **+** button in the openCODE sidebar. Claude spend is capped at $5 a day by default. To lower the cap before you add a busy repository, run, for example, `opencode config set budget.dailyUsd 2`.

- **The daemon** starts on demand whenever the CLI or the extension needs it. `opencode daemon install` instead runs it at login:
  - **Service:** launchd on macOS (`~/Library/LaunchAgents/dev.opencode.daemon.plist`), `systemd --user` on Linux.
  - **Restarts:** it restarts the daemon if it crashes, but `opencode daemon stop` still stops it.
  - **PATH:** the service gets the `PATH` of the shell you installed it from, so it can find `git`, `gh` and `claude`. Re-run the install if those move.
  - **Removing it:** `opencode daemon uninstall`.
  - **Tokens:** never written into the service file; the daemon asks `gh` at runtime.
- **Upgrading:** `git pull && npm ci && npm run package`, reinstall the `.vsix`, then `opencode daemon restart`. With the service installed, `daemon start` and `daemon restart` go through launchd/systemd, so the daemon stays supervised.
- **Data** lives in `~/.opencode`. To move it, set `OPENCODE_HOME`, and set the extension's `opencode.home` to match.

## Using the dashboard

Run `opencode` (or `opencode dashboard`) in a terminal. It starts the daemon if needed and opens a full-screen view that updates live as items arrive and analyses finish:

```text
openCODE 1.3.0 ● connected                              queue 0 running, 1 waiting · today $0.42 of $5.00
╭ Repos ─────────────╮╭ facebook/react ─────────────────────────╮╭ facebook/react#123 ───────────────────╮
│   facebook/react 2 ││ Issues 41   Pull requests 2             ││ Crash when the config is empty        │
│   octo/lib         ││ ●★ #123 Crash when the c…  bug  2h      ││ facebook/react#123 · issue · open ·   │
│ ⏸ old/repo         ││    #98 Question about the…      3d      ││ [bug] [good first issue]              │
│                    ││ ▸ Backlog (37)                          ││ Triage · haiku · $0.0012              │
│                    ││ ▸ Done & ignored (12)                   ││ relevant · bug · easy                 │
│                    ││                                         ││ Plan · sonnet · $0.08 · 1h ago        │
│                    ││                                         ││ Comment draft #7 · only on your mach… │
╰────────────────────╯╰─────────────────────────────────────────╯╰───────────────────────────────────────╯
Plan ready ($0.08). A draft reply is waiting for your review; nothing is posted until you approve it.
↑↓ move  tab issues/PRs  enter open  / filter  t triage  p plan  a post  s star  x ignore  ? help  q quit
```

- **Three panes** at 120 columns or wider: your repos, the selected repo's **Issues** and **Pull requests** (as on GitHub's tabs, with active items first and **Backlog** and **Done & ignored** underneath), and the selected item's details: triage, plan, implementation, drafts and notes. Narrower terminals show one pane at a time; **enter** opens an item and **esc** goes back.
- **`●`** marks items you haven't looked at; looking at one for a moment marks it seen. **`★`** marks starred items. Items triaged as not relevant are dimmed.
- **Everything goes through the same confirmations as the CLI.** **a** shows the exact text of the draft, with any hidden control characters made visible, and posts it only when you press **y**; for long drafts you must scroll to the end first. Implementing and opening a pull request ask first too.
- **e** opens the draft in `$EDITOR`; your text is what gets posted. **/** filters the list with the same syntax as before: free text, `#123`, `is:unseen`, `is:starred`, `is:relevant`, `label:bug`, `difficulty:easy`, `category:bug`, `author:name`, `status:analyzed`.
- If the daemon stops, the dashboard says so and reconnects when it's back. It only starts the daemon itself when it launches, so `opencode daemon stop` in another terminal is respected.

| Keys          | Action                                                    |
| ------------- | --------------------------------------------------------- |
| `↑ ↓` `j k`   | move; scroll the details                                  |
| `← →` `h l`   | switch pane                                               |
| `tab` `1` `2` | Issues / Pull requests                                    |
| `enter` `esc` | open an item or expand a group; go back                   |
| `t`           | triage (cheap model)                                      |
| `p` `P`       | plan; plan with the deep model                            |
| `r`           | refine the plan with your instructions                    |
| `e` `a` `d`   | edit, review and post, or discard the draft               |
| `i` `v` `o`   | implement in a local worktree, view the diff, open the PR |
| `g`           | open on GitHub                                            |
| `s` `x` `D`   | star, ignore, mark done                                   |
| `n` `R`       | watch a repo, remove the selected repo                    |
| `space` `u`   | pause or resume the repo, poll it now                     |
| `c` `?` `q`   | spend and budget, help, quit                              |

## Using the CLI

For scripts and quick lookups, every dashboard action is also a one-shot command. The CLI talks to a background daemon. The daemon starts automatically the first time you need it, and all data lives in `~/.opencode` (override with `OPENCODE_HOME`).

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

What the output looks like:

```text
$ opencode inbox
Issues (2)
    ITEM                STATUS    LABELS                 UPDATED  TITLE
●★  facebook/react#123  analyzed  bug, good first issue  2h       Crash when the config is empty
    facebook/react#98   triaged   question               3d       Question about the roadmap

Pull requests (1)
    ITEM                STATUS  LABELS        UPDATED  TITLE
●   facebook/react#130  new     dependencies  15m      Bump esbuild to 0.25

2 issues · 1 pull request · 2 unseen · --help explains the columns
```

- **`●`** means you haven't opened the item yet, and **`★`** means it's starred. Issues and pull requests are listed in separate sections, as on GitHub's tabs (`--kind issue` or `--kind pr` shows one). **LABELS** are the item's GitHub labels, and **UPDATED** is the time since the last change on GitHub. `opencode inbox --help` explains every column.
- In a terminal, statuses use the same colours as the VS Code sidebar: yellow for new, blue for analysed, purple for approved or in progress, green for done. Long titles are shortened to fit the terminal width. Piped output and `NO_COLOR=1` have no colour, and `--json` gives machine-readable output.
- **`opencode show <ref>`** prints one card for the item: the header (kind, state, status, author, link) with the GitHub labels as tags (`[bug] [good first issue]`), the triage, the plan with its effort, model and cost, the implementation (branch, commit, test result), open drafts and notes. It ends with **Next**, the commands that fit the item's state, for example `opencode draft post 7` or `opencode implement <ref>`. Showing an item marks it as seen.
- **`opencode repos`** shows each repo's open issues and PRs, unseen and backlog counts, and when it was last polled.

Items are referenced as `owner/name#12`, `owner/name/12` or a GitHub URL. Anything you edit (plans, drafts, profiles) is never silently overwritten by a later run. Nothing is ever posted to GitHub without an explicit approval.

To implement an approved plan, run `opencode implement <ref>`. Claude carries out **the plan as you approved it**; it never sees the raw issue text. The work happens in a separate git worktree on the branch `opencode/<kind>-<n>`, and the result is committed locally. Nothing is pushed. Before it starts, openCODE asks you to confirm, because Claude will edit files and run commands, including the repo's own build and test scripts, on your machine. Review the result with `opencode changes <ref> --diff` (or open the worktree), and throw it away with `changes --discard`. A second run needs `--restart`. Each run is capped by `budget.implementRunUsd` (default $3). See [ADR 0004](docs/adr/0004-implementation-runs-follow-the-approved-plan.md).

When you're happy with an implementation, run `opencode pr <ref>` (`--draft` opens it as a draft PR). It shows the PR description, which you can edit first with `opencode draft edit`, and asks for confirmation. It then forks the repo if you can't push to it, pushes `opencode/issue-<n>`, and opens the PR. Running it again updates the open PR to your current description instead of opening a duplicate. openCODE never overwrites a branch of the same name that it didn't push. In VS Code, use the **Open Pull Request…** CodeLens on the PR description draft or the item's menu.

To post a draft, run `opencode draft post <id>`. It prints the text and the target issue or PR, asks for confirmation (`--yes` skips the question), and then posts exactly that text: a comment, or a `COMMENT` review on a PR. If the draft changes in the meantime, nothing is posted. If an attempt's outcome is unknown, for example after a network error, openCODE won't post the draft again until you've checked GitHub and passed `--force`.

## Using the VS Code extension

Install the `.vsix` (see [Install](#install)), or press **F5** in a checkout to run it in an Extension Development Host. The extension needs the `opencode` CLI to start the daemon. If the CLI isn't on your PATH, set `opencode.cliPath`.

- **Item details.** Click an issue or PR in the sidebar to open its detail panel. Everything about the item is in one place: triage badges (relevance, category, difficulty, effort), the rendered plan, drafts with **Edit**, **Approve & Post…** and **Discard**, the implementation (branch, tests, changed files) with **Open Pull Request…**, your notes, and the run history with costs. The buttons along the top always show the next steps: **Plan**, **Refine…**, **Implement…**, **Open on GitHub**, **Star**, **Mark done** and **Ignore**. The panel updates live as the daemon works. Every button goes through the same confirmations as the commands, so nothing is posted without your approval. To edit the plan as a file, use **Edit** on the plan card, or **Open Plan as Document** in the item's menu.
- **openCODE sidebar** (eye icon). Each watched repo has two sections, **Issues** and **Pull requests**, like the tabs on GitHub. Each section shows its open count and how many items are new, lists its active items, and has its own **Backlog** and **Done & ignored** groups collapsed underneath:
  - **Icons** show the kind (issue or PR) and status. The colour marks what needs you: orange for new or updated, blue for analysed, purple for implementing, green for done. Items triaged as not relevant are dimmed.
  - **Tags** next to each item are its **GitHub labels** (for example `bug · good first issue`), followed by the author and how long ago it changed on GitHub. Hover over an item for a card with its status, Claude's triage (category, difficulty, summary and reason) and labels.
  - **Counts:** repos show how many items are new and active, plus when they were last polled. The Issues and Pull requests sections show their open and new counts, and groups show how many items they hold. The view's badge counts unseen items.
  - **Filter** with the funnel button: free text, `#123`, `is:unseen`, `is:starred`, `is:relevant`, `is:pr`, `is:issue`, `label:bug`, `difficulty:easy`, `category:bug`, `author:name` or `status:analyzed`. All terms must match. While a filter is active, each repo lists every matching item, backlog and closed included, still split into Issues and Pull requests. Clear it with the clear button or the banner.
  - **Inline buttons** on each item: **Plan** and **Open on GitHub**. Right-click an item to **Plan**, **Refine**, **Triage**, **Implement…** (then **Show Implementation** for its diff or worktree), open its draft, star it, ignore it or mark it done. Right-click a repo to poll, pause, edit or rebuild its profile, or remove it.
- **Plans, drafts and profiles open as normal editors** (`opencode:` documents). Saving writes your version back to the database as a user edit, which later runs never overwrite. Draft editors have **Approve & Post…** and **Discard** CodeLenses. Posting asks you to confirm the exact text and the target issue or PR first.
- **Status bar.** It shows how many items you haven't seen and today's Claude spend, or tells you when the daemon is offline.
- **Notifications.** When a new relevant item has been analysed, a notification offers **Open Plan** and **Ignore**. Turn these off with `opencode.notifications`.
- **Settings:** `opencode.cliPath`, `opencode.home` (must match the daemon's `OPENCODE_HOME`) and `opencode.notifications`.

## Configuration

Settings live in `~/.opencode/config.json`. The file is validated on load, and missing keys get defaults. Change settings with `opencode config set <key> <value>`, or edit the file and run `opencode daemon restart`.

| Key                                             | Default                     | Meaning                                                                                                                                                                  |
| ----------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pollIntervalSec`                               | `300`                       | How often each repo is polled (minimum 60)                                                                                                                               |
| `models.triage` / `models.plan` / `models.deep` | `haiku` / `sonnet` / `opus` | Model for each tier, passed to `claude --model`                                                                                                                          |
| `budget.dailyUsd`                               | `5`                         | Hard cap on Claude spend per day. When reached, automatic analyses are held. They resume on their own after midnight (local time), or within a minute of raising the cap |
| `budget.perRunUsd`                              | `1`                         | Cap for one analysis run (`claude --max-budget-usd`)                                                                                                                     |
| `budget.implementRunUsd`                        | `3`                         | Cap for one approved implementation run                                                                                                                                  |
| `analysis.lazy`                                 | `false`                     | Plan only when you open an item. Triage still runs                                                                                                                       |
| `analysis.concurrency`                          | `2`                         | Claude runs in parallel                                                                                                                                                  |
| `notifications.os` / `notifications.vscode`     | `true`                      | Where alerts appear                                                                                                                                                      |
| `defaultFilters.*`                              | all kinds, bots excluded    | Default filters: kinds, labels, excluded labels, bots, drafts, keywords                                                                                                  |

Per-repo overrides (labels, poll interval, lazy mode, pause, models) are set with `opencode repo set` or **Edit Repository** in VS Code. A repo override only replaces the keys you set, so later changes to the global defaults still reach that repo.

## For developers

This section is for people who want to change openCODE itself. If you only want to use it, the sections above are enough.

### Repository tour

openCODE is a TypeScript monorepo using npm workspaces: strict mode, ESM with `NodeNext` (relative imports end in `.js`), built with `tsc -b` project references.

```
packages/
  core/       The shared library. Everything that is logic lives here.
    src/config.ts            config.json schema (zod) and loading
    src/paths.ts             where ~/.opencode files live (OPENCODE_HOME override)
    src/db/                  SQLite schema (drizzle) and openDb(), which runs migrations
    drizzle/                 generated SQL migrations (never edit a merged one)
    src/store/               the ONLY code that touches the DB: one module per table,
                             plus transfer.ts (JSON export/import)
    src/github/              Octokit client, poller, filters, thread fetch, posting (actions.ts)
    src/repos/mirror.ts      bare blobless clones and git worktrees per repo
    src/claude/              the `claude -p` runner, prompts and zod output schemas
    src/pipeline/            profile, analyze (triage/plan/refine), implement, open-pr
    src/cache.ts, budget.ts  input-hash cache keys and the daily spend guard
    src/rpc/                 the RPC protocol shared with clients. Imports only `node:` modules,
                             because the VS Code extension bundles it (a test enforces this)
  daemon/     The long-running process.
    src/main.ts              wiring: config, DB, GitHub, Claude, RPC server
    src/service.ts           every RPC method, with zod param schemas
    src/queue.ts             the persistent job queue (survives restarts)
    src/rpc/                 the unix-socket JSON-RPC server and error mapping
    src/notify.ts            OS notifications
  cli/        The `opencode` binary (commander). A thin RPC client.
    src/program.ts           all commands
    src/daemon.ts            starting, stopping and connecting to the daemon
    src/service.ts           `daemon install`: launchd plist and systemd unit
  vscode/     The VS Code extension. A thin RPC client, bundled with esbuild.
    src/extension.ts         tree view, commands, CodeLenses, status bar, notifications
    src/connection.ts        RPC connection with reconnect and backoff
    src/docs.ts, uris.ts     `opencode:` virtual documents (plans, drafts, profiles)
    scripts/package.mjs      builds the .vsix
website/                     the landing page: a standalone Next.js app, not an npm workspace
docs/
  ARCHITECTURE.md            the living design document
  adr/                       architecture decision records
.github/                     CI, CodeQL, PR-title check, release-please, issue and PR templates
AGENTS.md                    conventions for every contributor, human or AI (the source of truth)
```

Dependencies only point one way: `cli` and `daemon` depend on `core`. `vscode` depends only on `@opencode/core/rpc`, never on `@opencode/core` itself, because it must not load native modules. ESLint enforces this.

### Setting up a development environment

```bash
git clone https://github.com/kanavgoyal898/openCODE.git
cd openCODE
nvm use                 # or otherwise switch to Node 24 (.nvmrc)
npm ci                  # installs all workspaces; builds better-sqlite3 for your Node
npm run check           # lint + format check + build + tests: exactly what CI runs
```

If `npm run check` passes, your environment is ready. Recommended VS Code extensions are ESLint, Prettier and Vitest.

### Running from source without touching your real data

Everything openCODE stores is under one directory, `~/.opencode` by default. Point `OPENCODE_HOME` at a scratch directory while you develop, so experiments never touch your real database, mirrors or config:

```bash
npm run build
export OPENCODE_HOME="$HOME/.opencode-dev"  # a separate home for development; delete it any time
node packages/cli/dist/bin.js daemon start
node packages/cli/dist/bin.js add octocat/Hello-World
node packages/cli/dist/bin.js status
node packages/cli/dist/bin.js daemon logs
node packages/cli/dist/bin.js daemon stop
```

**The CLI from source.** Run `node packages/cli/dist/bin.js` (alias it as `ocd` if you like). The installed `opencode` from `npm install -g ./packages/cli` is a symlink to this checkout, so after `npm run build` it runs your latest code too.

**The daemon from source.** `daemon start` launches `packages/daemon/dist/bin.js`. After changing daemon or core code, rebuild and then run `daemon restart`. The running daemon keeps the old code until then.

**The extension.** Open the repo in VS Code and press **F5**. This builds everything and opens an **Extension Development Host** with the extension loaded from source. In that window, set `opencode.home` to the same directory as `OPENCODE_HOME`, and, if the installed `opencode` isn't this checkout, set `opencode.cliPath` to `/path/to/openCODE/packages/cli/dist/bin.js`. After the first build, run `chmod +x packages/cli/dist/bin.js` once; `tsc` doesn't set the executable bit, and `npm install -g ./packages/cli` is what normally sets it. Reload the window (⌘R / Ctrl+R) after rebuilding.

**Watch mode.** `npx tsc -b -w` rebuilds TypeScript as you edit. The extension bundle is rebuilt by `npm run build`, or by `npm run bundle -w @opencode/vscode`.

> Analysing real repositories calls Claude and costs money. Use a small repo (your own, or `octocat/Hello-World`), and keep `budget.dailyUsd` low in your dev home.

### Everyday commands

| Task                         | Command                                                    |
| ---------------------------- | ---------------------------------------------------------- |
| Install dependencies         | `npm ci`                                                   |
| Build everything             | `npm run build` (`tsc -b`, then the extension bundle)      |
| Type-check only              | `npm run typecheck`                                        |
| Lint                         | `npm run lint`                                             |
| Format / check formatting    | `npm run format` / `npm run format:check`                  |
| All tests                    | `npm test`                                                 |
| One test file                | `npx vitest run packages/core/src/cache.test.ts`           |
| Tests matching a name        | `npx vitest run -t "posts the edited draft"`               |
| Everything CI runs           | `npm run check` (**run before every commit**)              |
| Build the `.vsix`            | `npm run package`                                          |
| Check what the `.vsix` holds | `npm run package:check -w @opencode/vscode`                |
| New DB migration             | `npm run db:generate -w @opencode/core -- --name <change>` |
| Clean build output           | `npm run clean`                                            |

### Testing

- Tests are [vitest](https://vitest.dev/) files next to the code (`foo.ts` → `foo.test.ts`).
- **Never call the real GitHub or Claude in tests.** Inject a fake: the GitHub `request` function and the Claude runner are both dependencies you can replace. See `packages/core/src/pipeline/analyze.test.ts` and `implement.test.ts` for the patterns.
- **Git is real but local.** Mirror and implementation tests create temporary repos, with a local bare repo standing in for the push target.
- **Every test uses its own `OPENCODE_HOME`** in a temp directory. Tests never touch `~/.opencode`.
- **End-to-end CLI tests** (`packages/cli/src/program.test.ts`) run a real daemon service in-process with fake GitHub and Claude, and drive it through the CLI. They import the daemon from its built `dist`, so run `npx tsc -b` first if they fail mysteriously.
- **Extension tests** cover the parts that don't need VS Code itself: tree model, URIs, the RPC connection (against a fake daemon), and that every command in `package.json` is registered.
- New logic ships with tests, and a bug fix ships with a regression test.

### Debugging

| What                   | Where                                                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------- |
| Daemon log             | `opencode daemon logs` (or `$OPENCODE_HOME/logs/daemon.log`)                                            |
| Daemon startup crashes | `$OPENCODE_HOME/logs/daemon.out` (stdout/stderr of the detached process)                                |
| Extension log          | VS Code → Output panel → **openCODE** (or the command **openCODE: Show Log**)                           |
| Extension breakpoints  | **F5**, then set breakpoints in `packages/vscode/src`; source maps are enabled                          |
| The database           | `opencode db path`, then open it with `sqlite3` or any SQLite browser (read-only while the daemon runs) |
| A full snapshot        | `opencode db export > snapshot.json`                                                                    |
| What's queued          | `opencode status`                                                                                       |
| What Claude cost       | `opencode cost`, `opencode history <ref>`                                                               |

To step through the daemon, stop it and run it in the foreground: `OPENCODE_HOME=… node --inspect packages/daemon/dist/bin.js`. Then attach VS Code's debugger, or Chrome via `chrome://inspect`.

### Making common changes

**Add a CLI command.** Add it in `packages/cli/src/program.ts`. If it needs new data, add an RPC method first (below). Then add a case to `program.test.ts` and a line to the CLI table in this README.

**Add an RPC method.**

1. Add the handler with a strict zod param schema in `packages/daemon/src/service.ts`. Logic belongs in `core`; the handler should only call it.
2. If a core error should reach users as a specific RPC error, map it in `packages/daemon/src/rpc/errors.ts`.
3. A new method is compatible with older clients. Changing params or results of an existing method, **including adding a param**, is not, so bump `PROTOCOL_VERSION` in `packages/core/src/rpc/protocol.ts`.
4. Document it in the method table in `docs/ARCHITECTURE.md`.

**Change the database schema.**

1. Edit `packages/core/src/db/schema.ts`.
2. Run `npm run db:generate -w @opencode/core -- --name <change>`, and commit the generated SQL and `drizzle/meta`.
3. Add any new column to the export schemas in `packages/core/src/store/transfer.ts`. A test fails if they diverge.
4. Never edit a migration that has been merged; add a new one. Migrations run automatically when the daemon opens the DB.

**Change a Claude prompt or output schema.** Prompts and zod schemas live in `packages/core/src/claude/`. Output is validated, and invalid output is retried once. Cached analyses are keyed by `packages/core/src/cache.ts`. **Bump `PROMPT_VERSION`** there whenever prompt wording or an output schema changes, or users keep getting cached results from the old prompt. Extend `CacheKeyInput` only when a new kind of input goes into the prompt.

**Add an extension command.** Register it in `packages/vscode/src/extension.ts`, and declare it under `contributes.commands` (and `menus`, if it appears in one) in `packages/vscode/package.json`. `manifest.test.ts` fails if the two disagree. The extension may import only from `@opencode/core/rpc`.

**Make a design decision.** If it is significant, write an ADR in `docs/adr/NNNN-title.md` using the template in ADR 0001, and update `docs/ARCHITECTURE.md`.

### Safety rules you must not break

These are product guarantees (AGENTS.md §6). Reviews and tests check them:

1. **Draft-only by default.** Nothing is posted to GitHub and no code is written without an explicit approval action by the user. Every post is recorded in the `events` table.
2. **Analysis runs are read-only.** Triage, plan and profile runs get only `Read, Grep, Glob, Bash(git log:*), Bash(git diff:*)`. Edit, Write and broad Bash are allowed only in approved implementation runs. Those run inside a dedicated worktree, without GitHub credentials, and with only the approved plan as instructions.
3. **Credit discipline.** Check the cache before calling Claude, respect the daily budget, and use the cheapest adequate model.
4. **User edits are authoritative.** Profiles, plans and drafts the user edited are never silently overwritten.
5. **Never log or persist GitHub tokens.**

## Troubleshooting

**`opencode` runs some other program, or a Python traceback appears.** Another tool named `opencode` is earlier on your PATH, or your shell cached its location. Run `which -a opencode`. If openCODE's copy is listed first, run `rehash` (zsh) or `hash -r` (bash), or open a new terminal. Otherwise, remove or rename the other tool.

**"Method not found" or a protocol-version error after upgrading.** The running daemon is older than your CLI or extension. Run `opencode daemon restart`.

**VS Code says the daemon is offline.** The extension starts the daemon through the `opencode` CLI. Check that `opencode status` works in a terminal. If the CLI isn't on VS Code's PATH, set `opencode.cliPath`. If you use a custom `OPENCODE_HOME`, set `opencode.home` to match. Details are in the **openCODE** output channel.

**`better-sqlite3` errors ("was compiled against a different Node.js version").** You switched Node versions after installing. Run `npm rebuild better-sqlite3`, or `npm ci`, under Node 24.

**Nothing is analysed.** Check:

- `opencode cost`: the daily budget may be used up;
- `opencode repos`: the repo may be paused or lazy;
- `opencode status`: jobs may be queued;
- `opencode daemon logs`: for errors.

Existing open items go to the backlog on purpose. Run `opencode plan <ref>` to analyse one.

**GitHub errors (401/404).** Run `gh auth status`. For private repos, your `gh` login needs access to them.

**The first plan on a large repo is slow.** The first analysis clones a mirror of the repository and builds its profile. Later runs reuse both.

## Contributing

Contributions are welcome. Before you start:

1. Read [CONTRIBUTING.md](CONTRIBUTING.md) for the workflow and [AGENTS.md](AGENTS.md) for the full conventions. AGENTS.md applies to humans and AI agents alike.
2. Open or pick an issue using the issue forms, and discuss the approach first for anything non-trivial.
3. Branch from `main` as `<type>/<short-description>`, for example `fix/poller-etag`.
4. Use [Conventional Commits](https://www.conventionalcommits.org/), for example `feat(core): cache analyses by content hash`. The PR title must be one too, because it becomes the squash commit and the changelog entry.
5. Run `npm run check`, open a PR using the template, and make sure CI and CodeQL are green.

Releases are automated by release-please: never edit `CHANGELOG.md` or version fields by hand. Report security issues privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
