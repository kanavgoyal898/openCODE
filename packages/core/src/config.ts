import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { opencodePaths } from './paths.js';

/** Claude Code CLI model aliases (or full model ids) per pipeline tier. */
export const ModelsSchema = z.object({
  triage: z.string().min(1).default('haiku'),
  plan: z.string().min(1).default('sonnet'),
  deep: z.string().min(1).default('opus'),
});

/** Which issues/PRs a repo watch picks up. Also stored per repo in the DB. */
export const FiltersSchema = z.object({
  kinds: z
    .array(z.enum(['issue', 'pr']))
    .min(1)
    .default(['issue', 'pr']),
  /** If non-empty, the item must carry at least one of these labels. */
  labels: z.array(z.string()).default([]),
  excludeLabels: z.array(z.string()).default([]),
  ignoreBots: z.boolean().default(true),
  ignoreDraftPrs: z.boolean().default(true),
  /** Case-insensitive substrings matched against title + body. */
  keywordsAllow: z.array(z.string()).default([]),
  keywordsDeny: z.array(z.string()).default([]),
});
export type Filters = z.infer<typeof FiltersSchema>;

export const ConfigSchema = z.object({
  version: z.literal(1).default(1),
  pollIntervalSec: z.number().int().min(60).default(300),
  models: ModelsSchema.prefault({}),
  budget: z
    .object({
      /** Hard cap on Claude spend per calendar day (local time). */
      dailyUsd: z.number().positive().default(5),
      /** Passed to `claude --max-budget-usd` for every run. */
      perRunUsd: z.number().positive().default(1),
    })
    .prefault({}),
  analysis: z
    .object({
      /** If true, deep plans run only when the user opens an item. */
      lazy: z.boolean().default(false),
      concurrency: z.number().int().min(1).max(8).default(2),
    })
    .prefault({}),
  notifications: z
    .object({
      os: z.boolean().default(true),
      vscode: z.boolean().default(true),
    })
    .prefault({}),
  defaultFilters: FiltersSchema.prefault({}),
});
export type Config = z.infer<typeof ConfigSchema>;

export class ConfigError extends Error {
  override name = 'ConfigError';
}

/** Defaults for every field. */
export function defaultConfig(): Config {
  return ConfigSchema.parse({});
}

/** Load and validate the config; a missing file yields defaults. */
export function loadConfig(path: string = opencodePaths().config): Config {
  if (!existsSync(path)) return defaultConfig();
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new ConfigError(`Invalid JSON in ${path}: ${(err as Error).message}`);
  }
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ConfigError(`Invalid config in ${path}:\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}

/** Validate and atomically write the config (mode 0600). */
export function saveConfig(config: Config, path: string = opencodePaths().config): Config {
  const valid = ConfigSchema.parse(config);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(valid, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, path);
  chmodSync(path, 0o600);
  return valid;
}
