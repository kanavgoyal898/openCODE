import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type DbHandle } from '../db/client.js';
import { draftBodyHash } from '../rpc/drafts.js';
import { ghIssue } from '../github/fixtures.js';
import { normalizeIssue } from '../github/types.js';
import {
  clearAnalysisCache,
  deleteAnalysis,
  findCachedAnalysis,
  latestAnalysis,
  latestTriageByItem,
  listAnalyses,
  saveAnalysis,
  updateAnalysisByUser,
  deleteAnalysisByUser,
  getAnalysis,
  latestAnalysisOf,
  MAX_VERSIONS,
  revertAnalysisEdit,
  undoRefinement,
} from './analyses.js';
import {
  createDraft,
  deleteDraft,
  createProposedIssue,
  discardDraft,
  issueDraftTitles,
  listDrafts,
  markDraftPosted,
  updateDraftBody,
} from './drafts.js';
import { ConflictError, NotFoundError } from './errors.js';
import {
  countItems,
  deleteItem,
  findItem,
  getItem,
  listItemLists,
  listItems,
  similarOpenIssues,
  titleSimilarity,
  updateItem,
  upsertItem,
} from './items.js';
import { itemEvents } from './events.js';
import {
  acceptNote,
  addNote,
  addSuggestedNotes,
  deleteNote,
  dismissNote,
  listNotes,
  repoMemory,
  SUGGESTION_MAX_CHARS,
  SUGGESTIONS_PER_REPO,
  updateNote,
} from './notes.js';
import {
  createRepo,
  deleteRepo,
  findRepo,
  getRepo,
  listRepos,
  setRepoPollState,
  updateRepo,
} from './repos.js';

let h: DbHandle;
beforeEach(() => {
  h = openDb(':memory:');
});
afterEach(() => h.close());

const item = (over: Parameters<typeof ghIssue>[0]) => normalizeIssue(ghIssue(over));

describe('repos', () => {
  it('creates with validation and rejects duplicates case-insensitively', () => {
    const r = createRepo(h.db, { owner: 'Octo', name: 'hello', filters: { labels: ['bug'] } });
    expect(r).toMatchObject({ owner: 'Octo', name: 'hello', settings: {} });
    expect(r.filters).toEqual({ labels: ['bug'] }); // overrides only, no baked-in defaults
    expect(() => createRepo(h.db, { owner: 'octo', name: 'HELLO' })).toThrow(ConflictError);
    expect(() => createRepo(h.db, { owner: '../x', name: 'y' })).toThrow(/letters, digits/);
    expect(() => createRepo(h.db, { owner: 'a', name: 'b', filters: { bogus: 1 } as never })).toThrow();
    expect(findRepo(h.db, 'OCTO', 'Hello')?.id).toBe(r.id);
  });

  it('merges filter/settings patches and keeps poll state separate', () => {
    const r = createRepo(h.db, { owner: 'o', name: 'r', filters: { labels: ['bug'] } });
    const u = updateRepo(h.db, r.id, { filters: { ignoreBots: false }, settings: { paused: true } });
    expect(u.filters).toEqual({ labels: ['bug'], ignoreBots: false });
    expect(u.settings).toEqual({ paused: true });
    expect(() => updateRepo(h.db, r.id, { etag: 'x' } as never)).toThrow();
    const polled = setRepoPollState(h.db, r.id, { etag: 'W/"1"', lastPolledAt: new Date(5) });
    expect(polled).toMatchObject({ etag: 'W/"1"', lastPolledAt: new Date(5) });
  });

  it('lists sorted, deletes, and reports missing rows', () => {
    createRepo(h.db, { owner: 'b', name: 'x' });
    const a = createRepo(h.db, { owner: 'a', name: 'x' });
    expect(listRepos(h.db).map((r) => r.owner)).toEqual(['a', 'b']);
    deleteRepo(h.db, a.id);
    expect(() => getRepo(h.db, a.id)).toThrow(NotFoundError);
    expect(() => deleteRepo(h.db, a.id)).toThrow(NotFoundError);
  });
});

describe('items', () => {
  it('upserts, detects content changes, and preserves user fields and PR head', () => {
    const repo = createRepo(h.db, { owner: 'o', name: 'r' });
    const first = upsertItem(h.db, repo.id, { ...item({ number: 1, labels: ['b', 'a'] }), headSha: 'abc' });
    expect(first).toMatchObject({ created: true, changed: true });
    expect(first.item.labels).toEqual(['a', 'b']);
    updateItem(h.db, first.item.id, { status: 'triaged', starred: true });

    const same = upsertItem(h.db, repo.id, item({ number: 1, labels: ['a', 'b'] }));
    expect(same).toMatchObject({ created: false, changed: false });
    expect(same.item).toMatchObject({ status: 'triaged', starred: true, headSha: 'abc' });

    expect(upsertItem(h.db, repo.id, item({ number: 1, labels: ['a', 'b'], body: 'edited' })).changed).toBe(
      true,
    );
    expect(
      upsertItem(h.db, repo.id, item({ number: 1, labels: ['a', 'b'], body: 'edited', comments: 2 })).changed,
    ).toBe(true);
  });

  it('lists with filters and pagination, newest first', () => {
    const repo = createRepo(h.db, { owner: 'o', name: 'r' });
    for (let n = 1; n <= 3; n++) {
      upsertItem(
        h.db,
        repo.id,
        item({ number: n, updated_at: `2026-12-0${n}T00:00:00Z`, pull_request: n === 3 ? {} : undefined }),
      );
    }
    updateItem(h.db, findItem(h.db, repo.id, 2)!.id, { starred: true, seen: true });
    expect(listItems(h.db).map((i) => i.number)).toEqual([3, 2, 1]);
    expect(listItems(h.db, { kind: 'pr' }).map((i) => i.number)).toEqual([3]);
    expect(listItems(h.db, { starred: true }).map((i) => i.number)).toEqual([2]);
    expect(listItems(h.db, { unseen: true }).map((i) => i.number)).toEqual([3, 1]);
    expect(listItems(h.db, { limit: 1, offset: 1 }).map((i) => i.number)).toEqual([2]);
    updateItem(h.db, findItem(h.db, repo.id, 1)!.id, { status: 'backlog' });
    expect(listItems(h.db, { status: ['new', 'triaged'] }).map((i) => i.number)).toEqual([3, 2]);
    expect(listItems(h.db, { status: 'backlog' }).map((i) => i.number)).toEqual([1]);
    expect(() => listItems(h.db, { status: [] })).toThrow();
    expect(() => listItems(h.db, { status: 'bogus' as never })).toThrow();
  });

  it('reads several lists of a repo in one go, each with its own statuses, kind and limit, without bodies', () => {
    const repo = createRepo(h.db, { owner: 'o', name: 'r' });
    const other = createRepo(h.db, { owner: 'o', name: 'other' });
    for (let n = 1; n <= 4; n++) {
      upsertItem(
        h.db,
        repo.id,
        item({
          number: n,
          body: 'long text',
          updated_at: `2026-12-0${n}T00:00:00Z`,
          pull_request: n === 4 ? {} : undefined,
        }),
      );
    }
    upsertItem(h.db, other.id, item({ number: 9 }));
    updateItem(h.db, findItem(h.db, repo.id, 1)!.id, { status: 'backlog' });
    updateItem(h.db, findItem(h.db, repo.id, 4)!.id, { status: 'backlog' });
    const [top, backlog] = listItemLists(h.db, {
      repoId: repo.id,
      lists: [{ status: ['new', 'triaged'] }, { status: ['backlog'], kind: 'issue' }],
    });
    expect(top!.map((i) => i.number)).toEqual([3, 2]); // newest first, this repo only
    expect(backlog!.map((i) => i.number)).toEqual([1]); // issues only
    expect(top![0]).not.toHaveProperty('body'); // the lists don't need it, and it can be long
    // Each list has its own limit: a long one never crowds out another.
    const [one, rest] = listItemLists(h.db, {
      repoId: repo.id,
      lists: [{ status: ['backlog'] }, { status: ['new'] }],
      limit: 1,
    });
    expect([one!.length, rest!.length]).toEqual([1, 1]);
    expect(() => listItemLists(h.db, { repoId: repo.id, lists: [] })).toThrow();
  });

  it('deletes with cascade to analyses, drafts and item notes', () => {
    const repo = createRepo(h.db, { owner: 'o', name: 'r' });
    const { item: it1 } = upsertItem(h.db, repo.id, item({ number: 1 }));
    saveAnalysis(h.db, { itemId: it1.id, stage: 'plan', inputHash: 'h', output: {} });
    createDraft(h.db, { itemId: it1.id, type: 'comment', body: 'hi' });
    addNote(h.db, { repoId: repo.id, itemId: it1.id, body: 'n' });
    addNote(h.db, { repoId: repo.id, body: 'repo-wide' });
    deleteItem(h.db, it1.id);
    expect(() => getItem(h.db, it1.id)).toThrow(NotFoundError);
    expect(listAnalyses(h.db, it1.id)).toEqual([]);
    expect(listDrafts(h.db)).toEqual([]);
    expect(listNotes(h.db, { repoId: repo.id }).map((n) => n.body)).toEqual(['repo-wide']);
  });
});

describe('sidebar summaries', () => {
  it('returns the latest well-formed triage per item in one call', () => {
    const repo = createRepo(h.db, { owner: 'o', name: 'r' });
    const a = upsertItem(h.db, repo.id, item({ number: 1 })).item;
    const b = upsertItem(h.db, repo.id, item({ number: 2 })).item;
    const c = upsertItem(h.db, repo.id, item({ number: 3 })).item;
    const t = (relevant: boolean, difficulty: string) => ({
      relevant,
      category: 'bug',
      difficulty,
      summary: 's',
      reason: 'r',
      needsComment: false,
    });
    saveAnalysis(h.db, { itemId: a.id, stage: 'triage', inputHash: '1', output: t(false, 'hard') });
    saveAnalysis(h.db, { itemId: a.id, stage: 'triage', inputHash: '2', output: t(true, 'easy') });
    saveAnalysis(h.db, { itemId: b.id, stage: 'triage', inputHash: '3', output: { garbage: true } });
    saveAnalysis(h.db, { itemId: c.id, stage: 'plan', inputHash: '4', output: t(true, 'easy') });
    const { needsComment: _n, ...want } = t(true, 'easy');
    expect(latestTriageByItem(h.db, [a.id, b.id, c.id])).toEqual({ [a.id]: want });
    expect(latestTriageByItem(h.db, [])).toEqual({});
  });

  it('counts items by status and unseen open work', () => {
    const repo = createRepo(h.db, { owner: 'o', name: 'r' });
    const ids = [1, 2, 3, 4].map((n) => upsertItem(h.db, repo.id, item({ number: n })).item.id);
    updateItem(h.db, ids[1]!, { status: 'backlog' });
    updateItem(h.db, ids[2]!, { status: 'analyzed', seen: true });
    updateItem(h.db, ids[3]!, { status: 'done' });
    upsertItem(h.db, repo.id, item({ number: 5, pull_request: { merged_at: null } }));
    // Closed on GitHub but still in the backlog: not open (GitHub's count), whatever the status.
    upsertItem(h.db, repo.id, item({ number: 2, state: 'closed', updated_at: '2026-12-02T00:00:00Z' }));
    expect(countItems(h.db, repo.id)).toEqual({
      byStatus: { new: 2, backlog: 1, analyzed: 1, done: 1 },
      unseen: 2,
      open: 4,
      byKind: {
        issue: { byStatus: { new: 1, backlog: 1, analyzed: 1, done: 1 }, unseen: 1, open: 3 },
        pr: { byStatus: { new: 1 }, unseen: 1, open: 1 },
      },
    });
  });
});

describe('analyses', () => {
  it('finds cache hits by exact input, keeps history, and clears by scope', () => {
    const repo = createRepo(h.db, { owner: 'o', name: 'r' });
    const a = upsertItem(h.db, repo.id, item({ number: 1 })).item;
    const b = upsertItem(h.db, repo.id, item({ number: 2 })).item;
    saveAnalysis(h.db, { itemId: a.id, stage: 'plan', inputHash: 'h1', output: { v: 1 }, costUsd: 0.1 });
    const v2 = saveAnalysis(h.db, { itemId: a.id, stage: 'plan', inputHash: 'h2', output: { v: 2 } });
    saveAnalysis(h.db, { itemId: b.id, stage: 'triage', inputHash: 'x', output: {} });

    expect(findCachedAnalysis(h.db, a.id, 'plan', 'h1')?.output).toEqual({ v: 1 });
    expect(findCachedAnalysis(h.db, a.id, 'plan', 'nope')).toBeUndefined();
    expect(findCachedAnalysis(h.db, a.id, 'triage', 'h1')).toBeUndefined();
    expect(latestAnalysis(h.db, a.id, 'plan')?.id).toBe(v2.id);
    expect(listAnalyses(h.db, a.id)).toHaveLength(2);

    expect(updateAnalysisByUser(h.db, v2.id, '# my plan')).toMatchObject({
      userEdited: true,
      outputMd: '# my plan',
    });
    // User-edited plans survive a cache clear by default (AGENTS.md §6.4)…
    expect(clearAnalysisCache(h.db, { itemId: a.id })).toBe(1);
    expect(listAnalyses(h.db, a.id).map((x) => x.id)).toEqual([v2.id]);
    expect(clearAnalysisCache(h.db, { repoId: repo.id })).toBe(1); // b's triage only
    expect(listAnalyses(h.db, a.id)).toHaveLength(1);
    // …and are removed only on explicit request.
    expect(clearAnalysisCache(h.db, { repoId: repo.id }, { includeUserEdited: true })).toBe(1);
    expect(clearAnalysisCache(h.db, { repoId: 999 })).toBe(0);
    expect(() => deleteAnalysis(h.db, v2.id)).toThrow(NotFoundError);
  });

  it('keeps earlier versions so edits can be reverted, one at a time, back to Claude', () => {
    const repo = createRepo(h.db, { owner: 'o', name: 'r' });
    const it1 = upsertItem(h.db, repo.id, item({ number: 1 })).item;
    const a = saveAnalysis(h.db, {
      itemId: it1.id,
      stage: 'plan',
      inputHash: 'h',
      output: {},
      outputMd: 'claude',
    });
    expect(() => revertAnalysisEdit(h.db, a.id)).toThrow(/no earlier version/);
    updateAnalysisByUser(h.db, a.id, 'mine 1');
    updateAnalysisByUser(h.db, a.id, 'mine 2');
    expect(updateAnalysisByUser(h.db, a.id, 'mine 2').versions).toHaveLength(2); // no change, no version
    // Regression: pinned to the text the user saw; a newer edit is never replaced unseen.
    expect(() => revertAnalysisEdit(h.db, a.id, undefined, draftBodyHash('mine 1'))).toThrow(/changed since/);
    expect(getAnalysis(h.db, a.id).outputMd).toBe('mine 2');
    expect(revertAnalysisEdit(h.db, a.id, undefined, draftBodyHash('mine 2'))).toMatchObject({
      outputMd: 'mine 1',
      userEdited: true,
    });
    expect(revertAnalysisEdit(h.db, a.id)).toMatchObject({
      outputMd: 'claude',
      userEdited: false,
      versions: [],
    });
    expect(() => revertAnalysisEdit(h.db, a.id)).toThrow(ConflictError);
    expect(itemEvents(h.db, it1.id, 'analysis.reverted')).toHaveLength(2);

    // Edited before versions were kept: Claude's text, rendered again by the caller, comes back.
    const legacy = saveAnalysis(h.db, {
      itemId: it1.id,
      stage: 'plan',
      inputHash: 'l',
      output: {},
      outputMd: 'old edit',
      userEdited: true,
    });
    expect(revertAnalysisEdit(h.db, legacy.id, 'rendered')).toMatchObject({
      outputMd: 'rendered',
      userEdited: false,
    });

    // Regression: saving Claude's exact text still makes it the user's (kept by cache clears).
    const same = saveAnalysis(h.db, {
      itemId: it1.id,
      stage: 'plan',
      inputHash: 's',
      output: {},
      outputMd: 'keep',
    });
    expect(updateAnalysisByUser(h.db, same.id, 'keep')).toMatchObject({ userEdited: true, versions: [] });

    // Past the cap the oldest user edits go; Claude's original stays first.
    for (let i = 0; i < MAX_VERSIONS + 5; i++) updateAnalysisByUser(h.db, a.id, `e${i}`);
    const versions = getAnalysis(h.db, a.id).versions;
    expect(versions).toHaveLength(MAX_VERSIONS);
    expect(versions[0]).toMatchObject({ outputMd: 'claude', userEdited: false });
  });

  it('undoes only the latest refinement, and deletes an analysis on request but not an implementation', () => {
    const repo = createRepo(h.db, { owner: 'o', name: 'r' });
    const it1 = upsertItem(h.db, repo.id, item({ number: 1 })).item;
    const save = (stage: 'plan' | 'refine' | 'implement', md: string) =>
      saveAnalysis(h.db, { itemId: it1.id, stage, inputHash: md, output: {}, outputMd: md, costUsd: 0.2 });
    const plan = save('plan', 'plan');
    const r1 = save('refine', 'r1');
    const r2 = save('refine', 'r2');
    expect(() => undoRefinement(h.db, plan.id)).toThrow(/not a refinement/);
    expect(() => undoRefinement(h.db, r1.id)).toThrow(/newer plan exists/); // pinned to what was shown
    // Regression: suggestions still waiting from the undone run go with it; accepted ones stay.
    const [waiting, kept] = addSuggestedNotes(h.db, {
      repoId: repo.id,
      itemId: it1.id,
      analysisId: r2.id,
      suggestions: [
        { scope: 'repo', body: 'waiting' },
        { scope: 'repo', body: 'kept' },
      ],
    });
    acceptNote(h.db, kept!.id);
    expect(undoRefinement(h.db, r2.id).current.id).toBe(r1.id);
    expect(listNotes(h.db, { repoId: repo.id, status: 'all' }).map((n) => n.id)).toEqual([kept!.id]);
    expect(waiting).toBeDefined();
    expect(undoRefinement(h.db, r1.id).current.id).toBe(plan.id);
    expect(latestAnalysisOf(h.db, it1.id, ['refine', 'plan'])?.id).toBe(plan.id);
    expect(itemEvents(h.db, it1.id, 'analysis.undone').map((e) => e.detail.removedId)).toEqual([
      r2.id,
      r1.id,
    ]);

    const impl = save('implement', 'impl');
    expect(() => deleteAnalysisByUser(h.db, impl.id)).toThrow(/changes <item> --discard/);
    expect(deleteAnalysisByUser(h.db, plan.id).id).toBe(plan.id);
    expect(listAnalyses(h.db, it1.id).map((a) => a.id)).toEqual([impl.id]);
    expect(itemEvents(h.db, it1.id, 'analysis.deleted')).toHaveLength(1);
  });
});

describe('drafts', () => {
  it('edits open drafts only and keeps posted ones as a record', () => {
    const repo = createRepo(h.db, { owner: 'o', name: 'r' });
    const it1 = upsertItem(h.db, repo.id, item({ number: 1 })).item;
    const d = createDraft(h.db, { itemId: it1.id, type: 'comment', body: ' hello ' });
    expect(d).toMatchObject({ body: 'hello', status: 'draft', analysisId: null });
    expect(() => createDraft(h.db, { itemId: it1.id, type: 'comment', body: '   ' })).toThrow();
    expect(updateDraftBody(h.db, d.id, 'edited').body).toBe('edited');
    // A lone \r is stored as a line break (it would hide text in a terminal); \r\n is kept.
    const cr = createDraft(h.db, { itemId: it1.id, type: 'comment', body: 'a\rb\r\nc' });
    expect(cr.body).toBe('a\nb\r\nc');
    deleteDraft(h.db, cr.id);
    expect(updateDraftBody(h.db, d.id, 'token abc\rThanks!').body).toBe('token abc\nThanks!');
    expect(updateDraftBody(h.db, d.id, 'edited').body).toBe('edited');

    const posted = markDraftPosted(h.db, d.id, 'https://github.com/o/r/issues/1#c1', 'edited');
    expect(posted).toMatchObject({ status: 'posted', githubUrl: expect.stringContaining('#c1') });
    expect(posted.postedAt).toBeInstanceOf(Date);
    expect(() => updateDraftBody(h.db, d.id, 'x')).toThrow(ConflictError);
    expect(() => deleteDraft(h.db, d.id)).toThrow(/kept as a record/);

    const d2 = createDraft(h.db, { itemId: it1.id, type: 'review', body: 'r' });
    expect(discardDraft(h.db, d2.id).status).toBe('discarded');
    expect(() => discardDraft(h.db, d2.id)).toThrow(ConflictError);
    expect(listDrafts(h.db, { status: 'discarded' }).map((x) => x.id)).toEqual([d2.id]);
    deleteDraft(h.db, d2.id);
    expect(listDrafts(h.db, { itemId: it1.id })).toHaveLength(1);
  });

  it('gives issue drafts a title, and only them (ADR 0013)', () => {
    const repo = createRepo(h.db, { owner: 'o', name: 'r' });
    const it1 = upsertItem(h.db, repo.id, item({ number: 1 })).item;
    expect(() => createDraft(h.db, { itemId: it1.id, type: 'issue', body: 'b' })).toThrow(/needs a title/);
    expect(() => createDraft(h.db, { itemId: it1.id, type: 'comment', title: 't', body: 'b' })).toThrow(
      /only issue drafts/,
    );
    const d = createDraft(h.db, { itemId: it1.id, type: 'issue', title: ' Broken link ', body: 'b' });
    expect(d.title).toBe('Broken link');
    // One line only: what is shown for approval is exactly the title GitHub gets.
    expect(() =>
      createDraft(h.db, { itemId: it1.id, type: 'issue', title: 'Fix typo\n\nSee below', body: 'b' }),
    ).toThrow(/single line/);
    expect(() => updateDraftBody(h.db, d.id, 'b', 'A\r\nB')).toThrow(/single line/);
    const c = createDraft(h.db, { itemId: it1.id, type: 'comment', body: 'c' });
    expect(() => updateDraftBody(h.db, c.id, 'c2', 'a title')).toThrow(/no title/);
    expect(updateDraftBody(h.db, d.id, 'b2', 'Broken link in README')).toMatchObject({
      title: 'Broken link in README',
      body: 'b2',
      userEdited: true,
    });
    discardDraft(h.db, d.id);
    expect(issueDraftTitles(h.db, repo.id)).toEqual(['Broken link in README']);

    // Recorded as posted only with the exact title that was filed.
    const e = createDraft(h.db, { itemId: it1.id, type: 'issue', title: 'T', body: 'b' });
    expect(() => markDraftPosted(h.db, e.id, 'https://github.com/o/r/issues/2', 'b', 'Other')).toThrow(
      ConflictError,
    );
    expect(markDraftPosted(h.db, e.id, 'https://github.com/o/r/issues/2', 'b', 'T').status).toBe('posted');
  });

  it('remembers a proposed issue after its draft and its item are deleted', () => {
    const repo = createRepo(h.db, { owner: 'o', name: 'r' });
    const it1 = upsertItem(h.db, repo.id, item({ number: 1 })).item;
    const it2 = upsertItem(h.db, repo.id, item({ number: 2 })).item;
    const a = createProposedIssue(h.db, {
      itemId: it1.id,
      analysisId: null,
      title: 'Broken link',
      body: 'b',
    });
    createProposedIssue(h.db, { itemId: it2.id, analysisId: null, title: 'Missing test', body: 'b' });
    expect(itemEvents(h.db, it1.id, 'issue.proposed')[0]!.detail).toMatchObject({
      draftId: a.id,
      title: 'Broken link',
    });
    discardDraft(h.db, a.id);
    deleteDraft(h.db, a.id);
    deleteItem(h.db, it2.id);
    expect(listDrafts(h.db, { type: 'issue' })).toEqual([]);
    expect(issueDraftTitles(h.db, repo.id).sort()).toEqual(['Broken link', 'Missing test']);
    // Another repo's proposals are its own.
    expect(issueDraftTitles(h.db, createRepo(h.db, { owner: 'o', name: 'other' }).id)).toEqual([]);
  });

  it('finds open issues with a similar title', () => {
    expect(titleSimilarity('Login button crashes on Safari', 'Safari: login button crashes')).toBe(1);
    expect(titleSimilarity('Broken link in README', 'Missing test for parse()')).toBe(0);
    expect(titleSimilarity('a', 'a')).toBe(0); // no words long enough to compare
    const repo = createRepo(h.db, { owner: 'o', name: 'r' });
    upsertItem(h.db, repo.id, item({ number: 1, title: 'Login button crashes on Safari' }));
    upsertItem(h.db, repo.id, item({ number: 2, title: 'Login button crashes', state: 'closed' }));
    upsertItem(h.db, repo.id, item({ number: 3, title: 'Login button crashes', pull_request: {} }));
    expect(
      similarOpenIssues(h.db, repo.id, 'login button crashes in Safari 17').map((i) => i.number),
    ).toEqual([1]);
    expect(similarOpenIssues(h.db, repo.id, 'Dark mode')).toEqual([]);
  });
});

describe('notes', () => {
  it('scopes item notes and supports edit/delete', () => {
    const repo = createRepo(h.db, { owner: 'o', name: 'r' });
    const i1 = upsertItem(h.db, repo.id, item({ number: 1 })).item;
    const i2 = upsertItem(h.db, repo.id, item({ number: 2 })).item;
    const rw = addNote(h.db, { repoId: repo.id, body: 'maintainers prefer small PRs' });
    addNote(h.db, { repoId: repo.id, itemId: i1.id, body: 'for #1' });
    addNote(h.db, { repoId: repo.id, itemId: i2.id, body: 'for #2' });
    expect(listNotes(h.db, { repoId: repo.id, itemId: i1.id }).map((n) => n.body)).toEqual([
      'maintainers prefer small PRs',
      'for #1',
    ]);
    expect(listNotes(h.db, { repoId: repo.id })).toHaveLength(3);
    expect(updateNote(h.db, rw.id, 'updated').body).toBe('updated');
    expect(() => addNote(h.db, { repoId: repo.id, body: ' ' })).toThrow();
    deleteNote(h.db, rw.id);
    expect(() => deleteNote(h.db, rw.id)).toThrow(NotFoundError);
  });

  it("keeps Claude's suggestions out of use until accepted, and records the decision (ADR 0009)", () => {
    const repo = createRepo(h.db, { owner: 'o', name: 'r' });
    const it1 = upsertItem(h.db, repo.id, item({ number: 7 })).item;
    const plan = saveAnalysis(h.db, {
      itemId: it1.id,
      stage: 'plan',
      inputHash: 'h',
      model: 'sonnet',
      output: {},
      outputMd: 'plan',
      costUsd: 0.1,
    });
    addNote(h.db, { repoId: repo.id, body: 'Tests need  NODE_ENV=test' });
    const saved = addSuggestedNotes(h.db, {
      repoId: repo.id,
      itemId: it1.id,
      analysisId: plan.id,
      suggestions: [
        { scope: 'repo', body: 'tests need node_env=test' }, // an existing note, differently spaced and cased
        { scope: 'repo', body: `Use pnpm, not npm. ${'x'.repeat(500)}` },
        { scope: 'item', body: '  Only   affects the v2 parser ' },
        { scope: 'item', body: 'only affects the v2 parser' }, // a duplicate within the run
        { scope: 'repo', body: '   ' },
      ],
    });
    expect(saved.map((n) => [n.status, n.source, n.itemId, n.analysisId])).toEqual([
      ['suggested', 'claude', null, plan.id],
      ['suggested', 'claude', it1.id, plan.id],
    ]);
    expect(saved[0]!.body).toHaveLength(SUGGESTION_MAX_CHARS);
    expect(saved[1]!.body).toBe('Only affects the v2 parser');
    // Only active notes are used (prompts and cache keys); the rest only when asked for.
    expect(listNotes(h.db, { repoId: repo.id, itemId: it1.id }).map((n) => n.body)).toEqual([
      'Tests need  NODE_ENV=test',
    ]);
    expect(listNotes(h.db, { repoId: repo.id, status: 'suggested' })).toHaveLength(2);
    expect(listNotes(h.db, { repoId: repo.id, status: 'all' })).toHaveLength(3);

    expect(acceptNote(h.db, saved[1]!.id, 'Only the v2 parser is affected').status).toBe('active');
    expect(dismissNote(h.db, saved[0]!.id).status).toBe('dismissed');
    expect(() => acceptNote(h.db, saved[0]!.id)).toThrow(ConflictError); // already decided
    expect(listNotes(h.db, { repoId: repo.id, itemId: it1.id }).map((n) => n.body)).toEqual([
      'Tests need  NODE_ENV=test',
      'Only the v2 parser is affected',
    ]);
    expect(itemEvents(h.db, it1.id, 'note.accepted').map((e) => e.detail)).toEqual([
      { noteId: saved[1]!.id, analysisId: plan.id, edited: true, original: 'Only affects the v2 parser' },
    ]);
    // A dismissed suggestion is never suggested again.
    expect(
      addSuggestedNotes(h.db, {
        repoId: repo.id,
        itemId: it1.id,
        analysisId: null,
        suggestions: [{ scope: 'repo', body: saved[0]!.body }],
      }),
    ).toEqual([]);
    // Where each note came from, for review.
    const memory = repoMemory(h.db, repo.id);
    expect(memory.map((n) => [n.status, n.itemNumber, n.fromStage])).toEqual([
      ['active', null, null],
      ['dismissed', 7, 'plan'],
      ['active', 7, 'plan'],
    ]);
    // Deleting the run keeps the notes it suggested.
    deleteAnalysis(h.db, plan.id);
    expect(listNotes(h.db, { repoId: repo.id, status: 'all' }).map((n) => n.analysisId)).toEqual([
      null,
      null,
      null,
    ]);
  });

  it('never re-suggests a note accepted with edits, and decides suggestions only by accept or dismiss', () => {
    const repo = createRepo(h.db, { owner: 'o', name: 'r' });
    const it1 = upsertItem(h.db, repo.id, item({ number: 1 })).item;
    const suggest = (body: string) =>
      addSuggestedNotes(h.db, {
        repoId: repo.id,
        itemId: it1.id,
        analysisId: null,
        suggestions: [{ scope: 'repo', body }],
      });
    const [n] = suggest('Run tests with NODE_ENV=test');
    // Regression: editing or deleting a waiting suggestion would skip the recorded decision.
    expect(() => updateNote(h.db, n!.id, 'x')).toThrow(/accept it with --edit/);
    expect(() => deleteNote(h.db, n!.id)).toThrow(/dismiss it/);
    acceptNote(h.db, n!.id, 'Tests and CI need NODE_ENV=test');
    // Regression: Claude's original wording is remembered after an edited accept.
    expect(suggest('run tests with  NODE_ENV=test')).toEqual([]);
    expect(updateNote(h.db, n!.id, 'now mine to edit').body).toBe('now mine to edit');
  });

  it('keeps at most SUGGESTIONS_PER_REPO suggestions waiting', () => {
    const repo = createRepo(h.db, { owner: 'o', name: 'r' });
    const it1 = upsertItem(h.db, repo.id, item({ number: 1 })).item;
    const many = Array.from({ length: SUGGESTIONS_PER_REPO + 5 }, (_, i) => ({
      scope: 'repo' as const,
      body: `fact ${i}`,
    }));
    expect(
      addSuggestedNotes(h.db, { repoId: repo.id, itemId: it1.id, analysisId: null, suggestions: many }),
    ).toHaveLength(SUGGESTIONS_PER_REPO);
    expect(
      addSuggestedNotes(h.db, {
        repoId: repo.id,
        itemId: it1.id,
        analysisId: null,
        suggestions: [{ scope: 'repo', body: 'one more' }],
      }),
    ).toEqual([]);
  });
});

describe('review fixes', () => {
  it('null in a repo patch removes the override so the global default applies again', () => {
    const r = createRepo(h.db, {
      owner: 'o',
      name: 'r',
      filters: { labels: ['bug'], ignoreBots: false },
      settings: { paused: true, models: { plan: 'opus', triage: 'haiku' } },
    });
    const u = updateRepo(h.db, r.id, {
      filters: { labels: null },
      settings: { paused: null, models: { plan: 'sonnet' } },
    });
    expect(u.filters).toEqual({ ignoreBots: false });
    expect(u.settings).toEqual({ models: { plan: 'sonnet', triage: 'haiku' } });
    expect(updateRepo(h.db, r.id, { settings: { models: null } }).settings).toEqual({});
  });

  it('validates poll state and rejects non-poll columns', () => {
    const r = createRepo(h.db, { owner: 'o', name: 'r' });
    expect(() => setRepoPollState(h.db, r.id, { owner: 'evil' } as never)).toThrow();
    expect(getRepo(h.db, r.id).owner).toBe('o');
  });

  it('maps a lost duplicate-insert race to ConflictError', () => {
    createRepo(h.db, { owner: 'o', name: 'r' });
    // Simulate the race: the pre-check misses, the unique index catches it.
    const spy = vi.spyOn(h.db, 'select').mockImplementationOnce((() => ({
      from: () => ({ where: () => ({ get: () => undefined }) }),
    })) as never);
    expect(() => createRepo(h.db, { owner: 'O', name: 'R' })).toThrow(ConflictError);
    spy.mockRestore();
  });

  it('raises NotFoundError (not raw FK errors) for missing parents', () => {
    const repo = createRepo(h.db, { owner: 'o', name: 'r' });
    expect(() => upsertItem(h.db, 999, item({ number: 1 }))).toThrow(NotFoundError);
    expect(() => saveAnalysis(h.db, { itemId: 999, stage: 'plan', inputHash: 'h', output: {} })).toThrow(
      NotFoundError,
    );
    expect(() => createDraft(h.db, { itemId: 999, type: 'comment', body: 'x' })).toThrow(NotFoundError);
    expect(() => addNote(h.db, { repoId: 999, body: 'x' })).toThrow(NotFoundError);
    expect(() => addNote(h.db, { repoId: repo.id, itemId: 999, body: 'x' })).toThrow(NotFoundError);
  });

  it('rejects notes and drafts that cross repo/item boundaries', () => {
    const a = createRepo(h.db, { owner: 'o', name: 'a' });
    const b = createRepo(h.db, { owner: 'o', name: 'b' });
    const itemB = upsertItem(h.db, b.id, item({ number: 1 })).item;
    const itemB2 = upsertItem(h.db, b.id, item({ number: 2 })).item;
    expect(() => addNote(h.db, { repoId: a.id, itemId: itemB.id, body: 'x' })).toThrow(/does not belong/);
    const an = saveAnalysis(h.db, { itemId: itemB.id, stage: 'plan', inputHash: 'h', output: {} });
    expect(() =>
      createDraft(h.db, { itemId: itemB2.id, analysisId: an.id, type: 'comment', body: 'x' }),
    ).toThrow(/different item/);
  });

  it('ignores stale (older) poll data', () => {
    const repo = createRepo(h.db, { owner: 'o', name: 'r' });
    upsertItem(h.db, repo.id, item({ number: 1, title: 'new', updated_at: '2026-12-04T10:00:00Z' }));
    const stale = upsertItem(
      h.db,
      repo.id,
      item({ number: 1, title: 'old', updated_at: '2026-12-01T00:00:00Z' }),
    );
    expect(stale).toMatchObject({ changed: false, item: { title: 'new' } });
  });

  it('draft transitions are atomic: a post records only the exact body that was sent', () => {
    const repo = createRepo(h.db, { owner: 'o', name: 'r' });
    const it1 = upsertItem(h.db, repo.id, item({ number: 1 })).item;
    const d = createDraft(h.db, { itemId: it1.id, type: 'comment', body: 'v1' });
    // The user edits while the GitHub post of "v1" is in flight:
    updateDraftBody(h.db, d.id, 'v2');
    expect(() => markDraftPosted(h.db, d.id, 'url', 'v1')).toThrow(/edited while being posted/);
    // A discard (or re-plan) that lands mid-post: GitHub has it, so the record says posted.
    discardDraft(h.db, d.id);
    expect(markDraftPosted(h.db, d.id, 'url', 'v2')).toMatchObject({ status: 'posted', githubUrl: 'url' });
    expect(() => markDraftPosted(h.db, d.id, 'url2', 'v2')).toThrow(/already posted/);
    expect(() => markDraftPosted(h.db, 12345, 'url', 'x')).toThrow(NotFoundError);
  });

  it('clears a large repo cache without hitting the SQL variable limit', () => {
    const repo = createRepo(h.db, { owner: 'o', name: 'r' });
    const insert = h.sqlite.prepare(
      "insert into items (repo_id, number, kind, title, created_at, updated_at) values (?, ?, 'issue', 't', 0, 0)",
    );
    h.sqlite.transaction(() => {
      for (let n = 1; n <= 40_000; n++) insert.run(repo.id, n);
    })();
    const anyItem = findItem(h.db, repo.id, 40_000)!;
    saveAnalysis(h.db, { itemId: anyItem.id, stage: 'plan', inputHash: 'h', output: {} });
    expect(clearAnalysisCache(h.db, { repoId: repo.id })).toBe(1);
  });
});
