import { asc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { AUTO_ANALYSIS } from '../config.js';
import { FilterOverridesSchema } from '../config.js';
import type { Db } from '../db/client.js';
import { repos } from '../db/schema.js';
import { ConflictError, isConstraintError, must } from './errors.js';

export type Repo = typeof repos.$inferSelect;

const Segment = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9._-]+$/, 'only letters, digits, ".", "_" and "-"')
  .refine((s) => s !== '.' && s !== '..', 'invalid name');

const CheckCommand = z.string().max(2000);

export const RepoSettingsSchema = z
  .object({
    pollIntervalSec: z.number().int().min(60).optional(),
    models: z
      .object({ triage: z.string().min(1), plan: z.string().min(1), deep: z.string().min(1) })
      .partial()
      .optional(),
    auto: z.enum(AUTO_ANALYSIS).optional(),
    lazy: z.boolean().optional(),
    paused: z.boolean().optional(),
    /** Check commands that win over the profile's (`""` = don't run that check). */
    checks: z
      .object({ test: CheckCommand, lint: CheckCommand, setup: CheckCommand })
      .partial()
      .strict()
      .optional(),
  })
  .strict();

export const CreateRepoSchema = z.object({
  owner: Segment,
  name: Segment,
  filters: FilterOverridesSchema.default({}),
  settings: RepoSettingsSchema.default({}),
});
export type CreateRepo = z.input<typeof CreateRepoSchema>;

/** Same keys as `shape`, each optional and nullable (`null` = remove the override). */
function nullablePatch<T extends z.ZodRawShape>(shape: T) {
  const entries = Object.entries(shape).map(([k, v]) => [k, (v as z.ZodType).nullable().optional()]);
  return z
    .object(Object.fromEntries(entries) as { [K in keyof T]: z.ZodOptional<z.ZodNullable<T[K]>> })
    .strict();
}

/**
 * User-editable fields. `filters`/`settings` are merged key by key; a key set to `null` removes
 * the override so the global default applies again. `settings.models` merges per tier.
 */
export const UpdateRepoSchema = z
  .object({
    filters: nullablePatch(FilterOverridesSchema.shape),
    // `checks` merges per command, and a command set to `null` goes back to the profile's.
    settings: nullablePatch(RepoSettingsSchema.shape).extend({
      checks: z
        .object({
          test: CheckCommand.nullable(),
          lint: CheckCommand.nullable(),
          setup: CheckCommand.nullable(),
        })
        .partial()
        .strict()
        .nullable()
        .optional(),
    }),
  })
  .partial()
  .strict();
export type UpdateRepo = z.input<typeof UpdateRepoSchema>;

/** Poller-maintained fields (not user-editable). */
export const RepoPollStateSchema = z
  .object({
    defaultBranch: z.string().min(1).nullable(),
    etag: z.string().nullable(),
    lastPolledAt: z.date().nullable(),
  })
  .partial()
  .strict();
export type RepoPollState = z.input<typeof RepoPollStateSchema>;

/** Apply a merge-patch: `null` deletes a key, `undefined` leaves it, anything else replaces it. */
function mergePatch<T extends object>(current: T, patch: Record<string, unknown>, nested: string[] = []): T {
  const out: Record<string, unknown> = { ...(current as Record<string, unknown>) };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (v === null) delete out[k];
    else if (nested.includes(k) && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = mergePatch((out[k] as object | undefined) ?? {}, v as Record<string, unknown>);
    } else out[k] = v;
  }
  return out as T;
}

export function createRepo(db: Db, input: CreateRepo): Repo {
  const v = CreateRepoSchema.parse(input);
  const dup = () => new ConflictError(`${v.owner}/${v.name} is already watched`);
  if (findRepo(db, v.owner, v.name)) throw dup();
  try {
    return db.insert(repos).values(v).returning().get();
  } catch (err) {
    if (isConstraintError(err, 'UNIQUE')) throw dup(); // lost a race with a concurrent add
    throw err;
  }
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
  if (v.filters) set.filters = mergePatch(current.filters, v.filters);
  if (v.settings) set.settings = mergePatch(current.settings, v.settings, ['models', 'checks']);
  if (Object.keys(set).length === 0) return current;
  return db.update(repos).set(set).where(eq(repos.id, id)).returning().get();
}

export function setRepoPollState(db: Db, id: number, state: RepoPollState): Repo {
  const v = RepoPollStateSchema.parse(state);
  if (Object.keys(v).length === 0) return getRepo(db, id);
  return must(db.update(repos).set(v).where(eq(repos.id, id)).returning().get(), 'repo', id);
}

/** Deletes the repo and (via FK cascade) its profile, items, analyses, drafts and notes. */
export function deleteRepo(db: Db, id: number): Repo {
  return must(db.delete(repos).where(eq(repos.id, id)).returning().get(), 'repo', id);
}
