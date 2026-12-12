import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { openDb, type DbHandle } from '../db/client.js';
import { repos } from '../db/schema.js';
import { recordEvent, spendSince } from './events.js';
import {
  deleteProfile,
  getProfile,
  ProfileConflictError,
  saveGeneratedProfile,
  updateProfileByUser,
} from './profiles.js';

let h: DbHandle;
afterEach(() => h?.close());
const gen = (repoId: number, over: Partial<Parameters<typeof saveGeneratedProfile>[1]> = {}) => ({
  repoId,
  commitSha: 'a',
  profileMd: '# v1',
  claudeSessionId: 's',
  model: 'sonnet',
  costUsd: 0.1,
  ...over,
});

function setup() {
  h = openDb(':memory:');
  return h.db.insert(repos).values({ owner: 'o', name: 'r' }).returning().get().id;
}

describe('profiles store', () => {
  it('creates, then updates with revision bump and accumulated cost', () => {
    const id = setup();
    expect(saveGeneratedProfile(h.db, gen(id))).toMatchObject({
      revision: 1,
      costUsd: 0.1,
      userEdited: false,
    });
    const p = saveGeneratedProfile(h.db, gen(id, { commitSha: 'b', profileMd: '# v2', costUsd: 0.05 }));
    expect(p).toMatchObject({ revision: 2, commitSha: 'b', profileMd: '# v2' });
    expect(p.costUsd).toBeCloseTo(0.15);
  });

  it('protects user edits unless forced', () => {
    const id = setup();
    saveGeneratedProfile(h.db, gen(id));
    expect(updateProfileByUser(h.db, id, '# mine')).toMatchObject({ userEdited: true, revision: 2 });
    expect(() => saveGeneratedProfile(h.db, gen(id, { profileMd: '# bot' }))).toThrow(ProfileConflictError);
    expect(getProfile(h.db, id)?.profileMd).toBe('# mine');
    expect(saveGeneratedProfile(h.db, gen(id, { profileMd: '# bot' }), { force: true })).toMatchObject({
      profileMd: '# bot',
      userEdited: false,
      revision: 3,
    });
  });

  it('deletes and reports missing rows', () => {
    const id = setup();
    expect(() => updateProfileByUser(h.db, id, 'x')).toThrow(/No profile/);
    saveGeneratedProfile(h.db, gen(id));
    expect(deleteProfile(h.db, id)).toBe(true);
    expect(deleteProfile(h.db, id)).toBe(false);
  });
});

describe('events store', () => {
  it('sums spend since a point in time', () => {
    setup();
    const before = new Date(Date.now() - 1000);
    recordEvent(h.db, { type: 'claude.run', costUsd: 0.2 });
    recordEvent(h.db, { type: 'claude.run_failed', costUsd: 0.05 });
    recordEvent(h.db, { type: 'profile.user_edited' });
    expect(spendSince(h.db, before)).toBeCloseTo(0.25);
    expect(spendSince(h.db, new Date(Date.now() + 60_000))).toBe(0);
  });

  it('keeps the spend of a run whose repo or item was deleted while Claude worked', () => {
    const repoId = setup();
    const before = new Date(Date.now() - 1000);
    h.db.delete(repos).where(eq(repos.id, repoId)).run();
    const e = recordEvent(h.db, { type: 'claude.run', repoId, itemId: 999, costUsd: 0.3 });
    expect(e).toMatchObject({ repoId: null, itemId: null, costUsd: 0.3 });
    expect(spendSince(h.db, before)).toBeCloseTo(0.3);
  });
});
