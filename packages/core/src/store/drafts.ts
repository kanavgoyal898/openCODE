import { and, desc, eq, isNull, ne, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import type { DRAFT_STATUSES } from '../db/schema.js';
import { DRAFT_TYPES, drafts, items } from '../db/schema.js';
import { ConflictError, must } from './errors.js';
import { getAnalysis } from './analyses.js';
import { getItem } from './items.js';

export type Draft = typeof drafts.$inferSelect;

const Title = z.string().trim().min(1).max(256);

export const CreateDraftSchema = z
  .object({
    itemId: z.number().int().positive(),
    type: z.enum(DRAFT_TYPES),
    /** Issue drafts only (required for them). */
    title: Title.nullable().default(null),
    body: z.string().trim().min(1),
    analysisId: z.number().int().positive().nullable().default(null),
  })
  .refine((d) => (d.type === 'issue') === (d.title !== null), {
    message: 'An issue draft needs a title, and only issue drafts have one',
    path: ['title'],
  });

export function createDraft(db: Db, input: z.input<typeof CreateDraftSchema>): Draft {
  const v = CreateDraftSchema.parse(input);
  return db.transaction((tx) => {
    const t = tx as unknown as Db;
    getItem(t, v.itemId);
    if (v.analysisId !== null && getAnalysis(t, v.analysisId).itemId !== v.itemId) {
      throw new ConflictError(`Analysis ${v.analysisId} belongs to a different item`);
    }
    return tx.insert(drafts).values(v).returning().get();
  });
}

export function getDraft(db: Db, id: number): Draft {
  return must(db.select().from(drafts).where(eq(drafts.id, id)).get(), 'draft', id);
}

export function listDrafts(
  db: Db,
  q: { itemId?: number; status?: (typeof DRAFT_STATUSES)[number]; type?: (typeof DRAFT_TYPES)[number] } = {},
): Draft[] {
  const where: SQL[] = [];
  if (q.itemId !== undefined) where.push(eq(drafts.itemId, q.itemId));
  if (q.type) where.push(eq(drafts.type, q.type));
  if (q.status) where.push(eq(drafts.status, q.status));
  return db
    .select()
    .from(drafts)
    .where(where.length ? and(...where) : undefined)
    .orderBy(desc(drafts.id))
    .all();
}

/**
 * Atomic state transition: the UPDATE only matches while the draft is still open, so a concurrent
 * post/discard/edit can't slip in between a check and a write.
 */
function updateOpen(db: Db, id: number, set: Partial<typeof drafts.$inferInsert>, extra?: SQL): Draft {
  const row = db
    .update(drafts)
    .set(set)
    .where(and(eq(drafts.id, id), eq(drafts.status, 'draft'), extra))
    .returning()
    .get();
  if (row) return row;
  const d = getDraft(db, id); // NotFoundError if it doesn't exist
  if (d.status !== 'draft') throw new ConflictError(`Draft ${id} is ${d.status} and can no longer change`);
  throw new ConflictError(`Draft ${id} was edited while being posted; nothing was recorded`);
}

/** Edit an unposted draft (e.g. saved from the editor). `title` applies to issue drafts only. */
export function updateDraftBody(db: Db, id: number, body: string, title?: string): Draft {
  const set: Partial<typeof drafts.$inferInsert> = {
    body: z.string().trim().min(1).parse(body),
    userEdited: true,
  };
  if (title !== undefined) {
    if (getDraft(db, id).type !== 'issue')
      throw new ConflictError(`Draft ${id} is not an issue draft; it has no title`);
    set.title = Title.parse(title);
  }
  return updateOpen(db, id, set);
}

export function discardDraft(db: Db, id: number): Draft {
  return updateOpen(db, id, { status: 'discarded' });
}

/**
 * Called only by the GitHub action layer after a successful, user-approved post. `postedBody`
 * must equal the stored body, so the record always matches what GitHub actually received. A
 * draft discarded or superseded while its post was in flight is still recorded as posted.
 */
export function markDraftPosted(
  db: Db,
  id: number,
  githubUrl: string,
  postedBody: string,
  /** The title an issue draft was filed with; null for other drafts. */
  postedTitle: string | null = null,
): Draft {
  const sameTitle = postedTitle === null ? isNull(drafts.title) : eq(drafts.title, postedTitle);
  const row = db
    .update(drafts)
    .set({ status: 'posted', githubUrl, postedAt: new Date() })
    .where(and(eq(drafts.id, id), ne(drafts.status, 'posted'), eq(drafts.body, postedBody), sameTitle))
    .returning()
    .get();
  if (row) return row;
  const d = getDraft(db, id); // NotFoundError if it doesn't exist
  if (d.status === 'posted') throw new ConflictError(`Draft ${id} is already posted`);
  throw new ConflictError(`Draft ${id} was edited while being posted; nothing was recorded`);
}

/** A draft by id, or undefined. */
export function findDraft(db: Db, id: number): Draft | undefined {
  return db.select().from(drafts).where(eq(drafts.id, id)).get();
}

/** Open or discarded drafts can be deleted; posted drafts are kept as a record of what was said. */
export function deleteDraft(db: Db, id: number): Draft {
  const row = db
    .delete(drafts)
    .where(and(eq(drafts.id, id), ne(drafts.status, 'posted')))
    .returning()
    .get();
  if (row) return row;
  getDraft(db, id); // NotFoundError if missing
  throw new ConflictError(`Draft ${id} was posted to GitHub; it is kept as a record`);
}

/** Titles of every issue draft in a repo, in any status: proposals already made (ADR 0013). */
export function issueDraftTitles(db: Db, repoId: number): string[] {
  return db
    .select({ title: drafts.title })
    .from(drafts)
    .innerJoin(items, eq(items.id, drafts.itemId))
    .where(and(eq(items.repoId, repoId), eq(drafts.type, 'issue')))
    .all()
    .flatMap((r) => (r.title ? [r.title] : []));
}
