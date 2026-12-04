import type { Db } from './db/client.js';
import { spendSince } from './store/events.js';

export class BudgetExceededError extends Error {
  override name = 'BudgetExceededError';
  constructor(
    readonly spentUsd: number,
    readonly limitUsd: number,
  ) {
    super(`Daily Claude budget reached: $${spentUsd.toFixed(2)} of $${limitUsd.toFixed(2)} spent today.`);
  }
}

export interface BudgetStatus {
  spentUsd: number;
  limitUsd: number;
  remainingUsd: number;
  /** Cap to pass to `--max-budget-usd` for the next run. */
  nextRunCapUsd: number;
}

/** Midnight (local time) of the day containing `now`. */
export function startOfLocalDay(now: Date = new Date()): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

/** Below this, a run is pointless (it would stop almost immediately). */
export const MIN_RUN_BUDGET_USD = 0.01;

export function budgetStatus(
  db: Db,
  limits: { dailyUsd: number; perRunUsd: number },
  now: Date = new Date(),
): BudgetStatus {
  const spentUsd = spendSince(db, startOfLocalDay(now));
  const remainingUsd = Math.max(0, limits.dailyUsd - spentUsd);
  return {
    spentUsd,
    limitUsd: limits.dailyUsd,
    remainingUsd,
    nextRunCapUsd: Math.min(limits.perRunUsd, remainingUsd),
  };
}

/**
 * Throw if today's budget can't fund another run; otherwise return the status. Its
 * `nextRunCapUsd` = min(perRun, remaining) must be passed to the run so it can't overshoot.
 */
export function assertBudget(
  db: Db,
  limits: { dailyUsd: number; perRunUsd: number },
  now: Date = new Date(),
): BudgetStatus {
  const s = budgetStatus(db, limits, now);
  if (s.nextRunCapUsd < MIN_RUN_BUDGET_USD) throw new BudgetExceededError(s.spentUsd, s.limitUsd);
  return s;
}
