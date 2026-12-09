import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { FilterOverridesSchema } from '../config.js';
import { ProfileOutputSchema } from '../claude/profile-prompt.js';
import type { Db } from '../db/client.js';
import {
  ANALYSIS_STAGES,
  DRAFT_STATUSES,
  DRAFT_TYPES,
  ITEM_KINDS,
  ITEM_STATES,
  ITEM_STATUSES,
  analyses,
  drafts,
  events,
  items,
  notes,
  repoProfiles,
  repos,
  NOTE_SOURCES,
  NOTE_STATUSES,
} from '../db/schema.js';
import { ConflictError } from './errors.js';
import { findRepo, RepoSettingsSchema } from './repos.js';

/**
 * Portable JSON backup of the database (`opencode db export` / `db import`).
 *
 * The file has its own format version, independent of the SQLite migrations: bump
 * `EXPORT_VERSION` when the shape changes and add an upgrade step in `upgrade()` so older
 * backups keep importing. Row ids in the file are only references between rows; import assigns
 * fresh ids and remaps every reference.
 */
export const EXPORT_FORMAT = 'opencode-db';
export const EXPORT_VERSION = 6;

/** Rows reject unknown keys, so a misspelled column in a hand-edited backup is an error, not data loss. */
const row = z.strictObject;
const date = z.iso.datetime({ offset: true }).transform((s) => new Date(s));
const id = z.number().int().positive();

const RepoRow = row({
  id,
  owner: z.string().min(1),
  name: z.string().min(1),
  defaultBranch: z.string().nullable(),
  filters: FilterOverridesSchema,
  settings: RepoSettingsSchema,
  etag: z.string().nullable(),
  lastPolledAt: date.nullable(),
  createdAt: date,
  updatedAt: date,
});
const ProfileRow = row({
  id,
  repoId: id,
  commitSha: z.string(),
  profileMd: z.string(),
  commands: ProfileOutputSchema.shape.commands.nullable(),
  userEdited: z.boolean(),
  revision: z.number().int().positive(),
  claudeSessionId: z.string().nullable(),
  model: z.string().nullable(),
  costUsd: z.number().nonnegative(),
  createdAt: date,
  updatedAt: date,
});
const ItemRow = row({
  id,
  repoId: id,
  number: z.number().int().positive(),
  kind: z.enum(ITEM_KINDS),
  title: z.string(),
  body: z.string(),
  bodyHash: z.string().nullable(),
  state: z.enum(ITEM_STATES),
  labels: z.array(z.string()),
  author: z.string().nullable(),
  authorIsBot: z.boolean(),
  htmlUrl: z.string().nullable(),
  isDraft: z.boolean(),
  headSha: z.string().nullable(),
  commentsCount: z.number().int().nonnegative(),
  ghUpdatedAt: date.nullable(),
  status: z.enum(ITEM_STATUSES),
  starred: z.boolean(),
  seen: z.boolean(),
  /** Daemon work marker; never restored (an import must not trigger automatic spending). */
  queuedAt: date.nullable().default(null),
  createdAt: date,
  updatedAt: date,
});
const AnalysisRow = row({
  id,
  itemId: id,
  stage: z.enum(ANALYSIS_STAGES),
  inputHash: z.string(),
  model: z.string().nullable(),
  output: z.unknown().refine((v) => v !== undefined, 'output is required'),
  outputMd: z.string().nullable(),
  userEdited: z.boolean(),
  versions: z.array(
    z.object({ outputMd: z.string().nullable(), userEdited: z.boolean(), savedAt: z.string() }),
  ),
  claudeSessionId: z.string().nullable(),
  costUsd: z.number().nonnegative(),
  inputTokens: z.number().int().nullable(),
  outputTokens: z.number().int().nullable(),
  createdAt: date,
});
const DraftRow = row({
  id,
  itemId: id,
  analysisId: id.nullable(),
  type: z.enum(DRAFT_TYPES),
  title: z.string().nullable(),
  body: z.string(),
  userEdited: z.boolean(),
  status: z.enum(DRAFT_STATUSES),
  githubUrl: z.string().nullable(),
  postedAt: date.nullable(),
  createdAt: date,
  updatedAt: date,
});
const NoteRow = row({
  id,
  repoId: id,
  itemId: id.nullable(),
  body: z.string(),
  status: z.enum(NOTE_STATUSES),
  source: z.enum(NOTE_SOURCES),
  analysisId: id.nullable(),
  createdAt: date,
  updatedAt: date,
});
const EventRow = row({
  id,
  repoId: id.nullable(),
  itemId: id.nullable(),
  type: z.string(),
  detail: z.record(z.string(), z.unknown()),
  costUsd: z.number().nonnegative(),
  createdAt: date,
});

export const ExportFileSchema = z.object({
  format: z.literal(EXPORT_FORMAT),
  version: z.literal(EXPORT_VERSION),
  exportedAt: date,
  repos: z.array(RepoRow),
  profiles: z.array(ProfileRow),
  items: z.array(ItemRow),
  analyses: z.array(AnalysisRow),
  drafts: z.array(DraftRow),
  notes: z.array(NoteRow),
  events: z.array(EventRow),
});
export type ExportFile = z.infer<typeof ExportFileSchema>;

/** What `exportDb` returns: DB rows as stored (serialise with `JSON.stringify`). */
export interface ExportData {
  format: typeof EXPORT_FORMAT;
  version: typeof EXPORT_VERSION;
  exportedAt: Date;
  repos: (typeof repos.$inferSelect)[];
  profiles: (typeof repoProfiles.$inferSelect)[];
  items: (typeof items.$inferSelect)[];
  analyses: (typeof analyses.$inferSelect)[];
  drafts: (typeof drafts.$inferSelect)[];
  notes: (typeof notes.$inferSelect)[];
  events: (typeof events.$inferSelect)[];
}

export class ImportError extends Error {
  override name = 'ImportError';
}

// ------------------------------------------------------------------ export

/**
 * Snapshot the DB (or just `repoIds`) as a plain object; `JSON.stringify` it to write a backup.
 * A whole-DB export includes every event; a per-repo export includes only that repo's events.
 */
export function exportDb(db: Db, opts: { repoIds?: number[] } = {}): ExportData {
  return db.transaction((tx) => {
    const repoRows = opts.repoIds
      ? tx.select().from(repos).where(inArray(repos.id, opts.repoIds)).all()
      : tx.select().from(repos).all();
    const repoIds = repoRows.map((r) => r.id);
    const itemRows = tx.select().from(items).where(inArray(items.repoId, repoIds)).all();
    const itemIds = itemRows.map((i) => i.id);
    return {
      format: EXPORT_FORMAT,
      version: EXPORT_VERSION,
      exportedAt: new Date(),
      repos: repoRows,
      profiles: tx.select().from(repoProfiles).where(inArray(repoProfiles.repoId, repoIds)).all(),
      items: itemRows,
      analyses: tx.select().from(analyses).where(inArray(analyses.itemId, itemIds)).all(),
      drafts: tx.select().from(drafts).where(inArray(drafts.itemId, itemIds)).all(),
      notes: tx.select().from(notes).where(inArray(notes.repoId, repoIds)).all(),
      events: opts.repoIds
        ? tx.select().from(events).where(inArray(events.repoId, repoIds)).all()
        : tx.select().from(events).all(),
    };
  });
}

// ------------------------------------------------------------------ import

export type ImportConflictPolicy = 'fail' | 'skip' | 'replace';

export interface ImportSummary {
  /** Counts of rows inserted per table. */
  inserted: Record<'repos' | 'profiles' | 'items' | 'analyses' | 'drafts' | 'notes' | 'events', number>;
  /** `owner/name` of repos that already existed and were skipped or replaced. */
  skipped: string[];
  replaced: string[];
}

/**
 * Upgrade older export versions to the current shape, one version at a time.
 * - 1 → 2: profiles gained `commands` (the check commands the profile found); older ones have none.
 * - 2 → 3: analyses may have the stage `reproduce`; older files have none, so nothing changes. The
 *   bump makes an older openCODE refuse a newer file with a clear message instead of a schema error.
 * - 3 → 4: notes gained `status`, `source` and `analysisId` (Claude's suggestions); older notes
 *   are the user's own, active ones.
 * - 4 → 5: analyses gained `versions` (earlier texts, for reverting an edit); older files have none.
 * - 5 → 6: drafts gained `title` (proposed issues, ADR 0013); older drafts have none.
 */
function upgrade(data: unknown): unknown {
  const file = data as { version: number; profiles?: unknown };
  if (file.version === 1) {
    const profiles = Array.isArray(file.profiles)
      ? file.profiles.map((p: unknown) => (p && typeof p === 'object' ? { commands: null, ...p } : p))
      : file.profiles;
    return upgrade({ ...file, version: 2, profiles });
  }
  if (file.version === 2) return upgrade({ ...file, version: 3 });
  if (file.version === 3) {
    const n = (file as { notes?: unknown }).notes;
    const notes = Array.isArray(n)
      ? n.map((x: unknown) =>
          x && typeof x === 'object' ? { status: 'active', source: 'user', analysisId: null, ...x } : x,
        )
      : n;
    return upgrade({ ...file, version: 4, notes });
  }
  if (file.version === 4) {
    const a = (file as { analyses?: unknown }).analyses;
    const analyses = Array.isArray(a)
      ? a.map((x: unknown) => (x && typeof x === 'object' ? { versions: [], ...x } : x))
      : a;
    return upgrade({ ...file, version: 5, analyses });
  }
  if (file.version === 5) {
    const d = (file as { drafts?: unknown }).drafts;
    const drafts = Array.isArray(d)
      ? d.map((x: unknown) => (x && typeof x === 'object' ? { title: null, ...x } : x))
      : d;
    return upgrade({ ...file, version: 6, drafts });
  }
  return data;
}

/** Validate a parsed JSON backup, with a readable error for the user. */
export function parseExportFile(data: unknown): ExportFile {
  const format = z.object({ format: z.literal(EXPORT_FORMAT) }).safeParse(data);
  if (!format.success) throw new ImportError('Not an openCODE export file');
  const version = z.object({ version: z.number().int().positive() }).safeParse(data);
  if (!version.success) throw new ImportError('Export file has a missing or invalid "version"');
  if (version.data.version > EXPORT_VERSION) {
    throw new ImportError(
      `Export version ${version.data.version} is newer than this openCODE supports (${EXPORT_VERSION}); upgrade openCODE first.`,
    );
  }
  const parsed = ExportFileSchema.safeParse(upgrade(data));
  if (!parsed.success) throw new ImportError(`Invalid export file:\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/**
 * Import a backup in one transaction (all or nothing). Repos are matched by `owner/name`
 * (case-insensitive); when one already exists, `onConflict` decides: `fail` (default) aborts,
 * `skip` keeps the existing repo and ignores the file's copy, `replace` deletes the existing
 * repo (and everything under it) first. Events are imported for inserted repos and global
 * events, skipping any identical event (type, time, cost) already present, so restoring twice,
 * or after `replace`/delete, never double-counts spend against the budget.
 */
export function importDb(
  db: Db,
  input: unknown,
  opts: { onConflict?: ImportConflictPolicy } = {},
): ImportSummary {
  const file = parseExportFile(input);
  const policy = opts.onConflict ?? 'fail';
  checkReferences(file);

  return db.transaction((tx) => {
    const summary: ImportSummary = {
      inserted: { repos: 0, profiles: 0, items: 0, analyses: 0, drafts: 0, notes: 0, events: 0 },
      skipped: [],
      replaced: [],
    };
    const repoMap = new Map<number, number>();
    const itemMap = new Map<number, number>();
    const analysisMap = new Map<number, number>();
    const draftMap = new Map<number, number>();

    for (const { id: oldId, ...row } of file.repos) {
      const ref = `${row.owner}/${row.name}`;
      const existing = findRepo(tx, row.owner, row.name);
      if (existing) {
        if (policy === 'fail') throw new ConflictError(`Repo ${ref} already exists (use skip or replace)`);
        if (policy === 'skip') {
          summary.skipped.push(ref);
          continue;
        }
        tx.delete(repos).where(eq(repos.id, existing.id)).run();
        summary.replaced.push(ref);
      }
      repoMap.set(oldId, tx.insert(repos).values(row).returning({ id: repos.id }).get().id);
      summary.inserted.repos++;
    }

    for (const { id: _id, repoId, ...row } of file.profiles) {
      const newRepo = repoMap.get(repoId);
      if (newRepo === undefined) continue;
      tx.insert(repoProfiles)
        .values({ ...row, repoId: newRepo })
        .run();
      summary.inserted.profiles++;
    }
    for (const { id: oldId, repoId, ...row } of file.items) {
      const newRepo = repoMap.get(repoId);
      if (newRepo === undefined) continue;
      itemMap.set(
        oldId,
        tx
          .insert(items)
          .values({ ...row, repoId: newRepo, queuedAt: null })
          .returning({ id: items.id })
          .get().id,
      );
      summary.inserted.items++;
    }
    for (const { id: oldId, itemId, ...row } of file.analyses) {
      const newItem = itemMap.get(itemId);
      if (newItem === undefined) continue;
      const newId = tx
        .insert(analyses)
        .values({ ...row, itemId: newItem })
        .returning({ id: analyses.id })
        .get().id;
      analysisMap.set(oldId, newId);
      summary.inserted.analyses++;
    }
    for (const { id: oldId, itemId, analysisId, ...row } of file.drafts) {
      const newItem = itemMap.get(itemId);
      if (newItem === undefined) continue;
      const newAnalysis = analysisId === null ? null : (analysisMap.get(analysisId) ?? null);
      const newId = tx
        .insert(drafts)
        .values({ ...row, itemId: newItem, analysisId: newAnalysis })
        .returning({ id: drafts.id })
        .get().id;
      draftMap.set(oldId, newId);
      summary.inserted.drafts++;
    }
    for (const { id: _id, repoId, itemId, analysisId, ...row } of file.notes) {
      const newRepo = repoMap.get(repoId);
      if (newRepo === undefined) continue;
      const newItem = itemId === null ? null : (itemMap.get(itemId) ?? null);
      if (itemId !== null && newItem === null) continue;
      const newAnalysis = analysisId === null ? null : (analysisMap.get(analysisId) ?? null);
      tx.insert(notes)
        .values({ ...row, repoId: newRepo, itemId: newItem, analysisId: newAnalysis })
        .run();
      summary.inserted.notes++;
    }

    for (const { id: _id, repoId, itemId, ...row } of file.events) {
      if (repoId !== null && !repoMap.has(repoId)) continue; // its repo was skipped
      // An identical event already here (same type, instant and cost) is the same history:
      // e.g. a repo replaced or deleted earlier keeps its events with repo_id NULL. Never
      // insert it twice, or the spend would count twice against the daily budget.
      const dup = tx
        .select({ id: events.id })
        .from(events)
        .where(
          and(
            eq(events.type, row.type),
            eq(events.createdAt, row.createdAt),
            eq(events.costUsd, row.costUsd),
          ),
        )
        .get();
      if (dup) continue;
      // Posting events name their draft; drafts get new ids on import.
      const draftId = row.detail.draftId;
      const detail =
        typeof draftId === 'number' ? { ...row.detail, draftId: draftMap.get(draftId) ?? null } : row.detail;
      tx.insert(events)
        .values({
          ...row,
          detail,
          repoId: repoId === null ? null : repoMap.get(repoId)!,
          itemId: itemId === null ? null : (itemMap.get(itemId) ?? null),
        })
        .run();
      summary.inserted.events++;
    }
    return summary;
  });
}

/** Every reference in the file must point at a row in the file (catches hand-edited backups). */
function checkReferences(f: ExportFile): void {
  const ids = (rows: { id: number }[], what: string) => {
    const set = new Set<number>();
    for (const r of rows) {
      if (set.has(r.id)) throw new ImportError(`Duplicate ${what} id ${r.id} in export file`);
      set.add(r.id);
    }
    return set;
  };
  const repoIds = ids(f.repos, 'repo');
  const itemIds = ids(f.items, 'item');
  const analysisIds = ids(f.analyses, 'analysis');
  ids(f.profiles, 'profile');
  ids(f.drafts, 'draft');
  ids(f.notes, 'note');
  ids(f.events, 'event');
  const need = (ok: boolean, msg: string) => {
    if (!ok) throw new ImportError(`Export file is inconsistent: ${msg}`);
  };
  const itemRepo = new Map(f.items.map((i) => [i.id, i.repoId]));
  const analysisItem = new Map(f.analyses.map((a) => [a.id, a.itemId]));
  const unique = (keys: string[], what: string) => {
    const seen = new Set<string>();
    for (const k of keys) {
      if (seen.has(k)) throw new ImportError(`Export file is inconsistent: duplicate ${what} ${k}`);
      seen.add(k);
    }
  };
  unique(
    f.repos.map((r) => `${r.owner}/${r.name}`.toLowerCase()),
    'repo',
  );
  unique(
    f.items.map((i) => `${i.repoId}#${i.number}`),
    'item (repo id#number)',
  );
  unique(
    f.profiles.map((p) => String(p.repoId)),
    'profile for repo id',
  );
  for (const p of f.profiles) need(repoIds.has(p.repoId), `profile ${p.id} → missing repo ${p.repoId}`);
  for (const i of f.items) need(repoIds.has(i.repoId), `item ${i.id} → missing repo ${i.repoId}`);
  for (const a of f.analyses) need(itemIds.has(a.itemId), `analysis ${a.id} → missing item ${a.itemId}`);
  for (const d of f.drafts) {
    need(itemIds.has(d.itemId), `draft ${d.id} → missing item ${d.itemId}`);
    need(d.analysisId === null || analysisIds.has(d.analysisId), `draft ${d.id} → missing analysis`);
    need(
      d.analysisId === null || analysisItem.get(d.analysisId) === d.itemId,
      `draft ${d.id} → analysis ${d.analysisId} belongs to another item`,
    );
  }
  for (const n of f.notes) {
    need(repoIds.has(n.repoId), `note ${n.id} → missing repo ${n.repoId}`);
    need(n.itemId === null || itemRepo.get(n.itemId) === n.repoId, `note ${n.id} → item not in its repo`);
    need(
      n.analysisId === null || itemRepo.get(analysisItem.get(n.analysisId) ?? -1) === n.repoId,
      `note ${n.id} → analysis ${n.analysisId} not in its repo`,
    );
  }
  for (const e of f.events) {
    need(e.repoId === null || repoIds.has(e.repoId), `event ${e.id} → missing repo ${e.repoId}`);
    need(e.itemId === null || itemIds.has(e.itemId), `event ${e.id} → missing item ${e.itemId}`);
    need(
      e.itemId === null || e.repoId === null || itemRepo.get(e.itemId) === e.repoId,
      `event ${e.id} → item ${e.itemId} is not in repo ${e.repoId}`,
    );
  }
}
