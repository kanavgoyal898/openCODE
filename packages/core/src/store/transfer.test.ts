import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb, type DbHandle } from '../db/client.js';
import { ghIssue } from '../github/fixtures.js';
import { normalizeIssue } from '../github/types.js';
import { listAnalyses, saveAnalysis, updateAnalysisByUser } from './analyses.js';
import { createDraft, listDrafts, updateDraftBody } from './drafts.js';
import { ConflictError } from './errors.js';
import { lastPostEvent, recordEvent, spendSince } from './events.js';
import { listItems, upsertItem } from './items.js';
import { addNote, addSuggestedNotes, listNotes } from './notes.js';
import { getProfile, saveGeneratedProfile } from './profiles.js';
import { createRepo, deleteRepo, findRepo, listRepos, updateRepo } from './repos.js';
import { getTableColumns, getTableName, is } from 'drizzle-orm';
import { SQLiteTable } from 'drizzle-orm/sqlite-core';
import * as schema from '../db/schema.js';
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
  createDraft(db, {
    itemId: item.id,
    analysisId: a.id,
    type: 'issue',
    title: 'Broken link',
    body: 'It 404s.',
  });
  addNote(db, { repoId: repo.id, body: 'repo note' });
  addNote(db, { repoId: repo.id, itemId: item.id, body: 'item note' });
  addSuggestedNotes(db, {
    repoId: repo.id,
    itemId: item.id,
    analysisId: a.id,
    suggestions: [{ scope: 'repo', body: 'suggested by the plan' }],
  });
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
    notes: strip(e.notes, 'repoId', 'itemId', 'analysisId').concat(
      e.notes.map((n) => ({ hasItem: n.itemId !== null, hasAnalysis: n.analysisId !== null })),
    ),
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
      drafts: 2,
      notes: 3,
      events: 2,
    });
    expect(snapshot(dst.db)).toEqual(snapshot(src.db));
    const repo = findRepo(dst.db, 'o', 'r')!;
    expect(getProfile(dst.db, repo.id)?.profileMd).toBe('# profile');
    expect(listDrafts(dst.db, { type: 'comment' })[0]).toMatchObject({
      body: 'hello, edited',
      userEdited: true,
    });
    expect(listDrafts(dst.db, { type: 'issue' })[0]).toMatchObject({
      title: 'Broken link',
      body: 'It 404s.',
    });
  });

  it('imports a version 1 backup (from before profiles kept their check commands)', () => {
    seed(src.db);
    const v1 = viaJson(exportDb(src.db)) as { version: number; profiles: Record<string, unknown>[] };
    v1.version = 1;
    for (const p of v1.profiles) delete p.commands;
    expect(importDb(dst.db, v1).inserted.profiles).toBe(1);
    expect(getProfile(dst.db, findRepo(dst.db, 'o', 'r')!.id)?.commands).toBeNull();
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

  it('remaps the draft named by posting events', () => {
    seed(dst.db, 'other', 'repo');
    seed(src.db);
    const srcItem = listItems(src.db)[0]!;
    const srcDraft = listDrafts(src.db, { itemId: srcItem.id })[0]!;
    recordEvent(src.db, {
      type: 'draft.posting',
      repoId: srcItem.repoId,
      itemId: srcItem.id,
      detail: { draftId: srcDraft.id, kind: 'comment' },
    });
    importDb(dst.db, viaJson(exportDb(src.db)));
    const repo = findRepo(dst.db, 'o', 'r')!;
    const [item] = listItems(dst.db, { repoId: repo.id });
    const draft = listDrafts(dst.db, { itemId: item!.id })[0]!;
    expect(draft.id).not.toBe(srcDraft.id);
    expect(lastPostEvent(dst.db, item!.id, 'comment')?.detail).toMatchObject({ draftId: draft.id });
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

  it('never double-counts spend: re-import, replace, and restore after delete', () => {
    seed(src.db);
    const file = viaJson(exportDb(src.db));
    recordEvent(dst.db, { type: 'claude.run', costUsd: 0.01 }); // unrelated history in the target
    importDb(dst.db, file);
    const total = 0.01 + 0.2 + 0.05;
    expect(spendSince(dst.db, new Date(0))).toBeCloseTo(total);

    importDb(dst.db, file, { onConflict: 'replace' }); // old repo events survive with repo_id NULL
    expect(spendSince(dst.db, new Date(0))).toBeCloseTo(total);

    deleteRepo(dst.db, findRepo(dst.db, 'o', 'r')!.id);
    importDb(dst.db, file);
    expect(spendSince(dst.db, new Date(0))).toBeCloseTo(total);
  });

  it('rejects foreign, newer, invalid or inconsistent files with readable errors', () => {
    seed(src.db);
    const good = viaJson(exportDb(src.db)) as Record<string, unknown> & { items: { repoId: number }[] };
    expect(() => importDb(dst.db, { hello: 1 })).toThrow(/Not an openCODE export/);
    expect(() => importDb(dst.db, { ...good, version: '1' })).toThrow(/invalid "version"/);
    expect(() => importDb(dst.db, { ...good, version: EXPORT_VERSION + 1 })).toThrow(/newer/);
    expect(() => importDb(dst.db, { ...good, repos: [{ id: 1 }] })).toThrow(ImportError);
    const broken = structuredClone(good);
    broken.items[0]!.repoId = 999;
    expect(() => importDb(dst.db, broken)).toThrow(/missing repo 999/);
    expect(listRepos(dst.db)).toEqual([]);
  });

  it('imports a version-3 file from before suggested notes: its notes are the user’s own', () => {
    seed(src.db);
    const file = viaJson(exportDb(src.db)) as { notes: Record<string, unknown>[] };
    const v3 = {
      ...file,
      version: 3,
      notes: file.notes
        .filter((n) => n.status === 'active')
        .map(({ status: _s, source: _o, analysisId: _a, ...n }) => n),
    };
    importDb(dst.db, v3);
    const notes = listNotes(dst.db, { repoId: listRepos(dst.db)[0]!.id, status: 'all' });
    expect(notes.map((n) => [n.body, n.status, n.source, n.analysisId])).toEqual([
      ['repo note', 'active', 'user', null],
      ['item note', 'active', 'user', null],
    ]);
  });

  it('keeps a suggestion linked to the run that made it, and rejects a link to another repo', () => {
    seed(src.db);
    seed(src.db, 'x', 'y');
    type F = ReturnType<typeof exportDb>;
    const file = viaJson(exportDb(src.db)) as F;
    importDb(dst.db, file);
    const [r1] = listRepos(dst.db);
    const s = listNotes(dst.db, { repoId: r1!.id, status: 'suggested' });
    expect(s).toHaveLength(1);
    expect(s[0]!.analysisId).not.toBeNull();
    const bad = structuredClone(file);
    const linked = bad.notes.find((n) => n.analysisId !== null)!;
    const other = bad.analyses.find(
      (a) => bad.items.find((i) => i.id === a.itemId)!.repoId !== linked.repoId,
    )!;
    linked.analysisId = other.id;
    const fresh = openDb(':memory:');
    try {
      expect(() => importDb(fresh.db, bad)).toThrow(/not in its repo/);
    } finally {
      fresh.close();
    }
  });

  it('imports a version-4 file from before analysis versions', () => {
    seed(src.db);
    const file = viaJson(exportDb(src.db)) as { analyses: Record<string, unknown>[] };
    const v4 = { ...file, version: 4, analyses: file.analyses.map(({ versions: _v, ...a }) => a) };
    importDb(dst.db, v4);
    const [item] = listItems(dst.db);
    expect(listAnalyses(dst.db, item!.id).map((a) => a.versions)).toEqual([[]]);
  });

  it('imports a version-5 file from before issue drafts', () => {
    seed(src.db);
    const file = viaJson(exportDb(src.db)) as { drafts: Record<string, unknown>[] };
    // Version 5 had no issue drafts, and no titles.
    const drafts = file.drafts.filter((d) => d.type !== 'issue').map(({ title: _t, ...d }) => d);
    const v5 = { ...file, version: 5, drafts };
    importDb(dst.db, v5);
    const [item] = listItems(dst.db);
    expect(listDrafts(dst.db, { itemId: item!.id }).map((d) => d.title)).toEqual([null]);
  });

  it('imports a version-2 file from before reproductions', () => {
    seed(src.db);
    const v2 = { ...(viaJson(exportDb(src.db)) as Record<string, unknown>), version: 2 };
    importDb(dst.db, v2);
    expect(listRepos(dst.db)).toHaveLength(1);
  });

  it('rejects duplicates and cross-links in hand-edited files before writing anything', () => {
    seed(src.db);
    seed(src.db, 'x', 'y');
    type F = ReturnType<typeof exportDb>;
    const good = viaJson(exportDb(src.db)) as F;
    const edit = (fn: (f: F) => void): F => {
      const f = structuredClone(good);
      fn(f);
      return f;
    };
    const cases: [F, RegExp][] = [
      [
        edit((f) => {
          f.repos[1]!.owner = 'O';
          f.repos[1]!.name = 'R';
        }),
        /duplicate repo o\/r/,
      ],
      [edit((f) => void (f.items[1]!.repoId = f.items[0]!.repoId)), /duplicate item/],
      [edit((f) => void (f.profiles[1]!.repoId = f.profiles[0]!.repoId)), /duplicate profile/],
      [edit((f) => void (f.drafts[0]!.analysisId = f.analyses[1]!.id)), /belongs to another item/],
      [edit((f) => void (f.events[0]!.itemId = f.items[1]!.id)), /is not in repo/],
    ];
    for (const [file, msg] of cases) expect(() => importDb(dst.db, file)).toThrow(msg);
    expect(listRepos(dst.db)).toEqual([]);
  });

  it('covers every table and exactly its columns (new tables/columns must update the export)', () => {
    const tables = Object.values(schema).filter((v): v is SQLiteTable => is(v, SQLiteTable));
    const shape = ExportFileSchema.shape;
    const byTable: Record<string, keyof typeof shape> = {
      repos: 'repos',
      repo_profiles: 'profiles',
      items: 'items',
      analyses: 'analyses',
      drafts: 'drafts',
      notes: 'notes',
      events: 'events',
    };
    for (const table of tables) {
      const name = getTableName(table);
      const key = byTable[name];
      expect(key, `table ${name} is not exported`).toBeDefined();
      const rowShape = (shape[key!] as unknown as { element: { shape: object } }).element.shape;
      expect([name, Object.keys(rowShape).sort()]).toEqual([
        name,
        Object.keys(getTableColumns(table)).sort(),
      ]);
    }
    expect(tables).toHaveLength(Object.keys(byTable).length);
  });
});
