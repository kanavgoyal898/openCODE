import { z } from 'zod';
import { GhIssueSchema, GhPullSchema, normalizeIssue, parseGitHub, type NormalizedItem } from './types.js';

/** Minimal slice of Octokit we depend on, so tests can inject a fake. */
export interface RequestFn {
  (
    route: string,
    params: Record<string, unknown>,
  ): Promise<{ status: number; headers: Record<string, string | number | undefined>; data: unknown }>;
}

export interface PollInput {
  owner: string;
  name: string;
  /** ETag from the previous first-page response. */
  etag?: string | null;
  /** Last successful poll; omitted on the very first poll. */
  lastPolledAt?: Date | null;
  /** Safety cap on pages fetched per poll (100 items/page). */
  maxPages?: number;
}

export type PollResult =
  | { status: 'not-modified'; polledAt: Date }
  | { status: 'ok'; etag: string | null; items: NormalizedItem[]; polledAt: Date; truncated: boolean };

/** Re-fetch a little before `lastPolledAt` so clock skew never drops an update. */
export const SINCE_OVERLAP_MS = 2 * 60 * 1000;

function isNotModified(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { status?: unknown }).status === 304;
}

function hasNextPage(link: string | number | undefined): boolean {
  return typeof link === 'string' && /rel="next"/.test(link);
}

/**
 * Poll one repository for issues and PRs updated since the last poll.
 *
 * - First poll: open items only (don't import the whole closed history).
 * - Later polls: `state=all`, sorted by `updated` desc, with a **fixed URL** (no `since`) so the
 *   page-1 ETag stays valid until something changes; a 304 costs no rate limit. Items older than
 *   `lastPolledAt - SINCE_OVERLAP_MS` are cut client-side and pagination stops at the first one.
 */
export async function pollRepo(request: RequestFn, input: PollInput): Promise<PollResult> {
  const polledAt = new Date();
  const maxPages = input.maxPages ?? 5;
  const cutoff = input.lastPolledAt ? input.lastPolledAt.getTime() - SINCE_OVERLAP_MS : null;
  const params: Record<string, unknown> = {
    owner: input.owner,
    repo: input.name,
    state: cutoff === null ? 'open' : 'all',
    sort: 'updated',
    direction: 'desc',
    per_page: 100,
  };

  const items: NormalizedItem[] = [];
  let etag: string | null = null;
  let truncated = false;

  for (let page = 1; page <= maxPages; page++) {
    const headers = page === 1 && input.etag ? { 'if-none-match': input.etag } : undefined;
    let res;
    try {
      res = await request('GET /repos/{owner}/{repo}/issues', { ...params, page, headers });
    } catch (err) {
      if (page === 1 && isNotModified(err)) return { status: 'not-modified', polledAt };
      throw err;
    }
    if (page === 1 && res.status === 304) return { status: 'not-modified', polledAt };
    if (page === 1) etag = typeof res.headers.etag === 'string' ? res.headers.etag : null;

    const pageItems = parseGitHub(
      z.array(GhIssueSchema),
      res.data,
      `${input.owner}/${input.name} issues`,
    ).map(normalizeIssue);
    const fresh = cutoff === null ? pageItems : pageItems.filter((i) => i.ghUpdatedAt.getTime() >= cutoff);
    items.push(...fresh);

    const reachedCutoff = fresh.length < pageItems.length;
    if (reachedCutoff || !hasNextPage(res.headers.link)) break;
    if (page === maxPages) truncated = true;
  }
  return { status: 'ok', etag, items, polledAt, truncated };
}

/** Fill PR-only fields (head SHA, draft flag, merged state) that the issues API omits. */
export async function enrichPullRequest(
  request: RequestFn,
  owner: string,
  name: string,
  item: NormalizedItem,
): Promise<NormalizedItem> {
  if (item.kind !== 'pr') return item;
  const res = await request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
    owner,
    repo: name,
    pull_number: item.number,
  });
  const pr = parseGitHub(GhPullSchema, res.data, `${owner}/${name}#${item.number}`);
  return {
    ...item,
    headSha: pr.head.sha,
    isDraft: pr.draft ?? false,
    state: pr.merged_at ? 'merged' : item.state,
  };
}
