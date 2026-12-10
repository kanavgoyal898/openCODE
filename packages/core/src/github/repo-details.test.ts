import { describe, expect, it } from 'vitest';
import type { RequestFn } from './poller.js';
import { fetchRepoDetails, lastPage } from './repo-details.js';
import { GitHubDataError } from './types.js';

const repo = {
  description: 'A tool',
  stargazers_count: 1234,
  forks_count: 56,
  subscribers_count: 7,
  open_issues_count: 8,
  language: 'TypeScript',
  license: { spdx_id: 'MIT' },
  topics: ['cli'],
  archived: false,
  pushed_at: '2026-12-01T00:00:00Z',
  html_url: 'https://github.com/o/r',
};

const fake =
  (contributors: () => Promise<Awaited<ReturnType<RequestFn>>>, data: unknown = repo): RequestFn =>
  async (route) => {
    if (route === 'GET /repos/{owner}/{repo}') return { status: 200, headers: {}, data };
    if (route === 'GET /repos/{owner}/{repo}/contributors') return contributors();
    throw new Error(`unexpected ${route}`);
  };

describe('repository details', () => {
  it('reads the counts, and the contributors from the last page of a one-per-page list', async () => {
    const link =
      '<https://api.github.com/repositories/1/contributors?per_page=1&anon=1&page=2>; rel="next", <https://api.github.com/repositories/1/contributors?per_page=1&anon=1&page=42>; rel="last"';
    const d = await fetchRepoDetails(
      fake(async () => ({ status: 200, headers: { link }, data: [{}] })),
      'o',
      'r',
    );
    expect(d).toEqual({
      description: 'A tool',
      stars: 1234,
      forks: 56,
      watchers: 7,
      openIssues: 8,
      language: 'TypeScript',
      license: 'MIT',
      topics: ['cli'],
      archived: false,
      pushedAt: '2026-12-01T00:00:00Z',
      htmlUrl: 'https://github.com/o/r',
      contributors: 42,
    });
  });

  it('counts a single page, and gives null when GitHub has none or refuses to count', async () => {
    const one = await fetchRepoDetails(
      fake(async () => ({ status: 200, headers: {}, data: [{}] })),
      'o',
      'r',
    );
    expect(one.contributors).toBe(1);
    const empty = await fetchRepoDetails(
      fake(async () => ({ status: 204, headers: {}, data: '' })),
      'o',
      'r',
    );
    expect(empty.contributors).toBeNull();
    const tooMany = await fetchRepoDetails(
      fake(async () => {
        throw Object.assign(new Error('too large'), { status: 403 });
      }),
      'o',
      'r',
    );
    expect(tooMany.contributors).toBeNull();
    // Anything else is a real failure.
    await expect(
      fetchRepoDetails(
        fake(async () => {
          throw Object.assign(new Error('down'), { status: 500 });
        }),
        'o',
        'r',
      ),
    ).rejects.toThrow('down');
  });

  it('leaves out what GitHub leaves out, and rejects a payload it cannot use', async () => {
    const bare = {
      stargazers_count: 0,
      forks_count: 0,
      open_issues_count: 0,
      html_url: 'u',
      license: { spdx_id: 'NOASSERTION' },
    };
    const d = await fetchRepoDetails(
      fake(async () => ({ status: 204, headers: {}, data: '' }), bare),
      'o',
      'r',
    );
    expect(d).toMatchObject({
      description: null,
      language: null,
      license: null,
      topics: [],
      watchers: 0,
      pushedAt: null,
    });
    await expect(
      fetchRepoDetails(
        fake(async () => ({ status: 204, headers: {}, data: '' }), { stars: 1 }),
        'o',
        'r',
      ),
    ).rejects.toBeInstanceOf(GitHubDataError);
  });

  it('parses the last page of a Link header', () => {
    expect(lastPage('<https://x/?page=3>; rel="last"')).toBe(3);
    expect(lastPage('<https://x/?page=2>; rel="next"')).toBeNull();
    expect(lastPage(undefined)).toBeNull();
  });
});
