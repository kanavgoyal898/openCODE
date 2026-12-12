# 3. Use the Claude Code CLI headless; analysis is read-only and output is draft-only

- Status: accepted; the analysis tool list is superseded by [ADR 0016](0016-no-bash-in-analysis-runs.md)
- Date: 2026-12-04

## Context

Analysis has to see the real code of the target repo, and it should reuse the user's existing Claude Code login instead of a separate API key. Issue and PR content is untrusted input that could contain prompt injection, and posting on other people's repositories is outward-facing and hard to undo.

## Decision

- Spawn `claude -p` with `--output-format json`, `--json-schema` for structured results, `--model` per tier, `--resume` for follow-ups, and `--max-budget-usd` as a hard cap per run. The working directory is a git worktree of the repo mirror.
- Analysis runs (profile, triage, plan) get read-only tools only: `Read, Grep, Glob, Bash(git log:*), Bash(git diff:*)`.
- Every GitHub write action (comment, review, fork, push, PR) happens **only** after an explicit user approval in the CLI or extension, through `core/github/actions.ts`, and each one is logged to `events`.
- Implementation runs only after approval, inside an isolated worktree branch `opencode/<kind>-<n>`. The user opens the PR as a separate approval step.

## Consequences

- Credentials stay with the user's Claude Code install, and spend is visible per run (`total_cost_usd`).
- Prompt injection can at worst produce a bad _draft_, which a human reviews before anything is posted.
- The tool depends on the CLI's flags staying stable. The runner checks the CLI version and fails clearly when they don't match.
