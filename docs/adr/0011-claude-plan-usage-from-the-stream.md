# 11. Show the Claude plan's usage from the run stream

- Status: accepted
- Date: 2026-12-09

## Context

openCODE tracked what it spent in dollars (`total_cost_usd`), but a subscription user's real limit is the plan's rolling usage windows (5 hours, 7 days), which the user could see only in Claude Code itself. The user asked for a progress bar of the credits left.

`claude -p --output-format json` returns only the result envelope. `--output-format stream-json --verbose` streams the whole run and ends with the same envelope; among its messages is a `rate_limit_event` with each window's used share, reset time and status. There is no other non-interactive way to read it, and asking for it alone would cost a Claude call.

## Decision

- Every run uses `stream-json --verbose`. The runner (`ClaudeStreamReader`) drops transcript lines (system, assistant, user, stream events) as they stream, recognised by their start, and keeps the result envelope (found by its `type`, since its keys come in any order) and the latest `rate_limit_event`. Memory stays bounded however long the run; a line it needs that is over 64 MB fails the run clearly (`output_too_large`). A run that times out or dies mid-stream is still reported as a timeout or with its exit code and stderr.
- The event is parsed leniently (`parseRateLimitEvent`, never throws), and window names and statuses must be plain identifiers before they are kept, because they are shown in a terminal.
- The daemon keeps the latest reading, from successful and failed runs, in `~/.opencode/claude-usage.json` (written atomically, mode 0600), so it survives a restart. It is a display aid, so it is kept out of the audit log (`events`) and out of backups. `status` and `cost.summary` return it as `claudeLimits` (a new result field, so the protocol stays compatible).
- The CLI and the dashboard show one bar per window of what is left. A window whose reset time has passed shows as full, and the age of the reading is always shown.

## Consequences

- The bars are only as fresh as the last Claude run; openCODE never spends a call just to refresh them.
- With API-key billing the CLI reports no windows, so nothing is shown.
- The runner now depends on `stream-json` carrying a `type: "result"` envelope, as it does in Claude Code 2.1. A change there would surface as "Claude produced no result" in the runner tests and in use.
