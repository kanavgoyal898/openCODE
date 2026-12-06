import { eq, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { repoProfiles, type ProfileCommands } from '../db/schema.js';

export type RepoProfile = typeof repoProfiles.$inferSelect;

export class ProfileConflictError extends Error {
  override name = 'ProfileConflictError';
}

export function getProfile(db: Db, repoId: number): RepoProfile | undefined {
  return db.select().from(repoProfiles).where(eq(repoProfiles.repoId, repoId)).get();
}

export interface GeneratedProfile {
  repoId: number;
  commitSha: string;
  profileMd: string;
  commands: ProfileCommands | null;
  claudeSessionId: string | null;
  model: string;
  costUsd: number;
}

/**
 * Save a Claude-generated profile. Refuses to overwrite a user-edited profile unless
 * `force` (AGENTS.md §6: user edits are authoritative). Bumps `revision` on every change.
 */
export function saveGeneratedProfile(
  db: Db,
  p: GeneratedProfile,
  opts: { force?: boolean } = {},
): RepoProfile {
  return db.transaction((tx) => {
    const existing = tx.select().from(repoProfiles).where(eq(repoProfiles.repoId, p.repoId)).get();
    if (existing?.userEdited && !opts.force) {
      throw new ProfileConflictError(
        `Profile for repo ${p.repoId} was edited by the user; use force to replace it.`,
      );
    }
    if (!existing) {
      return tx
        .insert(repoProfiles)
        .values({ ...p, userEdited: false, revision: 1 })
        .returning()
        .get();
    }
    return tx
      .update(repoProfiles)
      .set({
        commitSha: p.commitSha,
        profileMd: p.profileMd,
        commands: p.commands,
        claudeSessionId: p.claudeSessionId,
        model: p.model,
        // Lifetime spend on this profile, so the user can see what it cost.
        costUsd: sql`${repoProfiles.costUsd} + ${p.costUsd}`,
        userEdited: false,
        revision: sql`${repoProfiles.revision} + 1`,
      })
      .where(eq(repoProfiles.repoId, p.repoId))
      .returning()
      .get();
  });
}

/** User edit (e.g. saved from `opencode profile edit`). Marks the profile authoritative and bumps the revision. */
export function updateProfileByUser(db: Db, repoId: number, profileMd: string): RepoProfile {
  const row = db
    .update(repoProfiles)
    .set({ profileMd, userEdited: true, revision: sql`${repoProfiles.revision} + 1` })
    .where(eq(repoProfiles.repoId, repoId))
    .returning()
    .get();
  if (!row) throw new Error(`No profile for repo ${repoId}`);
  return row;
}

export function deleteProfile(db: Db, repoId: number): boolean {
  return db.delete(repoProfiles).where(eq(repoProfiles.repoId, repoId)).run().changes > 0;
}
