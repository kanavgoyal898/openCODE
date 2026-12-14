# openCODE

[![CI](https://github.com/kanavgoyal898/openCODE/actions/workflows/ci.yml/badge.svg)](https://github.com/kanavgoyal898/openCODE/actions/workflows/ci.yml)
[![CodeQL](https://github.com/kanavgoyal898/openCODE/actions/workflows/codeql.yml/badge.svg)](https://github.com/kanavgoyal898/openCODE/actions/workflows/codeql.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Conventional Commits](https://img.shields.io/badge/Conventional%20Commits-1.0.0-fe5196.svg)](https://www.conventionalcommits.org)

**Watch the open-source repos you care about. See every new issue and PR as it arrives, and have Claude Code triage it, write a plan and draft the comment when you ask, all before you write a line of code.**

openCODE is a local tool for open-source contributors and maintainers. You tell it which GitHub repositories to watch. When an issue or pull request is opened or updated, it alerts you and runs the [Claude Code CLI](https://docs.claude.com/en/docs/claude-code) in headless mode against a local copy of the repository. For each item you get:

- a **summary** of what is being asked or changed;
- a **plan of action**: a root-cause hypothesis, the files involved, the steps, the risks and a test plan;
- a **draft comment or PR review**, ready for you to edit.

Nothing is posted to GitHub and no code is written until you approve it. When you do approve, openCODE can post your edited draft, implement the approved plan in an isolated git worktree, and open the pull request for you.

You use it from the **terminal dashboard** (run `opencode`: a full-screen, live view of every issue and PR with its plan and drafts) or from one-shot **`opencode` commands** in scripts. Both talk to a small **local daemon** that does the polling, analysis and bookkeeping in the background.

> **Status: stable.** Install it with one command from the latest GitHub Release (`npm install -g https://github.com/kanavgoyal898/openCODE/releases/latest/download/opencode.tgz`); see [Quick start](#quick-start).

> **The [user guide](docs/USER_GUIDE.md)** explains everything in detail: what runs on its own and what waits for you, every dashboard key and command with its options, step-by-step workflows, costs and the Claude plan usage bars, configuration, undo and reset, and troubleshooting. This README is the overview.

## Contents

- [User guide](docs/USER_GUIDE.md) (the full manual)
- [Who it's for](#who-its-for)
- [Quick start](#quick-start)
- [What it does](#what-it-does)
- [How it works](#how-it-works)
- [Costs and credits](#costs-and-credits)
- [Privacy and safety](#privacy-and-safety)
- [Requirements](#requirements)
- [Install, upgrade and uninstall](#install-upgrade-and-uninstall)
- [Using the dashboard](#using-the-dashboard)
- [Using the CLI](#using-the-cli)
- [Common workflows](#common-workflows)
- [Configuration](#configuration)
- [FAQ](#faq)
- [Troubleshooting](#troubleshooting)
- [For developers](#for-developers)
- [Contributing](#contributing)
- [License](#license)

## Who it's for

- **Contributors** who follow a few projects and want to know, quickly, which new issues they could pick up, how hard each one is, and where in the code to start.
- **Maintainers** who want a first-pass triage of incoming issues and PRs, plus a draft reply they can tidy up and post in seconds.
- **Anyone who wants AI help without giving up control.** openCODE prepares the work, and you decide what, if anything, leaves your machine.

You don't need to know anything about how openCODE works inside to use it. The [For developers](#for-developers) section is only for people who want to change openCODE itself.

## Quick start

1. **Check the three tools openCODE relies on.** You need Node.js 24 or newer, the GitHub CLI signed in to your account, and Claude Code signed in to your Claude account:

   ```bash
   node -v            # v24 or newer
   gh auth status     # if not signed in: gh auth login
   claude --version   # if not signed in: run `claude` once and follow the prompts
   ```

2. **Install openCODE** from the latest release:

   ```bash
   npm install -g https://github.com/kanavgoyal898/openCODE/releases/latest/download/opencode.tgz
   ```

   This puts the `opencode` command on your PATH. Nothing is cloned or built on your machine.

3. **Open the dashboard:**

   ```bash
   opencode
   ```

   The first time, it starts the background daemon for you.

4. **Watch a repository.** Press **n**, type `owner/name` (for example `octocat/Hello-World`) and press **enter**. Or, from a shell: `opencode add octocat/Hello-World`.

   Issues and PRs that are **already open** when you add a repo go to the **Backlog** without being analysed, so a large project doesn't spend your credits on day one. From then on, new items are listed and announced as they arrive, but **Claude runs only when you ask**: press **t** to triage or **p** to plan, in any group. To have new items triaged (or triaged and planned) automatically, set `analysis.auto` (see [Configuration](#configuration)).

5. **Review what Claude prepared.** Select an item to see its triage, plan and draft. Press **e** to edit the draft in your editor, then **a** to review and post it. openCODE shows the exact text and posts only after you press **y**.

That's it. You can close the dashboard at any time with **q**; the daemon keeps watching in the background, and you'll get an OS notification when new items arrive.

> **Tip:** Claude runs only when you ask, and spend is capped at **$5 a day** by default. Change the cap with `opencode config set budget.dailyUsd 2`, or remove it with `off` (each run stays capped). `opencode cost` shows your spend and how much of your Claude plan is left.

## What it does

- **Tracks issues and PRs** on the repositories you choose. Polling uses GitHub ETags, so checking a repo that hasn't changed costs nothing against your GitHub rate limit. You can filter by labels, skip bots and draft PRs, and exclude keywords.
- **Alerts you** in the dashboard (a message and the terminal bell), or with an OS notification when the dashboard isn't open.
- **Analyses each item** with the Claude Code CLI against a local mirror of the repo. You get a summary, a root-cause hypothesis, the files involved, a step-by-step plan, risks, a test plan, and a draft comment or review.
- **Never acts on its own.** Nothing is posted and no code is written until you approve it. Approved implementations run in an isolated git worktree, and a PR is opened only when you approve that too.
- **Saves credits** with a persistent store for each repo:
  - a repo **profile** (how the project is laid out, how it's built and tested) is built once and refreshed incrementally, so Claude doesn't re-explore the codebase for every item;
  - analyses are **cached** by the content they were based on, so asking again about an unchanged item costs $0;
  - follow-up questions **resume** the earlier Claude session instead of starting over;
  - **model tiers** (Haiku for triage, Sonnet for plans, Opus only when you ask) and a **daily budget cap** keep spending down.
- **Lets you own the data.** You can create, read, update and delete repos, profiles, items, analyses, drafts and notes from the dashboard and the CLI, and export or import everything as JSON. Your edits are never silently overwritten.

## How it works

openCODE has three parts: the **dashboard** and the **CLI**, which you use, and the **daemon**, which does the work. They all run on your machine.

```mermaid
flowchart LR
  subgraph you["On your machine"]
    dash["Dashboard<br/>(opencode)"]
    cli["opencode commands"]
    subgraph daemon["opencode daemon (one per machine)"]
      direction TB
      sched["Scheduler<br/>polls GitHub"]
      queue["Job queue<br/>runs analyses"]
      store[("SQLite store<br/>~/.opencode/opencode.db")]
      mirrors[("Repo mirrors and worktrees<br/>~/.opencode/repos")]
    end
  end
  gh["GitHub API<br/>(token from gh auth)"]
  claude["Claude Code CLI<br/>(claude -p)"]

  dash <-->|"JSON-RPC over a unix socket"| daemon
  cli <-->|"JSON-RPC over a unix socket"| daemon
  sched -->|"new and updated items"| store
  queue -->|"plans and drafts"| store
  queue --> mirrors
  sched --> gh
  queue --> claude
```

- **The daemon owns all state** ([ADR 0002](docs/adr/0002-daemon-owns-state.md)). The dashboard and the CLI are thin clients that never open the database themselves. This guarantees exactly one poller, and the dashboard can stay open while CLI commands change things underneath it. The daemon starts on demand the first time either one needs it.
- **Claude runs through the Claude Code CLI** (`claude -p --output-format stream-json`), using your existing Claude login ([ADR 0003](docs/adr/0003-claude-cli-headless-draft-only.md)). openCODE never sees an API key. Analysis runs get read-only tools only.
- **GitHub access** uses the token from `gh auth token` (or `GITHUB_TOKEN`) at runtime. It is never stored or logged.

### The life of one item

```mermaid
flowchart TD
  poll["1. Poll<br/>every 5 minutes, using ETags"] --> isnew{"Already open when<br/>you added the repo?"}
  isnew -->|yes| backlog["Backlog<br/>(analysed only if you ask)"]
  isnew -->|no| filter{"2. Filter (free)<br/>bot? draft PR? excluded label?"}
  filter -->|dropped| skip["Not analysed<br/>(marked ignored)"]
  filter -->|kept| alertnew["Listed and announced ($0)"]
  alertnew -.->|"you press t or p<br/>(or analysis.auto)"| triage["3. Triage (Haiku, cheap)<br/>relevant? category? difficulty?"]
  triage -->|not relevant| dim["Shown dimmed"]
  triage -->|relevant| cache{"4. Same inputs<br/>analysed before?"}
  cache -->|yes| reuse["Reuse the cached plan ($0)"]
  cache -->|no| plan["5. Plan (Sonnet)<br/>plan + draft reply or review"]
  reuse --> alert["6. Alert you"]
  plan --> alert
  backlog -.->|"you press p"| cache
  alert --> decide{"7. You decide"}
  decide --> post["Edit and post the draft"]
  decide --> refine["Refine the plan"]
  decide --> implement["Implement in a worktree"]
  implement --> pr["Open a pull request"]
  decide --> ignore["Ignore or mark done"]
```

1. **Poll.** Every `pollIntervalSec` (5 minutes by default), the scheduler asks GitHub for issues and PRs updated since the last poll. When you first add a repo, the items already open go to the **backlog** without being analysed, so a big repo doesn't use up credits on day one.
2. **Filter (free).** Rule-based filters drop bots, draft PRs, excluded labels and keywords before any Claude call. What's left is listed, and new items are announced (updates to existing items refresh the list, but aren't announced). **Nothing below runs until you ask** (**t**, **p**, `opencode triage|plan`), unless you turned on `analysis.auto`.
3. **Triage (cheap).** A short Haiku run decides whether the item is relevant and estimates its category and difficulty.
4. **Cache.** Every analysis is stored with a hash of everything that went into it: the item's title, body, labels, state and head SHA; its comments; the repo profile version; your notes; the model; and the prompt version. If none of that changed, the stored result is reused for free. Switching models or editing a note means a new, paid run.
5. **Plan.** For relevant items, a Sonnet run in a fresh worktree of the repo writes the plan and, if useful, a draft comment or review. The prompt includes the cached **repo profile**, so Claude doesn't re-explore the codebase each time.
6. **Alert.** The daemon notifies connected clients. An open dashboard updates live, shows a message and rings the terminal bell. With no dashboard open, you get an OS notification.
7. **You decide:**
   - edit the draft and **post** it;
   - **refine** the plan with your own instructions;
   - **implement** it, which runs Claude with edit tools in an isolated worktree and commits locally;
   - **open a PR** from the result;
   - **ignore** the item, or mark it **done**.

### Item statuses

Every item has a status, shown in the dashboard and the CLI in the same colours: yellow for new, blue for analysed, purple for approved or in progress, green for done.

```mermaid
stateDiagram-v2
  [*] --> backlog: already open when the repo was added
  [*] --> new: opened or updated after that
  backlog --> triaged
  new --> triaged: triage
  triaged --> analyzed: plan written
  backlog --> analyzed: plan on demand
  analyzed --> implementing: you approve an implementation
  implementing --> analyzed: changes discarded (a failed run returns to its previous status)
  implementing --> done: pull request opened
  new --> ignored: filtered out, or you ignore it
  backlog --> ignored: filtered out
  triaged --> ignored
  analyzed --> ignored
  analyzed --> done: you mark it done
  ignored --> [*]
  done --> [*]
```

You can also set any status yourself with `opencode set <ref> --status <status>`, or with **x** (ignore) and **D** (done) in the dashboard.

### What happens when you post

Every action that touches GitHub follows the same pattern: you see exactly what will happen, you confirm, and it's recorded.

```mermaid
sequenceDiagram
  actor You
  participant UI as Dashboard or CLI
  participant D as Daemon
  participant GH as GitHub

  You->>UI: a (dashboard) or opencode draft post owner/name#123
  UI->>D: fetch the draft
  D-->>UI: exact text + target issue or PR
  UI->>You: show the text, with hidden characters made visible
  You->>UI: y (confirm)
  UI->>D: post draft 7, pinned to the hash of the text you saw
  alt the draft changed since you looked
    D-->>UI: refused, nothing posted
  else unchanged
    D->>GH: post the comment or review
    GH-->>D: link to the new comment
    D->>D: record the post in the audit log
    D-->>UI: posted, with the link
  end
```

The full design is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), and the reasons behind key decisions are in [docs/adr/](docs/adr/).

## Costs and credits

openCODE uses **your** Claude account through the Claude Code CLI, so analyses count against your Claude plan or usage. It works hard to keep that low:

| Mechanism              | What it does                                                                                                                                                                              |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Analysis on request    | Claude runs only when you ask (`analysis.auto` is `off` by default); polling and the free filters cost nothing.                                                                           |
| Backlog on first add   | Items already open when you add a repo aren't analysed until you ask (with `analysis.auto` on, until they change on GitHub).                                                              |
| Free filters first     | Bots, draft PRs, excluded labels and keywords are dropped before Claude sees anything.                                                                                                    |
| Cheap triage           | Haiku decides relevance first; only relevant items get a Sonnet plan.                                                                                                                     |
| Content-hash cache     | Asking again about an unchanged item reuses the stored result for $0.                                                                                                                     |
| Repo profile           | A summary of the project is built once and reused, so each plan doesn't start by exploring the codebase.                                                                                  |
| Per-run and daily caps | Each run is capped (`budget.perRunUsd`, default $1; implementations `budget.implementRunUsd`, default $3), and so is each day (`budget.dailyUsd`, default $5, or `off` for no daily cap). |

When the daily cap is reached, automatic analyses (with `analysis.auto` on) are held and resume on their own after midnight (local time), or within a minute of raising the cap. A run you start yourself while the cap is used up is refused, with a message saying so.

To see what you've spent: `opencode cost` (today), `opencode history <ref>` (every run for one item, with model and cost), or press **c** in the dashboard.

**How much of your Claude plan is left.** On a subscription plan, every Claude run reports how much of the plan's usage windows is used. openCODE keeps the latest reading and shows what is left as a bar per window, in `opencode status`, `opencode cost`, the dashboard header and its **c** view:

```
5-hour        ███████████████░░░░░  75% left · resets in 2h 50m
Weekly        ██████████░░░░░░░░░░  50% left · resets in 5d 9h
Claude plan usage as of 4m ago (updated by every Claude run).
```

The reading is only as fresh as the last run: a window that has reset since shows as full, and nothing is shown until the first run. API-key billing reports no plan windows.

## Privacy and safety

- **Nothing is posted without you.** Comments, reviews, forks, pushes and pull requests happen only after you confirm the exact action. Every post is recorded in the local audit log. (For scripts, the CLI's `--yes` flag skips the question; the text is still printed, and nothing ever runs without a command you started.)
- **Analysis is read-only.** Triage, plan and profile runs can only read files and run `git log` / `git diff`. Claude can edit files and run commands only during an implementation you approved, inside a separate git worktree, on a branch named `opencode/<kind>-<n>`, and without your GitHub credentials.
- **Approved runs are sandboxed.** Reproductions, implementations and the checks openCODE runs for them execute in your OS's sandbox (Seatbelt on macOS, bubblewrap on Linux): they can write only in their worktree, can't read your ssh, cloud, GitHub or registry credentials, and can reach only package registries. If your machine can't sandbox, openCODE refuses the run and says how to fix it; `opencode config set sandbox.enabled off` runs without it.
- **What goes to Claude:** the item's title, body, labels and comments, your notes, and the parts of the repository Claude Code reads while it works. This goes through your own Claude account, under its terms.
- **What goes to GitHub:** read requests to poll your watched repos, and, only when you approve, the post, push or pull request you confirmed.
- **Your GitHub token** is read from `gh auth token` (or `GITHUB_TOKEN`) when needed, and is never written to disk or to logs.
- **No telemetry.** openCODE sends nothing anywhere else. All of its data stays on your machine, in `~/.opencode` (or `OPENCODE_HOME`).
- **Untrusted text is shown safely.** Issue text can contain hidden characters or terminal escape sequences. The dashboard and the CLI make those visible instead of letting them reach your terminal, and confirmation dialogs show exactly what will be posted.

## Requirements

| Tool                                                                  | Why                                                      | Check              |
| --------------------------------------------------------------------- | -------------------------------------------------------- | ------------------ |
| [Node.js 24+](https://nodejs.org/) (see `.nvmrc`)                     | Runs the daemon and the CLI                              | `node -v`          |
| [GitHub CLI](https://cli.github.com/), authenticated                  | Provides the GitHub token at runtime and git credentials | `gh auth status`   |
| [Claude Code](https://docs.claude.com/en/docs/claude-code), logged in | Does the analysis (`claude -p`)                          | `claude --version` |
| git 2.40+                                                             | Repo mirrors and worktrees                               | `git --version`    |

macOS and Linux are supported. On Linux, sandboxed runs need bubblewrap, socat and ripgrep (`sudo apt-get install bubblewrap socat ripgrep`, or `dnf`), and Claude Code 2.1.341 or later. The daemon uses a unix socket, and `opencode daemon install` supports launchd (macOS) and systemd (Linux).

## Install, upgrade and uninstall

### Install

Each GitHub Release has a ready-made package, `opencode.tgz` ([ADR 0012](docs/adr/0012-install-from-a-github-release-package.md)). Install the latest with npm (Node 24):

```bash
npm install -g https://github.com/kanavgoyal898/openCODE/releases/latest/download/opencode.tgz
opencode daemon install                  # optional: start the daemon at login
```

A specific version: `npm install -g https://github.com/kanavgoyal898/openCODE/releases/download/vX.Y.Z/opencode-X.Y.Z.tgz`. To run your own changes instead, see [Running from source](#running-from-source-without-touching-your-real-data).

**Installed from a checkout before?** Both provide the `opencode` command, and the old daemon (and login service, if you installed one) still runs the checkout's code. Switch over like this; your data in `~/.opencode` is kept:

```bash
opencode daemon uninstall        # only if you installed the login service
opencode daemon stop
npm uninstall -g @opencode/cli
npm install -g https://github.com/kanavgoyal898/openCODE/releases/latest/download/opencode.tgz
opencode daemon install          # only if you want the login service again
```

Check that it worked:

```bash
opencode status        # starts the daemon if needed and prints its state
```

Then run `opencode` and press **n** to watch a repository, or run `opencode add owner/name`.

### Running the daemon at login (optional)

The daemon starts on demand whenever the dashboard or the CLI needs it, so you don't have to do anything. If you'd rather have it always running, so you get notifications even before you open a terminal, run `opencode daemon install`:

- **Service:** launchd on macOS (`~/Library/LaunchAgents/dev.opencode.daemon.plist`), `systemd --user` on Linux.
- **Restarts:** it restarts the daemon if it crashes, but `opencode daemon stop` still stops it.
- **PATH:** the service gets the `PATH` of the shell you installed it from, so it can find `git`, `gh` and `claude`. Re-run the install if those move.
- **Tokens:** never written into the service file; the daemon asks `gh` at runtime.
- **Removing it:** `opencode daemon uninstall`.

### Upgrade

```bash
opencode update        # shows the new version and the npm command, asks, installs, restarts the daemon
```

`opencode update --check` only says whether a newer release is out. The manual way is the same as installing, then a restart:

```bash
npm install -g https://github.com/kanavgoyal898/openCODE/releases/latest/download/opencode.tgz
opencode daemon restart
```

With the service installed, `daemon start` and `daemon restart` go through launchd or systemd, so the daemon stays supervised. If the dashboard says "method not found" after an upgrade, the old daemon is still running: run `opencode daemon restart`.

> **Upgrading from 1.x?** openCODE 2.0 removed the VS Code extension. Everything it did is in the dashboard: run `opencode`. Old config files keep working.

### Uninstall

```bash
opencode db export -o ~/opencode-backup.json   # optional: keep a backup of your data
opencode daemon uninstall                      # only if you installed the login service
opencode daemon stop
npm uninstall -g @kanavgoyal898/opencode       # or @opencode/cli, if you installed from a checkout
rm -rf ~/.opencode                             # deletes all openCODE data (or your OPENCODE_HOME)
```

### Where your data lives

Everything openCODE stores is in `~/.opencode` (set `OPENCODE_HOME` to use another directory):

| Path                | What                                                                  |
| ------------------- | --------------------------------------------------------------------- |
| `opencode.db`       | The SQLite database: repos, items, analyses, drafts, notes, audit log |
| `config.json`       | Your settings                                                         |
| `claude-usage.json` | The latest reading of how much of your Claude plan is left            |
| `repos/`            | Local mirrors of watched repos, and implementation worktrees          |
| `logs/`             | The daemon log                                                        |
| `opencode.sock`     | The socket the dashboard and the CLI use to talk to the daemon        |

## Using the dashboard

Run `opencode` (or `opencode dashboard`) in a terminal. It starts the daemon if needed and opens a full-screen view that updates live as items arrive and analyses finish. This is its layout:

```mermaid
flowchart TB
  status["<b>Status line</b><br/>openCODE ● connected · queue 0 running, 1 waiting · today $0.42 of $5.00"]
  subgraph panes[" "]
    direction LR
    repos["<b>Repositories</b><br/>● facebook/react<br/>▾ octo (2): lib, cli<br/>‖ old/repo (paused)<br/><b>Details</b>: 2 new · 230k stars · 47k forks"]
    items["<b>facebook/react · polled 2m ago</b><br/>Issues 41 · Pull requests 2<br/>●* ◐ #12 Crash when the config is empty · 2h<br/>· #108 Question about the roadmap · 3d<br/>▸ Backlog (37)<br/>▸ Done and ignored (12)"]
    detail["<b>The selected item</b><br/>Crash when the config is empty<br/>Next: a post the reply · i implement<br/>Waiting for you: comment draft<br/>Plan · effort S · sonnet · $0.08<br/>Triage · Description · Comments"]
    repos --> items --> detail
  end
  footer["<b>Messages and keys</b><br/>Plan ready. A draft reply is waiting for your review.<br/>↑↓ move   enter open   a post reply   i implement   tab issues/PRs   ? keys   q quit"]
  status --- panes --- footer
```

- **Three panes** at 120 columns or wider: your repositories (grouped by owner; **enter** on an owner shows or hides its repos), the selected repo's **Issues** and **Pull requests** (as on GitHub's tabs, with active items first and **Backlog** and **Done & ignored** underneath), and the selected item's details: triage, plan, implementation, drafts and notes. From 90 columns the items and the details show side by side (**←** shows the repos in the items' place); narrower terminals show one pane at a time, where **enter** opens an item and **esc** goes back.
- **`●`** marks items you haven't looked at; looking at one for a moment marks it seen. **`*`** marks starred items. Items triaged as not relevant are dimmed.
- **Each row** lines up in fixed columns: `●` unseen, `*` starred, a progress mark (`·` nothing done yet, `○` triaged, `◐` planned, `◆` implemented, `✓` done, `–` ignored, `⋯` queued; **?** shows the legend), the number, the title (wrapped onto a second line when long) and the time since its last activity. Labels, comments and the triage are in the detail pane. The item pane's title says when the repo was last polled, its `auto` setting if it has one, and whether it is paused. A poll that finds new items shows a message (and rings the bell).
- **The detail pane** starts with the item's header (kind, state, status, draft PR, author, comment count, PR head commit), a **Queued for analysis** line while it waits in the queue, and what Claude has cost for this item so far, failed runs included. Then **Next**, the keys that fit the item now, and **Waiting for you**: the reply draft, proposed issues and suggested notes, each previewed in a few lines (the dialog that asks before posting shows all of it). Then the newest work first: the implementation, the **Reproduction** (its verdict, the command openCODE ran and the end of its output), the plan and the triage. Then the **Description** the author wrote (the start of it, without the template instructions GitHub hides; **g** opens the rest on GitHub), the **Comments**, a **History** of what was posted (with links) or discarded, and your notes.
- **Comments** (issue comments, PR reviews and review comments) load from GitHub once the cursor rests on an item that has any. The latest 5 are shown, each cut short, and bots take one line; **C** shows all of the latest 40 in full. The daemon keeps them in memory for up to 5 minutes, or until a poll sees the item change on GitHub, so moving around the list doesn't use up your GitHub rate limit.
- **Linked** issues and PRs come from the same place: the items that mentioned this one on GitHub (its timeline) and the `#12`, `owner/repo#12` and issue or PR links in its description and comments (code is ignored). Items in a watched repo come from openCODE's own store; up to 5 others are looked up on GitHub. Each item costs a few GitHub requests the first time the cursor rests on it (the newest timeline events, the comments if it has any, and those lookups), then nothing until it changes on GitHub.
- **Everything goes through the same confirmations as the CLI.** **a** shows the exact text of the draft, with any hidden control characters made visible, and posts it only when you press **y**; for long drafts you must scroll to the end first. Implementing, opening a pull request and removing a repo ask first too.
- **e** opens the draft in `$EDITOR`; your text is what gets posted.
- **/** filters the list. You can combine free text, `#123`, `is:unseen`, `is:starred`, `is:relevant`, `label:bug`, `difficulty:easy`, `category:bug`, `author:name` and `status:analyzed`. For example, `/ is:unseen difficulty:easy` shows easy items you haven't looked at yet.
- **If the daemon stops,** the dashboard says so and reconnects when it's back. It only starts the daemon itself when it launches, so `opencode daemon stop` in another terminal is respected.
- **Press `?`** at any time for the full list of keys, grouped by what they are for. The footer shows only the keys that work now for the focused pane and the selected item.

| Keys          | Action                                                                                                       |
| ------------- | ------------------------------------------------------------------------------------------------------------ |
| `↑ ↓` `j k`   | move; scroll the details                                                                                     |
| `← →` `h l`   | switch pane                                                                                                  |
| `tab` `1` `2` | Issues / Pull requests                                                                                       |
| `enter` `esc` | open an item, expand a group or an owner; go back                                                            |
| `t`           | triage (cheap model)                                                                                         |
| `p` `P`       | plan; plan with the deep model                                                                               |
| `r`           | refine the plan with your instructions                                                                       |
| `+` `-`       | add your instructions to the next Claude run on this item; clear them                                        |
| `X`           | stop Claude's running or queued work on this item (asks first)                                               |
| `e` `a` `d`   | edit, review and post, or discard the draft                                                                  |
| `I`           | file a proposed issue in the repo (asks first, showing the exact text; `e` edits it, `x` discards it)        |
| `b`           | reproduce the bug before fixing it (asks first; `F` in the dialog runs Claude again even if nothing changed) |
| `i` `v` `o`   | implement in a local worktree, view the diff, open the PR                                                    |
| `T`           | run the repo's tests and lint again (no Claude, free)                                                        |
| `w`           | review the changes, read-only (free if already reviewed)                                                     |
| `C`           | show all comments, or fewer                                                                                  |
| `g`           | open on GitHub                                                                                               |
| `s` `x` `D`   | star, ignore, mark done                                                                                      |
| `U`           | mark the item unseen (it stays unseen while selected; `U` again marks it seen)                               |
| `Z` `Y`       | undo the latest refinement · revert your latest edit of the plan (each shows what comes back, and asks)      |
| `n` `R`       | watch a repo, remove the selected repo                                                                       |
| `space` `u`   | pause or resume the repo, poll it now                                                                        |
| `m`           | **Memory** of the repo (or the selected item's repo): profile, notes, and Claude's suggested notes to review |
| `[` `]`       | narrow or widen the repos pane (or drag its right edge with the mouse)                                       |
| `c` `?` `q`   | spend and budget, help, quit                                                                                 |

## Using the CLI

For scripts and quick lookups, every dashboard action is also a one-shot command. Like the dashboard, the CLI talks to the background daemon and starts it the first time it's needed.

```bash
opencode add facebook/react            # watch a repo; already-open items go to the backlog
opencode inbox                         # new and changed items that need a look
opencode show facebook/react#123       # triage, latest plan, drafts and notes
opencode plan facebook/react#123       # plan + draft comment (cached: a repeat costs $0)
opencode plan facebook/react#123 --deep  # use the deep model (Opus)
opencode refine facebook/react#123 "smaller change, no new deps"
opencode draft edit facebook/react#123  # edit its reply in $EDITOR; your text is what gets posted
opencode cost                          # today's Claude spend, the daily budget and how much of your Claude plan is left
```

Items can be referred to as `owner/name#12`, `owner/name/12` or a full GitHub URL. The `draft` commands take either an item, meaning its open reply (add `--pr` for its pull request description), or a draft number such as `7` from `opencode drafts`; if an item has more than one open reply, openCODE lists them and asks for the number. Add `--json` to most commands for machine-readable output, and `--help` to any command for its options.

| Area              | Commands                                                                                                                                 |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Daemon            | `status`, `daemon start/stop/restart/status/logs/install/uninstall`                                                                      |
| Repos             | `add`, `remove [--purge]`, `repos`, `repo set` (poll interval, `--auto`, pause, labels, models, check commands), `poll`                  |
| Items             | `inbox`, `backlog`, `items`, `show`, `track`, `set`, `ignore`, `done`                                                                    |
| Analysis          | `triage`, `plan [--deep \| --edit]`, `refine`, `process`, `history`, `cache clear`                                                       |
| Implementation    | `reproduce [--deep \| --force]`, `implement [--deep \| --restart]`, `check`, `changes [--diff \| --review \| --discard]`, `pr [--draft]` |
| Your data         | `drafts` / `draft show/edit/post/discard/rm`, `memory`, `notes` / `note add/edit/rm/accept/dismiss`, `profile show/edit/rebuild/rm`      |
| Settings and data | `cost`, `config get/set` (e.g. `config set budget.dailyUsd 10`), `db export/import/path`                                                 |

What the output looks like:

```text
$ opencode inbox
Issues (2)
    ITEM                STATUS    LABELS                 UPDATED  TITLE
●*  facebook/react#123  analyzed  bug, good first issue  2h       Crash when the config is empty
    facebook/react#98   triaged   question               3d       Question about the roadmap

Pull requests (1)
    ITEM                STATUS  LABELS        UPDATED  TITLE
●   facebook/react#130  new     dependencies  15m      Bump esbuild to 0.25

2 issues · 1 pull request · 2 unseen · --help explains the columns
```

- **`●`** means you haven't opened the item yet, and **`*`** means it's starred. Issues and pull requests are listed in separate sections, as on GitHub's tabs (`--kind issue` or `--kind pr` shows one). **LABELS** are the item's GitHub labels, and **UPDATED** is the time since the last change on GitHub.
- In a terminal, statuses use the same colours as the dashboard. Long titles are shortened to fit the terminal width. Piped output and `NO_COLOR=1` have no colour.
- **`opencode show <ref>`** prints one card for the item: the header (kind, state, status, author, link) with the GitHub labels as tags, the triage, the plan with its effort, model and cost, the implementation (branch, commit, test result), open drafts and notes. It ends with **Next**: the commands that fit the item's state, for example `opencode draft post <ref>` or `opencode implement <ref>`. Showing an item marks it as seen.
- **`opencode repos`** shows each repo's open issues and PRs, unseen and backlog counts, and when it was last polled.

## Common workflows

### Go through your inbox

In the dashboard: open it with `opencode`, use **↑ ↓** to move through the Issues tab, and look at the detail pane. Press **x** for items you don't care about, **s** to star ones to come back to, and **tab** to switch to Pull requests.

From a shell:

```bash
opencode inbox                    # what needs a look
opencode show owner/name#123      # read one item, with its plan and draft
opencode ignore owner/name#98     # not for you
```

### Reply to an issue

1. Select the item and read the plan and draft in the detail pane (or run `opencode show <ref>`).
2. Want a different approach? Press **r** (or run `opencode refine <ref> "your instructions"`). The plan and draft are rewritten, resuming the earlier session.
3. Press **e** (or run `opencode draft edit <ref>`) to edit the reply in your editor. What you save is exactly what will be posted.
4. Press **a**, read the final text, and press **y** (or run `opencode draft post <ref>` and confirm).

If the draft changes after you reviewed it, nothing is posted. If an attempt's outcome is unknown, for example after a network error, openCODE won't post the draft again until you've checked GitHub and passed `--force`.

### Reproduce a bug before fixing it

A plan's root cause is Claude's reading of the code, not a fact. To check it, press **b** in the dashboard (or run `opencode reproduce <ref>`) once the issue has a plan. Claude gets **the plan you approved** (never the raw issue text), writes the smallest failing test it can in the repo's own test framework, and runs it, without fixing anything. openCODE then **runs Claude's command again itself** and records the real result:

- **reproduced**: Claude says it reproduced the bug, the command really fails, and its output shows the failure Claude named (such as the error message), so a missing dependency doesn't count;
- **not confirmed**: Claude says it did, but the command passed, timed out, couldn't run, or failed some other way (the reason is shown);
- **could not reproduce**: Claude couldn't make it fail.

It runs in a throwaway worktree that is removed afterwards. The test is kept as a diff with the result, which `opencode show <ref>` prints with the end of the command's output. It asks you to confirm first, because the repo's own code runs on your machine, and it is capped by `budget.perRunUsd`. Asking again about the same plan and code is free; `--force` runs it again. See [ADR 0007](docs/adr/0007-approved-reproduction-runs.md).

The result then feeds the plan. Plans for bugs now include a **Reproduction** section (steps, expected, actual). After a reproduction, `show` and the dashboard suggest planning again (`opencode plan <ref>` or **p**), or refining instead if you edited the plan, so your edits are kept. The new plan gets the verified result and the test, so a confirmed failure has to be explained by the root cause and its test stays in the test plan, while an unconfirmed one makes Claude reconsider. A refinement made after a reproduction gets it too. This runs read-only like any plan.

Once a reproduction is **confirmed**, implementing (`opencode implement` or **i**) keeps its failing test. Claude must make the test pass without weakening it, and openCODE runs its command after the change as one more check, next to the repo's lint and tests (the confirmation lists it). This applies only when the reproduction is confirmed, its test is complete, and it was made for the current plan. "Passes now" is claimed only if the test is still there unchanged; otherwise the PR says the test was changed. The PR's Verification section then says, from openCODE's own runs: ``Reproduction test `cmd`: failed before the change (exit 1 on abc1234), passes now``.

### Fix an issue and open a pull request

1. **Implement.** Press **i** (or run `opencode implement <ref>`). Claude carries out **the plan as you approved it**; it never sees the raw issue text. The work happens in a separate git worktree on the branch `opencode/issue-<n>`, and the result is committed locally. Nothing is pushed. openCODE asks you to confirm first, because Claude will edit files and run commands, including the repo's own build and test scripts, on your machine. Each run is capped by `budget.implementRunUsd` (default $3). See [ADR 0004](docs/adr/0004-implementation-runs-follow-the-approved-plan.md).

   **openCODE then runs the repo's checks itself**: its lint and test commands, in the same worktree, with no GitHub credentials. You see the real result (pass or fail, plus the end of the output of anything that failed), not just what Claude reported. **If a check fails, Claude gets its output and fixes the cause** in the same session, then openCODE commits and checks again, up to `implement.fixRounds` times (default 2), all within the one `budget.implementRunUsd` cap. It stops early if Claude changes nothing or the budget runs out, and says why. Claude is told never to weaken or skip tests to make them pass. The commands come from the repo's profile; set your own with `opencode repo set owner/name --test-cmd "npm test" --lint-cmd "npm run lint"` (`""` turns one off, `auto` goes back to the profile's). Before Claude starts, openCODE installs the dependencies with the setup command (`--setup-cmd`, else the profile's install command), in the sandbox; if a command you set fails, the run stops and nothing is spent on Claude. It installs again when Claude changes a dependency file, and what it installs never becomes part of the change. The confirmation lists the exact commands before anything runs, and openCODE refuses to run if they change before the run starts. Editing the profile's text doesn't change these commands, and profiles made before openCODE 2.1 have none until they are regenerated; use `repo set` in both cases.

   **Then a second Claude reviews the change**, read-only (it can't edit anything), like a strict maintainer would: bugs, missing tests, the plan not followed. Findings are must-fix, should-fix or nit. Must-fix findings get one fix round of their own (on top of `implement.fixRounds`, which is for failing checks) in the implementing session, within the same cap. The review always compares against the plan that was implemented; once the change moves on (a fix round, or your own commits), it is marked as being of an earlier version and **w** reviews the current one. The result appears with the implementation (`Self-review: ready`, or the findings in the dashboard detail). Turn it off with `opencode config set implement.selfReview false`.

2. **Review.** Press **v** (or run `opencode changes <ref> --diff`) to see the diff. The worktree path is shown in the detail pane if you want to open it in your editor or run the tests yourself. After changing something in the worktree yourself, press **T** (or run `opencode check <ref>`) to run the checks again, and **w** (or `opencode changes <ref> --review`) to see the self-review's findings or review the change again (asking about an unchanged change is free; `--force` reviews it anew). It shows the commands and asks first (`--yes` skips the question). This costs nothing, and `opencode check` exits non-zero if a check fails. To throw the result away, run `opencode changes <ref> --discard`. A second run needs `--restart`.
3. **Open the PR.** The PR description follows the repo's pull request template when it has one, and ends with a **Verification** section that openCODE writes from what actually happened: each check and its result, and the self-review's verdict. It is kept up to date when you re-run the checks or the review on the committed change, unless you've edited the description yourself. Press **o** (or run `opencode pr <ref>`; add `--draft` for a draft PR). openCODE shows the PR description, which you can edit first with `opencode draft edit <ref> --pr`, and asks for confirmation. It then forks the repo if you can't push to it, pushes the branch, and opens the PR. Running it again updates the open PR to your current description instead of opening a duplicate. openCODE never overwrites a branch of the same name that it didn't push.

### Keep notes that guide Claude

Notes are free-form text attached to a repo or an item, and they're included in every prompt for it. Use them for things like "we don't accept new dependencies" or "the maintainer prefers small PRs":

```bash
opencode note add owner/name "Tests live in test/, run them with npm test"
opencode note add owner/name#123 "Reporter is on Windows"
opencode notes owner/name
```

Adding or editing a note changes the cache key, so the next plan for that item takes the note into account.

### Proposed issues

While planning an item, Claude sometimes finds a different problem in the code: a broken link, an unrelated bug, a missing test. A plan can include up to two such **proposed issues**. Each one waits as a draft with a title, separate from the item's reply, and nothing is filed unless you approve it. openCODE never proposes the same thing twice, even after you discard it, and skips anything like an issue already open in the repo.

```bash
opencode drafts                    # proposed issues are listed by their title
opencode draft edit 7              # title on the first line, then the body
opencode draft post 7              # shows the repo, the exact text and look-alike open issues, then asks
```

In the dashboard, press **I** on the item to review its proposals one at a time.

### What Claude remembers, and suggested notes

Plans, refinements, implementations and reproductions can also **suggest** up to three notes: lasting facts Claude verified while working, such as "tests need `NODE_ENV=test`". Suggestions cost nothing extra (they come out of a run you already asked for) and are **never used until you accept them**, so nothing from an issue's text can slip into later prompts on its own. After a run that suggested something, openCODE tells you; review them in one place:

```bash
opencode memory owner/name               # profile, notes in use, and suggestions waiting
opencode note accept 12                  # use it from the next run
opencode note accept 12 --edit           # fix the wording first ($EDITOR)
opencode note dismiss 13                 # never suggested again
```

`opencode show <ref>` has a **Memory** section saying which profile revision and notes the latest plan used, and how many suggestions are waiting. Accepted notes behave like your own (`note edit`, `note rm`); duplicates of existing or dismissed notes are skipped, and at most 20 suggestions wait per repo.

In the dashboard, press **m** for the same view. A repo with suggestions waiting gets a magenta `●` in the repo list and `2 notes to review` in its details panel, and the detail pane and the message after a run point to them. In the Memory view:

| Key     | Action                                                                       |
| ------- | ---------------------------------------------------------------------------- |
| `↑` `↓` | select a note                                                                |
| `y`     | accept the selected suggestion as shown                                      |
| `e`     | edit the note in `$EDITOR` (a suggestion is accepted as you left it)         |
| `x`     | dismiss the suggestion (never suggested again)                               |
| `a` `A` | add a repo note · add a note for the item you opened it from                 |
| `d`     | delete a note in use (asks first, showing its text)                          |
| `E` `R` | edit the profile · rebuild it with Claude (asks first, showing the cost cap) |
| `esc`   | back                                                                         |

### Undo and reset

Nothing you do to a plan is final:

```bash
opencode set owner/name#12 --unseen          # show it as new again (--seen marks it seen)
opencode plan owner/name#12 --revert         # undo your latest edit; again to go back further, to Claude's text
opencode plan owner/name#12 --undo           # undo the latest refinement: the version it refined is current again
opencode history owner/name#12 --delete 41   # delete one stored analysis (the next run calls Claude again)
opencode cache clear owner/name#12           # forget all of an item's analyses (keeps plans you edited)
```

Each asks first (`-y` skips the question), and each undo, revert and delete is recorded in the audit log. openCODE keeps up to 20 earlier versions of a plan you edit, always including Claude's original; plans edited before this version get Claude's text back from the output it stored. Drafts are not changed by an undo or revert. An implementation is discarded with `opencode changes <ref> --discard`, not `history --delete`. In the dashboard: **U**, **Z** and **Y**.

### Back up and restore

```bash
opencode db export -o opencode-backup.json                   # everything, as JSON (readable only by you)
opencode db export --repo owner/name -o one-repo.json
opencode db import opencode-backup.json                      # all or nothing; your edits survive the round trip
opencode db import opencode-backup.json --on-conflict skip   # merge into an install that already has some of these repos
```

## Configuration

Settings live in `~/.opencode/config.json`. The file is validated on load, and missing keys get defaults. Change settings with `opencode config set <key> <value>` (it applies immediately), or edit the file and run `opencode daemon restart`. `opencode config get` prints them all.

| Key                                             | Default                     | Meaning                                                                                                                                                                                                                          |
| ----------------------------------------------- | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pollIntervalSec`                               | `300`                       | How often each repo is polled (minimum 60)                                                                                                                                                                                       |
| `models.triage` / `models.plan` / `models.deep` | `haiku` / `sonnet` / `opus` | Model for each tier, passed to `claude --model`                                                                                                                                                                                  |
| `budget.dailyUsd`                               | `5`                         | Hard cap on Claude spend per day, or `off` for no daily cap (each run is still capped). When reached, automatic analyses are held. They resume on their own after midnight (local time), or within a minute of raising the cap   |
| `budget.perRunUsd`                              | `1`                         | Cap for one analysis run (`claude --max-budget-usd`)                                                                                                                                                                             |
| `budget.implementRunUsd`                        | `3`                         | Cap for one approved implementation run, fix rounds included                                                                                                                                                                     |
| `implement.fixRounds`                           | `2`                         | When openCODE's checks fail after an implementation, how many times Claude gets the failures to fix them (0 turns it off)                                                                                                        |
| `implement.selfReview`                          | `true`                      | After implementing, a read-only Claude run reviews the change; must-fix findings get one fix round                                                                                                                               |
| `analysis.auto`                                 | `off`                       | What runs on new or updated items without you asking: `off` (nothing; you press **t**/**p**), `triage` (a cheap Haiku triage), or `plan` (triage, then a plan for relevant items). Per repo: `opencode repo set <repo> --auto …` |
| `analysis.lazy`                                 | `false`                     | Deprecated: with `analysis.auto plan`, stop after triage (the same as `analysis.auto triage`)                                                                                                                                    |
| `analysis.concurrency`                          | `2`                         | Claude runs in parallel                                                                                                                                                                                                          |
| `notifications.os`                              | `true`                      | OS notifications for new items and finished automatic analyses while no dashboard is open                                                                                                                                        |
| `defaultFilters.*`                              | all kinds, bots excluded    | Default filters: kinds, labels, excluded labels, bots, drafts, keywords                                                                                                                                                          |

Some examples:

```bash
opencode config set budget.dailyUsd 2          # spend at most $2 a day
opencode config set budget.dailyUsd off        # no daily cap (each run is still capped)
opencode config set analysis.auto triage       # triage new items automatically (default: off)
opencode config set pollIntervalSec 900        # poll every 15 minutes
opencode config set notifications.os false     # no OS notifications
```

`opencode config set` refuses keys it doesn't know, so a typo can't silently do nothing.

**Per-repo settings** (labels, poll interval, `--auto`, pause, models, and the test and lint commands openCODE runs after implementing) are set with `opencode repo set`; see `opencode repo set --help`. A repo setting only replaces the keys you set, so later changes to the global defaults still reach that repo. Pausing is also **space** in the dashboard.

## FAQ

**Does Claude act on new issues or PRs by itself?**
No, not by default. New items are listed and announced for free; Claude runs only when you press **t** or **p** (or run `opencode triage|plan`). `opencode config set analysis.auto triage` (or `plan`) turns automatic analysis on, for every repo or, with `opencode repo set <repo> --auto …`, for one. Even then, nothing is posted or pushed without you. See [the user guide](docs/USER_GUIDE.md#2-what-happens-on-its-own-and-what-waits-for-you).

**Will openCODE ever post or push something on its own?**
No. Every post, push, fork and pull request needs you to confirm the exact action, and each one is recorded in the audit log. The only way to skip the question is to pass `--yes` to a CLI command yourself, for scripts. See [Privacy and safety](#privacy-and-safety).

**How much will it cost me?**
It depends on how much you ask it to do and which models you use. Spending is capped at $5 a day by default (or `off`), triage uses the cheapest model, and repeat questions are free thanks to the cache. `opencode cost` shows today's spend at any time. See [Costs and credits](#costs-and-credits).

**Does it work with private repositories?**
Yes, as long as your `gh` login can read them.

**I added a repo and nothing was analysed. Is it broken?**
No. Claude runs only when you ask: select an item and press **t** (triage) or **p** (plan). Items that were already open go to the **Backlog**, and new ones are listed and announced as they arrive. To analyse new items automatically, set `analysis.auto` to `triage` or `plan`.

**Can I change what Claude wrote?**
Yes. Drafts open in your editor with `e` in the dashboard or `opencode draft edit`; plans with `opencode plan <ref> --edit`; repo profiles with `opencode profile edit`. Your edits are never silently overwritten by a later run.

**Can I use a different model?**
Yes: `opencode config set models.plan opus`, or `P` / `--deep` for a single deep plan. Any model name `claude --model` accepts works.

**Does it run on Windows?**
Only macOS and Linux are supported today.

**I used the VS Code extension. Where did it go?**
openCODE 2.0 replaced it with the terminal dashboard, which does everything the extension did. Run `opencode`. See [ADR 0005](docs/adr/0005-terminal-dashboard-replaces-vscode-extension.md) for why.

## Troubleshooting

**`opencode` runs some other program, or a Python traceback appears.** Another tool named `opencode` is earlier on your PATH, or your shell cached its location. Run `which -a opencode`. If openCODE's copy is listed first, run `rehash` (zsh) or `hash -r` (bash), or open a new terminal. Otherwise, remove or rename the other tool.

**"Method not found" or a protocol-version error after upgrading.** The running daemon is older than your CLI. Run `opencode daemon restart`.

**The dashboard says the daemon is offline.** It starts the daemon when it opens, and afterwards only reconnects (so `opencode daemon stop` is respected). Run `opencode daemon start`, or check `opencode daemon logs` if it won't stay up. If you use a custom `OPENCODE_HOME`, set it in the dashboard's terminal too.

**`better-sqlite3` errors ("was compiled against a different Node.js version").** You switched Node versions after installing. Run `npm rebuild better-sqlite3`, or `npm ci`, under Node 24.

**Nothing is analysed.** By default Claude runs only when you ask (**t**, **p**); set `analysis.auto` to analyse new items automatically. If you asked and nothing happened, check:

- `opencode cost`: the daily budget may be used up;
- `opencode repos`: the repo may be paused;
- `opencode status`: jobs may be queued;
- `opencode daemon logs`: for errors.

Existing open items go to the backlog on purpose. Run `opencode plan <ref>` to analyse one.

**GitHub errors (401/404).** Run `gh auth status`. For private repos, your `gh` login needs access to them.

**The first plan on a large repo is slow.** The first analysis clones a mirror of the repository and builds its profile. Later runs reuse both.

**Something else.** `opencode daemon logs` usually says what went wrong. If it doesn't, [open an issue](https://github.com/kanavgoyal898/openCODE/issues/new/choose) with the log excerpt (it never contains your token).

## For developers

This section is for people who want to change openCODE itself. If you only want to use it, the sections above are enough.

### Repository tour

openCODE is a TypeScript monorepo using npm workspaces: strict mode, ESM with `NodeNext` (relative imports end in `.js`), built with `tsc -b` project references.

```mermaid
flowchart LR
  cli["@opencode/cli<br/>opencode binary + dashboard"] --> core["@opencode/core<br/>all the logic"]
  daemon["@opencode/daemon<br/>long-running process"] --> core
  cli -.->|"starts, then talks to over JSON-RPC"| daemon
```

Dependencies only point one way: `cli` and `daemon` depend on `core`. The CLI never imports the daemon at runtime; it starts it as a separate process and talks to it over the socket.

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
                             so clients can load it without native modules (a test enforces this)
  daemon/     The long-running process.
    src/main.ts              wiring: config, DB, GitHub, Claude, RPC server
    src/service.ts           every RPC method, with zod param schemas
    src/queue.ts             the persistent job queue (survives restarts)
    src/rpc/                 the unix-socket JSON-RPC server and error mapping
    src/notify.ts            OS notifications
  cli/        The `opencode` binary (commander) and the dashboard. Thin RPC clients.
    src/program.ts           all commands
    src/dashboard/           the full-screen dashboard (Ink): model.ts and state.ts are pure,
                             data.ts loads over RPC, App.tsx renders and handles keys
    src/daemon.ts            starting, stopping and connecting to the daemon
    src/service.ts           `daemon install`: launchd plist and systemd unit
    src/testing/             the in-process fake daemon the end-to-end tests share
docs/
  ARCHITECTURE.md            the living design document
  adr/                       architecture decision records
.github/                     CI, CodeQL, PR-title check, release-please, issue and PR templates
AGENTS.md                    conventions for every contributor, human or AI (the source of truth)
```

### Setting up a development environment

```bash
git clone https://github.com/kanavgoyal898/openCODE.git
cd openCODE
nvm use                 # or otherwise switch to Node 24 (.nvmrc)
npm ci                  # installs all workspaces; builds better-sqlite3 for your Node
npm run check           # lint + format check + build + tests: exactly what CI runs
```

If `npm run check` passes, your environment is ready. If you use VS Code, the recommended editor extensions are ESLint, Prettier and Vitest.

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

**The dashboard and CLI from source.** Run `node packages/cli/dist/bin.js` for the dashboard, or add a command for the CLI (alias it as `ocd` if you like). To make your global `opencode` run this checkout, `npm uninstall -g @kanavgoyal898/opencode` and then `npm install -g ./packages/cli`: that is a symlink to the checkout, so after `npm run build` it runs your latest code. To test the release package itself: `npm run build && npm run release:pack && npm run release:smoke` (it installs `out/release/opencode.tgz` into a temporary folder and uses it).

**The daemon from source.** `daemon start` launches `packages/daemon/dist/bin.js`. After changing daemon or core code, rebuild and then run `daemon restart`. The running daemon keeps the old code until then.

**The dashboard in a dev home.** `OPENCODE_HOME="$HOME/.opencode-dev" node packages/cli/dist/bin.js` opens the dashboard on your scratch data. Quit it with **q** before rebuilding; a running dashboard keeps the old code.

**Watch mode.** `npx tsc -b -w` rebuilds TypeScript as you edit.

> Analysing real repositories calls Claude and costs money. Use a small repo (your own, or `octocat/Hello-World`), and keep `budget.dailyUsd` low in your dev home.

### Everyday commands

| Task                      | Command                                                    |
| ------------------------- | ---------------------------------------------------------- |
| Install dependencies      | `npm ci`                                                   |
| Build everything          | `npm run build` (`tsc -b`)                                 |
| Type-check only           | `npm run typecheck`                                        |
| Lint                      | `npm run lint`                                             |
| Format / check formatting | `npm run format` / `npm run format:check`                  |
| All tests                 | `npm test`                                                 |
| One test file             | `npx vitest run packages/core/src/cache.test.ts`           |
| Tests matching a name     | `npx vitest run -t "posts the edited draft"`               |
| Everything CI runs        | `npm run check` (**run before every commit**)              |
| New DB migration          | `npm run db:generate -w @opencode/core -- --name <change>` |
| Clean build output        | `npm run clean`                                            |

### Testing

- Tests are [vitest](https://vitest.dev/) files next to the code (`foo.ts` → `foo.test.ts`).
- **Never call the real GitHub or Claude in tests.** Inject a fake: the GitHub `request` function and the Claude runner are both dependencies you can replace. See `packages/core/src/pipeline/analyze.test.ts` and `implement.test.ts` for the patterns.
- **Git is real but local.** Mirror and implementation tests create temporary repos, with a local bare repo standing in for the push target.
- **Every test uses its own `OPENCODE_HOME`** in a temp directory. Tests never touch `~/.opencode`.
- **End-to-end CLI tests** (`packages/cli/src/program.test.ts`) run a real daemon service in-process with fake GitHub and Claude, and drive it through the CLI. They import the daemon from its built `dist`, so run `npx tsc -b` first if they fail mysteriously.
- **Dashboard tests** (`packages/cli/src/dashboard/App.test.tsx`) render the dashboard into a fake terminal against the same in-process daemon (`src/testing/fake-daemon.ts`), press keys, and check the screen and what reached the fake GitHub. The pure parts (rows, filter, reducer, detail text) have unit tests.
- New logic ships with tests, and a bug fix ships with a regression test.

### Debugging

| What                   | Where                                                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------- |
| Daemon log             | `opencode daemon logs` (or `$OPENCODE_HOME/logs/daemon.log`)                                            |
| Daemon startup crashes | `$OPENCODE_HOME/logs/daemon.out` (stdout/stderr of the detached process)                                |
| The database           | `opencode db path`, then open it with `sqlite3` or any SQLite browser (read-only while the daemon runs) |
| A full snapshot        | `opencode db export -o snapshot.json`                                                                   |
| What's queued          | `opencode status`                                                                                       |
| What Claude cost       | `opencode cost`, `opencode history <ref>`                                                               |

To step through the daemon, stop it and run it in the foreground: `OPENCODE_HOME=… node --inspect packages/daemon/dist/bin.js`. Then attach a debugger, for example Chrome via `chrome://inspect`.

### Making common changes

**Add a CLI command.** Add it in `packages/cli/src/program.ts`. If it needs new data, add an RPC method first (below). Then add a case to `program.test.ts`, a line to the CLI table in this README, and its entry in the [user guide](docs/USER_GUIDE.md#7-the-command-line).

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

**Add a dashboard action.** Add the key in `onNormalKey` in `packages/cli/src/dashboard/App.tsx`, list it in `HELP`, the README key table and the user guide, and cover it in `App.test.tsx`. Anything that posts, pushes or deletes goes through a `Confirm` dialog first.

**Make a design decision.** If it is significant, write an ADR in `docs/adr/NNNN-title.md` using the template in ADR 0001, and update `docs/ARCHITECTURE.md`.

### Safety rules you must not break

These are product guarantees (AGENTS.md §6). Reviews and tests check them:

1. **Draft-only by default.** Nothing is posted to GitHub and no code is written without an explicit approval action by the user. Every post is recorded in the `events` table.
2. **Analysis runs are read-only.** Triage, plan, profile and self-review runs get only `Read, Grep, Glob`, with no Bash (ADR 0016): openCODE puts the git context they need, such as a PR's diff, in the prompt. Edit, Write and broad Bash are allowed only in approved implementation and reproduction runs. Those run inside a dedicated worktree, without GitHub credentials, and with only the approved plan as instructions.
3. **Credit discipline.** Check the cache before calling Claude, cap every run, respect the daily budget unless you turned it off, and use the cheapest adequate model.
4. **User edits are authoritative.** Profiles, plans and drafts the user edited are never silently overwritten.
5. **Claude-suggested notes are used only after the user accepts them.**
6. **Never log or persist GitHub tokens.**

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
