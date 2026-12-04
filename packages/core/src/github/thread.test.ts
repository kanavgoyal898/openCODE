import { describe, expect, it, vi } from 'vitest';
import type { RequestFn } from './poller.js';
import { fetchThread } from './thread.js';
import { GitHubDataError } from './types.js';

const comment = (
  id: number,
  login = 'alice',
  type = 'User',
  at = `2026-12-01T00:00:${String(id % 60).padStart(2, '0')}Z`,
) => ({
  id,
  body: `c${id}`,
  created_at: at,
  updated_at: at,
  user: { login, type },
  author_association: 'CONTRIBUTOR',
});
type Res = Awaited<ReturnType<RequestFn>>;
const ok = (data: unknown, headers: Res['headers'] = {}): Res => ({ status: 200, headers, data });
const lastLink = (n: number) =>
  `<https://api.github.com/x?per_page=100&page=2>; rel="next", <https://api.github.com/x?per_page=100&page=${n}>; rel="last"`;

describe('fetchThread', () => {
  it('normalizes issue comments and flags bots', async () => {
    const request = vi.fn<RequestFn>().mockResolvedValue(ok([comment(1), comment(2, 'ci[bot]', 'Bot')]));
    const t = await fetchThread(request, 'o', 'r', 5);
    expect(t).toEqual([
      expect.objectContaining({
        key: 'comment:1',
        kind: 'comment',
        author: 'alice',
        authorIsBot: false,
        association: 'CONTRIBUTOR',
      }),
      expect.objectContaining({ key: 'comment:2', authorIsBot: true }),
    ]);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('keeps the NEWEST comments on long threads by walking back from the last page', async () => {
    // 650 comments over 7 pages; only the newest 40 matter.
    const page = (p: number) =>
      Array.from({ length: p === 7 ? 50 : 100 }, (_, i) =>
        comment(
          (p - 1) * 100 + i + 1,
          'u',
          'User',
          `2026-12-01T${String(p).padStart(2, '0')}:00:${String(i % 60).padStart(2, '0')}Z`,
        ),
      );
    const request = vi.fn<RequestFn>().mockImplementation(async (_route, params) => {
      const p = params.page as number;
      return ok(page(p), p === 1 ? { link: lastLink(7) } : {});
    });
    const t = await fetchThread(request, 'o', 'r', 1, { maxComments: 40 });
    expect(t).toHaveLength(40);
    expect(t.at(-1)!.key).toBe('comment:650');
    expect(t[0]!.key).toBe('comment:611');
    expect(request.mock.calls.map((c) => c[1].page)).toEqual([1, 7]); // page 1 for the Link, then the last page
  });

  it('includes PR reviews and inline review comments, skipping empty COMMENTED reviews', async () => {
    const request = vi.fn<RequestFn>().mockImplementation(async (route) => {
      if (route.includes('/reviews'))
        return ok([
          {
            id: 9,
            body: 'Please add tests',
            state: 'CHANGES_REQUESTED',
            submitted_at: '2026-12-02T00:00:00Z',
            user: { login: 'maint' },
            author_association: 'OWNER',
          },
          {
            id: 10,
            body: '',
            state: 'COMMENTED',
            submitted_at: '2026-12-02T00:00:01Z',
            user: { login: 'maint' },
          },
        ]);
      if (route.includes('/pulls/{pull_number}/comments'))
        return ok([
          {
            ...comment(7, 'maint'),
            path: 'src/a.ts',
            line: 12,
            created_at: '2026-12-03T00:00:00Z',
            updated_at: '2026-12-03T00:00:00Z',
          },
        ]);
      return ok([comment(1)]);
    });
    const t = await fetchThread(request, 'o', 'r', 3, { kind: 'pr' });
    expect(t.map((c) => c.key)).toEqual(['comment:1', 'review:9', 'review_comment:7']);
    expect(t[1]).toMatchObject({ kind: 'review', reviewState: 'CHANGES_REQUESTED', association: 'OWNER' });
    expect(t[2]).toMatchObject({ kind: 'review_comment', path: 'src/a.ts', line: 12 });
  });

  it('raises a typed error on malformed responses', async () => {
    const request = vi.fn<RequestFn>().mockResolvedValue(ok({ message: 'Not Found' }));
    await expect(fetchThread(request, 'o', 'r', 1)).rejects.toBeInstanceOf(GitHubDataError);
  });
});
