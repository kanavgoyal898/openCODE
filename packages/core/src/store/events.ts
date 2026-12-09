import { and, desc, eq, gte, like, sql, sum } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { ClaudeLimitsSchema, type ClaudeLimits } from '../claude/limits.js';
import { events } from '../db/schema.js';

export type EventType =
  | 'claude.run'
  | 'claude.run_failed'
  | 'profile.built'
  | 'profile.refreshed'
  | 'profile.user_edited'
  | 'profile.deleted'
  | 'draft.posting'
  | 'draft.posted'
  | 'draft.post_failed'
  | 'note.accepted'
  | 'note.dismissed'
  | 'analysis.reverted'
  | 'analysis.undone'
  | 'analysis.deleted'
  | 'claude.limits'
  | (string & {});

export interface NewEvent {
  type: EventType;
  repoId?: number | null;
  itemId?: number | null;
  detail?: Record<string, unknown>;
  costUsd?: number;
}

/** Append to the audit/spend log. Never throws away cost: failed runs are recorded too. */
export function recordEvent(db: Db, e: NewEvent) {
  return db
    .insert(events)
    .values({
      type: e.type,
      repoId: e.repoId ?? null,
      itemId: e.itemId ?? null,
      detail: e.detail ?? {},
      costUsd: e.costUsd ?? 0,
    })
    .returning()
    .get();
}

/** Total Claude spend (USD) recorded since `since`. */
export function spendSince(db: Db, since: Date): number {
  const row = db
    .select({ total: sum(events.costUsd) })
    .from(events)
    .where(and(gte(events.createdAt, since)))
    .get();
  return Number(row?.total ?? 0);
}

/** The most recent `draft.*` posting event of this kind (comment/review) on an item. */
export function lastPostEvent(db: Db, itemId: number, kind: string) {
  return db
    .select()
    .from(events)
    .where(
      and(
        like(events.type, 'draft.%'),
        eq(events.itemId, itemId),
        sql`json_extract(${events.detail}, '$.kind') = ${kind}`,
      ),
    )
    .orderBy(desc(events.id))
    .limit(1)
    .get();
}

/** All events of a type for an item, oldest first. */
export function itemEvents(db: Db, itemId: number, type: EventType) {
  return db
    .select()
    .from(events)
    .where(and(eq(events.itemId, itemId), eq(events.type, type)))
    .orderBy(events.id)
    .all();
}

/** Total Claude spend (USD) recorded for one item, failed and since-deleted runs included. */
export function spendForItem(db: Db, itemId: number): number {
  const row = db
    .select({ total: sum(events.costUsd) })
    .from(events)
    .where(eq(events.itemId, itemId))
    .get();
  return Number(row?.total ?? 0);
}

/**
 * Keep the latest reading of the Claude plan's usage (one `claude.limits` row, replaced each
 * time), so it survives a daemon restart and is there before the next run.
 */
export function saveClaudeLimits(db: Db, limits: ClaudeLimits): void {
  db.transaction((tx) => {
    const t = tx as unknown as Db;
    t.delete(events).where(eq(events.type, 'claude.limits')).run();
    recordEvent(t, { type: 'claude.limits', detail: { ...limits } });
  });
}

/** The latest reading of the Claude plan's usage, or `null` if none was seen yet. */
export function latestClaudeLimits(db: Db): ClaudeLimits | null {
  const row = db
    .select({ detail: events.detail })
    .from(events)
    .where(eq(events.type, 'claude.limits'))
    .orderBy(desc(events.id))
    .limit(1)
    .get();
  const parsed = ClaudeLimitsSchema.safeParse(row?.detail);
  return parsed.success ? parsed.data : null;
}
