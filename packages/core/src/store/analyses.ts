import { and, ne, desc, eq, inArray, lt } from 'drizzle-orm';
import { TriageOutputSchema } from '../claude/analysis-prompts.js';
import type { Db } from '../db/client.js';
import type { ANALYSIS_STAGES } from '../db/schema.js';
import { analyses, items, notes } from '../db/schema.js';
import { draftBodyHash } from '../rpc/drafts.js';
import { ConflictError, must } from './errors.js';
import { recordEvent } from './events.js';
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

/**
 * What a plan or refinement read of the item (`PlanProvenance.seen`): hashes of its fields as the
 * stored row had them and as the run read them live, and the comment counts it accepts.
 */
export interface PlanSeen {
  items: string[];
  counts: number[];
}

export function isPlanSeen(v: unknown): v is PlanSeen {
  const s = v as PlanSeen | null | undefined;
  return (
    !!s &&
    Array.isArray(s.items) &&
    s.items.length > 0 &&
    s.items.every((x) => typeof x === 'string') &&
    Array.isArray(s.counts) &&
    s.counts.every((x) => Number.isInteger(x))
  );
}

/**
 * The user posted a comment on the item from openCODE: one more comment is theirs, not a change
 * the current plan missed (`planOutdated`). Recorded on the plan itself, so no ordering against
 * the run's read is needed, and it travels with the plan in a backup.
 */
export function noteOwnComment(db: Db, itemId: number): void {
  const plan = latestAnalysisOf(db, itemId, ['refine', 'plan']);
  const out = plan?.output as { seen?: unknown } | null | undefined;
  if (!plan || !out || !isPlanSeen(out.seen)) return;
  const counts = [...new Set([...out.seen.counts, ...out.seen.counts.map((c) => c + 1)])];
  db.update(analyses)
    .set({ output: { ...out, seen: { ...out.seen, counts } } })
    .where(eq(analyses.id, plan.id))
    .run();
}

/** Earlier versions kept per analysis; the oldest go first (Claude's original is the oldest). */
export const MAX_VERSIONS = 20;

/** User edit of the rendered plan (plan.md). Kept as authoritative; the text before it is kept. */
export function updateAnalysisByUser(db: Db, id: number, outputMd: string): Analysis {
  return db.transaction((tx) => {
    const t = tx as unknown as Db;
    const cur = must(t.select().from(analyses).where(eq(analyses.id, id)).get(), 'analysis', id);
    // The same text: no new version, but saving it still makes it the user's (§6.4).
    if (cur.outputMd === outputMd)
      return cur.userEdited
        ? cur
        : must(
            t.update(analyses).set({ userEdited: true }).where(eq(analyses.id, id)).returning().get(),
            'analysis',
            id,
          );
    // Keep what it said before, so the edit can be reverted. Past the cap, drop the oldest user
    // edits first: Claude's original (the first entry when there is one) is always kept.
    const versions = [
      ...cur.versions,
      { outputMd: cur.outputMd, userEdited: cur.userEdited, savedAt: new Date().toISOString() },
    ];
    while (versions.length > MAX_VERSIONS) versions.splice(versions[0]!.userEdited ? 0 : 1, 1);
    return must(
      t
        .update(analyses)
        .set({ outputMd, userEdited: true, versions })
        .where(eq(analyses.id, id))
        .returning()
        .get(),
      'analysis',
      id,
    );
  });
}

/**
 * Undo the latest edit of a plan: the text it had before comes back (Claude's, or the user's
 * earlier edit). An analysis edited before versions were kept has none; `original` (Claude's
 * text rendered again from its stored output) restores it instead. Recorded in `events`.
 */
export function revertAnalysisEdit(
  db: Db,
  id: number,
  original?: string,
  /** `draftBodyHash` of the text the user saw being replaced: refused if it changed since. */
  currentHash?: string,
): Analysis {
  return db.transaction((tx) => {
    const t = tx as unknown as Db;
    const cur = must(t.select().from(analyses).where(eq(analyses.id, id)).get(), 'analysis', id);
    // The current text is not kept: never replace one the user hasn't seen (§6.4).
    if (currentHash !== undefined && draftBodyHash(cur.outputMd ?? '') !== currentHash)
      throw new ConflictError(
        'The plan changed since you looked at it; nothing was reverted. Look again first',
      );
    const prev = cur.versions.at(-1);
    let set: Partial<Analysis>;
    if (prev)
      set = { outputMd: prev.outputMd, userEdited: prev.userEdited, versions: cur.versions.slice(0, -1) };
    else if (cur.userEdited && original !== undefined) set = { outputMd: original, userEdited: false };
    else throw new ConflictError(`Analysis ${id} has no earlier version to go back to`);
    const next = must(
      t.update(analyses).set(set).where(eq(analyses.id, id)).returning().get(),
      'analysis',
      id,
    );
    recordEvent(t, {
      type: 'analysis.reverted',
      itemId: cur.itemId,
      repoId: getItem(t, cur.itemId).repoId,
      detail: { analysisId: id, to: next.userEdited ? 'your earlier edit' : "Claude's version" },
    });
    return next;
  });
}

/** Suggestions still waiting from a run the user removes go with it (a re-run may suggest them again). */
function dropSuggestionsOf(db: Db, analysisId: number) {
  db.delete(notes)
    .where(and(eq(notes.analysisId, analysisId), eq(notes.status, 'suggested')))
    .run();
}

/**
 * Undo the latest refinement: delete it, so the version it refined is the current plan again.
 * `id` pins what the user saw: refused unless it is still the item's latest plan or refinement.
 */
export function undoRefinement(db: Db, id: number): { removed: Analysis; current: Analysis } {
  return db.transaction((tx) => {
    const t = tx as unknown as Db;
    const cur = must(t.select().from(analyses).where(eq(analyses.id, id)).get(), 'analysis', id);
    if (cur.stage !== 'refine') throw new ConflictError(`Analysis ${id} is not a refinement`);
    if (latestAnalysisOf(t, cur.itemId, ['refine', 'plan'])?.id !== id)
      throw new ConflictError('A newer plan exists; only the latest refinement can be undone');
    const current = latestAnalysisOf(t, cur.itemId, ['refine', 'plan'], id);
    if (!current) throw new ConflictError('There is no earlier plan to go back to');
    dropSuggestionsOf(t, id);
    t.delete(analyses).where(eq(analyses.id, id)).run();
    recordEvent(t, {
      type: 'analysis.undone',
      itemId: cur.itemId,
      repoId: getItem(t, cur.itemId).repoId,
      detail: { removedId: id, currentId: current.id, costUsd: cur.costUsd },
    });
    return { removed: cur, current };
  });
}

/**
 * The user deletes one stored analysis (`opencode history --delete`). An implementation is state,
 * not a result (it tracks a worktree and branch): discard it with `changes --discard` instead.
 */
export function deleteAnalysisByUser(db: Db, id: number): Analysis {
  return db.transaction((tx) => {
    const t = tx as unknown as Db;
    const cur = must(t.select().from(analyses).where(eq(analyses.id, id)).get(), 'analysis', id);
    if (cur.stage === 'implement')
      throw new ConflictError('An implementation is discarded with `opencode changes <item> --discard`');
    dropSuggestionsOf(t, id);
    t.delete(analyses).where(eq(analyses.id, id)).run();
    recordEvent(t, {
      type: 'analysis.deleted',
      itemId: cur.itemId,
      repoId: getItem(t, cur.itemId).repoId,
      detail: { analysisId: id, stage: cur.stage, costUsd: cur.costUsd },
    });
    return cur;
  });
}

/** openCODE's own update of a stored result (e.g. re-run checks); never touches a user's edit flag. */
export function replaceAnalysisOutput(db: Db, id: number, output: unknown, outputMd: string): Analysis {
  const cur = must(db.select().from(analyses).where(eq(analyses.id, id)).get(), 'analysis', id);
  // The structured output is openCODE's; the Markdown, once the user edited it, is theirs (§6.4).
  const set = cur.userEdited ? { output } : { output, outputMd };
  return must(db.update(analyses).set(set).where(eq(analyses.id, id)).returning().get(), 'analysis', id);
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

/** What the sidebar shows for a triaged item (from its latest triage run). */
export interface TriageSummary {
  relevant: boolean;
  category: string;
  difficulty: string;
  summary: string;
  reason: string;
}

/**
 * Latest triage result per item, for many items at once (one query). Items never triaged, or
 * whose triage output doesn't have the expected shape, are left out.
 */
export function latestTriageByItem(db: Db, itemIds: readonly number[]): Record<number, TriageSummary> {
  const out: Record<number, TriageSummary> = {};
  if (!itemIds.length) return out;
  const rows = db
    .select({ itemId: analyses.itemId, output: analyses.output })
    .from(analyses)
    .where(and(inArray(analyses.itemId, [...itemIds]), eq(analyses.stage, 'triage')))
    .orderBy(desc(analyses.id))
    .all();
  for (const { itemId, output } of rows) {
    if (itemId in out) continue; // newest first: keep the latest
    const parsed = TriageOutputSchema.safeParse(output); // stored Claude output: validate (AGENTS.md §5)
    if (parsed.success) {
      const { relevant, category, difficulty, summary, reason } = parsed.data;
      out[itemId] = { relevant, category, difficulty, summary, reason };
    }
  }
  return out;
}
