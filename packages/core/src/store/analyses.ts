import { and, ne, desc, eq, inArray, lt } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import type { ANALYSIS_STAGES } from '../db/schema.js';
import { analyses, items } from '../db/schema.js';
import { must } from './errors.js';
import { getItem } from './items.js';

export type Analysis = typeof analyses.$inferSelect;
export type AnalysisStage = (typeof ANALYSIS_STAGES)[number];
export type NewAnalysis = Omit<typeof analyses.$inferInsert, 'id' | 'createdAt' | 'userEdited'>;

/** Cache lookup: the newest analysis for exactly this input. A hit means no Claude call. */
export function findCachedAnalysis(
  db: Db,
  itemId: number,
  stage: AnalysisStage,
  inputHash: string,
): Analysis | undefined {
  return db
    .select()
    .from(analyses)
    .where(and(eq(analyses.itemId, itemId), eq(analyses.stage, stage), eq(analyses.inputHash, inputHash)))
    .orderBy(desc(analyses.id))
    .get();
}

export function latestAnalysis(db: Db, itemId: number, stage: AnalysisStage): Analysis | undefined {
  return db
    .select()
    .from(analyses)
    .where(and(eq(analyses.itemId, itemId), eq(analyses.stage, stage)))
    .orderBy(desc(analyses.id))
    .get();
}

/** Newest analysis of the given stages, optionally strictly older than `beforeId`. */
export function latestAnalysisOf(
  db: Db,
  itemId: number,
  stages: AnalysisStage[],
  beforeId?: number,
): Analysis | undefined {
  return db
    .select()
    .from(analyses)
    .where(
      and(
        eq(analyses.itemId, itemId),
        inArray(analyses.stage, stages),
        beforeId === undefined ? undefined : lt(analyses.id, beforeId),
      ),
    )
    .orderBy(desc(analyses.id))
    .get();
}

export function saveAnalysis(db: Db, a: NewAnalysis): Analysis {
  return db.transaction((tx) => {
    getItem(tx as unknown as Db, a.itemId);
    return tx.insert(analyses).values(a).returning().get();
  });
}

export function getAnalysis(db: Db, id: number): Analysis {
  return must(db.select().from(analyses).where(eq(analyses.id, id)).get(), 'analysis', id);
}

/** Full history for an item, newest first (every version, with model and cost). */
export function listAnalyses(db: Db, itemId: number): Analysis[] {
  return db.select().from(analyses).where(eq(analyses.itemId, itemId)).orderBy(desc(analyses.id)).all();
}

/** User edit of the rendered plan (plan.md). Kept as authoritative. */
export function updateAnalysisByUser(db: Db, id: number, outputMd: string): Analysis {
  return must(
    db.update(analyses).set({ outputMd, userEdited: true }).where(eq(analyses.id, id)).returning().get(),
    'analysis',
    id,
  );
}

export function deleteAnalysis(db: Db, id: number): Analysis {
  return must(db.delete(analyses).where(eq(analyses.id, id)).returning().get(), 'analysis', id);
}

/**
 * Clear cached analyses so the next run calls Claude again. Scope to one item or a whole repo.
 * User-edited plans are kept unless `includeUserEdited` is set (AGENTS.md §6.4).
 * Returns the number of rows deleted.
 */
export function clearAnalysisCache(
  db: Db,
  scope: { itemId: number } | { repoId: number },
  opts: { includeUserEdited?: boolean } = {},
): number {
  const inScope =
    'itemId' in scope
      ? eq(analyses.itemId, scope.itemId)
      : // Subquery, not an id list: no SQL-variable limit on large repos.
        inArray(
          analyses.itemId,
          db.select({ id: items.id }).from(items).where(eq(items.repoId, scope.repoId)),
        );
  // Implementation records are state (they track a worktree and branch), not a cache.
  const scoped = and(inScope, ne(analyses.stage, 'implement'));
  const where = opts.includeUserEdited ? scoped : and(scoped, eq(analyses.userEdited, false));
  return db.delete(analyses).where(where).run().changes;
}
