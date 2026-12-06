# Architecture

> This is a living design doc. Update it in the same PR as any design change. Decisions with lasting consequences also get an ADR in [`adr/`](adr/).

## Goals

- Track issues and PRs on repositories the user chooses, and alert the user.
- Use the Claude Code CLI to analyse each item: summary, plan of action, and a draft comment or review, **before** any implementation.
- **Draft-only.** Nothing is posted and no code is written without explicit user approval.
- Store per-repo data persistently so Claude credits aren't spent repeatedly on the same work.
- Give the user full CRUD over everything stored, from the VS Code extension and the CLI.

## Components

A **single local daemon** owns all state, and the CLI and the VS Code extension are thin clients of it. This avoids loading native SQLite modules inside VS Code's Electron runtime, and it keeps exactly one poller running.

```
openCODE/                         # npm workspaces monorepo
  packages/core/                  # pure library, no UI
    src/config.ts                 # ~/.opencode/config.json (poll interval, models, daily budget, filters)
    src/db/schema.ts, migrate.ts  # SQLite via better-sqlite3 + drizzle-orm, WAL mode
    src/github/client.ts          # Octokit; token via `gh auth token`, fallback GITHUB_TOKEN
    src/github/poller.ts          # per-repo polling: fixed-URL ETag (304 = free), client-side cutoff
    src/github/actions.ts         # post comment / PR review / fork + open PR (approval only)
    src/repos/mirror.ts           # bare clone + git worktrees in ~/.opencode/repos/<owner>/<name>
    src/claude/runner.ts          # spawn `claude -p`, parse JSON result, cost, session_id
    src/claude/prompts.ts, schemas.ts (zod)
    src/pipeline/{profile,triage,plan,implement}.ts
    src/cache.ts                  # input hashing + cache lookup
    src/budget.ts                 # daily spend guard
  packages/daemon/
    src/index.ts                  # scheduler + persistent job queue (p-queue, concurrency 2)
    src/rpc.ts                    # JSON-RPC over unix socket ~/.opencode/opencode.sock
                                  #   methods: repos.*, items.list/get, analyze, refine,
                                  #   draft.approve/discard, implement, openPr, status
                                  #   + `subscribe` stream of change events
    src/notify.ts                 # node-notifier OS alerts (used when VS Code is closed)
  packages/cli/                   # `opencode` binary (commander)
    add <owner/repo> [--labels ..] | remove | repos
    inbox [--repo] [--status]      | show <owner/repo#n> | plan <ref> [--model opus]
    refine <ref> "<msg>"           | approve <ref> [--comment|--implement] | pr <ref>
    daemon start|stop|status|install   # `install` writes a launchd plist for always-on
    cost [--today]
    src/dashboard/                # `opencode` / `opencode dashboard`: full-screen Ink (React) UI.
                                  #   model.ts + state.ts are pure (rows, filter, reducer);
                                  #   data.ts loads over RPC; App.tsx renders and handles keys;
                                  #   subscribes to daemon events for live updates
  packages/vscode/                # VS Code extension (esbuild bundle, no native deps)
    src/extension.ts              # activate: ensure daemon running (spawn if not), connect RPC
    src/rpcClient.ts
    src/tree/ReposTree.ts         # sidebar "openCODE": Repo -> Issues/PRs, badges for
                                  #   difficulty/category/status, unread dot
    src/commands.ts               # addRepo, analyze, refine, approveComment, discard,
                                  #   implement, openWorktree, openPr, rebuildProfile, showCost
    src/views/plan.ts             # opens opencode:/items/<owner>/<repo>/<n>/plan.md (DB-backed) in Markdown preview
    src/views/draft.ts            # opens opencode:/…/draft-comment.md as an editable virtual doc + CodeLens
                                  #   "Approve & Post | Discard"; posts the edited text
    src/statusBar.ts              # "openCODE: 3 new · $0.42 today"
    package.json                  # contributes viewsContainer, views, commands, menus, config
```

Results live in the DB and are shown as editable `opencode:` virtual documents: `profile.md`, `plan.md`, `draft-comment.md`, and `review.md` for PRs. Saving writes back through RPC, so the edited draft is exactly what gets posted.

## GitHub polling

`core/github/poller.ts` lists `/repos/{o}/{r}/issues` (issues and PRs) sorted by `updated` desc.

- The **first poll** imports open items only.
- **Later polls** use `state=all` with a **fixed URL** and no `since`, so the page-1 ETag stays valid. An unchanged repo then answers `304 Not Modified`, which costs no rate limit.
- Items older than `lastPolledAt` minus 2 minutes are dropped client-side, and pagination stops at the first one. Pages are capped per poll, and `truncated` reports when the cap was hit.
- PR-only fields (head SHA, draft, merged) come from `enrichPullRequest`.
- `applyFilters` is the free pre-filter that runs before any Claude call. It checks kinds, bots, draft PRs, required and excluded labels, and allow/deny keywords. Per-repo filter overrides are merged over the config defaults by `resolveFilters`.
- Tokens come from `GITHUB_TOKEN`, then `GH_TOKEN`, then `gh auth token`, and are never stored.

## Persistent storage and credit saving

The schema source of truth is [`packages/core/src/db/schema.ts`](../packages/core/src/db/schema.ts). SQL migrations are generated by drizzle-kit into `packages/core/drizzle/` and applied by `openDb()` (WAL, `foreign_keys=ON`). Deleting a repo cascades to its profile, items, analyses, drafts and notes. `events` rows are kept with their FKs set to NULL, so the spend history survives. Config lives in `config.json`, validated by `ConfigSchema` in `packages/core/src/config.ts` (missing keys get defaults, and the file is written atomically with mode 0600).

Everything is stored in `~/.opencode/opencode.db`, outside the project folder, so it survives reinstalls. The tables:

- **repos**: owner, name, default_branch, filters (labels, kinds, bots/drafts ignored, keyword allow/deny), etag, last_polled_at.
- **repo_profiles**: repo_id, commit_sha, `profile_md` (architecture, module map, build/test commands, conventions, CONTRIBUTING rules, label meanings), claude_session_id, cost_usd. **Built once per repo.** A refresh happens only when key files change (manifests, CONTRIBUTING, top-level dirs) or the branch has moved more than N commits. The refresh is _incremental_: it works from `git diff old..new --stat`, not a full re-scan.
- **items**: repo_id, number, kind, title, body_hash, labels, author, updated_at, head_sha, status (`new|triaged|analyzed|approved|implementing|done|ignored`), seen.
- **analyses**: item_id, stage (`triage|plan|refine|implement`), input_hash, model, output_json, claude_session_id, cost_usd, tokens, created_at.
- **drafts**: item_id, type (comment/review/pr), body, status (`draft|posted|discarded`), github_url.
- **events**: an audit log of everything posted, and the daily spend.

How credits are saved:

1. **Content-hash cache.** `input_hash = sha256(title + body + labels + comments + head_sha + profile.commit_sha)`. If the hash is already stored, the result is reused and Claude is not called. Reactions and other noise-only updates don't change the hash.
2. **Cached repo profile in every prompt.** Claude doesn't re-explore the repo. It keeps read-only `Read/Grep/Glob` access for targeted lookups.
3. **Session resume.** Follow-ups (new comments, `refine`) use `claude -p --resume <session_id>` instead of starting cold.
4. **Tiered models.** The free rule filter runs first, then a short **Haiku** triage (`{relevant, difficulty, category, needs_comment}`). A **Sonnet** deep plan runs only for relevant or starred items. **Opus** runs only when requested (`--model opus` or a command option).
5. **Daily USD budget guard**, based on `total_cost_usd` from the CLI output. When the cap is reached, jobs queue and a warning shows in the status bar and CLI.
6. **Optional lazy mode.** The deep plan runs only when the user opens the item.

## User CRUD access to the repository database

The user gets full create/read/update/delete access to everything stored per repo. The logic lives in one place, `packages/core/src/store/*.ts`, with one module per entity. Each module validates input with zod. The daemon exposes it as RPC methods `<entity>.create|get|list|update|delete`, and the CLI and VS Code both call those methods.

| Entity                                                                           | Create                                             | Read                                           | Update                                                                                                                                                                                                 | Delete                                                                                           |
| -------------------------------------------------------------------------------- | -------------------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| **Repos**                                                                        | `opencode add` / tree "+"                          | `repos`, tree                                  | `repo edit` (filters, labels, poll interval, model tier, lazy mode, pause)                                                                                                                             | `remove` (optional `--purge` removes the mirror + all rows; cascade FKs)                         |
| **Repo profile**                                                                 | `profile build`                                    | `profile show` / opens `profile.md`            | Edit `profile.md` in VS Code; on save it is written back to the DB and marked `user_edited`. Auto-refresh then won't overwrite it (refresh shows a diff to merge instead). Can also `profile rebuild`. | `profile delete`                                                                                 |
| **Items**                                                                        | `item track <ref>` (manually pull in one issue/PR) | `inbox`, `show`, tree                          | status, star, ignore, notes                                                                                                                                                                            | `item delete` (also deletes its analyses/drafts)                                                 |
| **Analyses** (cached Claude output)                                              | produced by `plan`/`refine`                        | `history <ref>` (all versions with cost/model) | `plan.md` edits saved back as a user-edited version                                                                                                                                                    | `cache clear <ref>` / `cache clear --repo` / per-version delete, which forces a re-run next time |
| **Drafts**                                                                       | produced by plan, or `draft new <ref>`             | `drafts`                                       | edit `draft-comment.md` (saved to DB)                                                                                                                                                                  | `discard`                                                                                        |
| **Notes** (new table: free-form per repo/item user notes, injected into prompts) | `note add`                                         | `note list`                                    | `note edit`                                                                                                                                                                                            | `note rm`                                                                                        |

**Implemented in `packages/core/src/store/`:** `repos`, `items`, `analyses`, `drafts`, `notes`, `profiles` and `events`. Store rules:

- **Errors.** Create and update inputs are validated with zod. `get*`, `update*` and `delete*` on a missing id raise `NotFoundError`, and so does creating a row under a missing parent (no raw SQLite FK errors). `find*` and `getProfile` return `undefined` instead; `deleteProfile` returns a boolean. Duplicates and invalid transitions raise `ConflictError`.
- **Repo filters and settings are stored as overrides only.** They are validated with `FilterOverridesSchema`, which has no defaults, so a change to the global config still reaches every repo that didn't override that key. Updates are a merge-patch: setting a key to `null` removes the override, and `settings.models` merges per tier. Poll state (ETag, last poll time, default branch) has its own validated setter, `setRepoPollState`, and cannot be edited by the user.
- **`upsertItem`** never touches the user fields (`status`, `starred`, `seen`), ignores data older than what is stored, and reports `changed` only when content fields change (title, body hash, state, labels, head SHA, comment count, draft). An un-enriched poll can't erase a known PR head SHA.
- **Notes and drafts can't cross boundaries.** A note's item must belong to its repo, and a draft's analysis must belong to its item.
- **Draft state changes are atomic** (a conditional `UPDATE ... WHERE status = 'draft'`). `markDraftPosted` also requires the body that was actually posted to match the stored body, so the record always equals what GitHub received. A draft discarded or superseded while its post was in flight is still recorded as posted, because GitHub has it. Open or discarded drafts can be deleted; **posted drafts are immutable records.**
- **`clearAnalysisCache`** works per item or per repo (using a subquery, so there's no SQL-variable limit). It **keeps user-edited plans unless `includeUserEdited` is set.**
- Deleting a repo or an item cascades to everything below it.

- **VS Code:** every tree node has a context menu with Edit / Delete / Rebuild / Clear cache. A **"Database" view** lists the tables with row counts. Editing a row opens it as JSON or Markdown through a custom `opencode:` FileSystemProvider (`opencode:/repos/owner/name/profile.md`, `opencode:/items/owner/name/123/plan.md`), so a normal save writes back via RPC. Each delete asks for a modal confirmation.
- **Raw access** (CLI in step 5, built on `exportDb`/`importDb`): `opencode db export [--repo] > backup.json`, `opencode db import`, and `opencode db path` (to open the SQLite file in any DB browser).
- **Export/import (`store/transfer.ts`):**
  - The file is plain JSON `{format: "opencode-db", version, exportedAt, repos, profiles, items, analyses, drafts, notes, events}`. Its `version` is independent of the SQLite migrations. Older versions are upgraded on import, and newer ones are refused with "upgrade openCODE first".
  - Import validates every row with strict zod schemas, so unknown or misspelled columns are errors. It also checks that every reference points inside the file, then writes everything in **one transaction** (all or nothing). Row ids are reassigned and all references remapped, so a backup can be merged into a DB that already has data.
  - Repos are matched by `owner/name`. When one exists, `importDb`'s `onConflict` decides: `fail` (the default) aborts, `skip` keeps yours, and `replace` deletes yours first. The CLI will expose this as a flag (step 5).
  - Duplicate repos, items or profiles in the file, and drafts or events linked across items or repos, are rejected with an `ImportError` before anything is written.
  - Events come along with their repos. An event identical to one already present (same type, instant and cost) is skipped. Restoring twice, or after a `replace` or delete (which keep old events with `repo_id` NULL), therefore never double-counts spend against the budget.
  - User edits (`userEdited` on profiles, plans and drafts) survive the round trip.
- User edits to profiles and plans are treated as authoritative. The hash includes the `user_edited` revision, so Claude's next run builds on the user's version rather than replacing it.

## Daemon RPC (`@opencode/core/rpc`, `packages/daemon/src/rpc/`)

This implements ADR 0002.

- **Transport:** JSON-RPC 2.0, one JSON message per line (NDJSON), over `~/.opencode/opencode.sock`.
  - The server makes the parent directory 0700 and the socket 0600.
  - Startup is exclusive. The daemon first takes an `O_EXCL` lock file, `opencode.sock.lock`, holding its pid and a random token, so two daemons started at once can't both bind. A lock is stale if its pid is dead, or if it is older than 30 s and nothing listens on the socket (pid reuse). A stale lock or socket file left by a crash is removed. On shutdown the daemon removes the socket only while it still holds the lock.
  - The umask is 077 while binding, so the socket is never briefly accessible to others.
  - Each message is capped at 32 MiB. A subscriber with more than 8 MiB of unread notifications is dropped.
- **Handshake:** every connection must call `hello {protocolVersion, client}` first, and the server returns `{protocolVersion, daemonVersion, pid}`. When `PROTOCOL_VERSION` differs, the call fails with code `-32004` and tells the user to restart the daemon or update the client. Bump `PROTOCOL_VERSION` on any incompatible change to methods, params or results.
- **Events:** `subscribe` / `unsubscribe` switch a connection's notifications on or off. The server pushes them with `server.notify(method, params)`.
- **Concurrency:** requests on one connection run concurrently and are matched by id, so a long `plan` never blocks a quick `items.list`. Client calls have no timeout by default, because analyses can take minutes. A timeout can be set per call, and an expired timeout raises `RpcTimeoutError`, distinct from daemon errors.
- **Errors:** the client never sees a stack trace.

  | Daemon-side error                                                         | RPC code                                                          |
  | ------------------------------------------------------------------------- | ----------------------------------------------------------------- |
  | `NotFoundError`                                                           | `-32001`                                                          |
  | `ConflictError` / `ProfileConflictError`                                  | `-32002`                                                          |
  | `BudgetExceededError`                                                     | `-32003`                                                          |
  | Actionable failures (GitHub, Claude, git, config, import, analysis input) | `-32010`, with the original message                               |
  | zod validation errors                                                     | `-32602`, with the issues listed                                  |
  | Anything else                                                             | `-32603` "Internal error". The stack goes only to the daemon log. |

  `data.type` carries the original class name, so clients can branch on it.

- **Client:**
  - `RpcClient.connect(socket, {client})` throws `DaemonUnavailableError` (with a "run `opencode daemon start`" hint) when nothing is listening.
  - `call()` rejects with `RpcError {code, type}`.
  - Pending calls reject with `ConnectionClosedError` if the daemon goes away.
  - `@opencode/core/rpc` imports only `node:` builtins. A test enforces this, so the VS Code extension can bundle it without native modules.

## Daemon service (`packages/daemon/src/`)

- **`main.ts` / `bin.ts`.** `opencode-daemon` runs in the foreground; the CLI spawns it detached.
  - It makes `~/.opencode` 0700, loads the config, opens the DB, resolves the GitHub token (`gh auth token` / `GITHUB_TOKEN`, never logged) and starts the RPC server.
  - Logs go to `~/.opencode/logs/daemon.log`.
  - On SIGINT/SIGTERM it stops polling and finishes running jobs while clients are still connected. Then it removes the socket and lock and closes the DB. A second signal exits immediately.
- **Job queue (`queue.ts`):**
  - Concurrency is bounded (`analysis.concurrency`), and user requests run before background work. A user request for queued background work upgrades it.
  - Jobs with the same key are deduplicated.
  - **At most one running job per repo**, because analyses share the repo's worktrees.
  - On shutdown, pending jobs are dropped and running ones finish. **Durability:** when a poll finds activity, it sets `items.queued_at` in the same write. The marker is cleared when processing finishes. It is kept when the budget ran out, and cleared after other failures, whose cost is already recorded, so they aren't retried at a cost. On startup the daemon resumes **exactly** the items with the marker. While the budget is exhausted, every scheduler tick checks whether money is available again (the local day rolled over, or the cap was raised). As soon as it is, the held items are resumed without a restart. Items that were tracked, imported or are in the backlog are never resumed, and an import never restores the marker.
  - `config.update` applies a new `analysis.concurrency` immediately.
  - `repos.remove` blocks new jobs for the repo and cancels its queued ones. It waits for running jobs, which use its worktrees, before deleting.
- **Scheduler.** A 30 s tick polls every unpaused repo whose interval (`settings.pollIntervalSec` or `pollIntervalSec`) has elapsed.
  - **The first poll creates open items directly as `backlog` (in one write), and they are never analysed automatically.** A big repo's backlog would otherwise spend the whole daily budget. Backlog items can be analysed on demand, and any later activity on them triggers processing.
  - After the first poll, new or changed open items go to `processItem` (filter, triage, then plan), where PRs are enriched.
  - A failed poll records a `poll.failed` event and backs off exponentially from the last attempt (interval × 2^(n−1), capped at 6 h). A successful poll resets the backoff.
- **Events.** `queue.changed`, `repo.changed`, `repo.polled`, `item.changed`, and `item.analyzed` (relevant items, with the triage summary).
  - When no client is subscribed (VS Code closed) and `notifications.os` is on, the daemon shows an OS notification instead: `osascript` on macOS, `notify-send` on Linux. Text is passed as argv, never as script.
- **RPC methods.** Params are zod-validated and strict, so unknown keys are rejected.

  | Area                             | Methods                                                                                                                                                                                        |
  | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | Status                           | `status`                                                                                                                                                                                       |
  | Config                           | `config.get`, `config.update {patch}` (deep-merged, validated, saved)                                                                                                                          |
  | Repos                            | `repos.list/get/add/update/remove {purge?}/poll`. `add` checks the repo exists and uses GitHub's casing.                                                                                       |
  | Items                            | `items.list/get/update/delete/track {repoId, number}`, `items.triage {itemIds}` and `items.counts {repoId}` (sidebar badges and counts; per status, unseen, and the same per kind in `byKind`) |
  | Analysis (queued, user priority) | `analyze.process/triage/plan {tier}/refine {message}`                                                                                                                                          |
  | Analyses and cache               | `analyses.list/get/update/delete`, `cache.clear {itemId or repoId, includeUserEdited?}`                                                                                                        |
  | Drafts                           | `drafts.list/get/update/discard/delete`, `drafts.post` (the approval action)                                                                                                                   |
  | Implementation                   | `implement.run` (approved; queued per repo), `implement.get/diff/discard`                                                                                                                      |
  | Pull requests                    | `pr.open` (approved; forks if needed, pushes, opens or reuses the PR)                                                                                                                          |
  | Notes                            | `notes.list/add/update/delete`                                                                                                                                                                 |
  | Profiles                         | `profile.get/update/rebuild {force?}/delete`                                                                                                                                                   |
  | Data                             | `db.export {repoIds?}`, `db.import {data, onConflict?}`                                                                                                                                        |
  | Cost                             | `cost.summary`                                                                                                                                                                                 |

  Plus `hello`, `subscribe` and `unsubscribe` from the transport.

**Measured live** (this repo, isolated home): `repos.add` with the wrong casing resolved to `kanavgoyal898/openCODE`. The first poll imported the open PR as `backlog` for **$0**. A missing item returned `-32001 NotFoundError`, and SIGTERM removed the socket and lock.

## Repo mirrors (`packages/core/src/repos/mirror.ts`)

The mirror fetches `+refs/heads/*:refs/heads/*` but excludes `^refs/heads/opencode/*`. Implementation branches are local work: a sync never prunes them, and pushing one upstream doesn't make later fetches fail while it is checked out. Older mirrors get the exclusion added on their next sync.

Each watched repo gets `~/.opencode/repos/<owner>/<name>/mirror.git`, a **bare, blobless partial clone**, so file contents are fetched only when a worktree needs them. Analysis runs in detached worktrees under `wt/<label>/`, for example `analysis` or `pr-42`, and these are force-reset and cleaned before every reuse. They never run in the user's own checkout. PR heads are fetched into `refs/pull/<n>/head`. `changedFiles`, `diffStat` and `commitCount` support incremental profile refresh. Owner, name and label are validated against path traversal. HTTPS credentials come from `gh auth git-credential` and are never stored.

## Claude runner (`packages/core/src/claude/runner.ts`)

Every analysis run is `claude -p --output-format json --model <m> --restricted --strict-mcp-config` with:

- `--tools Read,Grep,Glob,Bash` and `--allowedTools Read,Grep,Glob,Bash(git log|diff|show|blame:*)`
- `--disallowedTools Edit,Write,NotebookEdit,WebFetch,WebSearch`

`--restricted` confines file tools to the worktree and ignores the analysed repo's settings files. The run's working directory is the worktree, and the prompt is sent on stdin.

- `--json-schema` is generated from the zod schema (with the `$schema` key stripped, because the CLI rejects it), and `structured_output` is re-validated with zod. On a mismatch, the runner resumes the session once and asks for a correction.
- `--max-budget-usd` caps each run. `total_cost_usd` is summed across attempts and is carried on `ClaudeRunError` too, so failed runs are still billed in the spend log.
- `GITHUB_TOKEN` and `GH_TOKEN` are removed from the child's environment. Runs have a timeout. `checkClaudeCli()` requires CLI version 2.1.0 or later.
- **Verified live** (Claude Code 2.1.336): when prompted to write a file and to read a file outside the worktree, both attempts were denied (2 permission denials). Cost: about $0.003 with Haiku.

## Repo profiles (`packages/core/src/pipeline/profile.ts`)

`ensureProfile()` is the main credit-saver. Each repo gets one cached, Markdown, user-editable profile: summary, architecture, key modules, commands, conventions, contributing rules and gotchas. It is generated from `ProfileOutputSchema` and injected into every later analysis prompt.

`decideProfileAction()` is a pure function that decides whether to spend credits:

| Situation                                                                                                                                                                         | Action                                                                                                |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| No profile                                                                                                                                                                        | **build** (full exploration of the worktree)                                                          |
| Same commit                                                                                                                                                                       | **skip** ($0)                                                                                         |
| Only ordinary source or doc changes                                                                                                                                               | **skip**; drift accumulates                                                                           |
| A key file changed (manifests, build files, README/CONTRIBUTING/AGENTS/CLAUDE, `.github/workflows`, CODEOWNERS), the top-level structure changed, or more than 200 commits behind | **refresh**: an incremental prompt with the previous profile, `git diff --stat` and the changed paths |
| The old commit is gone (history rewritten)                                                                                                                                        | **build**                                                                                             |
| A refresh is needed but the user edited the profile                                                                                                                               | **conflict**: no Claude call and nothing overwritten. The user chooses to force a rebuild.            |
| `force`                                                                                                                                                                           | **build**                                                                                             |

Every run, successful or failed, is recorded in `events` with its cost. Profile rows keep their lifetime cost and a `revision` counter, which analysis cache hashes will include.

**Measured on this repo (Sonnet):** a first build cost **$0.096** (10 turns, 26 s), and a second call skipped at **$0**.

## Analysis pipeline (`packages/core/src/pipeline/analyze.ts`)

| Function      | What it does                                                                                                                                                                                                                                   | Model (default)  |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| `processItem` | The daemon's entry point after a poll. It skips items that aren't open ($0) and applies the free rule filter (filtered items become `ignored`). Then it runs triage, and a plan only if triage says the item is relevant and lazy mode is off. | —                |
| `triageItem`  | Category, difficulty, relevance, and whether a comment is needed                                                                                                                                                                               | `haiku`          |
| `planItem`    | Summary, root cause, affected files, steps, risks, test plan, effort, open questions, a **comment draft**, and for PRs a **review draft** with line comments. `tier: 'deep'` uses Opus.                                                        | `sonnet`         |
| `refineItem`  | **Resumes the plan's Claude session** with the contributor's request and any comments posted since, so the repo context isn't paid for again                                                                                                   | the plan's model |

Each stage works the same way:

1. **Context.** The item is loaded and the mirror is fetched (`freshen()`, at most once a minute per repo; git operations on a mirror are serialised by a per-mirror lock). The repo profile is built if missing, always _before_ any stage, so cache keys are stable. The thread is fetched: issue comments, plus reviews and inline review comments for PRs, newest N. Repo-wide and per-item notes are added. For PRs, the mirror fetches `refs/pull/<n>/head` and computes the merge base and `git diff --stat`.
2. **Cache.** `computeInputHash` covers stage, model, item content (title, body hash, labels, state, PR head), comment `kind:id` plus edit time, profile commit and revision, notes, and the refine text. Bumping `PROMPT_VERSION` invalidates everything. On a hit the cached analysis is returned for **$0**. An exact repeat of the latest refine request (for example a double submit) is also served from the cache.
3. **Budget.** `reserveBudget` holds `min(perRun, remaining)` in a process-wide `BudgetLedger`, so concurrent runs can't overshoot the daily cap. That amount is passed as `--max-budget-usd`. The hold is released only after the run's cost is in `events`. Failed runs record their cost too.
4. **Run.** The worktree is `wt/analysis` at the default branch, or `wt/pr-<n>` at the PR head. The run uses the restricted, read-only runner with the shared "untrusted data" system prompt.
5. **Store.** The analysis is saved, with the plan rendered as Markdown in `outputMd`. Drafts are synced: an untouched open draft is superseded (discarded), but a **user-edited draft (`drafts.user_edited`) is never replaced**. Status moves forward automatically only through `new → triaged → analyzed`, and a status set by the user is never overridden (the change is a conditional `UPDATE … WHERE status IN (…)`, so it also holds when the user acts during a run). When a new plan no longer wants a comment or review, the untouched old draft is discarded too.

**User-edited plans (§6.4):** `processItem` never auto re-plans over a plan the user edited; it returns `planHeld` instead. `refineItem` sends the user's edited Markdown as the plan of record. `refineItem` also passes comments created _or edited_ since the base plan.

**Prompt-injection hardening:** all third-party text sits inside fences: `<item>`, one `<comment>` per comment, and `<pr_diff_stat>`. Invisible characters are stripped: all Unicode format characters (`\p{Cf}`: zero-width, bidi, BOM, soft hyphen, the U+E0000 tag block used for ASCII smuggling), plus U+034F and the variation-selector supplement. ZWJ and ZWNJ are kept for emoji and scripts such as Persian, and tag matching tolerates them. Anything resembling the fence's own tag is neutralised (`</item>`, `< /item>`, `<\/item>`, any case). Authorship appears only in escaped attributes, so a comment can't fake a separator and pose as a maintainer.

**Measured live** on PR #12 of this repo (fresh DB): profile **$0.138**, triage **$0.003** (Haiku) and plan **$0.092** (Sonnet). The plan produced a comment draft and a review with 3 line comments, for **$0.23** in total. Repeat runs cost **$0**.

## Posting drafts (`packages/core/src/github/actions.ts`)

`postDraft` is the **only code path that writes to GitHub** (§6.1). It runs only when the user explicitly approves a draft, through `drafts.post` from `opencode draft post` or the VS Code **Approve & Post** CodeLens.

- **Exactly the reviewed text.** The client sends `draftBodyHash(body)` of the text it showed the user (`@opencode/core/rpc`). The daemon refuses the post if the stored body no longer matches. `markDraftPosted` also requires the posted body to equal the stored one.
- **Comment or review.** A `comment` draft becomes an issue or PR comment. A `review` draft becomes a PR review with `event: COMMENT`; openCODE never approves or requests changes. `pr` drafts are used when opening a PR (step 7c).
- **No silent double posts.** The request is sent with `retries: 0`. The daemon allows one in-flight post per draft. Every attempt is logged in `events`: `draft.posting`, then `draft.posted` or `draft.post_failed` with an `ambiguous` flag. Unless the last attempt was a definite rejection (4xx), a new post is refused until the user passes `force`, so the user checks GitHub first. This covers a crash mid-post, a network error, a 5xx, and a post that succeeded but couldn't be recorded on the draft.

## Implementation runs (`packages/core/src/pipeline/implement.ts`)

[ADR 0004](adr/0004-implementation-runs-follow-the-approved-plan.md) describes the security model.

1. **Preconditions.** The item is open and has a plan (the latest `plan` or `refine`; the user's edit wins). An existing implementation needs `restart`.
2. **Worktree.** `RepoMirror.branchWorktree` creates `wt/impl-<kind>-<n>` on branch `opencode/<kind>-<n>`, based on the default branch for issues or the PR head for PRs. A restart resets both.
3. **Run.** `runClaude({ mode: 'implement' })` runs with edit tools and Bash, with publishing and network tools denied. The prompt carries the approved plan, the profile and the notes, never the raw issue title or text. The run's environment has no way to authenticate to GitHub (`implementRunEnv`). The cap is `budget.implementRunUsd`, within the daily budget, and the timeout is 45 minutes.
4. **Record.**
   - `RepoMirror.commitAll` commits locally, using the user's git identity or openCODE's, with `--no-verify`. HEAD is compared with the base, so a commit Claude made itself counts too.
   - An `implement` analysis stores the report plus `branch`, `baseSha`, `commitSha` and `worktree`, and is rendered as Markdown.
   - The events `claude.run` and `implement.done` are recorded.
   - A `pr` draft (`title\n\nbody`) is created. A user-edited one is kept.
   - The item moves to `implementing`. The cost event is written as soon as Claude returns. If the run fails, its worktree, branch and untouched PR draft are removed and the item's status is restored. Implementation records are state, not cache, so `cache clear` keeps them.
5. **Review and discard.** `implement.get` and `implement.diff` let the user review the result. `implement.discard` removes the worktree and branch and moves the item back to `analyzed`.

## Opening pull requests (`packages/core/src/pipeline/open-pr.ts`)

`openPullRequest` is the last approval action:

1. **Preconditions.** The item is an issue with a committed implementation and an open `pr` draft. The client sends `draftBodyHash` of the description it showed, and the draft's first line becomes the title.
2. **Target.** `GET /user` and `GET /repos/{owner}/{repo}` tell openCODE whether the user can push upstream. If not, `POST …/forks` returns the user's fork, creating it if needed.
3. **Push.** `RepoMirror.push` pushes the commit to `opencode/<kind>-<n>` with the user's `gh` credentials. Only `opencode/*` branches can be pushed. The push uses `--force-with-lease` against the remote tip, and that tip must be absent or a commit openCODE pushed before (`pr.pushed` events), so another person's branch of the same name is never overwritten. A restarted implementation does replace openCODE's own earlier push. A new fork gets a few retries while it becomes pushable.
4. **Open.** An open PR for the same head is reused, and its title and body are updated to the approved text. Otherwise `POST …/pulls` creates one (`retries: 0`, `maintainer_can_modify` for forks, optionally as a draft). If the create fails, openCODE checks once more for an existing PR before reporting an error.
5. **Record.** The events are `repo.forked`, `pr.opening`, `pr.pushed`, then `pr.opened` or `pr.open_failed`. Every failure becomes a typed `OpenPrError`. Once the PR exists, it is always recorded and the item becomes `done`. If the draft was edited meanwhile, it stays open and the user is warned.

PR items are out of scope here: their implementation builds on the PR's own branch, which belongs to its author.

## Item detail panel (`packages/vscode/src/panel*.ts`)

Clicking an item opens a webview panel built from `items.get` and `implement.get`. It shows triage, the plan, drafts, the implementation, notes and history, and is re-rendered on `item.changed` / `item.analyzed`.

- **Pure renderer.** `panel-html.ts` has no `vscode` import, so it is unit-tested directly.
- **Untrusted text.** All issue and Claude text is HTML-escaped. Markdown goes through a deliberately small renderer, and only `http(s)` links become clickable.
- **Live updates.** User edits (`analyses.update/delete`, `drafts.update/discard/delete`, `notes.add/update/delete`) also emit `item.changed`, so a panel refreshes when its plan or draft is edited elsewhere, including from the CLI.
- **No duplicate runs.** Repeated clicks are dropped while an action runs (per panel, per action), and the clicked button stays disabled until the next render. Renders are versioned so an older, slower one can't overwrite a newer one. A panel closes itself when its item is deleted.
- **Locked-down webview.** The page runs under a strict CSP: `default-src 'none'`, plus a nonce for the single inline script and stylesheet. No remote content loads.
- **Validated buttons.** Messages from the webview are checked against an allowlist (`parsePanelMessage`). Each button maps to the existing command for that action, so the panel adds no new path that can post or write. Approvals and confirmations stay exactly as they are.

## Item flow

1. The daemon polls and upserts items, then calls `processItem` for new or changed open items.
2. When an item is relevant, the daemon emits an RPC event. VS Code refreshes the tree and shows a notification with **Open Plan** and **Ignore** buttons. If VS Code is closed, an OS notification appears instead.
3. Plans, drafts and profiles live in the DB. VS Code opens them as editable `opencode:` virtual documents, and saving writes back through RPC. The CLI prints them, or opens `$EDITOR` for edits.
4. The user acts from the tree's context menu or CodeLens:
   - **Approve & Post** sends the edited draft via Octokit, and the draft is then marked as posted.
   - **Implement** runs `implement.ts` in a worktree.
   - **Open Worktree** opens it in a new VS Code window so the user can review the diff.
   - **Open PR** forks the repo if needed, pushes, and opens the PR.

## Key dependencies

- **core/daemon:** `octokit`, `better-sqlite3`, `drizzle-orm`, `zod`, `p-queue`, `simple-git`, `node-notifier`, `json-rpc-2.0`.
- **cli:** `commander`; the dashboard uses `ink` and `react` (loaded only when it opens).
- **vscode:** `@types/vscode`, `esbuild`, `@vscode/vsce`.
- **dev:** `typescript`, `tsx`, `vitest`.

## Build order

1. ✅ Monorepo scaffold, config, DB schema and migrations.
2. ✅ Core: GitHub client and poller, repo mirror, Claude runner, profile builder.
   2b. ✅ Core: `store/*` CRUD modules + export/import.
3. ✅ Core: triage/plan pipeline with caching, tiered models and the budget guard.
4. ✅ Daemon: scheduler, job queue, unix-socket RPC with a subscribe stream, OS notifications.
5. ✅ CLI commands (`packages/cli`: a thin RPC client that never loads SQLite and starts the daemon on demand; see the README). `daemon install` (launchd/systemd) follows with step 8.
6. ✅ VS Code extension (`packages/vscode`, bundled with esbuild): sidebar tree, commands, `opencode:` FileSystemProvider for the profile, plans and drafts, draft CodeLens, status bar, notifications, daemon auto-start and reconnect. The pure modules (`connection`, `docs`, `uris`, `model`) have no `vscode` import and are unit-tested. Approve & Post comes with step 7.
7. Approval actions:
   7a. ✅ Post an approved comment or review (`drafts.post`, `opencode draft post`, VS Code **Approve & Post**).
   7b. ✅ Implement in a worktree (`implement.*`, `opencode implement` / `changes`, VS Code **Implement…**).
   7c. ✅ Open a PR (`pr.open`, `opencode pr`, VS Code **Open Pull Request…**).
8. ✅ Packaging: `npm run package` builds a local `.vsix` (staged with an unscoped manifest, since vsce rejects workspace names; CI runs a `vsce ls` dry run), and `opencode daemon install/uninstall` writes a launchd agent or a `systemd --user` unit. The unit restarts the daemon only after a crash, and it carries `PATH` (and `OPENCODE_HOME`) but never a token.
9. ✅ Terminal dashboard (`opencode dashboard`, also `opencode` alone in a terminal): repos, Issues / Pull requests with Backlog and Done groups, and item details side by side; every approval action behind the same confirmations as the CLI (posting shows the exact text, pinned by its hash); live updates from the subscribe stream; reconnects with backoff. Tested end-to-end against an in-process daemon with faked GitHub and Claude.
