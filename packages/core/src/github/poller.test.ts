import { describe, expect, it, vi } from 'vitest';
import { ghIssue } from './fixtures.js';
import { enrichPullRequest, pollRepo, SINCE_OVERLAP_MS, type RequestFn } from './poller.js';
import { normalizeIssue } from './types.js';

type Res = Awaited<ReturnType<RequestFn>>;
const ok = (data: unknown, headers: Res['headers'] = {}): Res => ({ status: 200, headers, data });

describe('pollRepo', () => {
  it('first poll fetches open items only, without since/etag', async () => {
    const request = vi.fn<RequestFn>().mockResolvedValue(ok([ghIssue({ number: 1 })], { etag: 'W/"a"' }));
    const r = await pollRepo(request, { owner: 'o', name: 'r' });
    expect(r).toMatchObject({ status: 'ok', etag: 'W/"a"', truncated: false });
    expect(r.status === 'ok' && r.items.map((i) => i.number)).toEqual([1]);
    const params = request.mock.calls[0]![1];
    expect(params).toMatchObject({ state: 'open', page: 1, headers: undefined });
    expect(params).not.toHaveProperty('since');
  });

  it('later polls use a fixed URL (no since) with If-None-Match', async () => {
    const request = vi.fn<RequestFn>().mockResolvedValue(ok([]));
    const last = new Date('2026-12-04T10:00:00Z');
    await pollRepo(request, { owner: 'o', name: 'r', etag: 'W/"a"', lastPolledAt: last });
    const params = request.mock.calls[0]![1];
    expect(params).toMatchObject({ state: 'all', headers: { 'if-none-match': 'W/"a"' } });
    expect(params).not.toHaveProperty('since');
  });

  it('cuts items older than lastPolledAt minus overlap and stops paginating', async () => {
    const last = new Date('2026-12-04T10:00:00Z');
    const justInside = new Date(last.getTime() - SINCE_OVERLAP_MS + 1000).toISOString();
    const next = { link: '<x?page=2>; rel="next"' };
    const request = vi
      .fn<RequestFn>()
      .mockResolvedValueOnce(
        ok(
          [
            ghIssue({ number: 3, updated_at: '2026-12-04T11:00:00Z' }),
            ghIssue({ number: 2, updated_at: justInside }),
            ghIssue({ number: 1, updated_at: '2026-12-01T00:00:00Z' }),
          ],
          next,
        ),
      );
    const r = await pollRepo(request, { owner: 'o', name: 'r', lastPolledAt: last });
    expect(r.status === 'ok' && r.items.map((i) => i.number)).toEqual([3, 2]);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('returns not-modified on a 304 (thrown by Octokit)', async () => {
    const request = vi
      .fn<RequestFn>()
      .mockRejectedValue(Object.assign(new Error('Not modified'), { status: 304 }));
    const r = await pollRepo(request, { owner: 'o', name: 'r', etag: 'x', lastPolledAt: new Date() });
    expect(r.status).toBe('not-modified');
  });

  it('propagates other errors', async () => {
    const request = vi.fn<RequestFn>().mockRejectedValue(Object.assign(new Error('boom'), { status: 500 }));
    await expect(pollRepo(request, { owner: 'o', name: 'r' })).rejects.toThrow('boom');
  });

  it('paginates via Link and flags truncation at maxPages', async () => {
    const next = { link: '<https://api.github.com/x?page=2>; rel="next"' };
    const request = vi
      .fn<RequestFn>()
      .mockResolvedValueOnce(ok([ghIssue({ number: 1 })], { ...next, etag: 'e1' }))
      .mockResolvedValueOnce(ok([ghIssue({ number: 2 })], next));
    const r = await pollRepo(request, { owner: 'o', name: 'r', maxPages: 2 });
    expect(r).toMatchObject({ status: 'ok', etag: 'e1', truncated: true });
    expect(r.status === 'ok' && r.items).toHaveLength(2);
    expect(request.mock.calls[1]![1]).toMatchObject({ page: 2, headers: undefined });
  });

  describe('after hitting the page cap on a later poll', () => {
    // Issue n was updated n minutes after `start`; all of them after the last poll.
    const start = Date.parse('2026-12-04T10:00:00Z');
    const lastPolledAt = new Date(start);
    const at = (n: number) => new Date(start + n * 60_000).toISOString();
    /** A GitHub that honours sort=updated, direction, since and paging (100 per page). */
    const github = (count: number): RequestFn =>
      vi.fn<RequestFn>(async (_route, p) => {
        const since = typeof p.since === 'string' ? Date.parse(p.since) : -Infinity;
        const all = Array.from({ length: count }, (_, i) => i + 1).filter((n) => Date.parse(at(n)) >= since);
        if (p.direction === 'desc') all.reverse();
        const page = p.page as number;
        const data = all
          .slice((page - 1) * 100, page * 100)
          .map((n) => ghIssue({ number: n, updated_at: at(n) }));
        const link = all.length > page * 100 ? '<x>; rel="next"' : undefined;
        return ok(data, { etag: 'e1', ...(link ? { link } : {}) });
      });
    const numbers = (r: Awaited<ReturnType<typeof pollRepo>>) =>
      r.status === 'ok' ? r.items.map((i) => i.number).sort((a, b) => a - b) : [];

    it('fetches the older updates it skipped, oldest first, in the same poll', async () => {
      const request = github(150);
      const r = await pollRepo(request, { owner: 'o', name: 'r', lastPolledAt, maxPages: 1 });
      expect(numbers(r)).toEqual(Array.from({ length: 150 }, (_, i) => i + 1)); // each once
      expect(r).toMatchObject({ status: 'ok', etag: 'e1', truncated: false });
      expect(vi.mocked(request).mock.calls[1]![1]).toMatchObject({
        direction: 'asc',
        since: new Date(start - SINCE_OVERLAP_MS).toISOString(),
        headers: undefined,
      });
    });

    it('when the gap is still open, resumes from where it got to and never skips it on a 304', async () => {
      const request = github(350);
      const seen = new Set<number>();
      let last = lastPolledAt;
      let polls = 0;
      for (;;) {
        const r = await pollRepo(request, { owner: 'o', name: 'r', lastPolledAt: last, maxPages: 1 });
        if (r.status !== 'ok') throw new Error('unexpected 304');
        polls++;
        for (const n of numbers(r)) seen.add(n);
        if (!r.truncated) break;
        expect(r.etag).toBeNull(); // a later 304 would move past the gap
        expect(r.polledAt.getTime()).toBeLessThan(Date.parse(at(250))); // not "now"
        last = r.polledAt;
      }
      expect(seen.size).toBe(350);
      expect(polls).toBeLessThanOrEqual(3);
    });

    it('moves on instead of looping when one instant has more updates than it can page through', async () => {
      // A bulk edit: every issue has the same updated_at, so the catch-up can never get past it.
      const same = at(5);
      const request = vi.fn<RequestFn>(async (_route, p) => {
        const page = p.page as number;
        const data = Array.from({ length: 100 }, (_, i) =>
          ghIssue({ number: page * 100 + i, updated_at: same }),
        );
        return ok(data, { etag: 'e1', link: '<x>; rel="next"' });
      });
      const first = await pollRepo(request, { owner: 'o', name: 'r', lastPolledAt, maxPages: 1 });
      expect(first).toMatchObject({ truncated: true, etag: null });
      const again = await pollRepo(request, {
        owner: 'o',
        name: 'r',
        lastPolledAt: first.polledAt,
        maxPages: 1,
      });
      expect(again).toMatchObject({ truncated: true, etag: 'e1' }); // no progress: gives the gap up
      expect(again.polledAt.getTime()).toBeGreaterThan(Date.parse(same));
    });
  });

  it('rejects malformed API data', async () => {
    const request = vi.fn<RequestFn>().mockResolvedValue(ok([{ number: 'nope' }]));
    await expect(pollRepo(request, { owner: 'o', name: 'r' })).rejects.toThrow();
  });
});

describe('enrichPullRequest', () => {
  it('adds head sha / draft / merged for PRs and skips issues', async () => {
    const request = vi
      .fn<RequestFn>()
      .mockResolvedValue(ok({ number: 5, draft: true, merged_at: null, head: { sha: 'abc' } }));
    const pr = normalizeIssue(ghIssue({ number: 5, pull_request: {} }));
    expect(await enrichPullRequest(request, 'o', 'r', pr)).toMatchObject({ headSha: 'abc', isDraft: true });
    const issue = normalizeIssue(ghIssue({ number: 6 }));
    expect(await enrichPullRequest(request, 'o', 'r', issue)).toBe(issue);
    expect(request).toHaveBeenCalledTimes(1);
  });
});
