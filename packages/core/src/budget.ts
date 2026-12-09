import type { Db } from './db/client.js';
import { spendSince } from './store/events.js';

export class BudgetExceededError extends Error {
  override name = 'BudgetExceededError';
  constructor(
    readonly spentUsd: number,
    /** `null`: there is no daily cap; the run's own cap (passed in) was too small. */
    readonly limitUsd: number | null,
  ) {
    super(
      limitUsd === null
        ? 'Not enough of the per-run cap is left for another Claude run (there is no daily limit).'
        : `Daily Claude budget reached: $${spentUsd.toFixed(2)} of $${limitUsd.toFixed(2)} spent today.`,
    );
  }
}

/** `budget.dailyUsd`: dollars per local day, or `'off'` for no daily cap. */
export interface BudgetLimits {
  dailyUsd: number | 'off';
  perRunUsd: number;
}

export interface BudgetStatus {
  spentUsd: number;
  /** `null`: no daily cap (`budget.dailyUsd off`); only the per-run cap applies. */
  limitUsd: number | null;
  remainingUsd: number | null;
  /** Cap to pass to `--max-budget-usd` for the next run. */
  nextRunCapUsd: number;
}

/**
 * Tracks budget granted to runs that are still in flight, so concurrent runs can't each be
 * granted the same remaining money. One ledger per process: the daemon owns all runs (ADR 0002).
 */
export class BudgetLedger {
  private inFlightUsd = 0;
  get reservedUsd(): number {
    return this.inFlightUsd;
  }
  /** @internal */
  add(usd: number): void {
    this.inFlightUsd += usd;
  }
  /** @internal */
  remove(usd: number): void {
    this.inFlightUsd = Math.max(0, this.inFlightUsd - usd);
  }
}

export interface BudgetReservation extends BudgetStatus {
  /** Release the hold; call AFTER the run's actual cost has been recorded in `events`. */
  release(): void;
}

/** Midnight (local time) of the day containing `now`. */
export function startOfLocalDay(now: Date = new Date()): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

/** Below this, a run is pointless (it would stop almost immediately). */
export const MIN_RUN_BUDGET_USD = 0.01;

export function budgetStatus(
  db: Db,
  limits: BudgetLimits,
  now: Date = new Date(),
  ledger?: BudgetLedger,
): BudgetStatus {
  const spentUsd = spendSince(db, startOfLocalDay(now));
  if (limits.dailyUsd === 'off')
    return { spentUsd, limitUsd: null, remainingUsd: null, nextRunCapUsd: limits.perRunUsd };
  const remainingUsd = Math.max(0, limits.dailyUsd - spentUsd - (ledger?.reservedUsd ?? 0));
  return {
    spentUsd,
    limitUsd: limits.dailyUsd,
    remainingUsd,
    nextRunCapUsd: Math.min(limits.perRunUsd, remainingUsd),
  };
}

/**
 * Reserve budget for one run: throws BudgetExceededError if today's remaining budget (minus
 * other in-flight reservations) can't fund a run; otherwise holds `nextRunCapUsd` =
 * min(perRun, remaining) until `release()`. Pass that cap as the run's `--max-budget-usd`.
 */
export function reserveBudget(
  db: Db,
  ledger: BudgetLedger,
  limits: BudgetLimits,
  now: Date = new Date(),
): BudgetReservation {
  const s = budgetStatus(db, limits, now, ledger);
  // With no daily cap only the per-run cap can be too small: callers may pass what is left of a
  // larger cap (an implementation's fix rounds share `implementRunUsd`).
  if (s.nextRunCapUsd < MIN_RUN_BUDGET_USD) throw new BudgetExceededError(s.spentUsd, s.limitUsd);
  ledger.add(s.nextRunCapUsd);
  let released = false;
  return {
    ...s,
    release: () => {
      if (released) return;
      released = true;
      ledger.remove(s.nextRunCapUsd);
    },
  };
}
