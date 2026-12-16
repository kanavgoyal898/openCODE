import { and, desc, eq, gte, like, sql, sum } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { events, items, repos } from '../db/schema.js';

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
  | 'issue.proposed'
  | 'note.accepted'
  | 'note.dismissed'
  | 'analysis.reverted'
  | 'analysis.undone'
  | 'analysis.deleted'
  | (string & {});

export interface NewEvent {
  type: EventType;
  repoId?: number | null;
  itemId?: number | null;
  detail?: Record<string, unknown>;
  costUsd?: number;
}

/**
 * Append to the audit/spend log. Never throws away cost: failed runs are recorded too, and so are
 * runs whose repo or item was deleted while Claude worked (the event is kept without it, as the
 * foreign keys' ON DELETE SET NULL keeps events of repos and items deleted later).
 */
export function recordEvent(db: Db, e: NewEvent) {
  const repoId =
    e.repoId != null && db.select({ id: repos.id }).from(repos).where(eq(repos.id, e.repoId)).get()
      ? e.repoId
      : null;
  const itemId =
    e.itemId != null && db.select({ id: items.id }).from(items).where(eq(items.id, e.itemId)).get()
      ? e.itemId
      : null;
  return db
    .insert(events)
    .values({
      type: e.type,
      repoId,
      itemId,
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

/**
 * The most recent `draft.*` posting event of this kind (comment/review/issue) on an item, or of
 * one draft when `draftId` is given (each proposed issue is a separate post).
 */
export function lastPostEvent(db: Db, itemId: number, kind: string, draftId?: number) {
  return db
    .select()
    .from(events)
    .where(
      and(
        like(events.type, 'draft.%'),
        eq(events.itemId, itemId),
        sql`json_extract(${events.detail}, '$.kind') = ${kind}`,
        draftId === undefined ? undefined : sql`json_extract(${events.detail}, '$.draftId') = ${draftId}`,
      ),
    )
    .orderBy(desc(events.id))
    .limit(1)
    .get();
}

/**
 * How many comments the user started posting on the item from openCODE (`draft.posting`), less
 * those GitHub definitely refused (`draft.post_failed`, not ambiguous): any that may have landed.
 */
export function ownCommentsStarted(db: Db, itemId: number): number {
  const refused = itemEvents(db, itemId, 'draft.post_failed').filter(
    (e) => e.detail.kind === 'comment' && e.detail.ambiguous === false,
  ).length;
  return Math.max(0, ownCommentEvents(db, itemId, 'draft.posting') - refused);
}

/** How many comments the user started posting (`draft.posting`) or posted on the item from openCODE. */
export function ownCommentEvents(db: Db, itemId: number, type: 'draft.posting' | 'draft.posted'): number {
  return itemEvents(db, itemId, type).filter((e) => e.detail.kind === 'comment').length;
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
