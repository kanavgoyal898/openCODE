import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb, type DbHandle } from '../db/client.js';
import { ghIssue } from '../github/fixtures.js';
import { normalizeIssue } from '../github/types.js';
import { saveAnalysis, updateAnalysisByUser } from './analyses.js';
import { createDraft, listDrafts, updateDraftBody } from './drafts.js';
import { ConflictError } from './errors.js';
import { recordEvent, spendSince } from './events.js';
import { listItems, upsertItem } from './items.js';
import { addNote, listNotes } from './notes.js';
import { getProfile, saveGeneratedProfile } from './profiles.js';
import { createRepo, findRepo, listRepos, updateRepo } from './repos.js';
import { getTableColumns } from 'drizzle-orm';
import { analyses, drafts, events, items, notes, repoProfiles, repos } from '../db/schema.js';
import { EXPORT_VERSION, ExportFileSchema, exportDb, ImportError, importDb } from './transfer.js';

let src: DbHandle;
let dst: DbHandle;

/** Round-trip through real JSON, exactly like `db export > file` then `db import file`. */
const viaJson = (x: unknown): unknown => JSON.parse(JSON.stringify(x));

function seed(db: DbHandle['db'], owner = 'o', name = 'r') {
  const repo = createRepo(db, { owner, name, filters: { labels: ['bug'] } });
  updateRepo(db, repo.id, { settings: { lazy: true } });
  saveGeneratedProfile(db, {
    repoId: repo.id,
    commitSha: 'abc',
    profileMd: '# profile',
    model: 'sonnet',
    costUsd: 0.1,
  });
  const item = upsertItem(db, repo.id, normalizeIssue(ghIssue({ number: 7, title: 'Crash' }))).item;
  const a = saveAnalysis(db, {
    itemId: item.id,
    stage: 'plan',
    inputHash: 'h',
    model: 'sonnet',
    output: { x: 1 },
  });
  updateAnalysisByUser(db, a.id, '# my plan');
  const d = createDraft(db, { itemId: item.id, analysisId: a.id, type: 'comment', body: 'hello' });
  updateDraftBody(db, d.id, 'hello, edited');
  addNote(db, { repoId: repo.id, body: 'repo note' });
  addNote(db, { repoId: repo.id, itemId: item.id, body: 'item note' });
  recordEvent(db, { type: 'claude.run', repoId: repo.id, itemId: item.id, costUsd: 0.2 });
  recordEvent(db, { type: 'claude.run', costUsd: 0.05 }); // global
  return { repo, item };
}

/** Comparable view of a DB without ids (which import reassigns). */
function snapshot(db: DbHandle['db']) {
  const strip = <T extends object>(rows: T[], ...keys: string[]) =>
    rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !['id', ...keys].includes(k))));
  const e = exportDb(db);
  return {
    repos: strip(e.repos),
    profiles: strip(e.profiles, 'repoId'),
    items: strip(e.items, 'repoId'),
    analyses: strip(e.analyses, 'itemId'),
    drafts: strip(e.drafts, 'itemId', 'analysisId'),
    notes: strip(e.notes, 'repoId', 'itemId').concat(e.notes.map((n) => ({ hasItem: n.itemId !== null }))),
    events: strip(e.events, 'repoId', 'itemId'),
  };
}

beforeEach(() => {
  src = openDb(':memory:');
  dst = openDb(':memory:');
});
afterEach(() => {
  src.close();
  dst.close();
});

describe('export/import', () => {
  it('round-trips everything through JSON into an empty DB, keeping user edits', () => {
    seed(src.db);
    const file = viaJson(exportDb(src.db));
    const summary = importDb(dst.db, file);
    expect(summary.inserted).toEqual({
      repos: 1,
      profiles: 1,
      items: 1,
      analyses: 1,
      drafts: 1,
      notes: 2,
      events: 2,
    });
    expect(snapshot(dst.db)).toEqual(snapshot(src.db));
    const repo = findRepo(dst.db, 'o', 'r')!;
    expect(getProfile(dst.db, repo.id)?.profileMd).toBe('# profile');
    expect(listDrafts(dst.db)[0]).toMatchObject({ body: 'hello, edited', userEdited: true });
  });

  it('remaps ids when the target already has rows', () => {
    seed(dst.db, 'other', 'repo'); // occupies ids 1..n in the target
    seed(src.db);
    importDb(dst.db, viaJson(exportDb(src.db)));
    const repo = findRepo(dst.db, 'o', 'r')!;
    const [item] = listItems(dst.db, { repoId: repo.id });
    const draft = listDrafts(dst.db, { itemId: item!.id })[0]!;
    expect(draft.analysisId).not.toBeNull();
    expect(listNotes(dst.db, { repoId: repo.id, itemId: item!.id }).map((n) => n.body)).toContain(
      'item note',
    );
    expect(listRepos(dst.db)).toHaveLength(2);
  });

  it('exports a single repo with only its rows and events', () => {
    const { repo } = seed(src.db);
    seed(src.db, 'x', 'y');
    const e = exportDb(src.db, { repoIds: [repo.id] });
    expect(e.repos.map((r) => r.name)).toEqual(['r']);
    expect(e.items).toHaveLength(1);
    expect(e.events.every((ev) => ev.repoId === repo.id)).toBe(true);
  });

  it('handles existing repos per policy: fail (atomic), skip, replace', () => {
    seed(src.db);
    const file = viaJson(exportDb(src.db));
    importDb(dst.db, file);
    const before = snapshot(dst.db);

    expect(() => importDb(dst.db, file)).toThrow(ConflictError);
    expect(snapshot(dst.db)).toEqual(before); // nothing partially written

    const skipped = importDb(dst.db, file, { onConflict: 'skip' });
    expect(skipped).toMatchObject({ skipped: ['o/r'], inserted: { repos: 0, events: 0 } });
    expect(snapshot(dst.db)).toEqual(before);

    const replaced = importDb(dst.db, file, { onConflict: 'replace' });
    expect(replaced.replaced).toEqual(['o/r']);
    expect(listRepos(dst.db)).toHaveLength(1);
    expect(listItems(dst.db)).toHaveLength(1);
  });

  it('never double-counts spend when restoring into a DB that already has events', () => {
    seed(src.db);
    recordEvent(dst.db, { type: 'claude.run', costUsd: 0.01 });
    importDb(dst.db, viaJson(exportDb(src.db)));
    // repo event imported (new repo), global event skipped (target has history)
    expect(spendSince(dst.db, new Date(0))).toBeCloseTo(0.21);
  });

  it('rejects foreign, newer, invalid or inconsistent files with readable errors', () => {
    seed(src.db);
    const good = viaJson(exportDb(src.db)) as Record<string, unknown> & { items: { repoId: number }[] };
    expect(() => importDb(dst.db, { hello: 1 })).toThrow(/Not an openCODE export/);
    expect(() => importDb(dst.db, { ...good, version: EXPORT_VERSION + 1 })).toThrow(/newer/);
    expect(() => importDb(dst.db, { ...good, repos: [{ id: 1 }] })).toThrow(ImportError);
    const broken = structuredClone(good);
    broken.items[0]!.repoId = 999;
    expect(() => importDb(dst.db, broken)).toThrow(/missing repo 999/);
    expect(listRepos(dst.db)).toEqual([]);
  });

  it('covers exactly the DB columns (a new migration must update the export schema)', () => {
    const tables = { repos, profiles: repoProfiles, items, analyses, drafts, notes, events } as const;
    for (const [key, table] of Object.entries(tables)) {
      const schemaKeys = Object.keys(ExportFileSchema.shape[key as keyof typeof tables].element.shape).sort();
      expect([key, schemaKeys]).toEqual([key, Object.keys(getTableColumns(table)).sort()]);
    }
  });
});
