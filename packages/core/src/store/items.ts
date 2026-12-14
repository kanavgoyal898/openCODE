import { and, asc, desc, eq, getTableColumns, inArray, isNotNull, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import { ITEM_KINDS, ITEM_STATUSES, items } from '../db/schema.js';
import type { NormalizedItem } from '../github/types.js';
import { sha256 } from '../util/hash.js';
import { must } from './errors.js';
import { getRepo } from './repos.js';

export type Item = typeof items.$inferSelect;

/** Fields whose change means the item's content changed (and analyses may be stale). */
const CONTENT_FIELDS = [
  'title',
  'bodyHash',
  'state',
  'labels',
  'headSha',
  'commentsCount',
  'isDraft',
] as const;

export interface UpsertResult {
  item: Item;
  created: boolean;
  /** True when content fields changed (always true when created). */
  changed: boolean;
}

/**
 * Insert or update an item from the poller. Never touches user fields (status/starred/seen),
 * and ignores data older than what is stored (out-of-order or overlapping polls).
 */
export interface UpsertOptions {
  /** Status for a newly created item (default `new`), e.g. `backlog` on a repo's first poll. */
  createStatus?: (typeof ITEM_STATUSES)[number];
  /** Mark created/changed open items as queued for processing, in the same transaction. */
  queue?: boolean;
}

export function upsertItem(
  db: Db,
  repoId: number,
  n: NormalizedItem,
  opts: UpsertOptions = {},
): UpsertResult {
  const queuedAt = opts.queue && n.state === 'open' ? new Date() : undefined;
  const values = {
    kind: n.kind,
    title: n.title,
    body: n.body,
    bodyHash: sha256(n.body),
    state: n.state,
    labels: [...n.labels].sort(),
    author: n.author,
    authorIsBot: n.authorIsBot,
    htmlUrl: n.htmlUrl,
    isDraft: n.isDraft,
    headSha: n.headSha,
    commentsCount: n.commentsCount,
    ghUpdatedAt: n.ghUpdatedAt,
  };
  return db.transaction((tx) => {
    getRepo(tx as unknown as Db, repoId); // NotFoundError instead of a raw FK failure
    const existing = tx
      .select()
      .from(items)
      .where(and(eq(items.repoId, repoId), eq(items.number, n.number)))
      .get();
    if (!existing) {
      const item = tx
        .insert(items)
        .values({ repoId, number: n.number, ...values, status: opts.createStatus ?? 'new', queuedAt })
        .returning()
        .get();
      return { item, created: true, changed: true };
    }
    if (existing.ghUpdatedAt && n.ghUpdatedAt.getTime() < existing.ghUpdatedAt.getTime()) {
      return { item: existing, created: false, changed: false };
    }
    // PR head SHA comes from a separate call; don't let an un-enriched poll erase it.
    const next = { ...values, headSha: values.headSha ?? existing.headSha };
    const changed = CONTENT_FIELDS.some(
      (k) => JSON.stringify(existing[k]) !== JSON.stringify(next[k as keyof typeof next]),
    );
    const item = tx
      .update(items)
      .set(changed && queuedAt ? { ...next, queuedAt } : next)
      .where(eq(items.id, existing.id))
      .returning()
      .get();
    return { item, created: false, changed };
  });
}

export function getItem(db: Db, id: number): Item {
  return must(db.select().from(items).where(eq(items.id, id)).get(), 'item', id);
}

export function findItem(db: Db, repoId: number, number: number): Item | undefined {
  return db
    .select()
    .from(items)
    .where(and(eq(items.repoId, repoId), eq(items.number, number)))
    .get();
}

export const ListItemsSchema = z
  .object({
    repoId: z.number().int().positive(),
    /** One status, or any of several. */
    status: z.union([z.enum(ITEM_STATUSES), z.array(z.enum(ITEM_STATUSES)).min(1)]),
    kind: z.enum(ITEM_KINDS),
    starred: z.boolean(),
    unseen: z.boolean(),
    limit: z.number().int().min(1).max(500).default(100),
    offset: z.number().int().min(0).default(0),
  })
  .partial()
  .strict();

/** Most recently updated on GitHub first. */
export function listItems(db: Db, query: z.input<typeof ListItemsSchema> = {}): Item[] {
  const q = ListItemsSchema.parse(query);
  const where: SQL[] = [];
  if (q.repoId !== undefined) where.push(eq(items.repoId, q.repoId));
  if (q.status)
    where.push(Array.isArray(q.status) ? inArray(items.status, q.status) : eq(items.status, q.status));
  if (q.kind) where.push(eq(items.kind, q.kind));
  if (q.starred !== undefined) where.push(eq(items.starred, q.starred));
  if (q.unseen) where.push(eq(items.seen, false));
  return db
    .select()
    .from(items)
    .where(where.length ? and(...where) : undefined)
    .orderBy(desc(items.ghUpdatedAt), desc(items.id))
    .limit(q.limit ?? 100)
    .offset(q.offset ?? 0)
    .all();
}

/** The most items one list of `listItemLists` returns. */
export const MAX_LIST_ITEMS = 5000;

export const ItemListsSchema = z
  .object({
    repoId: z.number().int().positive(),
    /** Each list: any of these statuses, of one kind or all. */
    lists: z
      .array(
        z
          .object({ status: z.array(z.enum(ITEM_STATUSES)).min(1), kind: z.enum(ITEM_KINDS).optional() })
          .strict(),
      )
      .min(1)
      .max(4),
    /** Per list. */
    limit: z.number().int().min(1).max(MAX_LIST_ITEMS).default(MAX_LIST_ITEMS),
  })
  .strict();

/** An item without its body, which lists don't show and which can be long. */
export type ListedItem = Omit<Item, 'body' | 'bodyHash'>;
const { body: _body, bodyHash: _bodyHash, ...listedColumns } = getTableColumns(items);

/**
 * Several lists of one repo, newest first, read in one transaction: an item whose status changes
 * meanwhile is in exactly the list it is in at one moment, never in none or two (the dashboard's
 * top list and its groups).
 */
export function listItemLists(db: Db, query: z.input<typeof ItemListsSchema>): ListedItem[][] {
  const q = ItemListsSchema.parse(query);
  return db.transaction((tx) =>
    q.lists.map((l) =>
      tx
        .select(listedColumns)
        .from(items)
        .where(
          and(
            eq(items.repoId, q.repoId),
            inArray(items.status, l.status),
            l.kind ? eq(items.kind, l.kind) : undefined,
          ),
        )
        .orderBy(desc(items.ghUpdatedAt), desc(items.id))
        .limit(q.limit)
        .all(),
    ),
  );
}

export const UpdateItemSchema = z
  .object({ status: z.enum(ITEM_STATUSES), starred: z.boolean(), seen: z.boolean() })
  .partial()
  .strict();

export function updateItem(db: Db, id: number, patch: z.input<typeof UpdateItemSchema>): Item {
  const v = UpdateItemSchema.parse(patch);
  if (Object.keys(v).length === 0) return getItem(db, id);
  return must(db.update(items).set(v).where(eq(items.id, id)).returning().get(), 'item', id);
}

/** Items the daemon queued for automatic processing and hasn't finished (oldest first). */
export function listQueuedItems(db: Db, limit = 500): Item[] {
  return db
    .select()
    .from(items)
    .where(isNotNull(items.queuedAt))
    .orderBy(asc(items.queuedAt))
    .limit(limit)
    .all();
}

/** Processing finished (or was abandoned on purpose): drop the durable queue marker. */
export function clearItemQueued(db: Db, id: number): void {
  db.update(items).set({ queuedAt: null }).where(eq(items.id, id)).run();
}

/**
 * Move an item to `to` only if its CURRENT status (in the DB, at write time) is one of `from`.
 * Atomic, so a status the user set while a long Claude run was in flight is never overwritten.
 * Returns true if the status changed.
 */
export function advanceItemStatus(
  db: Db,
  id: number,
  from: (typeof ITEM_STATUSES)[number][],
  to: (typeof ITEM_STATUSES)[number],
): boolean {
  return (
    db
      .update(items)
      .set({ status: to })
      .where(and(eq(items.id, id), inArray(items.status, from)))
      .run().changes > 0
  );
}

/** Deletes the item and (via FK cascade) its analyses, drafts and notes. */
export function deleteItem(db: Db, id: number): Item {
  return must(db.delete(items).where(eq(items.id, id)).returning().get(), 'item', id);
}

type ItemStatus = (typeof ITEM_STATUSES)[number];

/** Per-status counts, unseen active work, and how many are open on GitHub. */
export interface ItemCounts {
  byStatus: Partial<Record<ItemStatus, number>>;
  unseen: number;
  /** Open on GitHub (`state = 'open'`), whatever their openCODE status: GitHub's tab count. */
  open: number;
}

/** Item counts for a repo: overall, and per kind (`issue` / `pr`, like GitHub's two tabs). */
export function countItems(
  db: Db,
  repoId: number,
): ItemCounts & { byKind: Record<(typeof ITEM_KINDS)[number], ItemCounts> } {
  const rows = db
    .select({
      kind: items.kind,
      status: items.status,
      state: items.state,
      seen: items.seen,
      n: sql<number>`count(*)`,
    })
    .from(items)
    .where(eq(items.repoId, repoId))
    .groupBy(items.kind, items.status, items.state, items.seen)
    .all();
  const empty = (): ItemCounts => ({ byStatus: {}, unseen: 0, open: 0 });
  const total = empty();
  const byKind = { issue: empty(), pr: empty() };
  for (const r of rows) {
    const unseenActive = !r.seen && r.status !== 'backlog' && r.status !== 'done' && r.status !== 'ignored';
    for (const c of [total, byKind[r.kind]]) {
      c.byStatus[r.status] = (c.byStatus[r.status] ?? 0) + r.n;
      if (unseenActive) c.unseen += r.n;
      if (r.state === 'open') c.open += r.n;
    }
  }
  return { ...total, byKind };
}

/** The words of a title that matter for comparing it with another one. */
function titleWords(title: string): Set<string> {
  return new Set(
    title
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w.length > 2),
  );
}

/**
 * How alike two issue titles are, from 0 to 1: the share of words they have in common (Jaccard).
 * Cheap and local, so a proposed issue can be checked against the repo's open issues for free.
 */
export function titleSimilarity(a: string, b: string): number {
  const x = titleWords(a);
  const y = titleWords(b);
  if (x.size === 0 || y.size === 0) return 0;
  let common = 0;
  for (const w of x) if (y.has(w)) common++;
  return common / (x.size + y.size - common);
}

/** Titles this alike are shown as possible duplicates before an issue is filed (ADR 0013). */
export const SIMILAR_TITLE = 0.5;

/** Open issues in the repo whose title is like `title`, most alike first. */
export function similarOpenIssues(db: Db, repoId: number, title: string, limit = 5): Item[] {
  return db
    .select()
    .from(items)
    .where(and(eq(items.repoId, repoId), eq(items.kind, 'issue'), eq(items.state, 'open')))
    .all()
    .map((item) => ({ item, score: titleSimilarity(title, item.title) }))
    .filter((s) => s.score >= SIMILAR_TITLE)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((s) => s.item);
}
