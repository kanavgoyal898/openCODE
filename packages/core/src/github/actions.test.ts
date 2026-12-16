import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { openDb, type DbHandle } from '../db/client.js';
import { drafts } from '../db/schema.js';
import { draftBodyHash, draftText } from '../rpc/drafts.js';
import { createDraft, discardDraft, getDraft, updateDraftBody } from '../store/drafts.js';
import { ConflictError } from '../store/errors.js';
import { getAnalysis, saveAnalysis } from '../store/analyses.js';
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

  it("notes a posted comment on the item's plan, so it is not a change the plan missed", async () => {
    const { item, draft, hash } = setup();
    const seen = { items: ['h'], counts: [3, 4] };
    const plan = saveAnalysis(h.db, {
      itemId: item.id,
      stage: 'plan',
      model: 'sonnet',
      inputHash: 'p',
      output: { seen },
      outputMd: '# plan',
      costUsd: 0,
    });
    await postDraft(h.db, ok(), { draftId: draft.id, bodyHash: hash });
    expect(getAnalysis(h.db, plan.id).output).toEqual({ seen: { items: ['h'], counts: [3, 4, 5] } });
  });

  it("leaves the plan's comment counts as they are for a review, which is not an issue comment", async () => {
    const seen = { items: ['h'], counts: [3, 4] };
    const pr = setup('pr', 'review');
    const prPlan = saveAnalysis(h.db, {
      itemId: pr.item.id,
      stage: 'plan',
      model: 'sonnet',
      inputHash: 'q',
      output: { seen },
      outputMd: '# plan',
      costUsd: 0,
    });
    await postDraft(h.db, ok('https://github.com/octo/repo/pull/7#pullrequestreview-1'), {
      draftId: pr.draft.id,
      bodyHash: pr.hash,
    });
    expect(getAnalysis(h.db, prPlan.id).output).toEqual({ seen });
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

describe('postDraft: a lone carriage return stored before drafts were normalized', () => {
  it('refuses it, names it, and posts once an edit has removed it', async () => {
    const { item } = setup();
    const d = createDraft(h.db, { itemId: item.id, type: 'comment', body: 'placeholder' });
    h.db.update(drafts).set({ body: 'token abc\rThanks!' }).where(eq(drafts.id, d.id)).run();
    await expect(
      postDraft(h.db, ok(), { draftId: d.id, bodyHash: draftBodyHash('token abc\rThanks!') }),
    ).rejects.toThrow(/lone carriage return[\s\S]*saving an edit removes/);
    const edited = updateDraftBody(h.db, d.id, 'token abc\rThanks!');
    const r = await postDraft(h.db, ok(), { draftId: d.id, bodyHash: draftBodyHash(edited.body) });
    expect(r.draft.status).toBe('posted');
  });
});

describe('postDraft: proposed issues (ADR 0013)', () => {
  const ISSUE_URL = 'https://github.com/octo/repo/issues/99';
  function setupIssues() {
    const { item } = setup();
    const mk = (title: string) => {
      const d = createDraft(h.db, { itemId: item.id, type: 'issue', title, body: 'The docs link 404s.' });
      return { draft: d, hash: draftBodyHash(draftText(d)) };
    };
    return { item, a: mk('Broken link in README'), b: mk('Missing test for parse()') };
  }

  it('files a new issue in the repo with the approved title and body, and records it', async () => {
    const { a } = setupIssues();
    const request = ok(ISSUE_URL);
    const r = await postDraft(h.db, request, { draftId: a.draft.id, bodyHash: a.hash });
    expect(request).toHaveBeenCalledExactlyOnceWith('POST /repos/{owner}/{repo}/issues', {
      owner: 'octo',
      repo: 'repo',
      title: 'Broken link in README',
      body: 'The docs link 404s.',
      request: { retries: 0 },
    });
    expect(r).toMatchObject({ url: ISSUE_URL, draft: { status: 'posted', githubUrl: ISSUE_URL } });
    expect(lastPostEvent(h.db, a.draft.itemId, 'issue')).toMatchObject({
      type: 'draft.posted',
      detail: { draftId: a.draft.id, kind: 'issue', title: 'Broken link in README', url: ISSUE_URL },
    });
  });

  it('pins the title too: a hash of the body alone, or a title edited after review, is refused', async () => {
    const { a } = setupIssues();
    const request = ok(ISSUE_URL);
    await expect(
      postDraft(h.db, request, { draftId: a.draft.id, bodyHash: draftBodyHash(a.draft.body) }),
    ).rejects.toThrow(/changed since you reviewed/);
    updateDraftBody(h.db, a.draft.id, a.draft.body, 'Broken link in README (and CONTRIBUTING)');
    await expect(postDraft(h.db, request, { draftId: a.draft.id, bodyHash: a.hash })).rejects.toThrow(
      /changed since you reviewed/,
    );
    expect(request).not.toHaveBeenCalled();
  });

  it('refuses a title with control characters', async () => {
    const { a } = setupIssues();
    updateDraftBody(h.db, a.draft.id, a.draft.body, 'Broken\u001b[2Jlink');
    const d = getDraft(h.db, a.draft.id);
    await expect(
      postDraft(h.db, ok(), { draftId: d.id, bodyHash: draftBodyHash(draftText(d)) }),
    ).rejects.toThrow(/control or text-direction/);
  });

  it('says so when the repo has issues turned off (410), and allows a retry', async () => {
    const { a } = setupIssues();
    await expect(
      postDraft(h.db, httpError(410), { draftId: a.draft.id, bodyHash: a.hash }),
    ).rejects.toMatchObject({
      ambiguous: false,
      message: "octo/repo has issues turned off, so the issue can't be filed there",
    });
    expect(getDraft(h.db, a.draft.id).status).toBe('draft');
  });

  it('an unfinished attempt blocks only that proposal, not the other one', async () => {
    const { a, b } = setupIssues();
    await expect(
      postDraft(h.db, httpError(502), { draftId: a.draft.id, bodyHash: a.hash }),
    ).rejects.toMatchObject({
      ambiguous: true,
    });
    const request = ok(ISSUE_URL);
    await expect(postDraft(h.db, request, { draftId: a.draft.id, bodyHash: a.hash })).rejects.toThrow(
      /may already be filed/,
    );
    await postDraft(h.db, request, { draftId: b.draft.id, bodyHash: b.hash });
    expect(request).toHaveBeenCalledOnce();
  });
});
