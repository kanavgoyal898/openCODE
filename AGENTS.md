# AGENTS.md

This is the canonical instruction file for **every AI coding agent** (Claude Code, Copilot, Codex, Cursor, …) and a quick reference for humans. `CLAUDE.md` and `.github/copilot-instructions.md` point here. When a rule changes, update **this file** in the same PR as the change.

## 1. Project overview

**openCODE** watches GitHub repositories the user chooses for new or updated issues and pull requests. It alerts the user and, when the user asks (or automatically, if `analysis.auto` is on; ADR 0008), uses the **Claude Code CLI in headless mode** (`claude -p`) to analyse an item. For each one it produces a summary, a plan of action, and a draft comment or review, all before any code is written. A per-repo persistent store (repo profile, cached analyses, notes) means Claude credits are not spent twice on the same thing.

Users interact through a **terminal dashboard** (`opencode`) and one-shot **`opencode` commands**. Both are thin clients of a **local daemon**, which owns all state.

Design details: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md). Decisions: [`docs/adr/`](docs/adr/).

## 2. Repository map

```
packages/core/     Shared library: SQLite store (CRUD), GitHub client/poller, repo mirror,
                   Claude runner, prompts + zod schemas, triage/plan/implement pipelines, cache, budget
packages/daemon/   Long-running process: scheduler, persistent job queue, JSON-RPC over a unix socket
packages/cli/      `opencode` binary (commander) and the terminal dashboard (Ink, src/dashboard/); thin RPC clients
docs/              ARCHITECTURE.md, ADRs
.github/           CI workflows, templates, CODEOWNERS, dependabot
```

Runtime data lives in `~/.opencode/` (override with `OPENCODE_HOME`, which tests always do): `opencode.db` (everything, including profiles, plans and drafts), `repos/` mirrors and worktrees, `config.json`, and `opencode.sock`. **Never** commit any of it.

## 3. Commands

| Task                   | Command                                                                        |
| ---------------------- | ------------------------------------------------------------------------------ |
| Install                | `npm ci` (Node 24; see `.nvmrc`)                                               |
| Build all              | `npm run build` (`tsc -b`, project references)                                 |
| Lint / format          | `npm run lint` · `npm run format` · `npm run format:check`                     |
| Test                   | `npm test` (vitest). Single file: `npx vitest run packages/core/src/x.test.ts` |
| **Everything CI runs** | `npm run check`, which must pass before every commit                           |
| Dashboard from source  | `npm run build && OPENCODE_HOME=/tmp/oc node packages/cli/dist/bin.js`         |

## 4. Git & GitHub workflow (mandatory)

### Branches

- `main` is protected and always releasable. **Never commit or push directly to `main`.**
- Create short-lived branches from up-to-date `main`, named `<type>/<short-kebab-description>`, for example `feat/core-cache`, `fix/poller-etag`, `docs/agents-md`.
  The allowed types are `feat`, `fix`, `docs`, `chore`, `refactor`, `perf`, `test`, `ci`, `build`, `revert`.
- One concern per branch and PR. Keep PRs small, ideally under about 400 changed lines excluding lockfiles.
- Rebase on `main` to stay current (`git pull --rebase origin main`). **Never force-push** a branch someone else uses. `--force-with-lease` is allowed on your own PR branch only.

### Commits: [Conventional Commits 1.0](https://www.conventionalcommits.org/)

```
<type>(<scope>): <imperative summary, lower case, no period, ≤ 72 chars>

<optional body: what and WHY, wrapped at 72>

<optional footers: Closes #12 · BREAKING CHANGE: … · Co-Authored-By: …>
```

- Scopes: `core`, `daemon`, `cli` (including the dashboard), `repo`, `ci`, `docs`, `deps`.
- A breaking change uses `feat(core)!: …` and/or a `BREAKING CHANGE:` footer.
- Each commit should be atomic and leave the build green.
- Commits authored by an AI agent end with the agent's `Co-Authored-By:` trailer.

### Pull requests

- **The PR title must be a valid Conventional Commit.** It becomes the squash-commit message and drives the changelog. CI (`pr-title`) enforces this. Dependabot PRs, which carry the `dependencies` label, are exempt.
- Fill in `.github/pull_request_template.md`: summary, `Closes #n`, test evidence, and the checklist.
- Required before merge: CI `ci` green, `pr-title` green, and all conversations resolved. **CodeQL alerts must be fixed, not dismissed.** Resolve the bot's review thread only after the alert has closed.
- Merge method: **squash only**. The branch is deleted automatically after merge.
- **Merging (standing approval from the owner, 2026-12-04):** agents may squash-merge their **own** PRs without asking, once all of the following hold:
  1. `/code-review` has been run on the PR and every real finding is fixed (or answered in the PR with a reason it isn't a bug);
  2. all checks are green: `ci`, `pr-title` and **CodeQL with no new alerts**;
  3. review threads are resolved and the branch is up to date with `main`.

  Still **ask first** for release-please release PRs, dependency major upgrades, changes to repo settings or rulesets, and anything destructive or outside this repo.

### Releases

- **release-please** maintains a release PR from the commits on `main`. Merging it bumps SemVer versions, updates `CHANGELOG.md`, tags, and creates a GitHub Release, to which the workflow attaches the installable `opencode.tgz`. Never edit `CHANGELOG.md` or version fields by hand.

### Issues

- Use the issue forms in `.github/ISSUE_TEMPLATE/`. Labels: `type:*`, `area:*`, `needs-triage`, `good first issue`.

## 5. Coding standards

- TypeScript `strict`, ESM (`"type": "module"`, `NodeNext`). Use `.js` extensions in relative imports.
- Validate every external boundary with **zod**: GitHub responses used for logic, Claude output, RPC params, config files, and DB import files.
- No `any` without a justifying comment. Prefer small pure functions in `core`, and keep I/O at the edges.
- Clients (the CLI commands and the dashboard) never open the database: they talk to the daemon over RPC. Keep `packages/core/src/rpc/` free of non-`node:` imports so any client can load it without native modules; a test enforces this.
- **Dashboard** (`packages/cli/src/dashboard/`, Ink + React, loaded only when it opens): keep logic in the pure `model.ts`/`state.ts`/`detail.ts`, and every action that posts, pushes or deletes behind a `Confirm` dialog that shows exactly what will happen (posting shows the exact text and pins it with `draftBodyHash`). Render untrusted text through `clean`/`line1` (`dashboard/detail.ts`, which wrap `showDeceptiveChars`) so terminal escapes and carriage returns can't reach the screen. Cover new keys in `App.test.tsx`, which drives the real daemon service through a fake terminal.
- **RPC changes:** bump `PROTOCOL_VERSION` (`packages/core/src/rpc/protocol.ts`) for any incompatible change to methods, params or results. Adding a new method is compatible (clients report "method not found" from an older daemon with a hint to restart it). Adding a param to an existing method is **not** compatible, because the daemon's param schemas are strict, so bump.
- **DB schema changes:** edit `packages/core/src/db/schema.ts`, then run `npm run db:generate -w @opencode/core -- --name <change>`, and commit the generated SQL plus `drizzle/meta`. **Never edit a migration that has been merged**; add a new one instead. Migrations run automatically in `openDb()`. Also add any new column to the row schemas in `packages/core/src/store/transfer.ts` (a test fails if the export schema and the tables diverge). If the backup shape changes incompatibly, bump `EXPORT_VERSION` and add an `upgrade()` step.
- **Workspace packages** depend on each other with `"*"`, never an exact version, so release bumps can't break `npm ci`. Users install a package built by `scripts/pack-release.mjs` from each GitHub Release (ADR 0012): a new runtime import of a workspace package by a new name must be added to its `TARGETS`, and `npm run release:pack && npm run release:smoke` must pass (CI runs them). A new package needs two `extra-files` entries in `release-please-config.json`: its `package.json` version and its `package-lock.json` entry (`$.packages['packages/<name>'].version`).
- All DB access goes through `packages/core/src/store/*`. No ad-hoc SQL in the daemon or the CLI.
- Errors: throw typed errors from `core`. The CLI and the dashboard present them to the user (`describeError`), never as raw stack traces.
- Dependencies: keep `@types/node` on the major in `.nvmrc`. Upgrade TypeScript majors only once `typescript-eslint` supports them; Dependabot ignores both majors on purpose. The root `overrides` entry forces a patched `esbuild` under `drizzle-kit`'s deprecated `@esbuild-kit/core-utils` (it pins esbuild 0.18, GHSA-67mh-4wv8-2f99); delete it once `drizzle-kit` stops depending on `@esbuild-kit`.
- Tests: colocated `*.test.ts` (vitest). New logic ships with tests, and bug fixes ship with a regression test. Never call the real GitHub or Claude in tests; inject or mock the client and the runner.
- **No emoji anywhere** (owner's rule, 2026-12-09): not in code, dashboard or CLI text, docs, commit messages or PR text. Use plain words or simple symbols (`*` starred, `‖` paused, `●` unseen). Tests that need emoji as untrusted input write them as escapes (`'\u{1F680}'`). `packages/core/src/no-emoji.test.ts` checks every tracked text file (`CHANGELOG.md` and `package-lock.json`, which tools write, are exempt).
- Formatting comes from Prettier, so don't argue with it. Lint must pass with zero errors.

## 6. Product safety rules (must not regress)

1. **Draft-only by default.** Nothing is posted to GitHub (comments, reviews, issues, PRs, forks) and no code is written without an explicit user approval action. Every post is recorded in the `events` table.
2. **Analysis runs are read-only.** `claude -p` for triage, plan, refine, profile or self-review gets only `Read, Grep, Glob`, with no Bash at all (ADR 0016): openCODE puts the git context a run needs, such as a PR's diff, in its prompt. Edit, Write and broad Bash are allowed **only** in runs the user approved: implementation runs, inside a dedicated git worktree on branch `opencode/<kind>-<n>`, and reproduction runs, inside a throwaway detached worktree that is removed afterwards (ADR 0007). Both get the approved plan, never raw issue text, and no GitHub credentials. The user's own one-off instructions for a run may reach them too (ADR 0017): typed in openCODE, never taken from GitHub, fenced last in the prompt, and unable to change tools, caps or confirmations. Both, and openCODE's own runs of their commands (checks, the reproduction's command), execute in the OS sandbox (`packages/core/src/sandbox/`, ADR 0014): writes only in the worktree (never its `.git`), the repo's package cache and a temp folder, no credentials or `OPENCODE_HOME` readable, network only to `sandbox.allowedDomains`. It is on by default; a machine that can't sandbox is refused before any spend, and only the user can turn it off (`sandbox.enabled off`). Never add a code path that runs a repository's code outside `prepareSandbox`'s executor.
3. **Credit discipline.** Always check the content-hash cache before calling Claude. Every run is capped (`--max-budget-usd`), and the daily budget guard (the stored spend) applies unless the user turned it off (`budget.dailyUsd off`, ADR 0010). Default to the cheapest adequate model tier (Haiku for triage, Sonnet for plans, Opus only on request).
4. **User edits are authoritative.** User-edited profiles, plans and drafts are never overwritten silently. Automatic processing also never re-plans over a plan the user refined or made with one-off instructions (ADR 0018).
5. **Claude-suggested notes are used only after the user accepts them** (ADR 0009). A suggestion never reaches a prompt or a cache key while it is `suggested` or `dismissed`; the user sees its exact text, can edit it, and the decision is recorded in `events`.
6. Never log or persist GitHub tokens. Tokens come from `gh auth token` or `GITHUB_TOKEN` at runtime.

## 7. Documentation rules

- A behavior change updates the docs **in the same PR**: README and [`docs/USER_GUIDE.md`](docs/USER_GUIDE.md) for user-facing changes, `docs/ARCHITECTURE.md` for design, and this file for workflow or conventions.
- A significant design decision gets a new ADR in `docs/adr/NNNN-title.md`, using the template in ADR 0001.

## 8. Definition of done (agent checklist)

- [ ] Work is on a correctly named branch, not `main`
- [ ] `npm run check` passes locally
- [ ] Tests were added or updated for new behavior
- [ ] Docs, ADRs and this file were updated if behavior or conventions changed
- [ ] No secrets, tokens, `.env` files or `~/.opencode` data are staged (`git diff --staged` reviewed)
- [ ] Commits and the PR title follow Conventional Commits; the PR template is filled in
- [ ] The PR is opened, `/code-review` findings are fixed, and CI and CodeQL are green; then squash-merge (see §4 Pull requests).
