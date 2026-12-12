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
    /**
     * A GitHub that honours sort=updated, direction, since and paging (100 per page). `since` is
     * exclusive, as GitHub documents it ("updated after").
     */
    const github = (times: Map<number, string>, before?: (call: number) => void): RequestFn => {
      let calls = 0;
      return vi.fn<RequestFn>(async (_route, p) => {
        before?.(++calls);
        const since = typeof p.since === 'string' ? Date.parse(p.since) : -Infinity;
        const all = [...times]
          .filter(([, t]) => Date.parse(t) > since)
          .sort(([a, ta], [b, tb]) => Date.parse(ta) - Date.parse(tb) || a - b)
          .map(([n]) => n);
        if (p.direction === 'desc') all.reverse();
        const page = p.page as number;
        const data = all
          .slice((page - 1) * 100, page * 100)
          .map((n) => ghIssue({ number: n, updated_at: times.get(n)! }));
        const link = all.length > page * 100 ? '<x>; rel="next"' : undefined;
        return ok(data, { etag: 'e1', ...(link ? { link } : {}) });
      });
    };
    /** Issues 1..count, issue n updated at minute n. */
    const minutes = (count: number) => new Map(Array.from({ length: count }, (_, i) => [i + 1, at(i + 1)]));
    const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
    const numbers = (r: Awaited<ReturnType<typeof pollRepo>>) =>
      r.status === 'ok' ? r.items.map((i) => i.number).sort((a, b) => a - b) : [];
    /** Poll until nothing is left (at most `max` polls); returns every number seen and the count. */
    const pollAll = async (request: RequestFn, max = 6) => {
      const seen = new Set<number>();
      let last = lastPolledAt;
      for (let polls = 1; polls <= max; polls++) {
        const r = await pollRepo(request, { owner: 'o', name: 'r', lastPolledAt: last, maxPages: 1 });
        if (r.status !== 'ok') throw new Error('unexpected 304');
        for (const n of numbers(r)) seen.add(n);
        if (!r.truncated) return { seen, polls };
        expect(r.etag).toBeNull(); // a later 304 would move past the gap
        expect(r.polledAt.getTime()).toBeLessThan(Date.now()); // not "now"
        last = r.polledAt;
      }
      throw new Error(`still truncated after ${max} polls`);
    };

    it('fetches the older updates it skipped, oldest first, in the same poll', async () => {
      const request = github(minutes(150));
      const r = await pollRepo(request, { owner: 'o', name: 'r', lastPolledAt, maxPages: 1 });
      expect(numbers(r)).toEqual(range(1, 150)); // each once
      expect(r).toMatchObject({ status: 'ok', etag: 'e1', truncated: false });
      expect(vi.mocked(request).mock.calls[1]![1]).toMatchObject({
        direction: 'asc',
        since: new Date(start - SINCE_OVERLAP_MS).toISOString(),
        headers: undefined,
      });
    });

    it('when the gap is still open, resumes from where it got to and never skips it on a 304', async () => {
      const { seen, polls } = await pollAll(github(minutes(350)));
      expect([...seen].sort((a, b) => a - b)).toEqual(range(1, 350));
      expect(polls).toBeLessThanOrEqual(3);
    });

    it('misses nothing when an item it already read changes during the catch-up', async () => {
      const times = minutes(350);
      // Requests 1-2 are newest first; after the first oldest-first page, #1 is commented on and
      // moves to the end, so a page-number walk would skip #101.
      const request = github(times, (call) => call === 4 && times.set(1, at(1000)));
      const r = await pollRepo(request, { owner: 'o', name: 'r', lastPolledAt, maxPages: 2 });
      expect(numbers(r)).toEqual(range(1, 350));
      expect(r).toMatchObject({ truncated: false });
    });

    it('steps past one instant with more updates than it can page through, keeping what follows', async () => {
      // A bulk edit gave #1-#150 the same updated_at; #151-#300 changed after it.
      const times = new Map<number, string>();
      for (const n of range(1, 150)) times.set(n, at(5));
      for (const n of range(151, 200)) times.set(n, at(n - 141));
      for (const n of range(201, 300)) times.set(n, at(n - 101));
      const { seen } = await pollAll(github(times));
      expect(range(151, 300).every((n) => seen.has(n))).toBe(true); // only the rest of #1-#150 lost
    });

    it('survives an empty page that still has a next link', async () => {
      const request = vi.fn<RequestFn>().mockResolvedValue(ok([], { etag: 'e1', link: '<x>; rel="next"' }));
      const r = await pollRepo(request, { owner: 'o', name: 'r', lastPolledAt, maxPages: 1 });
      // Nothing fetched, so the next poll must try the same window again.
      expect(r).toMatchObject({
        status: 'ok',
        items: [],
        truncated: true,
        etag: null,
        polledAt: lastPolledAt,
      });
    });

    it('retries the window when the first oldest-first page is empty', async () => {
      const full = github(minutes(150));
      const request = vi.fn<RequestFn>(async (route, p) =>
        p.direction === 'asc' ? ok([], { link: '<x>; rel="next"' }) : full(route, p),
      );
      const r = await pollRepo(request, { owner: 'o', name: 'r', lastPolledAt, maxPages: 1 });
      expect(r).toMatchObject({ truncated: true, etag: null, polledAt: lastPolledAt });
    });

    it('misses nothing when a page ends partway through one second', async () => {
      // #99-#103 share a second, and the first oldest-first page ends at #100.
      const times = minutes(350);
      for (const n of [100, 101, 102, 103]) times.set(n, at(99));
      const r = await pollRepo(github(times), { owner: 'o', name: 'r', lastPolledAt, maxPages: 2 });
      expect(numbers(r)).toEqual(range(1, 350));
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
