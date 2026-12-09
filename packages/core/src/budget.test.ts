import { afterEach, describe, expect, it } from 'vitest';
import { openDb, type DbHandle } from './db/client.js';
import { events } from './db/schema.js';
import { BudgetExceededError, BudgetLedger, budgetStatus, reserveBudget, startOfLocalDay } from './budget.js';
import { recordEvent } from './store/events.js';

let h: DbHandle;
afterEach(() => h?.close());
const limits = { dailyUsd: 1, perRunUsd: 0.4 };

describe('budget', () => {
  it('computes local midnight', () => {
    const d = startOfLocalDay(new Date(2026, 11, 4, 15, 30));
    expect([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()]).toEqual([
      2026, 11, 4, 0, 0,
    ]);
  });

  it('caps the next run at min(perRun, remaining) and only counts today', () => {
    h = openDb(':memory:');
    // Yesterday's spend doesn't count.
    h.db
      .insert(events)
      .values({ type: 'claude.run', costUsd: 5, createdAt: new Date(Date.now() - 2 * 86_400_000) })
      .run();
    expect(budgetStatus(h.db, limits)).toMatchObject({ spentUsd: 0, remainingUsd: 1, nextRunCapUsd: 0.4 });
    recordEvent(h.db, { type: 'claude.run', costUsd: 0.75 });
    const s = reserveBudget(h.db, new BudgetLedger(), limits);
    expect(s.remainingUsd).toBeCloseTo(0.25);
    expect(s.nextRunCapUsd).toBeCloseTo(0.25);
  });

  it('throws once the daily budget is used up', () => {
    h = openDb(':memory:');
    recordEvent(h.db, { type: 'claude.run', costUsd: 0.995 });
    expect(() => reserveBudget(h.db, new BudgetLedger(), limits)).toThrow(BudgetExceededError);
    expect(() => reserveBudget(h.db, new BudgetLedger(), limits)).toThrow(/of \$1\.00 spent today/);
  });

  it('reserves in-flight budget so concurrent runs cannot overshoot the daily cap', () => {
    h = openDb(':memory:');
    recordEvent(h.db, { type: 'claude.run', costUsd: 0.75 });
    const ledger = new BudgetLedger();
    const a = reserveBudget(h.db, ledger, limits); // gets the remaining 0.25
    expect(a.nextRunCapUsd).toBeCloseTo(0.25);
    expect(() => reserveBudget(h.db, ledger, limits)).toThrow(BudgetExceededError); // nothing left
    // Run A finishes having spent 0.1; its cost is recorded, then the hold is released.
    recordEvent(h.db, { type: 'claude.run', costUsd: 0.1 });
    a.release();
    a.release(); // idempotent
    expect(ledger.reservedUsd).toBe(0);
    expect(reserveBudget(h.db, ledger, limits).nextRunCapUsd).toBeCloseTo(0.15);
  });

  it('with the daily cap off, only the per-run cap applies', () => {
    h = openDb(':memory:');
    recordEvent(h.db, { type: 'claude.run', costUsd: 50 });
    const off = { dailyUsd: 'off' as const, perRunUsd: 0.4 };
    const ledger = new BudgetLedger();
    expect(budgetStatus(h.db, off)).toEqual({
      spentUsd: 50,
      limitUsd: null,
      remainingUsd: null,
      nextRunCapUsd: 0.4,
    });
    // Concurrent runs each get the per-run cap: nothing to share out.
    expect(reserveBudget(h.db, ledger, off).nextRunCapUsd).toBe(0.4);
    expect(reserveBudget(h.db, ledger, off).nextRunCapUsd).toBe(0.4);
    // Regression: a cap left over from a larger one can still be too small, and the error says so
    // instead of blaming a daily budget that doesn't exist.
    expect(() => reserveBudget(h.db, ledger, { dailyUsd: 'off', perRunUsd: 0.005 })).toThrow(
      /per-run cap .*no daily limit/,
    );
  });
});
