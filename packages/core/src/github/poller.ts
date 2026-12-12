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

/**
 * `polledAt` is what the next poll counts from (store it as `lastPolledAt`): normally the time the
 * poll started. When `truncated` updates were left unfetched, it is where the catch-up got to,
 * and `etag` is null so a 304 can't skip what is left.
 */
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
 * - If that hits `maxPages`, the updates it skipped are the oldest ones, so a second pass fetches
 *   them oldest first (`since` the cutoff) until it meets what the first pass fetched. If that
 *   hits the cap too, the next poll continues from where it got to (see `PollResult`).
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
  const parse = (data: unknown) =>
    parseGitHub(z.array(GhIssueSchema), data, `${input.owner}/${input.name} issues`).map(normalizeIssue);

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

    const pageItems = parse(res.data);
    const fresh = cutoff === null ? pageItems : pageItems.filter((i) => i.ghUpdatedAt.getTime() >= cutoff);
    items.push(...fresh);

    const reachedCutoff = fresh.length < pageItems.length;
    if (reachedCutoff || !hasNextPage(res.headers.link)) break;
    if (page === maxPages) truncated = true;
  }
  // The first poll imports open items only, as backlog; what it leaves out is picked up when it
  // changes. A later poll must not lose updates, so fetch the gap it left.
  if (!truncated || cutoff === null) return { status: 'ok', etag, items, polledAt, truncated };

  // Everything updated after `oldest` was fetched above (newest first).
  const oldest = items.at(-1)?.ghUpdatedAt.getTime();
  // Capped pages but nothing in them (GitHub lagging): keep the window for the next poll.
  const retry = {
    status: 'ok',
    etag: null,
    items,
    polledAt: new Date(cutoff + SINCE_OVERLAP_MS),
    truncated,
  } as const;
  if (oldest === undefined) return retry;
  const seen = new Set(items.map((i) => i.number));
  // Each request starts from the last update seen, not at the next page number: an item that
  // changes during the pass moves to the end, which shifts later items back across a page
  // boundary. It starts a second earlier because GitHub documents `since` as "updated after", so
  // the rest of that second would otherwise be skipped; `seen` drops the repeats. Only when that
  // doesn't move forward (one second fills a whole page) does the page number advance.
  let since = cutoff;
  let page = 1;
  for (let request_ = 0; request_ < maxPages; request_++) {
    const res = await request('GET /repos/{owner}/{repo}/issues', {
      ...params,
      direction: 'asc',
      since: new Date(since).toISOString(),
      page,
      headers: undefined,
    });
    const got = parse(res.data);
    for (const item of got) {
      if (item.ghUpdatedAt.getTime() > oldest)
        return { status: 'ok', etag, items, polledAt, truncated: false };
      if (!seen.has(item.number)) items.push(item);
      seen.add(item.number);
    }
    const last = got.at(-1)?.ghUpdatedAt.getTime();
    // An empty page with a next link (GitHub lagging): continue from what was fetched, or retry
    // the whole window when nothing was, rather than step past a second unread.
    if (last === undefined) {
      if (since === cutoff) return retry;
      break;
    }
    if (!hasNextPage(res.headers.link)) return { status: 'ok', etag, items, polledAt, truncated: false };
    if (last - 1000 > since) [since, page] = [last - 1000, 1];
    else page++;
  }
  // Still a gap: continue from `since` next time. GitHub's own timestamps need no clock-skew
  // overlap, so cancel it out. If one second filled every page, step past it (losing only the
  // rest of that second) rather than fetch it again on every poll.
  const next = since > cutoff ? since : since + 1000;
  return { status: 'ok', etag: null, items, polledAt: new Date(next + SINCE_OVERLAP_MS), truncated };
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
