import { sql } from 'drizzle-orm';
import { index, integer, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import type { FilterOverrides } from '../config.js';

const now = () => new Date();
const timestamps = {
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().$defaultFn(now),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull().$defaultFn(now).$onUpdateFn(now),
};

export const ITEM_KINDS = ['issue', 'pr'] as const;
export const ITEM_STATES = ['open', 'closed', 'merged'] as const;
export const ITEM_STATUSES = [
  /** Already open when the repo was added: never auto-analysed (saves credits); analyse on demand. */
  'backlog',
  'new',
  'triaged',
  'analyzed',
  'approved',
  'implementing',
  'done',
  'ignored',
] as const;
export const ANALYSIS_STAGES = ['triage', 'plan', 'refine', 'implement', 'self-review', 'reproduce'] as const;
/** `issue`: a new issue Claude proposed for the watched repo; filed only when the user approves (ADR 0013). */
export const DRAFT_TYPES = ['comment', 'review', 'pr', 'issue'] as const;
export const DRAFT_STATUSES = ['draft', 'posted', 'discarded'] as const;

/** Shell commands for a repo's checks, as the profile found them (null = unknown). */
export interface ProfileCommands {
  install: string | null;
  build: string | null;
  test: string | null;
  lint: string | null;
}

/** Per-repo overrides of global config. Absent keys fall back to config.json. */
export interface RepoSettings {
  pollIntervalSec?: number;
  models?: { triage?: string; plan?: string; deep?: string };
  /** What runs automatically on new or updated items (overrides `analysis.auto`). */
  auto?: 'off' | 'triage' | 'plan';
  /** Deprecated: with `auto: plan`, stop after triage. */
  lazy?: boolean;
  paused?: boolean;
  /**
   * The user's check commands, which win over the profile's. `""` turns a check off; an absent
   * key uses the profile's command.
   */
  checks?: { test?: string; lint?: string; setup?: string };
}

export const repos = sqliteTable(
  'repos',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    owner: text('owner').notNull(),
    name: text('name').notNull(),
    defaultBranch: text('default_branch'),
    filters: text('filters', { mode: 'json' }).$type<FilterOverrides>().notNull().default({}),
    settings: text('settings', { mode: 'json' }).$type<RepoSettings>().notNull().default({}),
    /** ETag of the last issues listing, for conditional requests. */
    etag: text('etag'),
    lastPolledAt: integer('last_polled_at', { mode: 'timestamp_ms' }),
    ...timestamps,
  },
  (t) => [uniqueIndex('repos_owner_name_uq').on(sql`lower(${t.owner})`, sql`lower(${t.name})`)],
);

/** The cached "knowledge" about a repo, built once and refreshed incrementally. One per repo. */
export const repoProfiles = sqliteTable('repo_profiles', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  repoId: integer('repo_id')
    .notNull()
    .unique()
    .references(() => repos.id, { onDelete: 'cascade' }),
  commitSha: text('commit_sha').notNull(),
  profileMd: text('profile_md').notNull(),
  /** The commands Claude found (install/build/test/lint), used to run checks; null on older rows. */
  commands: text('commands', { mode: 'json' }).$type<ProfileCommands>(),
  /** Set when the user edited the profile; auto-refresh must not overwrite it silently. */
  userEdited: integer('user_edited', { mode: 'boolean' }).notNull().default(false),
  /** Bumped on every change; part of analysis input hashes. */
  revision: integer('revision').notNull().default(1),
  claudeSessionId: text('claude_session_id'),
  model: text('model'),
  costUsd: real('cost_usd').notNull().default(0),
  ...timestamps,
});

export const items = sqliteTable(
  'items',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    repoId: integer('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    number: integer('number').notNull(),
    kind: text('kind', { enum: ITEM_KINDS }).notNull(),
    title: text('title').notNull(),
    body: text('body').notNull().default(''),
    bodyHash: text('body_hash'),
    state: text('state', { enum: ITEM_STATES }).notNull().default('open'),
    labels: text('labels', { mode: 'json' }).$type<string[]>().notNull().default([]),
    author: text('author'),
    /** GitHub `user.type === 'Bot'` or a `[bot]` login, so the free bot filter works from the DB. */
    authorIsBot: integer('author_is_bot', { mode: 'boolean' }).notNull().default(false),
    htmlUrl: text('html_url'),
    isDraft: integer('is_draft', { mode: 'boolean' }).notNull().default(false),
    headSha: text('head_sha'),
    commentsCount: integer('comments_count').notNull().default(0),
    ghUpdatedAt: integer('gh_updated_at', { mode: 'timestamp_ms' }),
    status: text('status', { enum: ITEM_STATUSES }).notNull().default('new'),
    starred: integer('starred', { mode: 'boolean' }).notNull().default(false),
    seen: integer('seen', { mode: 'boolean' }).notNull().default(false),
    /**
     * Set when the daemon queues automatic processing for this item, cleared when it finishes.
     * Durable work marker: a restart resumes exactly these items, never anything else.
     */
    queuedAt: integer('queued_at', { mode: 'timestamp_ms' }),
    ...timestamps,
  },
  (t) => [uniqueIndex('items_repo_number_uq').on(t.repoId, t.number), index('items_status_idx').on(t.status)],
);

/** A text an analysis had before it was edited: Claude's (`userEdited: false`) or the user's. */
export interface AnalysisVersion {
  outputMd: string | null;
  userEdited: boolean;
  savedAt: string;
}

/** Cached Claude output. Looked up by (item, stage, input_hash) before any Claude call. */
export const analyses = sqliteTable(
  'analyses',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    itemId: integer('item_id')
      .notNull()
      .references(() => items.id, { onDelete: 'cascade' }),
    stage: text('stage', { enum: ANALYSIS_STAGES }).notNull(),
    inputHash: text('input_hash').notNull(),
    model: text('model'),
    output: text('output', { mode: 'json' }).$type<unknown>().notNull(),
    /** Rendered Markdown (plan.md); user edits are stored here. */
    outputMd: text('output_md'),
    userEdited: integer('user_edited', { mode: 'boolean' }).notNull().default(false),
    /** Earlier texts, oldest first, so an edit can be reverted (`revertAnalysisEdit`). */
    versions: text('versions', { mode: 'json' }).$type<AnalysisVersion[]>().notNull().default([]),
    claudeSessionId: text('claude_session_id'),
    costUsd: real('cost_usd').notNull().default(0),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    createdAt: timestamps.createdAt,
  },
  (t) => [index('analyses_lookup_idx').on(t.itemId, t.stage, t.inputHash)],
);

export const drafts = sqliteTable(
  'drafts',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    itemId: integer('item_id')
      .notNull()
      .references(() => items.id, { onDelete: 'cascade' }),
    analysisId: integer('analysis_id').references(() => analyses.id, { onDelete: 'set null' }),
    type: text('type', { enum: DRAFT_TYPES }).notNull(),
    /** Issue drafts only: the new issue's title. */
    title: text('title'),
    body: text('body').notNull(),
    /** Set when the user edited the body; re-plans never replace such a draft. */
    userEdited: integer('user_edited', { mode: 'boolean' }).notNull().default(false),
    status: text('status', { enum: DRAFT_STATUSES }).notNull().default('draft'),
    githubUrl: text('github_url'),
    postedAt: integer('posted_at', { mode: 'timestamp_ms' }),
    ...timestamps,
  },
  (t) => [index('drafts_item_idx').on(t.itemId)],
);

/** `active` notes go into prompts; Claude's `suggested` ones wait for the user (ADR 0009). */
export const NOTE_STATUSES = ['active', 'suggested', 'dismissed'] as const;
export const NOTE_SOURCES = ['user', 'claude'] as const;

/** Notes on a repo or a specific item; the active ones are injected into prompts. */
export const notes = sqliteTable(
  'notes',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    repoId: integer('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    itemId: integer('item_id').references(() => items.id, { onDelete: 'cascade' }),
    body: text('body').notNull(),
    status: text('status', { enum: NOTE_STATUSES }).notNull().default('active'),
    source: text('source', { enum: NOTE_SOURCES }).notNull().default('user'),
    /** The run that suggested it (Claude's notes only). */
    analysisId: integer('analysis_id').references(() => analyses.id, { onDelete: 'set null' }),
    ...timestamps,
  },
  (t) => [index('notes_repo_idx').on(t.repoId)],
);

/** Append-only audit log: GitHub writes, Claude runs (with cost), approvals. */
export const events = sqliteTable(
  'events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    repoId: integer('repo_id').references(() => repos.id, { onDelete: 'set null' }),
    itemId: integer('item_id').references(() => items.id, { onDelete: 'set null' }),
    type: text('type').notNull(),
    detail: text('detail', { mode: 'json' }).$type<Record<string, unknown>>().notNull().default({}),
    costUsd: real('cost_usd').notNull().default(0),
    createdAt: timestamps.createdAt,
  },
  (t) => [index('events_created_idx').on(t.createdAt), index('events_type_idx').on(t.type)],
);
