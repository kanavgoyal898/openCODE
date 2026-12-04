# openCODE

[![CI](https://github.com/kanavgoyal898/openCODE/actions/workflows/ci.yml/badge.svg)](https://github.com/kanavgoyal898/openCODE/actions/workflows/ci.yml)
[![CodeQL](https://github.com/kanavgoyal898/openCODE/actions/workflows/codeql.yml/badge.svg)](https://github.com/kanavgoyal898/openCODE/actions/workflows/codeql.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Conventional Commits](https://img.shields.io/badge/Conventional%20Commits-1.0.0-fe5196.svg)](https://www.conventionalcommits.org)

**Watch the open-source repos you care about. Have Claude Code triage every new issue and PR, write a plan, and draft the comment, all before you write a line of code.**

> **Status: early development.** The repository scaffold and conventions are in place, and the features below are being built in the order listed in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#build-order).

## What it does

- **Tracks** issues and PRs on the repositories you choose (ETag-efficient polling, with filters for labels, bots and keywords).
- **Alerts** you through VS Code notifications, or OS notifications when VS Code is closed.
- **Analyses** each item with the Claude Code CLI against a local mirror of the repo: summary, root-cause hypothesis, affected files, a step-by-step plan, risks, a test plan, and a draft comment or review.
- **Draft-only.** Nothing is posted and no code is written until you approve it. Approved implementations run in an isolated git worktree, and you open the PR yourself.
- **Saves credits** with a persistent per-repo store. A repo "profile" is built once and refreshed incrementally. Analyses are cached by content hash. Follow-ups resume the Claude session. Model tiers (Haiku → Sonnet → Opus) and a daily budget cap keep spending down.
- **Lets you own the data.** You get full CRUD over repos, profiles, items, analyses, drafts and notes from both the VS Code extension and the CLI, plus JSON export and import.

## Requirements

- Node.js 24+
- [GitHub CLI](https://cli.github.com/), authenticated (`gh auth login`)
- [Claude Code](https://docs.claude.com/en/docs/claude-code), logged in (`claude`)
- VS Code 1.95+ (for the extension)

## Quick start (development)

```bash
git clone git@github.com:kanavgoyal898/openCODE.git
cd openCODE
npm ci
npm run check       # lint + format check + build + tests
```

User-facing commands (`opencode add owner/repo`, `opencode inbox`, …) will be documented here as each one lands.

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md). AI agents must follow [AGENTS.md](AGENTS.md). In short: branch from `main`, use Conventional Commits, open a PR, and the PR is squash-merged once CI is green.

## License

[MIT](LICENSE)
