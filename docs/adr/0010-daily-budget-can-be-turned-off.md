# 10. The daily budget can be turned off

- Status: accepted (relaxes AGENTS.md §6.3)
- Date: 2026-12-09

## Context

Every Claude run is capped by `--max-budget-usd` (`budget.perRunUsd`, or `budget.implementRunUsd` for implementations), and the day's total was capped by `budget.dailyUsd` ($5 by default). Since ADR 0008, Claude runs only when the user asks, so the daily cap mostly stops work the user explicitly requested. A user on a subscription plan, whose real limit is the plan's own usage windows, asked to remove it.

## Decision

- `budget.dailyUsd` accepts `off` as well as a positive number. With `off` there is no daily cap: nothing is held for budget, and each run gets its full per-run cap (`budgetStatus` reports `limitUsd`/`remainingUsd` as `null`).
- **The per-run caps always apply**, so a single runaway run is still stopped. Spend is still recorded in `events` and shown by `opencode cost`.
- The default stays $5: the cap is removed only by the user's choice.
- AGENTS.md §6.3 now reads: every run is capped, and the daily guard applies unless the user turned it off.

## Consequences

- Total daily spend is bounded only by the number of runs the user starts (and `analysis.auto`, if they turned it on).
- `budgetStatus` fields became nullable, an incompatible result change, so `PROTOCOL_VERSION` is 7.
- When an implementation's fix rounds run out of their shared `implementRunUsd`, the message names only that cap.
