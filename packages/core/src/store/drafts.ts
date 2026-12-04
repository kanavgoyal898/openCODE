import { and, desc, eq, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import type { DRAFT_STATUSES } from '../db/schema.js';
import { DRAFT_TYPES, drafts } from '../db/schema.js';
import { ConflictError, must } from './errors.js';

export type Draft = typeof drafts.$inferSelect;

export const CreateDraftSchema = z.object({
  itemId: z.number().int().positive(),
  type: z.enum(DRAFT_TYPES),
  body: z.string().trim().min(1),
  analysisId: z.number().int().positive().nullable().default(null),
});

export function createDraft(db: Db, input: z.input<typeof CreateDraftSchema>): Draft {
  return db.insert(drafts).values(CreateDraftSchema.parse(input)).returning().get();
}

export function getDraft(db: Db, id: number): Draft {
  return must(db.select().from(drafts).where(eq(drafts.id, id)).get(), 'draft', id);
}

export function listDrafts(
  db: Db,
  q: { itemId?: number; status?: (typeof DRAFT_STATUSES)[number] } = {},
): Draft[] {
  const where: SQL[] = [];
  if (q.itemId !== undefined) where.push(eq(drafts.itemId, q.itemId));
  if (q.status) where.push(eq(drafts.status, q.status));
  return db
    .select()
    .from(drafts)
    .where(where.length ? and(...where) : undefined)
    .orderBy(desc(drafts.id))
    .all();
}

function requireOpen(d: Draft): Draft {
  if (d.status !== 'draft') throw new ConflictError(`Draft ${d.id} is ${d.status} and can no longer change`);
  return d;
}

/** Edit an unposted draft (e.g. saved from draft-comment.md). */
export function updateDraftBody(db: Db, id: number, body: string): Draft {
  requireOpen(getDraft(db, id));
  const text = z.string().trim().min(1).parse(body);
  return db.update(drafts).set({ body: text }).where(eq(drafts.id, id)).returning().get();
}

export function discardDraft(db: Db, id: number): Draft {
  requireOpen(getDraft(db, id));
  return db.update(drafts).set({ status: 'discarded' }).where(eq(drafts.id, id)).returning().get();
}

/** Called only by the GitHub action layer after a successful, user-approved post. */
export function markDraftPosted(db: Db, id: number, githubUrl: string): Draft {
  requireOpen(getDraft(db, id));
  return db
    .update(drafts)
    .set({ status: 'posted', githubUrl, postedAt: new Date() })
    .where(eq(drafts.id, id))
    .returning()
    .get();
}

/** Posted drafts are kept as a record of what was said; only unposted ones can be deleted. */
export function deleteDraft(db: Db, id: number): Draft {
  const d = getDraft(db, id);
  if (d.status === 'posted')
    throw new ConflictError(`Draft ${id} was posted to GitHub; it is kept as a record`);
  return must(db.delete(drafts).where(eq(drafts.id, id)).returning().get(), 'draft', id);
}
