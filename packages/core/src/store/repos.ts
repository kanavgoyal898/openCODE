import { asc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { FilterOverridesSchema } from '../config.js';
import type { Db } from '../db/client.js';
import { repos } from '../db/schema.js';
import { ConflictError, must } from './errors.js';

export type Repo = typeof repos.$inferSelect;

const Segment = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9._-]+$/, 'only letters, digits, ".", "_" and "-"')
  .refine((s) => s !== '.' && s !== '..', 'invalid name');

export const RepoSettingsSchema = z
  .object({
    pollIntervalSec: z.number().int().min(60).optional(),
    models: z
      .object({ triage: z.string().min(1), plan: z.string().min(1), deep: z.string().min(1) })
      .partial()
      .optional(),
    lazy: z.boolean().optional(),
    paused: z.boolean().optional(),
  })
  .strict();

export const CreateRepoSchema = z.object({
  owner: Segment,
  name: Segment,
  filters: FilterOverridesSchema.default({}),
  settings: RepoSettingsSchema.default({}),
});
export type CreateRepo = z.input<typeof CreateRepoSchema>;

/** User-editable fields. `filters`/`settings` are merged key by key; `null` removes a key. */
export const UpdateRepoSchema = z
  .object({
    filters: FilterOverridesSchema,
    settings: RepoSettingsSchema,
  })
  .partial()
  .strict();
export type UpdateRepo = z.input<typeof UpdateRepoSchema>;

/** Poller-maintained fields (not user-editable). */
export interface RepoPollState {
  defaultBranch?: string | null;
  etag?: string | null;
  lastPolledAt?: Date | null;
}

export function createRepo(db: Db, input: CreateRepo): Repo {
  const v = CreateRepoSchema.parse(input);
  if (findRepo(db, v.owner, v.name)) throw new ConflictError(`${v.owner}/${v.name} is already watched`);
  return db.insert(repos).values(v).returning().get();
}

export function getRepo(db: Db, id: number): Repo {
  return must(db.select().from(repos).where(eq(repos.id, id)).get(), 'repo', id);
}

/** Case-insensitive lookup (GitHub names are case-insensitive). */
export function findRepo(db: Db, owner: string, name: string): Repo | undefined {
  return db
    .select()
    .from(repos)
    .where(sql`lower(${repos.owner}) = lower(${owner}) and lower(${repos.name}) = lower(${name})`)
    .get();
}

export function listRepos(db: Db): Repo[] {
  return db.select().from(repos).orderBy(asc(repos.owner), asc(repos.name)).all();
}

export function updateRepo(db: Db, id: number, patch: UpdateRepo): Repo {
  const v = UpdateRepoSchema.parse(patch);
  const current = getRepo(db, id);
  const set: Partial<typeof repos.$inferInsert> = {};
  if (v.filters) set.filters = { ...current.filters, ...v.filters };
  if (v.settings) set.settings = { ...current.settings, ...v.settings };
  if (Object.keys(set).length === 0) return current;
  return db.update(repos).set(set).where(eq(repos.id, id)).returning().get();
}

export function setRepoPollState(db: Db, id: number, state: RepoPollState): Repo {
  return must(db.update(repos).set(state).where(eq(repos.id, id)).returning().get(), 'repo', id);
}

/** Deletes the repo and (via FK cascade) its profile, items, analyses, drafts and notes. */
export function deleteRepo(db: Db, id: number): Repo {
  return must(db.delete(repos).where(eq(repos.id, id)).returning().get(), 'repo', id);
}
