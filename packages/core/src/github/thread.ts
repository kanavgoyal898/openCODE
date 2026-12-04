import { z } from 'zod';
import type { RequestFn } from './poller.js';

const GhCommentSchema = z.object({
  id: z.number(),
  body: z.string().nullable().optional(),
  created_at: z.string(),
  updated_at: z.string(),
  user: z.object({ login: z.string(), type: z.string().optional() }).nullable(),
  author_association: z.string().optional(),
});

export interface ThreadComment {
  id: number;
  author: string | null;
  authorIsBot: boolean;
  /** OWNER / MEMBER / COLLABORATOR / CONTRIBUTOR / NONE (helps weigh opinions). */
  association: string | null;
  body: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Fetch the conversation on an issue or PR (issue comments, oldest first), keeping the
 * `maxComments` most recent to bound prompt size.
 */
export async function fetchThread(
  request: RequestFn,
  owner: string,
  name: string,
  number: number,
  opts: { maxComments?: number; maxPages?: number } = {},
): Promise<ThreadComment[]> {
  const maxPages = opts.maxPages ?? 5;
  const all: ThreadComment[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const res = await request('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', {
      owner,
      repo: name,
      issue_number: number,
      per_page: 100,
      page,
    });
    const rows = z.array(GhCommentSchema).parse(res.data);
    for (const c of rows) {
      const login = c.user?.login ?? null;
      all.push({
        id: c.id,
        author: login,
        authorIsBot: c.user?.type === 'Bot' || (login?.endsWith('[bot]') ?? false),
        association: c.author_association ?? null,
        body: c.body ?? '',
        createdAt: c.created_at,
        updatedAt: c.updated_at,
      });
    }
    if (rows.length < 100) break;
  }
  const max = opts.maxComments ?? 40;
  return all.length > max ? all.slice(-max) : all;
}
