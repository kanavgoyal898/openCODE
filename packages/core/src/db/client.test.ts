import { eq } from 'drizzle-orm';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDb, type DbHandle } from './client.js';
import { analyses, drafts, events, items, notes, repoProfiles, repos } from './schema.js';

let h: DbHandle;
afterEach(() => h?.close());

function seed(handle: DbHandle) {
  const repo = handle.db.insert(repos).values({ owner: 'octo', name: 'hello' }).returning().get();
  const item = handle.db
    .insert(items)
    .values({ repoId: repo.id, number: 1, kind: 'issue', title: 'Bug', labels: ['bug'] })
    .returning()
    .get();
  return { repo, item };
}

describe('openDb', () => {
  it('creates all tables and applies defaults', () => {
    h = openDb(':memory:');
    const { repo, item } = seed(h);
    expect(repo.filters).toEqual({});
    expect(repo.createdAt).toBeInstanceOf(Date);
    expect(item).toMatchObject({ status: 'new', state: 'open', starred: false, labels: ['bug'] });
    expect(h.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
  });

  it('is idempotent across reopen and uses WAL on disk', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'opencode-db-')), 'sub', 'opencode.db');
    h = openDb(path);
    seed(h);
    expect(h.sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
    h.close();
    h = openDb(path);
    expect(h.db.select().from(repos).all()).toHaveLength(1);
  });

  it('enforces case-insensitive unique owner/name and unique item numbers', () => {
    h = openDb(':memory:');
    const { repo } = seed(h);
    expect(() => h.db.insert(repos).values({ owner: 'OCTO', name: 'Hello' }).run()).toThrow(/UNIQUE/);
    expect(() =>
      h.db.insert(items).values({ repoId: repo.id, number: 1, kind: 'pr', title: 'dup' }).run(),
    ).toThrow(/UNIQUE/);
  });

  it('cascades repo deletion to all per-repo data but keeps the audit log', () => {
    h = openDb(':memory:');
    const { repo, item } = seed(h);
    h.db.insert(repoProfiles).values({ repoId: repo.id, commitSha: 'abc', profileMd: '# p' }).run();
    const a = h.db
      .insert(analyses)
      .values({ itemId: item.id, stage: 'plan', inputHash: 'h', output: { ok: true } })
      .returning()
      .get();
    h.db.insert(drafts).values({ itemId: item.id, analysisId: a.id, type: 'comment', body: 'hi' }).run();
    h.db.insert(notes).values({ repoId: repo.id, itemId: item.id, body: 'n' }).run();
    h.db.insert(events).values({ repoId: repo.id, itemId: item.id, type: 'claude.run', costUsd: 0.1 }).run();

    h.db.delete(repos).where(eq(repos.id, repo.id)).run();

    for (const t of [repoProfiles, items, analyses, drafts, notes]) {
      expect(h.db.select().from(t).all()).toHaveLength(0);
    }
    const [ev] = h.db.select().from(events).all();
    expect(ev).toMatchObject({ repoId: null, itemId: null, costUsd: 0.1 });
  });
});
