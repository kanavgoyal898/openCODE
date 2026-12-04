import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type DbHandle } from '../db/client.js';
import { draftBodyHash } from '../rpc/drafts.js';
import { createDraft, discardDraft, getDraft, updateDraftBody } from '../store/drafts.js';
import { ConflictError } from '../store/errors.js';
import { lastPostEvent } from '../store/events.js';
import { upsertItem } from '../store/items.js';
import { createRepo } from '../store/repos.js';
import { postDraft, PostError } from './actions.js';
import { ghIssue } from './fixtures.js';
import type { RequestFn } from './poller.js';
import { normalizeIssue } from './types.js';

let h: DbHandle;
beforeEach(() => {
  h = openDb(':memory:');
});
afterEach(() => h.close());

function setup(kind: 'issue' | 'pr' = 'issue', type: 'comment' | 'review' | 'pr' = 'comment') {
  const repo = createRepo(h.db, { owner: 'octo', name: 'repo' });
  const n = normalizeIssue(ghIssue({ number: 7, pull_request: kind === 'pr' ? {} : undefined }));
  const { item } = upsertItem(h.db, repo.id, n);
  const draft = createDraft(h.db, { itemId: item.id, type, body: 'Thanks, I can take this.' });
  return { repo, item, draft, hash: draftBodyHash(draft.body) };
}
const ok = (url = 'https://github.com/octo/repo/issues/7#issuecomment-1') =>
  vi.fn<RequestFn>(async () => ({ status: 201, headers: {}, data: { html_url: url } }));
const httpError = (status: number) =>
  vi.fn<RequestFn>(async () => {
    throw Object.assign(new Error(`HTTP ${status}`), { status });
  });

describe('postDraft', () => {
  it('posts a comment once, without retries, and records it', async () => {
    const { draft, hash } = setup();
    const request = ok();
    const r = await postDraft(h.db, request, { draftId: draft.id, bodyHash: hash });
    expect(request).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
      owner: 'octo',
      repo: 'repo',
      issue_number: 7,
      body: 'Thanks, I can take this.',
      request: { retries: 0 },
    });
    expect(r.draft).toMatchObject({ status: 'posted', githubUrl: r.url });
    expect(lastPostEvent(h.db, draft.itemId, 'comment')).toMatchObject({ type: 'draft.posted' });
    await expect(postDraft(h.db, request, { draftId: draft.id, bodyHash: hash })).rejects.toThrow(
      /already posted/,
    );
    expect(request).toHaveBeenCalledOnce();
  });

  it('posts a review as COMMENT on pull requests only', async () => {
    const { draft, hash } = setup('pr', 'review');
    const request = ok('https://github.com/octo/repo/pull/7#pullrequestreview-1');
    await postDraft(h.db, request, { draftId: draft.id, bodyHash: hash });
    expect(request.mock.calls[0]![0]).toBe('POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews');
    expect(request.mock.calls[0]![1]).toMatchObject({ pull_number: 7, event: 'COMMENT' });
  });

  it('refuses reviews on issues, PR drafts, and bodies that changed after review', async () => {
    const a = setup('issue', 'review');
    const request = ok();
    await expect(postDraft(h.db, request, { draftId: a.draft.id, bodyHash: a.hash })).rejects.toThrow(
      /only pull requests/,
    );
    h.close();
    h = openDb(':memory:');
    const b = setup('issue', 'pr');
    await expect(postDraft(h.db, request, { draftId: b.draft.id, bodyHash: b.hash })).rejects.toThrow(
      /opening a PR/,
    );
    h.close();
    h = openDb(':memory:');
    const c = setup();
    updateDraftBody(h.db, c.draft.id, 'Edited after review');
    await expect(postDraft(h.db, request, { draftId: c.draft.id, bodyHash: c.hash })).rejects.toThrow(
      /changed since you reviewed/,
    );
    expect(request).not.toHaveBeenCalled();
  });

  it('allows a retry after a definite rejection (4xx)', async () => {
    const { draft, hash } = setup();
    await expect(
      postDraft(h.db, httpError(403), { draftId: draft.id, bodyHash: hash }),
    ).rejects.toMatchObject({
      name: 'PostError',
      ambiguous: false,
    });
    expect(getDraft(h.db, draft.id).status).toBe('draft');
    await expect(postDraft(h.db, ok(), { draftId: draft.id, bodyHash: hash })).resolves.toBeDefined();
  });

  it('blocks a re-post after an ambiguous failure until forced', async () => {
    const { draft, hash } = setup();
    const err = await postDraft(h.db, httpError(502), { draftId: draft.id, bodyHash: hash }).catch((e) => e);
    expect(err).toBeInstanceOf(PostError);
    expect(err.ambiguous).toBe(true);
    const request = ok();
    await expect(postDraft(h.db, request, { draftId: draft.id, bodyHash: hash })).rejects.toThrow(
      /may already be on GitHub/,
    );
    expect(request).not.toHaveBeenCalled();
    await postDraft(h.db, request, { draftId: draft.id, bodyHash: hash, force: true });
    expect(request).toHaveBeenCalledOnce();
  });

  it('keeps the record when the draft is edited while posting', async () => {
    const { draft, hash } = setup();
    const request = vi.fn<RequestFn>(async () => {
      updateDraftBody(h.db, draft.id, 'edited meanwhile');
      return { status: 201, headers: {}, data: { html_url: 'https://github.com/octo/repo/issues/7#c' } };
    });
    await expect(postDraft(h.db, request, { draftId: draft.id, bodyHash: hash })).rejects.toThrow(
      ConflictError,
    );
    expect(lastPostEvent(h.db, draft.itemId, 'comment')).toMatchObject({ type: 'draft.posted' });
    // GitHub has it, so another attempt needs force.
    await expect(
      postDraft(h.db, ok(), { draftId: draft.id, bodyHash: draftBodyHash('edited meanwhile') }),
    ).rejects.toThrow(/may already be on GitHub/);
  });

  it('a re-plan replacing the draft does not get around an unfinished attempt', async () => {
    const { draft, hash } = setup();
    await postDraft(h.db, httpError(504), { draftId: draft.id, bodyHash: hash }).catch(() => {});
    discardDraft(h.db, draft.id); // superseded by a re-plan
    const next = createDraft(h.db, {
      itemId: draft.itemId,
      type: 'comment',
      body: 'Thanks, I can take this!',
    });
    const request = ok();
    await expect(
      postDraft(h.db, request, { draftId: next.id, bodyHash: draftBodyHash(next.body) }),
    ).rejects.toMatchObject({ name: 'PostBlockedError' });
    expect(request).not.toHaveBeenCalled();
    // A different kind on the same item is unaffected.
  });

  it('records a draft superseded while posting as posted', async () => {
    const { draft, hash } = setup();
    const request = vi.fn<RequestFn>(async () => {
      discardDraft(h.db, draft.id);
      return { status: 201, headers: {}, data: { html_url: 'https://github.com/octo/repo/issues/7#c' } };
    });
    await postDraft(h.db, request, { draftId: draft.id, bodyHash: hash });
    expect(getDraft(h.db, draft.id)).toMatchObject({
      status: 'posted',
      githubUrl: 'https://github.com/octo/repo/issues/7#c',
    });
  });

  it('treats a 2xx with an unexpected body as posted', async () => {
    const { draft, hash } = setup();
    const request = vi.fn<RequestFn>(async () => ({ status: 200, headers: {}, data: {} }));
    const r = await postDraft(h.db, request, { draftId: draft.id, bodyHash: hash });
    expect(r.draft.status).toBe('posted');
    expect(r.url).toBe('https://github.com/o/r/issues/7');
  });

  it('refuses bodies with terminal escapes or bidi overrides', async () => {
    const { item } = setup();
    for (const body of ['ok \x1b[8mhidden\x1b[0m', 'abc \u202Eevil', 'bell\x07']) {
      const d = createDraft(h.db, { itemId: item.id, type: 'comment', body });
      await expect(postDraft(h.db, ok(), { draftId: d.id, bodyHash: draftBodyHash(d.body) })).rejects.toThrow(
        /control or text-direction/,
      );
    }
  });
});
