import { z } from 'zod';
import type { RequestFn } from './poller.js';
import { parseGitHub } from './types.js';

const User = z.object({ login: z.string(), type: z.string().optional() }).nullable();

const GhIssueCommentSchema = z.object({
  id: z.number(),
  body: z.string().nullable().optional(),
  created_at: z.string(),
  updated_at: z.string(),
  user: User,
  author_association: z.string().optional(),
});

const GhReviewCommentSchema = GhIssueCommentSchema.extend({
  path: z.string(),
  line: z.number().nullable().optional(),
  original_line: z.number().nullable().optional(),
});

const GhReviewSchema = z.object({
  id: z.number(),
  body: z.string().nullable().optional(),
  state: z.string(),
  submitted_at: z.string().nullable().optional(),
  user: User,
  author_association: z.string().optional(),
});

export type ThreadCommentKind = 'comment' | 'review' | 'review_comment';

export interface ThreadComment {
  /** Unique across kinds, e.g. `comment:123`, `review:45`, `review_comment:67`. */
  key: string;
  kind: ThreadCommentKind;
  author: string | null;
  authorIsBot: boolean;
  /** OWNER / MEMBER / COLLABORATOR / CONTRIBUTOR / NONE (helps weigh opinions). */
  association: string | null;
  body: string;
  createdAt: string;
  updatedAt: string;
  /** Review comments: file and line; reviews: APPROVED / CHANGES_REQUESTED / COMMENTED. */
  path?: string;
  line?: number | null;
  reviewState?: string;
}

function lastPageFromLink(link: unknown): number | null {
  if (typeof link !== 'string') return null;
  const m = /[?&]page=(\d+)[^>]*>;\s*rel="last"/.exec(link);
  return m ? Number(m[1]) : null;
}

/**
 * Fetch the NEWEST `max` rows of an ascending, paginated GitHub list: read page 1 to learn the
 * last page from the Link header, then walk backwards from the end. Cost: ≤ 1 + ceil(max/100) calls.
 */
export async function fetchNewest(
  request: RequestFn,
  route: string,
  params: Record<string, unknown>,
  max: number,
): Promise<unknown> {
  const perPage = 100;
  const first = await request(route, { ...params, per_page: perPage, page: 1 });
  if (!Array.isArray(first.data)) return first.data; // let the schema reject it with a typed error
  const firstRows: unknown[] = first.data;
  const last = lastPageFromLink(first.headers.link);
  if (!last || last <= 1) return firstRows.slice(-max);

  const pages: unknown[][] = [];
  let count = 0;
  for (let page = last; page >= 1 && count < max; page--) {
    const rows =
      page === 1
        ? firstRows
        : await request(route, { ...params, per_page: perPage, page }).then((r) => r.data);
    const arr = Array.isArray(rows) ? rows : [rows];
    pages.unshift(arr);
    count += arr.length;
  }
  return pages.flat().slice(-max);
}

const botish = (u: z.infer<typeof User>) => u?.type === 'Bot' || (u?.login.endsWith('[bot]') ?? false);

/** How many of the newest comments of each kind `fetchThread` reads by default. */
export const THREAD_MAX_COMMENTS = 40;

/**
 * The conversation on an issue or PR, oldest first, limited to the `maxComments` most recent
 * entries. For PRs this includes reviews and inline review comments, not just the issue tab.
 */
export async function fetchThread(
  request: RequestFn,
  owner: string,
  name: string,
  number: number,
  opts: { kind?: 'issue' | 'pr'; maxComments?: number } = {},
): Promise<ThreadComment[]> {
  return (await readThread(request, owner, name, number, opts)).comments;
}

/**
 * `fetchThread`, and how many issue comments the item has (GitHub's `comments` count) when the
 * issue-comment list was read whole, else null: the merged thread's cap can't tell.
 */
export async function readThread(
  request: RequestFn,
  owner: string,
  name: string,
  number: number,
  opts: { kind?: 'issue' | 'pr'; maxComments?: number } = {},
): Promise<{ comments: ThreadComment[]; issueComments: number | null }> {
  const max = opts.maxComments ?? THREAD_MAX_COMMENTS;
  const where = `${owner}/${name}#${number}`;
  const base = { owner, repo: name };

  const issueRows = await fetchNewest(
    request,
    'GET /repos/{owner}/{repo}/issues/{issue_number}/comments',
    { ...base, issue_number: number },
    max,
  );
  const issueComments = parseGitHub(z.array(GhIssueCommentSchema), issueRows, `${where} comments`);
  // Fewer than asked for: the list is whole, so its length is the item's issue-comment count.
  const whole = issueComments.length < max ? issueComments.length : null;
  const out: ThreadComment[] = issueComments.map((c) => ({
    key: `comment:${c.id}`,
    kind: 'comment' as const,
    author: c.user?.login ?? null,
    authorIsBot: botish(c.user),
    association: c.author_association ?? null,
    body: c.body ?? '',
    createdAt: c.created_at,
    updatedAt: c.updated_at,
  }));

  if (opts.kind === 'pr') {
    const [reviewRows, reviewCommentRows] = await Promise.all([
      fetchNewest(
        request,
        'GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews',
        { ...base, pull_number: number },
        max,
      ),
      fetchNewest(
        request,
        'GET /repos/{owner}/{repo}/pulls/{pull_number}/comments',
        { ...base, pull_number: number },
        max,
      ),
    ]);
    for (const r of parseGitHub(z.array(GhReviewSchema), reviewRows, `${where} reviews`)) {
      // Empty "COMMENTED" reviews are just containers for inline comments.
      if (!r.body && r.state === 'COMMENTED') continue;
      const at = r.submitted_at ?? '';
      out.push({
        key: `review:${r.id}`,
        kind: 'review',
        author: r.user?.login ?? null,
        authorIsBot: botish(r.user),
        association: r.author_association ?? null,
        body: r.body ?? '',
        createdAt: at,
        updatedAt: at,
        reviewState: r.state,
      });
    }
    for (const c of parseGitHub(
      z.array(GhReviewCommentSchema),
      reviewCommentRows,
      `${where} review comments`,
    )) {
      out.push({
        key: `review_comment:${c.id}`,
        kind: 'review_comment',
        author: c.user?.login ?? null,
        authorIsBot: botish(c.user),
        association: c.author_association ?? null,
        body: c.body ?? '',
        createdAt: c.created_at,
        updatedAt: c.updated_at,
        path: c.path,
        line: c.line ?? c.original_line ?? null,
      });
    }
  }

  out.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
  return { comments: out.slice(-max), issueComments: whole };
}
