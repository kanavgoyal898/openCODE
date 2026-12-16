# openCODE user guide

This guide explains everything openCODE does and how to use all of it, from the first install to undoing a plan edit. It is written for people who **use** openCODE. If you want to change openCODE itself, see the [For developers](../README.md#for-developers) section of the README and [ARCHITECTURE.md](ARCHITECTURE.md).

You don't have to read it in order. Each section stands on its own, and the [Contents](#contents) links straight to it.

> **The one rule to remember:** openCODE never posts, pushes or writes code on its own, and it never runs Claude on an item unless you ask (or you turn that on). Everything it prepares stays on your machine until you approve it.

## Contents

1. [What openCODE is](#1-what-opencode-is)
2. [What happens on its own, and what waits for you](#2-what-happens-on-its-own-and-what-waits-for-you)
3. [Install, upgrade and uninstall](#3-install-upgrade-and-uninstall)
4. [Your first ten minutes](#4-your-first-ten-minutes)
5. [Concepts](#5-concepts)
6. [The dashboard](#6-the-dashboard)
7. [The command line](#7-the-command-line)
8. [Workflows, step by step](#8-workflows-step-by-step)
9. [Costs, budgets and your Claude plan](#9-costs-budgets-and-your-claude-plan)
10. [Configuration](#10-configuration)
11. [Privacy and safety](#11-privacy-and-safety)
12. [Your data](#12-your-data)
13. [Troubleshooting](#13-troubleshooting)
14. [FAQ](#14-faq)
15. [Glossary](#15-glossary)

---

## 1. What openCODE is

openCODE watches the GitHub repositories you choose and keeps a live list of their issues and pull requests. When you ask, it uses **Claude Code** (the `claude` command-line tool, signed in to your own Claude account) to:

- **triage** an item: is it relevant, what kind of work is it, how hard is it;
- write a **plan of action**: the likely root cause, the files involved, the steps, the risks and a test plan;
- **draft** a comment on an issue, or a review of a pull request, for you to edit and post;
- **reproduce** a bug by writing and running a failing test, in a throwaway copy of the code;
- **implement** an approved plan in an isolated git worktree, run the repo's own checks, have a second Claude review the change, and open the pull request.

You use it in two ways, which you can mix freely:

- **The dashboard:** run `opencode`. It is a full-screen, live view in your terminal, driven from the keyboard.
- **Commands:** `opencode <command>`, for quick lookups and scripts. Every dashboard action has a command.

Both talk to a small background program, the **daemon**, which polls GitHub, runs Claude, and keeps everything in a local database. It starts by itself the first time you need it.

## 2. What happens on its own, and what waits for you

With the default settings, this is the complete list.

**Happens on its own (free):**

| What                                                                                                                | When                                                                                      | Cost                                                                                        |
| ------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Polling GitHub for new and updated issues and PRs                                                                   | Every 5 minutes per repo (`pollIntervalSec`)                                              | Free (uses ETags, so an unchanged repo costs nothing against your GitHub rate limit either) |
| Putting items that were already open when you added a repo into the **Backlog**                                     | The first poll of a repo                                                                  | Free                                                                                        |
| Running the rule filters (bots, draft PRs, excluded labels, keywords) on new items, and marking matches **ignored** | Each poll that finds new items (with `analysis.auto` on, before every automatic analysis) | Free                                                                                        |
| Announcing **new** items                                                                                            | When a poll finds them                                                                    | Free                                                                                        |
| Refreshing items that changed on GitHub (new comments, pushes, reopened)                                            | Every poll (they are not announced)                                                       | Free                                                                                        |

New items are announced in the dashboard (a message, and the terminal bell) when it is open, or by an OS notification, `openCODE · 3 new in owner/name`, when it isn't.

**Waits for you (each one is something you ask for):**

| What                                    | How you ask                                    | Uses Claude?                      |
| --------------------------------------- | ---------------------------------------------- | --------------------------------- |
| Triage                                  | **t**, `opencode triage <item>`                | Yes (Haiku, a fraction of a cent) |
| Plan and draft reply                    | **p** / **P**, `opencode plan <item> [--deep]` | Yes (Sonnet, or Opus with deep)   |
| Building the repo profile               | The first analysis you start in a repo         | Yes, once per repo                |
| Refining a plan                         | **r**, `opencode refine <item> "…"`            | Yes                               |
| Reproducing a bug                       | **b**, `opencode reproduce <item>`             | Yes, and runs the repo's code     |
| Implementing a plan                     | **i**, `opencode implement <item>`             | Yes, edits code in a worktree     |
| Reviewing an implementation             | Automatic after implementing; **w** to repeat  | Yes, read-only                    |
| Running the repo's tests and lint again | **T**, `opencode check <item>`                 | No (free)                         |
| Posting a comment or review             | **a** then **y**, `opencode draft post <item>` | No, but it goes to GitHub         |
| Filing a proposed issue                 | **I** then **y**, `opencode draft post <id>`   | No, but it goes to GitHub         |
| Pushing a branch and opening a PR       | **o** then **y**, `opencode pr <item>`         | No, but it goes to GitHub         |

**Want more done automatically?** One setting controls it, `analysis.auto`:

| Value           | What runs on new or updated items                    |
| --------------- | ---------------------------------------------------- |
| `off` (default) | Nothing. Items are listed and announced.             |
| `triage`        | A cheap Haiku triage of each one.                    |
| `plan`          | Triage, then a plan and draft for the relevant ones. |

```bash
opencode config set analysis.auto triage                 # for every repo
opencode repo set owner/name --auto plan                 # for one repo only
opencode repo set owner/name --auto default              # back to the global setting
```

With `analysis.auto` on, Backlog items aren't analysed when you add the repo, but one that later **changes on GitHub** (a new comment, a push) is treated like any updated item and analysed. Nothing is ever posted or pushed without you.

## 3. Install, upgrade and uninstall

### What you need

| Tool                                                                  | Why                                 | Check              |
| --------------------------------------------------------------------- | ----------------------------------- | ------------------ |
| [Node.js 24 or newer](https://nodejs.org/)                            | Runs openCODE                       | `node -v`          |
| [GitHub CLI](https://cli.github.com/), signed in                      | openCODE borrows its GitHub login   | `gh auth status`   |
| [Claude Code](https://docs.claude.com/en/docs/claude-code), signed in | Does the analysis                   | `claude --version` |
| git 2.40 or newer                                                     | Local copies of the repos you watch | `git --version`    |

macOS and Linux are supported. Windows is not, today.

If `gh` isn't signed in, run `gh auth login`. If Claude Code isn't, run `claude` once and follow the prompts.

### Install

Every [GitHub Release](https://github.com/kanavgoyal898/openCODE/releases) has a ready-made package. Install the latest one with npm:

```bash
npm install -g https://github.com/kanavgoyal898/openCODE/releases/latest/download/opencode.tgz
opencode status        # starts the daemon and prints its state
```

That's all: nothing is cloned or built on your machine, and nothing else is downloaded: the package (about 18 MB) contains every library openCODE uses, at the exact versions it was tested with, including SQLite prebuilt for macOS, Linux and Windows. To install a specific version, use its file instead: `https://github.com/kanavgoyal898/openCODE/releases/download/vX.Y.Z/opencode-X.Y.Z.tgz`.

**If you installed openCODE from a checkout before** (`npm install -g ./packages/cli`): Both provide the `opencode` command, and the old daemon (and login service, if you installed one) still runs the checkout's code. Switch over like this; your data in `~/.opencode` is kept:

```bash
opencode daemon uninstall        # only if you installed the login service
opencode daemon stop
npm uninstall -g @opencode/cli
npm install -g https://github.com/kanavgoyal898/openCODE/releases/latest/download/opencode.tgz
opencode daemon install          # only if you want the login service again
```

**Another program called `opencode`?** The opencode.ai coding agent uses the same command name, so the two can't be installed side by side. `which -a opencode` shows which one runs.

### Start the daemon at login (optional)

The daemon starts whenever the dashboard or a command needs it. If you'd like it always running, so new-item notifications arrive even before you open a terminal:

```bash
opencode daemon install      # launchd on macOS, systemd --user on Linux
opencode daemon uninstall    # undo it
```

It restarts the daemon if it crashes, but `opencode daemon stop` still stops it. It remembers the `PATH` of the shell you ran it from, so re-run it if `git`, `gh` or `claude` move. Your GitHub token is never written into the service file.

### Upgrade

```bash
opencode update            # asks before installing; --yes for scripts, --check to only look
```

`opencode update` asks GitHub for the latest release (one anonymous request, no token sent). If it is newer than yours, it shows the exact `npm install -g …` command and asks before running it. A running daemon is stopped first (if it is still finishing a job, nothing is installed: try again when it's done) and started again afterwards, through launchd or systemd if you installed the login service. On Windows it prints the command for you to run. If openCODE runs from a git checkout, it tells you to update with git instead. By hand, the same thing is:

```bash
npm install -g https://github.com/kanavgoyal898/openCODE/releases/latest/download/opencode.tgz
opencode daemon restart
```

Always restart the daemon after upgrading. `opencode --version` shows the version you now have; to install a particular one, use its versioned file (see [Install](#install)). If the dashboard or a command says **"method not found"** or mentions a **protocol version**, the old daemon is still running: `opencode daemon restart` fixes it. Database changes are applied automatically when the new daemon starts.

### Uninstall

```bash
opencode db export -o ~/opencode-backup.json   # optional: keep your data
opencode daemon uninstall                      # only if you installed the login service
opencode daemon stop
npm uninstall -g @kanavgoyal898/opencode       # or @opencode/cli, if you installed from a checkout
rm -rf ~/.opencode                             # deletes all openCODE data
```

## 4. Your first ten minutes

1. **Open the dashboard:** `opencode`. It starts the daemon the first time.
2. **Watch a repository:** press **n**, type `owner/name` (or paste its GitHub URL) and press **enter**. From a shell: `opencode add owner/name`.
3. **Wait for the first poll** (a few seconds). Every issue and PR that is already open goes to **▸ Backlog**, at the bottom of the list. Nothing is analysed.
4. **Pick something to look at.** Press **enter** on **▸ Backlog** to expand it, and move with **↑ ↓**. The right-hand pane shows the item's description and comments. Press **g** to open it on GitHub.
5. **Ask Claude about it.** Press **t** for a quick triage, or **p** for a plan and draft reply. The first analysis in a repo also clones it and builds its profile, so it takes longer; later ones are faster.
6. **Read the plan.** The detail pane starts with **Next** (what you can do now) and **Waiting for you** (the draft reply); the plan follows. Scroll with **↓** once the detail pane has focus (**→** moves the focus there).
7. **Reply, if you want to.** Press **e** to edit the draft in your editor, then **a** to see the exact text that would be posted, and **y** to post it. Or press **esc** and nothing happens.
8. **Check what it cost:** press **c**. It shows today's spend and how much of your Claude plan is left.
9. **Quit** with **q**. The daemon keeps watching in the background, and you'll get an OS notification when new items arrive.

## 5. Concepts

### Items and how to name them

An **item** is one issue or pull request in a watched repo. Commands accept any of these forms, which all mean the same item:

```
owner/name#123
owner/name/123
https://github.com/owner/name/issues/123
https://github.com/owner/name/pull/123
```

### Statuses

Every item has one status. The dashboard and the CLI show them in the same colours.

| Status         | Meaning                                                                                                                                  |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `backlog`      | It was already open when you added the repo. Never analysed on its own.                                                                  |
| `new`          | Opened since you added the repo. (A Backlog item that is updated stays `backlog`.)                                                       |
| `triaged`      | Claude triaged it.                                                                                                                       |
| `analyzed`     | Claude wrote a plan for it.                                                                                                              |
| `approved`     | A mark you can set yourself (`opencode set <item> --status approved`) for a plan you mean to implement. Implementing doesn't require it. |
| `implementing` | An implementation exists in a local worktree.                                                                                            |
| `done`         | You marked it done, or its pull request was opened.                                                                                      |
| `ignored`      | A filter dropped it, or you ignored it.                                                                                                  |

Statuses move forward as work happens: `new → triaged → analyzed → implementing → done`. Discarding an implementation puts the item back to `analyzed`. You can set any status yourself: `opencode set <item> --status <status>`, **x** (ignore) or **D** (done).

### Seen, unseen and starred

- **● (unseen)** means you haven't looked at the item yet. Resting the cursor on it in the dashboard for a moment, or running `opencode show`, marks it seen.
- **U** in the dashboard, or `opencode set <item> --unseen`, marks it unseen again. In the dashboard it stays unseen while it is still selected; **U** again marks it seen.
- **`*` (starred)** is your own bookmark: **s**, or `opencode set <item> --star` / `--unstar`.

### Analyses

Every Claude run that produces something is stored as an **analysis**:

| Stage       | What it is                                                                       | Default model |
| ----------- | -------------------------------------------------------------------------------- | ------------- |
| `triage`    | Relevant or not, category (bug, feature…), difficulty, a short summary.          | Haiku         |
| `plan`      | Root cause, files, steps, risks, test plan, and a draft comment or review.       | Sonnet        |
| `refine`    | A revised plan, following your instructions, continuing the same Claude session. | Sonnet        |
| `reproduce` | The verdict of a reproduction, its command, output and test.                     | Sonnet        |
| `implement` | An implementation: branch, commit, checks, review.                               | Sonnet        |

"Deep" (**P**, `--deep`) uses Opus instead, and costs more. `opencode history <item>` lists every analysis of an item with its model and cost.

### The cache

Each analysis is stored with a fingerprint of everything that went into it: the item's title, body, labels, state, comments and (for PRs) head commit, the repo profile, your notes, the model and the prompt version. **Asking again when none of that changed reuses the stored result for $0.** Changing any of it, for example adding a note or picking another model, means a new, paid run.

### Drafts

A **draft** is text waiting for your approval: a reply comment on an issue, a review on a pull request, or the description of a pull request openCODE will open. Drafts only exist on your machine. You can edit them (your text is what gets posted), discard them, or post them. Each has a number, shown by `opencode drafts`.

A plan can also include up to two **proposed issues**: other problems Claude found in the code while working on the item, such as a broken link or an unrelated bug. Each one is a draft of its own, with a title, and is never the item's reply. openCODE doesn't propose the same thing twice, even after you discard it, and skips anything like an issue already open in the repo. Like every draft, nothing is filed unless you approve it. You can read one (`opencode draft show <id>`), edit its title and text together (`opencode draft edit <id>`: the title is the first line), discard it, or file it (`opencode draft post <id>`). Before filing, openCODE shows the repo, the exact title and body, and any open issue openCODE has fetched with a similar title, so you can check it isn't a duplicate. It doesn't search GitHub, so in a repo with many open issues, search there too. In the dashboard, press **I** on the item: it shows the oldest proposal with the same details, and **y** files it, **e** edits it, **x** discards it.

### The repo profile

The first analysis you start in a repo builds a **profile**: a summary of how the project is laid out, built and tested, plus the test and lint commands openCODE will run after implementing. Later analyses start from it instead of exploring the code again. You can read it (`opencode profile show`), edit it (`opencode profile edit`; your version is kept), rebuild it, or delete it.

### Notes and suggested notes

**Notes** are your own short instructions, attached to a repo or to one item, and included in every Claude prompt for it: "we don't accept new dependencies", "the reporter is on Windows".

Claude can also **suggest** notes: up to three lasting facts it verified while working, such as "tests need `NODE_ENV=test`". A suggestion is **never used until you accept it**, so nothing from an issue's text can slip into later prompts by itself. You can accept it as is, edit it first, or dismiss it (it is never suggested again).

### Memory

"Memory" is everything Claude is given about a repo besides the item itself: the profile and your accepted notes. `opencode memory <repo>`, or **m** in the dashboard, shows it in one place, with suggestions waiting for you. `opencode show <item>` says which profile revision and notes its latest plan used.

### The audit log

openCODE records every Claude run and its cost, every post to GitHub, every accepted or dismissed suggestion, and every undo, revert and delete, in a local **audit log** (the `events` table in its database). It is what `opencode cost` and `opencode history` read.

## 6. The dashboard

Run `opencode` (or `opencode dashboard`, or `opencode ui`). It needs an interactive terminal.

### Layout

```
openCODE ● connected  queue 1 running, 0 waiting · today $0.12 of $5.00 · Claude 5-hour ████░░ 77% left · Weekly ███░░░ 48% left
┌ Repositories ────┐┌ owner/name · polled 2m ago ──────────────┐┌ The selected item ─────────────────────┐
│ ▾ owner (2)      ││ Issues 41   Pull requests 2              ││ Crash when the config is empty         │
│ ●   name         ││ ●* ◐   #12  Crash when the config…   2h ││ Next · Waiting for you                 │
│ ‖   old          ││    ·  #108  Question about the roa…   3d ││ Plan · Triage · Description · Comments │
│                  ││ ▸ Backlog (37)                           ││                                        │
│                  ││ ▸ Done and ignored (12)                  ││                                        │
└──────────────────┘└──────────────────────────────────────────┘└────────────────────────────────────────┘
Plan ready ($0.05). A draft reply is waiting (a to review).
↑↓ move   enter open   a post reply   i implement   tab issues/PRs   ? keys   q quit
```

- **Top line:** the connection to the daemon, the job queue (only while something runs or waits), today's Claude spend (and your daily limit, if you have one), and how much of your Claude plan is left.
- **Repositories pane:** your watched repos, grouped by owner: an owner with several repos has a row of its own (**enter** shows or hides its repos), and an owner with one repo is shown as `owner/name`. Repo keys (**space**, **u**, **R**, **m**) need the cursor on a repo, not on an owner. A `●` before a repo means something is waiting for you there: new items (yellow) or suggested notes (magenta); `‖` means paused. Under the list, a **details panel** describes the selected repo: how many items are new and how many suggested notes wait for review, then what GitHub says (description, stars, forks, contributors, language, license, last push), the open issues and PRs, and when it was last polled. The GitHub part is fetched when the cursor rests on a repo and kept for an hour; it needs no Claude. On a terminal too short for the panel, the counts stay on the repo row (`2 new`, `3 notes`).
- **Items pane:** the selected repo's **Issues** and **Pull requests**, as on GitHub's tabs. Active items come first; **▸ Backlog** and **▸ Done and ignored** are collapsed groups underneath (**enter** expands one). Each row lines up in fixed columns: `●` if you haven't looked at it, `*` if starred, a **progress mark**, the number, the title and the time since the last activity. A long title continues on a second line under itself (only a title longer than two lines is cut with `…`). The progress marks are `·` nothing done yet, `○` triaged, `◐` planned, `◆` implemented in a local worktree, `✓` done, `–` ignored and `⋯` waiting in the analysis queue (**?** shows this legend). Labels, comments and the triage are in the detail pane. Items triaged as not relevant, and draft pull requests, are dimmed. An empty group is not shown.
- **Detail pane:** what to do first, then reference. The item's header, then **Next** (the keys that fit the item now) and **Waiting for you** (the reply draft, proposed issues and suggested notes, each previewed in a few lines; the dialog that asks before posting shows all of it). Then **Linked**: the issues and PRs linked to this one, each with its kind, number, state, title and how it is linked (`mentions this` for one that mentioned it on GitHub, `mentioned here` for a reference in the description or comments, `closed by this` after a closing keyword such as `Fixes #12`); it appears only when there are any. Then the newest work first: the implementation, the reproduction, the plan and the triage. Then the description (the part the author wrote; **g** opens the rest on GitHub), the latest comments (**C** shows up to 40 in full), a history of what was posted, and your notes.
- **Bottom:** the latest message, then only the keys that work now, for the focused pane and the selected item (for example **a post reply** appears only when a reply draft is waiting). As many as fit the width are shown; **? keys** always opens the full list, grouped by what the keys are for. Each action's result or failure names the item it is about, since actions on several items can finish in any order. A failed action comes first in the message line and stays, past later messages, until you press a key: **esc**, which then only dismisses it (an open dialog stays), or any other key, which still does its usual job. Scrolling (the arrow keys, `j` `k`, page up and down, space, home and end, the mouse wheel) leaves it, and while a prompt such as the filter is open it waits, unseen and untouched, until the prompt closes. When several failed, each key shows the next.

At 120 columns or wider all three panes show, and the repos pane is as wide as its names need (30 to 40 columns). To change its width, press **[** or **]**, or drag the border between the repos and the items with the mouse. The dashboard remembers the width for next time (`dashboard.reposWidth`; set it to `auto` to go back to fitting the names). While the dashboard is open the terminal sends mouse clicks to it, so to select text, hold **Option** (iTerm2) or **fn** (Terminal.app) while dragging; the scroll wheel still moves the cursor. From 90 columns the items and the detail show side by side, and the repo list takes the items' place while it has the focus (**←**). Narrower terminals show one pane at a time (**enter** goes in, **esc** comes back).

### Keys

Press **?** at any time for this list.

| Keys          | Action                                                                                                                                           |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `↑ ↓` `j k`   | Move; scroll the detail pane                                                                                                                     |
| `← →` `h l`   | Switch pane (repos, items, detail)                                                                                                               |
| `tab` `1` `2` | Issues / Pull requests                                                                                                                           |
| `enter`       | Open an item; expand Backlog or Done; show or hide an owner's repos                                                                              |
| `esc`         | Back; clear the filter                                                                                                                           |
| `/`           | Filter the list (see below)                                                                                                                      |
| `t`           | Triage with the cheap model                                                                                                                      |
| `p` `P`       | Plan; plan with the deep model                                                                                                                   |
| `r`           | Refine the plan with your instructions                                                                                                           |
| `+` `-`       | Add your instructions to the next Claude run on this item (`t` `p` `b` `i` `w`); clear them                                                      |
| `X`           | Stop Claude's running or queued work on this item (asks first)                                                                                   |
| `e`           | Edit the draft in `$EDITOR`                                                                                                                      |
| `a`           | Review and post the draft (shows the exact text, posts on **y**)                                                                                 |
| `d`           | Discard the draft                                                                                                                                |
| `I`           | File a proposed issue in the repo (shows the exact title and body and look-alike open issues; **y** files it, **e** edits it, **x** discards it) |
| `b`           | Reproduce the bug (asks first; **F** in the dialog runs it again even if nothing changed)                                                        |
| `i`           | Implement the plan in a local worktree (asks first)                                                                                              |
| `v`           | View the implementation's diff                                                                                                                   |
| `T`           | Run the repo's tests and lint again (free)                                                                                                       |
| `w`           | Review the changes with a read-only run (free if already reviewed)                                                                               |
| `o`           | Push and open the pull request (asks first)                                                                                                      |
| `C`           | Show all comments, or fewer                                                                                                                      |
| `g`           | Open on GitHub                                                                                                                                   |
| `s` `x` `D`   | Star; ignore; mark done                                                                                                                          |
| `U`           | Mark the item unseen (or seen again)                                                                                                             |
| `Z`           | Undo the latest refinement (asks first, showing what becomes current)                                                                            |
| `Y`           | Revert your latest edit of the plan (asks first, showing the text that comes back)                                                               |
| `n`           | Watch a repo                                                                                                                                     |
| `R`           | Remove the selected repo and its data (asks first)                                                                                               |
| `space`       | Pause or resume polling the repo                                                                                                                 |
| `u`           | Poll the repo now                                                                                                                                |
| `m`           | Memory: the repo's profile, notes and suggested notes                                                                                            |
| `[` `]`       | Narrow or widen the repos pane (or drag its right edge with the mouse)                                                                           |
| `c`           | Spend, budget and Claude plan usage                                                                                                              |
| `q`           | Quit (the daemon keeps running)                                                                                                                  |

### Filtering the list

Press **/** and type any mix of:

| Filter                            | Shows                                                                              |
| --------------------------------- | ---------------------------------------------------------------------------------- |
| free text                         | Items whose title, author, labels, triage category or triage summary contain it    |
| `#123`                            | Item 123                                                                           |
| `is:unseen` (or `is:new`)         | Items you haven't looked at                                                        |
| `is:starred`                      | Starred items                                                                      |
| `is:relevant` / `is:irrelevant`   | Items triaged as relevant, or as not relevant                                      |
| `is:open` / `is:closed`           | Items open or closed on GitHub                                                     |
| `is:issue` / `is:pr` (or `kind:`) | Issues, or pull requests                                                           |
| `label:bug`                       | Items with a label containing that text (quote spaces: `label:"good first issue"`) |
| `difficulty:easy` (or `diff:`)    | Items triaged with that difficulty                                                 |
| `category:bug` (or `cat:`)        | Items triaged with that category                                                   |
| `author:name`                     | Items opened by that GitHub user                                                   |
| `status:analyzed`                 | Items with that status                                                             |

Everything you type must match. For example, `/ is:unseen difficulty:easy` shows easy items you haven't looked at. **esc** clears the filter.

### The Memory view (`m`)

| Key     | Action                                                                        |
| ------- | ----------------------------------------------------------------------------- |
| `↑ ↓`   | Select                                                                        |
| `y`     | Accept the selected suggestion as shown                                       |
| `e`     | Edit the selected note in `$EDITOR` (a suggestion is accepted as you left it) |
| `x`     | Dismiss the suggestion (it is never suggested again)                          |
| `a` `A` | Add a repo note; add a note for the item you opened the view from             |
| `d`     | Delete a note in use (asks first, showing its text)                           |
| `E`     | Edit the profile                                                              |
| `R`     | Rebuild the profile with Claude (asks first, showing the cost cap)            |
| `esc`   | Back                                                                          |

### Confirmations

Anything that leaves your machine, deletes something or runs code asks first, in a dialog that shows exactly what will happen: the exact text of a post (hidden characters are made visible, and for a long draft you must scroll to its end), the commands an implementation will run, the text an undo brings back. **y** goes ahead, and **n**, **esc** or **q** cancels; other keys do nothing (**↑ ↓**, **j k** and **space** scroll). Some dialogs have one more choice: **D** in the pull request dialog opens it as a draft PR, and **F** in the reproduction dialog runs it again even if nothing changed. A post is pinned to the text you saw, so if the draft changes in the meantime (say, from the CLI), nothing is posted.

### If the daemon stops

The dashboard says so in the top line and reconnects when the daemon is back. It only starts the daemon itself when the dashboard opens, so stopping the daemon from another terminal is respected.

## 7. The command line

Every command talks to the daemon and starts it if needed. Add `--help` to any command for its options, `--json` to most for machine-readable output, and `--debug` to see full error details. Commands that ask for confirmation refuse to run without a terminal unless you pass `-y` / `--yes`.

### Daemon

| Command                                      | What it does                                             |
| -------------------------------------------- | -------------------------------------------------------- |
| `opencode status [--json]`                   | Daemon version, queue, today's spend, Claude plan usage  |
| `opencode update [--check] [--yes]`          | Install the latest release and restart the daemon        |
| `opencode daemon start` / `stop` / `restart` | Control the daemon (`stop` lets running analyses finish) |
| `opencode daemon status`                     | Is it running, and is its version compatible?            |
| `opencode daemon logs [-n 40]`               | The end of the daemon log                                |
| `opencode daemon install` / `uninstall`      | Run the daemon at login, or stop doing so                |

### Repositories

| Command                                                         | What it does                                                                   |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `opencode add <repo> [--labels a,b] [--auto off\|triage\|plan]` | Watch a repo; already-open items go to the Backlog                             |
| `opencode remove <repo> [--purge] [-y]`                         | Stop watching and delete its data (`--purge` also deletes the local git copy)  |
| `opencode repos [--json]`                                       | Watched repos: open issues and PRs, new and backlog counts, last poll, options |
| `opencode repo set <repo> [options]`                            | Per-repo settings (below)                                                      |
| `opencode poll [repo]`                                          | Poll now: one repo, or all                                                     |

`opencode repo set` options:

| Option                                                     | Meaning                                                                                                             |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `--auto off\|triage\|plan\|default`                        | What runs on new or updated items without you asking (`default` = the global setting)                               |
| `--poll <seconds>`                                         | Poll interval for this repo (60 or more)                                                                            |
| `--pause` / `--resume`                                     | Stop or resume polling                                                                                              |
| `--labels a,b` / `--clear-labels`                          | Only items with one of these labels; remove that filter                                                             |
| `--model-triage` / `--model-plan` / `--model-deep <model>` | Models for this repo                                                                                                |
| `--test-cmd "<cmd>"` / `--lint-cmd "<cmd>"`                | Commands openCODE runs after implementing (`""` = none, `auto` = the profile's)                                     |
| `--setup-cmd "<cmd>"`                                      | Installs dependencies before a reproduction or implementation (`""` = none, `auto` = the profile's install command) |

### Finding items

| Command                         | What it does                                                                                                    |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `opencode inbox [repo]`         | Items that need a look: new, triaged, analysed, in progress                                                     |
| `opencode backlog [repo]`       | Items that were already open when the repo was added                                                            |
| `opencode items [repo]`         | All items, any status                                                                                           |
| `opencode show <item> [--json]` | One item: header, triage, plan, implementation, drafts, notes, memory used, and what to do next. Marks it seen. |
| `opencode track <item>`         | Fetch one issue or PR now, even one outside your filters                                                        |

`inbox`, `backlog` and `items` accept `--status <status>`, `--kind issue|pr`, `--starred`, `--unseen`, `--limit <n>` (rows per section, up to 500; default 50) and `--json`. In their output, **●** means unseen, **`*`** starred, **LABELS** are the GitHub labels and **UPDATED** is the time since the last change on GitHub.

### Changing items

| Command                                                                  | What it does                     |
| ------------------------------------------------------------------------ | -------------------------------- |
| `opencode set <item> [--status s] [--star\|--unstar] [--unseen\|--seen]` | Change status, star or seen mark |
| `opencode ignore <item>`                                                 | Mark it ignored                  |
| `opencode done <item>`                                                   | Mark it done                     |

### Analysis

| Command                                                | What it does                                                                                                             |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `opencode triage <item>`                               | Quick triage with the cheap model (cached)                                                                               |
| `opencode plan <item> [--deep]`                        | Plan and draft reply (cached; nothing is posted)                                                                         |
| `opencode plan <item> --edit`                          | Edit the latest plan in `$EDITOR` (your version is kept)                                                                 |
| `opencode plan <item> --revert [-y]`                   | Undo your latest edit of the plan                                                                                        |
| `opencode plan <item> --undo [-y]`                     | Undo the latest refinement                                                                                               |
| `opencode refine <item> "<instructions>"`              | Revise the latest plan, continuing the same Claude session                                                               |
| `opencode process <item>`                              | Run the automatic pipeline on one item now: filters, triage, then a plan if relevant                                     |
| `opencode history <item> [--json]`                     | Every stored analysis, with model and cost                                                                               |
| `opencode history <item> --delete <id> [-y]`           | Delete one stored analysis (the next run calls Claude again)                                                             |
| `opencode cache clear <repo\|item> [--include-edited]` | Forget stored analyses, so the next run calls Claude again (plans you edited are kept unless you add `--include-edited`) |

### Reproduce, implement and open a PR

| Command                                               | What it does                                                                                                                                                                           |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `opencode reproduce <item> [--deep] [--force] [-y]`   | Claude writes and runs a failing test in a throwaway worktree; openCODE re-runs it to confirm. `--force` runs again even if nothing changed. Alias: `repro`.                           |
| `opencode implement <item> [--deep] [--restart] [-y]` | Carry out the approved plan in a worktree on `opencode/<kind>-<n>`, then run the checks and the self-review. Nothing is pushed. `--restart` discards the current implementation first. |
| `opencode check <item> [-y]`                          | Run the repo's test and lint commands (and a kept reproduction test) on the implementation. Free; exits non-zero if a check fails.                                                     |
| `opencode changes <item>`                             | The implementation: branch, commit, checks, review                                                                                                                                     |
| `opencode changes <item> --diff`                      | Print the full diff                                                                                                                                                                    |
| `opencode changes <item> --review [--force] [-y]`     | Review the committed change with a read-only run (free if already reviewed)                                                                                                            |
| `opencode changes <item> --discard [-y]`              | Delete the worktree and its local branch                                                                                                                                               |
| `opencode pr <item> [--draft] [-y]`                   | Push the branch (forking if needed) and open the pull request. The description is printed first.                                                                                       |

### Drafts

Draft commands take an item (meaning its open reply; add `--pr` for its pull request description) or a draft number from `opencode drafts`.

| Command                                                         | What it does                                                                                                                                                                                                                 |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `opencode drafts [item] [--status draft\|posted\|discarded]`    | List drafts (default: those waiting for you)                                                                                                                                                                                 |
| `opencode draft show <draft> [--pr]`                            | Print one                                                                                                                                                                                                                    |
| `opencode draft edit <draft> [--body "…"] [--title "…"] [--pr]` | Edit it in `$EDITOR` (or set the text with `--body`). A proposed issue opens with its title on the first line, or set it with `--title`.                                                                                     |
| `opencode draft post <draft> [-y] [--force]`                    | Post it to GitHub, after showing the exact text. A proposed issue is filed as a new issue in the repo, after showing look-alike open issues. `--force` posts even though an earlier attempt may already have reached GitHub. |
| `opencode draft discard <draft> [--pr]`                         | Discard it (kept in the history)                                                                                                                                                                                             |
| `opencode draft rm <draft> [--pr] [-y]`                         | Delete it                                                                                                                                                                                                                    |

### Notes, memory and profiles

| Command                                     | What it does                                                             |
| ------------------------------------------- | ------------------------------------------------------------------------ |
| `opencode memory <repo> [--all] [--json]`   | Profile, notes in use, suggestions waiting (`--all` adds dismissed ones) |
| `opencode notes <repo\|item>`               | The notes for a repo or item                                             |
| `opencode note add <repo\|item> <text>`     | Add a note                                                               |
| `opencode note edit <id> <text>`            | Change a note                                                            |
| `opencode note rm <id>`                     | Delete a note                                                            |
| `opencode note accept <id> [--edit]`        | Accept a suggested note (optionally editing it first)                    |
| `opencode note dismiss <id>`                | Dismiss a suggested note; it is never suggested again                    |
| `opencode profile show <repo>`              | Print the repo profile                                                   |
| `opencode profile edit <repo>`              | Edit it in `$EDITOR`; later rebuilds keep your version                   |
| `opencode profile rebuild <repo> [--force]` | Rebuild it with Claude (`--force` replaces a profile you edited)         |
| `opencode profile rm <repo> [-y]`           | Delete it; the next analysis builds a new one                            |

### Spending, settings and data

| Command                                                         | What it does                                                                                   |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `opencode cost`                                                 | Today's and the last 7 days' spend, the daily budget, and how much of your Claude plan is left |
| `opencode config get [key]`                                     | Print all settings, or one                                                                     |
| `opencode config set <key> <value>`                             | Change a setting (applies immediately; unknown keys are refused)                               |
| `opencode db path`                                              | Where the database is                                                                          |
| `opencode db export [--repo owner/name…] [-o file]`             | Write a JSON backup (to stdout without `-o`)                                                   |
| `opencode db import <file> [--on-conflict fail\|skip\|replace]` | Restore a backup, all or nothing                                                               |

## 8. Workflows, step by step

### Go through new items

1. Open the dashboard. Unseen items have **●**; the repo pane shows how many each repo has.
2. Move through the Issues tab with **↓**; the detail pane shows each one. **tab** switches to Pull requests.
3. For each: **x** if it's not for you, **s** to star it for later, **t** to have Claude triage it, **p** for a full plan.
4. `/ is:unseen` shows only what you haven't looked at yet.

From a shell: `opencode inbox --unseen`, then `opencode show <item>`, `opencode ignore <item>` or `opencode triage <item>`.

### Reply to an issue or review a PR

1. Plan it (**p**, or `opencode plan <item>`). The plan comes with a draft reply, or a draft review for a PR.
2. Not the approach you want? **r** (or `opencode refine <item> "smaller change, no new dependencies"`) rewrites the plan and draft, continuing the same session.
3. **e** (or `opencode draft edit <item>`) opens the draft in your editor. What you save is exactly what will be posted.
4. **a** (or `opencode draft post <item>`) shows the final text; **y** posts it. The dashboard then shows a link to the new comment.

If the draft changed after you reviewed it, nothing is posted. If a post's outcome is unknown, for example after a network error, openCODE won't post that draft again until you've checked GitHub and passed `--force`.

### Reproduce a bug before fixing it

A plan's root cause is Claude's reading of the code, not a fact. To test it, once the issue has a plan, press **b** (or run `opencode reproduce <item>`). After you confirm:

1. **Setup.** If the repo has a setup command (`--setup-cmd`, or the profile's install command, such as `npm ci`), openCODE runs it first in the sandbox, so the test can run. If a command you set fails, the reproduction stops there and nothing is spent on Claude; the message shows the end of its output. If the profile's install command fails (Claude read it from the README, and it may need `sudo` or a global install), the run goes on without it and the result says so.
2. Claude gets **the plan you approved** (never the raw issue text) and writes the smallest failing test it can, in the repo's own test framework, in a throwaway copy of the code. It does not fix anything.
3. openCODE **runs Claude's command again itself** and records the real result:
   - **reproduced**: the command really fails, with the failure Claude described;
   - **not confirmed**: Claude said it reproduced it, but the command passed, timed out or failed some other way (the reason is shown);
   - **could not reproduce**: Claude couldn't make it fail.
4. The throwaway copy is deleted; the test is kept with the result. `opencode show <item>` prints it with the end of the command's output.

Then plan again (**p**), or refine if you edited the plan: the new plan is given the verified result, so a confirmed failure has to be explained by its root cause. If you implement after a **confirmed** reproduction, Claude must make that test pass without weakening it, and openCODE runs it again as one of its checks.

Reproduction runs the repo's own code on your machine, which is why it asks first. Asking again about the same plan and code is free; `--force` runs it again.

### Implement a fix and open a pull request

1. **Implement:** **i** (or `opencode implement <item>`). The confirmation lists what will run. Claude works from **the plan as you approved it**, in a separate git worktree on the branch `opencode/issue-<n>` (or `opencode/pr-<n>`), with no access to your GitHub credentials. The setup command runs first, in the sandbox, with the same rules as for a reproduction. What it installs is never part of the change: tracked files it rewrites (a lockfile) are put back, and files it creates (`vendor/`, `.venv/`) are left out of the commit, including any edits Claude makes inside them, with its edit tools or through commands; the report and the detail pane list those under **Not committed** (tool caches such as `.cache` and `.vite` aside), so you can commit them by hand. If there were too many files in those folders to check, the report says so. Your own uncommitted edits in the worktree stay as they were; putting files back happens inside the sandbox too. If a file can't be put back, the result names it and says where your version was saved (under `saved-edits/` in openCODE's folder for the repo); a reinstall partway through then stops the run without committing or checking, and **T** waits until `git status` in the worktree is clean. After Claude adds a dependency, the reinstall's lockfile update is part of the change. It runs again before the checks when Claude changed a dependency file, and on every **T**. The result is committed locally. Nothing is pushed.
2. **openCODE checks the work itself.** It runs the repo's lint and test commands in that worktree and shows the real result. If a check fails, Claude gets the output and fixes the cause, up to `implement.fixRounds` times (default 2). It never weakens or skips tests to pass.
3. **A second Claude reviews the change**, read-only, like a strict maintainer: bugs, missing tests, the plan not followed. Must-fix findings get one fix round of their own.
4. **Look at it:** **v** (or `opencode changes <item> --diff`) shows the diff. The worktree's path is in the detail pane if you want to open it in your editor or change something yourself. After your own changes, **T** runs the checks again and **w** reviews again.
5. **Open the PR:** **o** (or `opencode pr <item>`; `--draft` for a draft PR). You see the description first, which follows the repo's PR template and ends with a **Verification** section written from what actually happened. Edit it first with `opencode draft edit <item> --pr`. On **y**, openCODE forks the repo if you can't push to it, pushes the branch and opens the PR. Running it again updates the open PR instead of opening another.

To throw an implementation away: `opencode changes <item> --discard`. To start over: `opencode implement <item> --restart`.

All rounds of one implementation share one budget, `budget.implementRunUsd` ($3 by default). Choose the test and lint commands with `opencode repo set <repo> --test-cmd "npm test" --lint-cmd "npm run lint"`, and the setup command with `--setup-cmd "npm ci"`. Both confirmations list the setup command, and openCODE refuses to run if it changes before the run starts.

### Guide Claude with notes

```bash
opencode note add owner/name "We don't accept new dependencies"
opencode note add owner/name#123 "The reporter is on Windows"
opencode notes owner/name
```

Notes go into every prompt for that repo or item. Adding or editing one changes the cache fingerprint, so the next analysis takes it into account (and is a new run).

### Steer one run with your instructions

For guidance that applies once, press `+` on an item in the dashboard. Write the instructions in `$EDITOR`, for example "Is this a regression from 2.3?" or "Keep the change in one file". They show in the detail pane, and the next Claude run on that item gets them: triage (`t`), plan (`p` `P`), reproduce (`b`), implement (`i`) or review (`w`). The `b` and `i` dialogs show them before you confirm.

- They apply once. A run that succeeds clears them; a run that fails keeps them, so you can try again. `-` clears them yourself.
- They can't change what Claude may do: the tools, the cost cap and the confirmations stay the same. openCODE never takes them from GitHub.
- A result made with them says so in the detail pane ("Made with your instructions"). A review you steered shows as "Your review", apart from the regular self-review.
- Asking the same thing again is answered from the cache, for free. If a newer result has replaced that one since, the message says so, and your instructions stay staged: the current result never had them. Change them (`+`) to run again.
- Background analysis (`analysis.auto`) never uses them. It keeps your latest triage while the item is unchanged, and it never replaces a plan you made with them, refined (`r`) or edited, even after the item changes: its alert (in the dashboard, or the OS notification) and `opencode process` say the plan was kept. Press `p` or `r` to update it once the item has changed, or `Z` to undo a refinement. The detail pane says when the item changed on GitHub after its plan read it ("The item changed on GitHub after this plan"): a new title, description, label, state, push or someone else's comment. Comments you posted from openCODE, and changes a plan doesn't read (assignees, milestones), don't count. A refinement doesn't count as reading a changed title or description (its prompt doesn't include them), so the line suggests `p`. Comments are counted, not read, so not noticed yet: a comment edited in place, a deleted comment replaced by a new one (the count is the same), and new reviews and inline review comments on a pull request. On an item with 40 or more comments, a comment the plan read before openCODE's next poll may still show the line; press `p` again after that poll.
- At most 4000 characters. For guidance every run should get, add a note instead.

### Work on other items while one runs

While Claude works on an item, you can go on with other items and with everything else. The line under the panes shows the newest action, what it is doing now, and how long it has run, with "(+n more running)" when there are others. The daemon still runs one Claude job per repo at a time, so a run on another item of the same repo shows "waiting for its turn" until it starts. Then it shows each phase as it begins: "starting", "building the repo profile", "installing dependencies", "Claude is working", "running the checks", "running the reproduction" or "self-review". A daemon started before you updated openCODE sends no phases, so none show until you restart it (`opencode daemon restart`).

An item that is busy shows "Running" in its detail, with the same phase and `X` to stop it. It takes no second action until the first ends: press a key on it meanwhile, and it says "Still working on" the item. That way instructions staged with `+` reach exactly one run. The same holds across clients: while a job you asked for elsewhere (say `opencode plan` in a terminal) runs or waits on an item, a different one is refused with a message naming it, in the dashboard and in the CLI. Asking for the same thing again waits for that job's answer.

### Stop a run, and try again

Press `X` on an item to stop Claude's work on it: the run in progress, and anything queued for the item. It asks first.

- **What stops.** The run ends, and nothing after it starts: no further Claude run, check or fix round.
- **What it costs.** A run that had started counts at its cost cap, because what it used is unknown.
- **What is kept.** Anything it already finished stays, such as a committed change.
- **What can't be stopped.** Opening a pull request and discarding an implementation, because stopping them halfway could leave GitHub or git half done.

When a Claude run fails or is stopped, the detail pane says so ("Last run failed" or "Last run stopped") and names the key that runs it again. A refusal before any run (the daily budget, a missing plan) shows only its message: trying again won't help until that changes. If you stop an implementation after Claude committed its change, the change is kept: the run reports it as implemented and says the checks, fix rounds and self-review after the stop did not run. Press `+` first to add instructions for the retry. The note goes once a run on the item works, or when you close the dashboard.

### Review Claude's suggested notes

After a run that suggested notes, openCODE tells you, the repo gets a magenta `●`, and its details panel says `2 notes to review`. Review them with **m** in the dashboard, or:

```bash
opencode memory owner/name          # profile, notes in use, suggestions waiting
opencode note accept 12             # use it from the next run
opencode note accept 12 --edit      # fix the wording first
opencode note dismiss 13            # never suggested again
```

At most three suggestions come from one run, at most 20 wait per repo, and duplicates of existing or dismissed notes are skipped.

### Undo and reset

Nothing you do to a plan is final.

| To                               | Dashboard | Command                                           |
| -------------------------------- | --------- | ------------------------------------------------- |
| Show an item as new again        | `U`       | `opencode set <item> --unseen` (`--seen` to undo) |
| Undo your latest edit of a plan  | `Y`       | `opencode plan <item> --revert`                   |
| Undo the latest refinement       | `Z`       | `opencode plan <item> --undo`                     |
| Delete one stored analysis       |           | `opencode history <item> --delete <id>`           |
| Forget all of an item's analyses |           | `opencode cache clear <item>`                     |
| Discard an implementation        |           | `opencode changes <item> --discard`               |
| Discard a draft                  | `d`       | `opencode draft discard <draft>`                  |

- **Revert** steps back one edit at a time. openCODE keeps up to 20 earlier versions of a plan you edit, always including Claude's original, so reverting repeatedly gets you back to Claude's text. When there's nothing left, it says so. The text you revert away from is not kept: revert steps back, it doesn't branch.
- **Undo** deletes the latest refinement, so the plan it refined is current again. It only works on the latest refinement.
- Each asks first (showing what comes back) and is recorded in the audit log. Drafts are not changed by an undo or revert. An implementation can't be deleted with `history --delete`; use `changes --discard`.

### Pause, stop watching, or come back later

- **Pause** a repo (**space**, or `opencode repo set <repo> --pause`): it isn't polled, and nothing in it runs automatically. Analyses already waiting are held and run after you resume; one already running finishes. What you ask for yourself (`opencode plan`, a key in the dashboard) still runs. `--resume` (or **space** again) restarts it.
- **Stop watching** (**R**, or `opencode remove <repo>`): deletes the repo's items, analyses, drafts and notes from openCODE. Add `--purge` to also delete the local git copy. Export first if you might want them back.

### Back up and restore

```bash
opencode db export -o backup.json                         # everything (the file is readable only by you)
opencode db export --repo owner/name -o one-repo.json     # one repo
opencode db import backup.json                            # all or nothing
opencode db import backup.json --on-conflict skip         # merge into an install that has some of these repos
```

Your edits, drafts, notes and decisions survive the round trip.

## 9. Costs, budgets and your Claude plan

openCODE uses **your** Claude account, through Claude Code, so analyses count against your Claude plan (or your API usage, if you use an API key).

### What keeps costs down

| Mechanism           | Effect                                                                                                                   |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Analysis on request | Claude runs only when you ask (`analysis.auto off`, the default).                                                        |
| Backlog             | Items open when you add a repo aren't analysed until you ask (or, with `analysis.auto` on, until they change on GitHub). |
| Free filters        | Bots, draft PRs, excluded labels and keywords are dropped before Claude.                                                 |
| Model tiers         | Haiku for triage, Sonnet for plans, Opus only when you ask (**P**, `--deep`).                                            |
| The cache           | Asking again about an unchanged item costs $0.                                                                           |
| The repo profile    | Claude starts from a summary instead of exploring the code every time.                                                   |
| Session resume      | Refinements continue the earlier Claude session instead of starting over.                                                |
| Caps                | Every run has a hard dollar cap; the day can have one too.                                                               |

### Caps

| Setting                  | Default | What it caps                                                        |
| ------------------------ | ------- | ------------------------------------------------------------------- |
| `budget.perRunUsd`       | `1`     | One analysis run (triage, plan, refine, reproduce, review, profile) |
| `budget.implementRunUsd` | `3`     | One implementation, all its fix rounds included                     |
| `budget.dailyUsd`        | `5`     | Everything in one day (local time), or `off` for no daily cap       |

The per-run caps always apply, so one runaway run is stopped even with the daily cap off.

When the daily cap is reached, a run you start is refused with a message saying so, and automatic analyses (if `analysis.auto` is on) are held. They resume on their own after midnight, or within a minute of raising the cap.

```bash
opencode config set budget.dailyUsd 10     # raise the daily cap
opencode config set budget.dailyUsd off    # no daily cap
opencode config set budget.dailyUsd 5      # back to the default
```

### Seeing what you spent

- `opencode cost`: today and the last 7 days.
- `opencode history <item>`: every run for one item, with its model and cost (failed runs included).
- **c** in the dashboard, and the dashboard's top line.

### How much of your Claude plan is left

On a subscription plan, Claude limits usage in rolling windows (5 hours, and a week). Every Claude run reports how much of each window is used, and openCODE shows what is left:

```
$ opencode cost
Today: $0.12 (no daily limit)
Last 7 days: $3.40
5-hour        ███████████████░░░░░  77% left · resets in 2h 31m
Weekly        ██████████░░░░░░░░░░  48% left · resets in 5d 9h
Claude plan usage as of 2m ago (updated by every Claude run).
```

The same bars are in `opencode status`, the dashboard's **c** view, and (shorter) the dashboard's top line.

- The reading is only as fresh as the **last Claude run**, whether openCODE's or a failed one. openCODE never spends a run just to refresh it. A window whose reset time has passed shows as full.
- Before the first run, it says the usage isn't known yet.
- With an API key instead of a subscription, Claude reports no windows, so no bars are shown.
- A window that hit its limit says **limit reached** and when it resets.

## 10. Configuration

Settings live in `~/.opencode/config.json`. Change them with `opencode config set <key> <value>`, which applies them immediately and refuses keys it doesn't know. You can also edit the file and run `opencode daemon restart`. `opencode config get` prints them all.

| Key                             | Default            | Meaning                                                                            |
| ------------------------------- | ------------------ | ---------------------------------------------------------------------------------- |
| `pollIntervalSec`               | `300`              | How often each repo is polled, in seconds (minimum 60)                             |
| `models.triage`                 | `haiku`            | Model for triage                                                                   |
| `models.plan`                   | `sonnet`           | Model for plans, refinements, reproductions, implementations, reviews and profiles |
| `models.deep`                   | `opus`             | Model for **P** and `--deep`                                                       |
| `budget.dailyUsd`               | `5`                | Daily cap in dollars, or `off`                                                     |
| `budget.perRunUsd`              | `1`                | Cap for one analysis run                                                           |
| `budget.implementRunUsd`        | `3`                | Cap for one implementation, fix rounds included                                    |
| `implement.fixRounds`           | `2`                | How many times Claude may fix failing checks (0 turns it off)                      |
| `implement.selfReview`          | `true`             | Review each implementation with a read-only run                                    |
| `analysis.auto`                 | `off`              | What runs on new or updated items: `off`, `triage` or `plan`                       |
| `analysis.concurrency`          | `2`                | How many Claude runs may happen at once                                            |
| `analysis.lazy`                 | `false`            | Deprecated: the same as `analysis.auto triage`                                     |
| `notifications.os`              | `true`             | OS notifications while no dashboard is open                                        |
| `defaultFilters.kinds`          | `["issue","pr"]`   | Which kinds of items to watch                                                      |
| `defaultFilters.labels`         | `[]`               | If set, only items with at least one of these labels                               |
| `defaultFilters.excludeLabels`  | `[]`               | Items with any of these labels are ignored                                         |
| `defaultFilters.ignoreBots`     | `true`             | Ignore items opened by bots                                                        |
| `defaultFilters.ignoreDraftPrs` | `true`             | Ignore draft pull requests                                                         |
| `defaultFilters.keywordsAllow`  | `[]`               | If set, only items whose title or body contains one of these (case-insensitive)    |
| `defaultFilters.keywordsDeny`   | `[]`               | Ignore items whose title or body contains any of these                             |
| `sandbox.enabled`               | `true`             | Run reproductions, implementations and their checks in the OS sandbox, or `off`    |
| `sandbox.allowedDomains`        | package registries | The only hosts a sandboxed run can reach (add a private registry here)             |
| `dashboard.reposWidth`          | `auto`             | The dashboard's repos pane width in columns (20 or more), or `auto` to fit names   |

Values are read as JSON when they can be, so lists are written like this:

```bash
opencode config set defaultFilters.excludeLabels '["wontfix","duplicate"]'
opencode config set analysis.auto triage
opencode config set models.plan opus
opencode config set notifications.os false
opencode config set sandbox.allowedDomains '["registry.npmjs.org","npm.example.org"]'
```

**Per-repo settings** (see [Repositories](#repositories)) replace only the keys you set, so a later change to a global default still reaches every repo that didn't override it.

## 11. Privacy and safety

- **Nothing is posted without you.** Comments, reviews, forks, pushes and pull requests happen only after you confirm the exact action, and each is recorded in the audit log. The CLI's `--yes` skips the question for scripts, but the text is still printed, and nothing runs without a command you started.
- **Analysis is read-only.** Triage, plan, refine, review and profile runs can only read files and look at git history. Claude can edit files and run commands only in a reproduction or implementation you approved, inside a separate worktree, without your GitHub credentials, and working from the plan you approved rather than the raw issue text.
- **Approved runs are sandboxed.** Reproductions, implementations, their fix rounds and the checks openCODE runs execute in the OS sandbox (Seatbelt on macOS, bubblewrap on Linux). They can write only in the worktree (not its `.git`), the repository's package cache and a temp folder. They can't read your ssh, cloud, GitHub, registry or Claude credentials, or openCODE's own data. They can reach only `sandbox.allowedDomains` (npm, Yarn, PyPI, crates.io, the Go proxy, RubyGems and Maven Central by default). `opencode status` shows whether the sandbox is on and usable. Turning it off (`opencode config set sandbox.enabled off`) runs the repository's code as you.
- **Your edits win.** Plans, drafts and profiles you edited are never silently overwritten by a later run.
- **Suggested notes need your approval** before they are ever used.
- **What goes to Claude:** the item's title, body, labels and comments, your notes and the profile, and the parts of the repository Claude reads while it works. It goes through your own Claude account, under its terms.
- **What goes to GitHub:** read requests to poll your repos, and only when you approve, the post, push or pull request you confirmed.
- **Your GitHub token** is read from `gh auth token` (or `GITHUB_TOKEN`) when needed, and is never written to disk or to logs.
- **No telemetry.** openCODE sends nothing anywhere else.
- **Untrusted text is shown safely.** Issue text can hide control characters, terminal escape sequences or invisible characters (a zero-width space in a link, hidden text spelled in tag characters or variation selectors); the dashboard and the CLI make them visible instead of letting them act on your terminal. A lone carriage return in a draft is saved as a line break, and a draft that still holds control characters is never posted or opened as a pull request: edit it first.

## 12. Your data

Everything is in `~/.opencode`. Set `OPENCODE_HOME` to use another folder (for example, a separate one for experiments).

| Path                | What                                                               |
| ------------------- | ------------------------------------------------------------------ |
| `opencode.db`       | The database: repos, items, analyses, drafts, notes, the audit log |
| `config.json`       | Your settings                                                      |
| `claude-usage.json` | The latest reading of how much of your Claude plan is left         |
| `repos/`            | Local copies of watched repos, and implementation worktrees        |
| `logs/`             | The daemon log                                                     |
| `opencode.sock`     | How the dashboard and the CLI talk to the daemon                   |

You can read, change and delete everything openCODE stores from the dashboard or the CLI, and export or import it as JSON. The database is SQLite: `opencode db path` says where it is, if you want to look at it with another tool (read-only while the daemon runs).

## 13. Troubleshooting

**Nothing is being analysed.** This is the default: Claude runs only when you ask (**t**, **p**). To have new items analysed automatically, set `analysis.auto` (see [section 2](#2-what-happens-on-its-own-and-what-waits-for-you)). Backlog items aren't analysed automatically until they change on GitHub. If you did ask and nothing happened, check:

- `opencode cost`: has the daily cap been reached?
- `opencode repos`: is the repo paused?
- `opencode status`: are jobs waiting in the queue?
- `opencode daemon logs`: any errors?

**"Method not found", or a protocol-version error.** The daemon is older than the CLI, usually after an upgrade: `opencode daemon restart`.

**The dashboard says the daemon is offline.** `opencode daemon start`, and `opencode daemon logs` if it won't stay up. If you use `OPENCODE_HOME`, set it in every terminal you use.

**`opencode` runs a different program.** Another tool with the same name comes first on your PATH: `which -a opencode`. Run `rehash` (zsh) or `hash -r` (bash), or open a new terminal; otherwise remove or rename the other tool.

**`better-sqlite3` errors after changing Node versions.** Run `npm rebuild better-sqlite3` (or `npm ci`) in the openCODE folder under Node 24.

**GitHub errors (401, 404).** `gh auth status`. For private repos, your `gh` login needs access to them.

**The first plan in a repo is slow.** The first analysis clones the repo and builds its profile. Later ones reuse both.

**"Can't sandbox this run".** The sandbox is on, but this machine can't use it, so the reproduction or implementation was refused before anything was spent. The message says why and how to fix it: on Linux, install bubblewrap, socat and ripgrep, and if they are installed but "the sandbox could not start", allow unprivileged user namespaces (on Ubuntu 24.04, AppArmor blocks them for bwrap by default); update Claude Code if it is older than 2.1.341 (`claude update`); Windows needs WSL2. `opencode status` shows the same. To run without the sandbox anyway: `opencode config set sandbox.enabled off`.

**A sandboxed check or install fails with "Operation not permitted" or a network error.** The build tried to write outside the worktree, read a credential file, or reach a host that isn't a package registry. Add a private registry to `sandbox.allowedDomains`. Sandboxed runs use their own package caches (in the repository's folder under `~/.opencode/repos`), so settings kept in Cargo's, Gradle's or RubyGems' home folders aren't seen (they often hold registry tokens); your `MAVEN_OPTS` are carried over. Put what a build needs in the repository's own config. A build that needs a token from a file in your home folder (for example `~/.npmrc`) can't read it in the sandbox; put the setting in the repository's own config, or turn the sandbox off.

**"Daily Claude budget reached".** Raise the cap or turn it off (`opencode config set budget.dailyUsd off`), or wait until midnight.

**"Not enough of the per-run cap is left".** An implementation's fix rounds share `budget.implementRunUsd`; raise it if your implementations regularly need more.

**The Claude plan bars say "not known yet".** No Claude run has happened since the feature was installed, or you use an API key (which reports no plan windows). The next run fills them in.

**Something else.** `opencode daemon logs` usually says what went wrong. If not, [open an issue](https://github.com/kanavgoyal898/openCODE/issues/new/choose) with the log excerpt; it never contains your token.

## 14. FAQ

**Does Claude Code act on new issues or PRs by itself?**
No. By default it only runs when you ask. New items are listed and announced, for free. You can turn on automatic triage or planning with `analysis.auto`, and even then nothing is ever posted or pushed without you.

**Will openCODE ever post or push something on its own?**
No. Every post, push, fork and pull request needs you to confirm the exact action.

**How much will it cost?**
It depends on how much you ask it to do. A triage costs a fraction of a cent with Haiku; a plan typically a few cents to a few tens of cents with Sonnet; an implementation more. Repeat questions about unchanged items are free. `opencode cost` and `opencode history <item>` show exactly what you spent.

**Can I use a different model?**
Yes: `opencode config set models.plan opus` for all repos, `opencode repo set <repo> --model-plan opus` for one, or **P** / `--deep` for a single run. Any name `claude --model` accepts works.

**Can I change what Claude wrote?**
Yes, all of it: drafts (**e**, `opencode draft edit`), plans (`opencode plan <item> --edit`), profiles (`opencode profile edit`), notes. Your edits are kept, and you can revert plan edits.

**Does it work with private repositories?**
Yes, if your `gh` login can read them.

**Can I watch many repos?**
Yes. Polling is cheap, and with `analysis.auto off` nothing costs anything until you ask. Raise `pollIntervalSec` if you watch very many.

**Does it run on Windows?**
Not today; macOS and Linux only.

## 15. Glossary

| Term               | Meaning                                                                          |
| ------------------ | -------------------------------------------------------------------------------- |
| **Analysis**       | A stored result of a Claude run: triage, plan, refine, reproduce or implement.   |
| **Audit log**      | The local record of Claude runs, costs, posts and your decisions.                |
| **Backlog**        | Items that were already open when you added the repo.                            |
| **Cache**          | Stored analyses, reused for free when nothing they depended on changed.          |
| **Daemon**         | The background program that polls, runs Claude and owns the data.                |
| **Draft**          | A comment, review or PR description waiting for your approval.                   |
| **Fix round**      | Claude fixing a failing check (or a must-fix review finding) after implementing. |
| **Item**           | One issue or pull request.                                                       |
| **Memory**         | The repo profile and accepted notes Claude is given.                             |
| **Note**           | Your own instruction for a repo or item, included in every prompt.               |
| **Profile**        | Claude's summary of how a repo is laid out, built and tested.                    |
| **Ref**            | How you name an item: `owner/name#123`, or its URL.                              |
| **Self-review**    | A read-only Claude run that reviews an implementation like a strict maintainer.  |
| **Suggested note** | A note Claude proposed; never used until you accept it.                          |
| **Worktree**       | A separate checkout of the repo, where reproductions and implementations happen. |
