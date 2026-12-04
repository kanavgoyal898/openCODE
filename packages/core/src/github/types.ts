import { z } from 'zod';
import type { ITEM_KINDS, ITEM_STATES } from '../db/schema.js';

/** GitHub returned data we can't use (unexpected shape). Typed so UIs can show a clean message. */
export class GitHubDataError extends Error {
  override name = 'GitHubDataError';
}

/** Validate a GitHub payload, raising GitHubDataError (never a raw ZodError). */
export function parseGitHub<T>(schema: z.ZodType<T>, data: unknown, what: string): T {
  const r = schema.safeParse(data);
  if (!r.success)
    throw new GitHubDataError(`Unexpected GitHub response for ${what}: ${z.prettifyError(r.error)}`);
  return r.data;
}

/** The subset of GitHub's issue payload we rely on (validated; extra fields ignored). */
export const GhIssueSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  body: z.string().nullable().optional(),
  state: z.enum(['open', 'closed']),
  html_url: z.string(),
  comments: z.number().int().nonnegative().default(0),
  updated_at: z.string(),
  user: z.object({ login: z.string(), type: z.string().optional() }).nullable(),
  labels: z.array(z.union([z.string(), z.object({ name: z.string().nullable().optional() })])).default([]),
  draft: z.boolean().optional(),
  pull_request: z.object({ merged_at: z.string().nullable().optional() }).optional(),
});
export type GhIssue = z.infer<typeof GhIssueSchema>;

export const GhPullSchema = z.object({
  number: z.number().int().positive(),
  draft: z.boolean().optional(),
  merged_at: z.string().nullable().optional(),
  head: z.object({ sha: z.string() }),
});

/** Normalized issue/PR as stored in `items` (without DB-managed fields). */
export interface NormalizedItem {
  number: number;
  kind: (typeof ITEM_KINDS)[number];
  title: string;
  body: string;
  state: (typeof ITEM_STATES)[number];
  labels: string[];
  author: string | null;
  authorIsBot: boolean;
  htmlUrl: string;
  isDraft: boolean;
  headSha: string | null;
  commentsCount: number;
  ghUpdatedAt: Date;
}

export function normalizeIssue(raw: GhIssue): NormalizedItem {
  const isPr = raw.pull_request !== undefined;
  const merged = Boolean(raw.pull_request?.merged_at);
  const login = raw.user?.login ?? null;
  return {
    number: raw.number,
    kind: isPr ? 'pr' : 'issue',
    title: raw.title,
    body: raw.body ?? '',
    state: merged ? 'merged' : raw.state,
    labels: raw.labels
      .map((l) => (typeof l === 'string' ? l : (l.name ?? '')))
      .filter((l): l is string => l.length > 0),
    author: login,
    authorIsBot: raw.user?.type === 'Bot' || (login?.endsWith('[bot]') ?? false),
    htmlUrl: raw.html_url,
    isDraft: raw.draft ?? false,
    headSha: null,
    commentsCount: raw.comments,
    ghUpdatedAt: new Date(raw.updated_at),
  };
}
