import { describe, expect, it, vi } from 'vitest';
import type { RequestFn } from './poller.js';
import { fetchThread } from './thread.js';

const comment = (id: number, login = 'alice', type = 'User') => ({
  id,
  body: `c${id}`,
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
  user: { login, type },
  author_association: 'CONTRIBUTOR',
});
const ok = (data: unknown) => ({ status: 200, headers: {}, data });

describe('fetchThread', () => {
  it('normalizes comments and flags bots', async () => {
    const request = vi.fn<RequestFn>().mockResolvedValue(ok([comment(1), comment(2, 'ci[bot]', 'Bot')]));
    const t = await fetchThread(request, 'o', 'r', 5);
    expect(t).toEqual([
      expect.objectContaining({
        id: 1,
        author: 'alice',
        authorIsBot: false,
        association: 'CONTRIBUTOR',
        body: 'c1',
      }),
      expect.objectContaining({ id: 2, authorIsBot: true }),
    ]);
    expect(request.mock.calls[0]![1]).toMatchObject({ issue_number: 5, per_page: 100, page: 1 });
  });

  it('paginates full pages and keeps only the most recent comments', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => comment(i + 1));
    const page2 = [comment(101), comment(102)];
    const request = vi.fn<RequestFn>().mockResolvedValueOnce(ok(page1)).mockResolvedValueOnce(ok(page2));
    const t = await fetchThread(request, 'o', 'r', 1, { maxComments: 3 });
    expect(t.map((c) => c.id)).toEqual([100, 101, 102]);
    expect(request).toHaveBeenCalledTimes(2);
  });
});
