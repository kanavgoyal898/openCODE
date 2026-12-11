import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { opencodePaths } from './paths.js';
import { DEFAULT_ALLOWED_DOMAINS } from './sandbox/policy.js';

/** Claude Code CLI model aliases (or full model ids) per pipeline tier. */
export const ModelsSchema = z.object({
  triage: z.string().min(1).default('haiku'),
  plan: z.string().min(1).default('sonnet'),
  deep: z.string().min(1).default('opus'),
});

const filterFields = {
  kinds: z.array(z.enum(['issue', 'pr'])).min(1),
  /** If non-empty, the item must carry at least one of these labels. */
  labels: z.array(z.string()),
  excludeLabels: z.array(z.string()),
  ignoreBots: z.boolean(),
  ignoreDraftPrs: z.boolean(),
  /** Case-insensitive substrings matched against title + body. */
  keywordsAllow: z.array(z.string()),
  keywordsDeny: z.array(z.string()),
};

/** Which issues/PRs a repo watch picks up (global defaults, fully populated). */
export const FiltersSchema = z.object({
  kinds: filterFields.kinds.default(['issue', 'pr']),
  labels: filterFields.labels.default([]),
  excludeLabels: filterFields.excludeLabels.default([]),
  ignoreBots: filterFields.ignoreBots.default(true),
  ignoreDraftPrs: filterFields.ignoreDraftPrs.default(true),
  keywordsAllow: filterFields.keywordsAllow.default([]),
  keywordsDeny: filterFields.keywordsDeny.default([]),
});

/**
 * Per-repo overrides: only keys the user set explicitly, with NO defaults, so changes to the
 * global defaults still reach every repo that didn't override that key.
 */
export const FilterOverridesSchema = z.object(filterFields).partial().strict();
export type FilterOverrides = z.infer<typeof FilterOverridesSchema>;
export type Filters = z.infer<typeof FiltersSchema>;

/** What runs automatically on new or updated items (ADR 0008). */
export const AUTO_ANALYSIS = ['off', 'triage', 'plan'] as const;
export type AutoAnalysis = (typeof AUTO_ANALYSIS)[number];

export const ConfigSchema = z.object({
  version: z.literal(1).default(1),
  pollIntervalSec: z.number().int().min(60).default(300),
  models: ModelsSchema.prefault({}),
  budget: z
    .object({
      /**
       * Hard cap on Claude spend per calendar day (local time), or `'off'` for no daily cap.
       * The per-run caps below always apply.
       */
      dailyUsd: z.union([z.number().positive(), z.literal('off')]).default(5),
      /** Passed to `claude --max-budget-usd` for every run. */
      perRunUsd: z.number().min(0.01, 'perRunUsd must be at least $0.01').default(1),
      /** Cap for one approved implementation run (they edit code and run tests, so cost more). */
      implementRunUsd: z.number().min(0.01, 'implementRunUsd must be at least $0.01').default(3),
    })
    .prefault({}),
  implement: z
    .object({
      /**
       * When openCODE's own checks fail after an implementation, resume Claude's session this many
       * times with the failures to fix them (0 turns it off). All rounds share one
       * `budget.implementRunUsd` cap.
       */
      fixRounds: z.number().int().min(0).max(5).default(2),
      /**
       * After implementing, a read-only Claude run reviews the diff (cap: `budget.perRunUsd`,
       * within what is left of `budget.implementRunUsd`). Must-fix findings get one fix round of
       * their own, on top of `fixRounds`.
       */
      selfReview: z.boolean().default(true),
    })
    .prefault({}),
  analysis: z
    .object({
      /**
       * What runs on new or updated items without you asking: nothing (`off`, the default: you
       * trigger triage and plans), a cheap triage, or triage then a plan for relevant items.
       */
      auto: z.enum(AUTO_ANALYSIS).default('off'),
      /** Deprecated: with `auto: plan`, stop after triage (same as `auto: triage`). */
      lazy: z.boolean().default(false),
      concurrency: z.number().int().min(1).max(8).default(2),
    })
    .prefault({}),
  notifications: z
    .object({
      /** OS notifications while no dashboard is open (old configs' `vscode` key is ignored). */
      os: z.boolean().default(true),
    })
    .prefault({}),
  defaultFilters: FiltersSchema.prefault({}),
  /** The OS sandbox for approved runs: reproductions, implementations and their checks (ADR 0014). */
  sandbox: z
    .object({
      /**
       * On by default. A run on a machine that can't sandbox is refused with the fix; turning
       * this off (`opencode config set sandbox.enabled off`) runs the repository's code as you.
       */
      enabled: z.preprocess((v) => (v === 'off' ? false : v === 'on' ? true : v), z.boolean()).default(true),
      /** The only hosts a sandboxed run can reach: package registries, for installing dependencies. */
      allowedDomains: z
        .array(
          z.string().regex(
            // Dot-separated labels; `*.` only in front of at least two labels (never `*.com`).
            /^(?:\*\.(?=[^.]+\.[^.]+))?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i,
            'a host name such as registry.npmjs.org, optionally starting with *. (e.g. *.example.org)',
          ),
        )
        .default([...DEFAULT_ALLOWED_DOMAINS]),
    })
    .prefault({}),
  /** The terminal dashboard's own settings, which it saves as the user changes them. */
  dashboard: z
    .object({
      /** The repos pane's width in columns, or `auto` to fit the repo names. Clamped to the terminal. */
      reposWidth: z.union([z.number().int().min(20).max(500), z.literal('auto')]).default('auto'),
    })
    .prefault({}),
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
