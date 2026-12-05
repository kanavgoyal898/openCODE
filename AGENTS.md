# AGENTS.md

This is the canonical instruction file for **every AI coding agent** (Claude Code, Copilot, Codex, Cursor, …) and a quick reference for humans. `CLAUDE.md` and `.github/copilot-instructions.md` point here. When a rule changes, update **this file** in the same PR as the change.

## 1. Project overview

**openCODE** watches GitHub repositories the user chooses for new or updated issues and pull requests. It alerts the user and uses the **Claude Code CLI in headless mode** (`claude -p`) to analyse each item. For each one it produces a summary, a plan of action, and a draft comment or review, all before any code is written. A per-repo persistent store (repo profile, cached analyses, notes) means Claude credits are not spent twice on the same thing.

Users interact through a **VS Code extension** and an **`opencode` CLI**. Both are thin clients of a **local daemon**, which owns all state.

Design details: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md). Decisions: [`docs/adr/`](docs/adr/).

## 2. Repository map

```
packages/core/     Shared library: SQLite store (CRUD), GitHub client/poller, repo mirror,
                   Claude runner, prompts + zod schemas, triage/plan/implement pipelines, cache, budget
packages/daemon/   Long-running process: scheduler, persistent job queue, JSON-RPC over a unix socket
packages/cli/      `opencode` binary (commander); a thin RPC client
packages/vscode/   VS Code extension (esbuild bundle); a thin RPC client, with NO native deps
website/           Landing page: standalone Next.js app (own package-lock, NOT a workspace), deployed on Vercel
docs/              ARCHITECTURE.md, ADRs, assets/ (logo source)
.github/           CI workflows, templates, CODEOWNERS, dependabot
```

Runtime data lives in `~/.opencode/` (override with `OPENCODE_HOME`, which tests always do): `opencode.db` (everything, including profiles, plans and drafts), `repos/` mirrors and worktrees, `config.json`, and `opencode.sock`. **Never** commit any of it.

## 3. Commands

| Task                   | Command                                                                          |
| ---------------------- | -------------------------------------------------------------------------------- |
| Install                | `npm ci` (Node 24; see `.nvmrc`)                                                 |
| Build all              | `npm run build` (`tsc -b`, project references)                                   |
| Lint / format          | `npm run lint` · `npm run format` · `npm run format:check`                       |
| Test                   | `npm test` (vitest). Single file: `npx vitest run packages/core/src/x.test.ts`   |
| **Everything CI runs** | `npm run check`, which must pass before every commit                             |
| Debug extension        | Open the repo in VS Code and press F5 (Extension Development Host)               |
| Website                | `cd website && npm ci && npm run dev` (CI: `npm run typecheck && npm run build`) |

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

- Scopes: `core`, `daemon`, `cli`, `vscode`, `website`, `repo`, `ci`, `docs`, `deps`.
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

- **release-please** maintains a release PR from the commits on `main`. Merging it bumps SemVer versions, updates `CHANGELOG.md`, tags, and creates a GitHub Release. Never edit `CHANGELOG.md` or version fields by hand.

### Issues

- Use the issue forms in `.github/ISSUE_TEMPLATE/`. Labels: `type:*`, `area:*`, `needs-triage`, `good first issue`.

## 5. Coding standards

- TypeScript `strict`, ESM (`"type": "module"`, `NodeNext`). Use `.js` extensions in relative imports.
- Validate every external boundary with **zod**: GitHub responses used for logic, Claude output, RPC params, config files, and DB import files.
- No `any` without a justifying comment. Prefer small pure functions in `core`, and keep I/O at the edges.
- `packages/vscode` must **not** depend on native modules (better-sqlite3 and the like). It talks to the daemon over RPC only, and imports core **only** via `@opencode/core/rpc` (never `@opencode/core`). Keep `packages/core/src/rpc/` free of non-`node:` imports; a test enforces this. ESLint rejects runtime imports of `@opencode/core`, the daemon or SQLite in the extension (type-only imports are fine). `npm run build` also bundles the extension to `packages/vscode/bundle/`.
- **RPC changes:** bump `PROTOCOL_VERSION` (`packages/core/src/rpc/protocol.ts`) for any incompatible change to methods, params or results. Adding a new method is compatible (clients report "method not found" from an older daemon with a hint to restart it). Adding a param to an existing method is **not** compatible, because the daemon's param schemas are strict, so bump.
- **DB schema changes:** edit `packages/core/src/db/schema.ts`, then run `npm run db:generate -w @opencode/core -- --name <change>`, and commit the generated SQL plus `drizzle/meta`. **Never edit a migration that has been merged**; add a new one instead. Migrations run automatically in `openDb()`. Also add any new column to the row schemas in `packages/core/src/store/transfer.ts` (a test fails if the export schema and the tables diverge). If the backup shape changes incompatibly, bump `EXPORT_VERSION` and add an `upgrade()` step.
- **Workspace packages** depend on each other with `"*"`, never an exact version, so release bumps can't break `npm ci`. A new package needs two `extra-files` entries in `release-please-config.json`: its `package.json` version and its `package-lock.json` entry (`$.packages['packages/<name>'].version`).
- All DB access goes through `packages/core/src/store/*`. No ad-hoc SQL in the daemon, CLI or extension.
- Errors: throw typed errors from `core`. The CLI and extension present them to the user, never as raw stack traces.
- Dependencies: keep `@types/node` on the major in `.nvmrc`. Upgrade TypeScript majors only once `typescript-eslint` supports them; Dependabot ignores both majors on purpose.
- Tests: colocated `*.test.ts` (vitest). New logic ships with tests, and bug fixes ship with a regression test. Never call the real GitHub or Claude in tests; inject or mock the client and the runner.
- **Logo:** `docs/assets/logo.svg` is the source of truth. `logo.png`, `packages/vscode/media/icon.png` (128×128, required by the Marketplace) and `website/app/icon.svg` are copies; regenerate them when the SVG changes. `website/components/Logo.tsx` inlines the same artwork. The README must use the PNG, because `vsce` rejects SVG images in it.
- **Website:** `website/` is a standalone Next.js app with its own lockfile, outside the npm workspaces, so the root `npm ci` stays lean. Root ESLint ignores it; Prettier still formats it. The `website` workflow type-checks and builds it on changes.
- Formatting comes from Prettier, so don't argue with it. Lint must pass with zero errors.

## 6. Product safety rules (must not regress)

1. **Draft-only by default.** Nothing is posted to GitHub (comments, reviews, PRs, forks) and no code is written without an explicit user approval action. Every post is recorded in the `events` table.
2. **Analysis runs are read-only.** `claude -p` for triage, plan or profile gets only `Read, Grep, Glob, Bash(git log:*), Bash(git diff:*)`. Edit, Write and broad Bash are allowed **only** in approved implementation runs, inside a dedicated git worktree on branch `opencode/<kind>-<n>`.
3. **Credit discipline.** Always check the content-hash cache before calling Claude. Respect the daily budget guard (`--max-budget-usd` plus the stored spend). Default to the cheapest adequate model tier (Haiku for triage, Sonnet for plans, Opus only on request).
4. **User edits are authoritative.** User-edited profiles, plans and drafts are never overwritten silently.
5. Never log or persist GitHub tokens. Tokens come from `gh auth token` or `GITHUB_TOKEN` at runtime.

## 7. Documentation rules

- A behavior change updates the docs **in the same PR**: README for user-facing changes, `docs/ARCHITECTURE.md` for design, and this file for workflow or conventions.
- A significant design decision gets a new ADR in `docs/adr/NNNN-title.md`, using the template in ADR 0001.

## 8. Definition of done (agent checklist)

- [ ] Work is on a correctly named branch, not `main`
- [ ] `npm run check` passes locally
- [ ] Tests were added or updated for new behavior
- [ ] Docs, ADRs and this file were updated if behavior or conventions changed
- [ ] No secrets, tokens, `.env` files or `~/.opencode` data are staged (`git diff --staged` reviewed)
- [ ] Commits and the PR title follow Conventional Commits; the PR template is filled in
- [ ] The PR is opened, `/code-review` findings are fixed, and CI and CodeQL are green; then squash-merge (see §4 Pull requests).
