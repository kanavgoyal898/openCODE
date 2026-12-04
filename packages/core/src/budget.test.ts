import { afterEach, describe, expect, it } from 'vitest';
import { openDb, type DbHandle } from './db/client.js';
import { events } from './db/schema.js';
import { assertBudget, budgetStatus, BudgetExceededError, startOfLocalDay } from './budget.js';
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
    const s = assertBudget(h.db, limits);
    expect(s.remainingUsd).toBeCloseTo(0.25);
    expect(s.nextRunCapUsd).toBeCloseTo(0.25);
  });

  it('throws once the daily budget is used up', () => {
    h = openDb(':memory:');
    recordEvent(h.db, { type: 'claude.run', costUsd: 0.995 });
    expect(() => assertBudget(h.db, limits)).toThrow(BudgetExceededError);
    expect(() => assertBudget(h.db, limits)).toThrow(/\$0\.99 of \$1\.00|\$1\.00 of \$1\.00/);
  });
});
