# Contributing to openCODE

Thanks for helping! This guide is for humans. AI agents follow [AGENTS.md](AGENTS.md), which contains the same rules plus agent-specific ones.

## Setup

```bash
nvm use            # Node 24 (.nvmrc)
npm ci
npm run check      # lint, format check, build, tests: exactly what CI runs
```

To try the dashboard from source, run `npm run build && OPENCODE_HOME=/tmp/oc node packages/cli/dist/bin.js`.

## Workflow

1. **Find or open an issue** using the issue forms. For anything non-trivial, discuss the approach first.
2. **Branch from `main`:** `git switch -c feat/short-description`.
   Prefixes: `feat/`, `fix/`, `docs/`, `chore/`, `refactor/`, `perf/`, `test/`, `ci/`, `build/`.
3. **Commit** using [Conventional Commits](https://www.conventionalcommits.org/):
   ```
   feat(core): cache analyses by content hash

   Skips the Claude call when title, body, comments and head SHA are unchanged.

   Closes #12
   ```
   Scopes: `core`, `daemon`, `cli`, `website`, `repo`, `ci`, `docs`, `deps`.
4. **Keep up to date** with `git pull --rebase origin main`.
5. **Open a PR.** The title must be a Conventional Commit, because it becomes the squash commit. Fill in the template.
6. **CI must be green** (`ci`, `pr-title`), and review conversations must be resolved.
7. PRs are **squash-merged**, and the branch is deleted automatically.

## Releases

[release-please](https://github.com/googleapis/release-please) opens and maintains a release PR from the Conventional Commits on `main`. Merging it bumps versions, updates `CHANGELOG.md`, tags the release, and publishes a GitHub Release. Don't bump versions or edit the changelog by hand.

## Standards

- TypeScript strict, ESM, and zod validation at every external boundary.
- Tests (vitest) for every new behavior, and a regression test for every bug fix.
- Update docs in the same PR as the behavior change. Record significant design decisions as an ADR in `docs/adr/`.
- Never commit secrets, `.env` files or `~/.opencode` data.

## Code of Conduct and security

By participating you agree to the [Code of Conduct](CODE_OF_CONDUCT.md). Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md), not in public issues.
