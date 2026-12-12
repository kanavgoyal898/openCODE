import { and, desc, eq, isNull, ne, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import { normalizeDraftText } from '../rpc/drafts.js';
import type { DRAFT_STATUSES } from '../db/schema.js';
import { DRAFT_TYPES, drafts, events, items } from '../db/schema.js';
import { ConflictError, must } from './errors.js';
import { recordEvent } from './events.js';
import { getAnalysis } from './analyses.js';
import { getItem } from './items.js';

export { DRAFT_TYPES };

export type Draft = typeof drafts.$inferSelect;

/**
 * An issue title: one line. A line break could make the title shown for approval differ from the
 * one filed, and `draftText` joins title and body with a blank line, so it must not occur in one.
 */
const Title = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .refine((t) => !/[\r\n]/.test(t), { message: 'An issue title must be a single line' });

/**
 * A draft body. A lone carriage return (not part of `\r\n`) is stored as a line break: GitHub
 * renders it as one, the displays show it as one, and in a terminal it would let the text after
 * it overwrite the start of the line. Posting refuses one stored before this (`hasDeceptiveChars`).
 */
const Body = z.string().trim().min(1).transform(normalizeDraftText);

export const CreateDraftSchema = z
  .object({
    itemId: z.number().int().positive(),
    type: z.enum(DRAFT_TYPES),
    /** Issue drafts only (required for them). */
    title: Title.nullable().default(null),
    body: Body,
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
    body: Body.parse(body),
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

/**
 * Store a proposed issue as an issue draft and record `issue.proposed` (ADR 0013). The event
 * outlives the draft and its item, so a proposal the user discarded and then deleted is still
 * known and never offered again.
 */
export function createProposedIssue(
  db: Db,
  input: { itemId: number; analysisId: number | null; title: string; body: string },
): Draft {
  return db.transaction((tx) => {
    const t = tx as unknown as Db;
    const draft = createDraft(t, { ...input, type: 'issue' });
    recordEvent(t, {
      type: 'issue.proposed',
      repoId: getItem(t, input.itemId).repoId,
      itemId: input.itemId,
      detail: { draftId: draft.id, title: draft.title, analysisId: input.analysisId },
    });
    return draft;
  });
}

/**
 * Titles of every issue proposed in a repo: its issue drafts in any status, and the
 * `issue.proposed` events, which survive deleting the draft or its item (ADR 0013).
 */
export function issueDraftTitles(db: Db, repoId: number): string[] {
  const fromDrafts = db
    .select({ title: drafts.title })
    .from(drafts)
    .innerJoin(items, eq(items.id, drafts.itemId))
    .where(and(eq(items.repoId, repoId), eq(drafts.type, 'issue')))
    .all()
    .map((r) => r.title);
  const fromEvents = db
    .select({ detail: events.detail })
    .from(events)
    .where(and(eq(events.repoId, repoId), eq(events.type, 'issue.proposed')))
    .all()
    .map((r) => r.detail.title);
  const titles = new Set<string>();
  for (const t of [...fromDrafts, ...fromEvents]) if (typeof t === 'string' && t) titles.add(t);
  return [...titles];
}
