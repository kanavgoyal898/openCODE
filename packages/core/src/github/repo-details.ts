import { z } from 'zod';
import type { RequestFn } from './poller.js';
import { parseGitHub } from './types.js';

/** What the dashboard shows about a watched repository (read-only; nothing is stored). */
export interface RepoDetails {
  description: string | null;
  stars: number;
  forks: number;
  watchers: number;
  /** Open issues and PRs together, as GitHub counts them. */
  openIssues: number;
  language: string | null;
  license: string | null;
  topics: string[];
  archived: boolean;
  pushedAt: string | null;
  htmlUrl: string;
  /** Null when GitHub won't count them (very large repos) or the list is empty. */
  contributors: number | null;
}

const GhRepoDetailsSchema = z.object({
  description: z.string().nullable().optional(),
  stargazers_count: z.number().int().nonnegative(),
  forks_count: z.number().int().nonnegative(),
  subscribers_count: z.number().int().nonnegative().optional(),
  open_issues_count: z.number().int().nonnegative(),
  language: z.string().nullable().optional(),
  license: z.object({ spdx_id: z.string().nullable().optional() }).nullable().optional(),
  topics: z.array(z.string()).optional(),
  archived: z.boolean().optional(),
  pushed_at: z.string().nullable().optional(),
  html_url: z.string(),
});

/** The page number of `rel="last"` in a GitHub `Link` header, if there is one. */
export function lastPage(link: unknown): number | null {
  if (typeof link !== 'string') return null;
  for (const part of link.split(',')) {
    if (!/rel="last"/.test(part)) continue;
    const m = /[?&]page=(\d+)/.exec(part);
    if (m) return Number(m[1]);
  }
  return null;
}

/**
 * A repository's description and counts. Contributors come from one page of one: the `Link`
 * header's last page is the count. GitHub answers 204 for an empty list and 403 when a repo has
 * too many contributors to list; both give `null`, never an error.
 */
export async function fetchRepoDetails(
  request: RequestFn,
  owner: string,
  name: string,
): Promise<RepoDetails> {
  const where = `${owner}/${name}`;
  const res = await request('GET /repos/{owner}/{repo}', { owner, repo: name });
  const r = parseGitHub(GhRepoDetailsSchema, res.data, where);
  let contributors: number | null = null;
  try {
    const c = await request('GET /repos/{owner}/{repo}/contributors', {
      owner,
      repo: name,
      per_page: 1,
      anon: '1',
    });
    if (c.status === 200) {
      contributors = lastPage(c.headers.link) ?? (Array.isArray(c.data) ? c.data.length : null);
    }
  } catch (err) {
    const status = (err as { status?: unknown }).status;
    if (status !== 403 && status !== 404) throw err;
  }
  return {
    description: r.description ?? null,
    stars: r.stargazers_count,
    forks: r.forks_count,
    watchers: r.subscribers_count ?? 0,
    openIssues: r.open_issues_count,
    language: r.language ?? null,
    license: r.license?.spdx_id && r.license.spdx_id !== 'NOASSERTION' ? r.license.spdx_id : null,
    topics: r.topics ?? [],
    archived: r.archived ?? false,
    pushedAt: r.pushed_at ?? null,
    htmlUrl: r.html_url,
    contributors,
  };
}
