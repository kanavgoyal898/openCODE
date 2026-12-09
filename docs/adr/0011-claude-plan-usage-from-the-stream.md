# 11. Show the Claude plan's usage from the run stream

- Status: accepted
- Date: 2026-12-09

## Context

openCODE tracked what it spent in dollars (`total_cost_usd`), but a subscription user's real limit is the plan's rolling usage windows (5 hours, 7 days), which the user could see only in Claude Code itself. The user asked for a progress bar of the credits left.

`claude -p --output-format json` returns only the result envelope. `--output-format stream-json --verbose` streams the whole run and ends with the same envelope; among its messages is a `rate_limit_event` with each window's used share, reset time and status. There is no other non-interactive way to read it, and asking for it alone would cost a Claude call.

## Decision

- Every run uses `stream-json --verbose`. The runner keeps only the last JSON line (the envelope) and the latest `rate_limit_event`, so memory stays bounded however long the run.
- The event is parsed leniently (`parseRateLimitEvent`, never throws), and window names and statuses must be plain identifiers before they are kept, because they are shown in a terminal.
- The daemon keeps the latest reading, from successful and failed runs, as a single `claude.limits` event, so it survives a restart. `status` and `cost.summary` return it as `claudeLimits` (a new result field, so the protocol stays compatible).
- The CLI and the dashboard show one bar per window of what is left. A window whose reset time has passed shows as full, and the age of the reading is always shown.

## Consequences

- The bars are only as fresh as the last Claude run; openCODE never spends a call just to refresh them.
- With API-key billing the CLI reports no windows, so nothing is shown.
- The runner now depends on `stream-json` ending with the result envelope, as it does in Claude Code 2.1. A change there would surface as "Claude produced no JSON" in the runner tests and in use.
