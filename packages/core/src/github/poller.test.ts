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
