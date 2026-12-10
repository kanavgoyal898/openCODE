import { describe, expect, it } from 'vitest';
import type { Detail } from './data.js';
import { fitHints, footerHints, HELP_GROUPS, HELP_ROWS, itemHints } from './keys.js';

const base: Detail = {
  item: {
    id: 1,
    repoId: 1,
    number: 12,
    kind: 'issue',
    title: 'Crash on start',
    state: 'open',
    status: 'analyzed',
    starred: false,
    seen: true,
    htmlUrl: 'https://github.com/octo/repo/issues/12',
    labels: [],
  },
  repo: { id: 1, owner: 'octo', name: 'repo', settings: {}, lastPolledAt: null },
  analyses: [],
  drafts: [],
  notes: [],
};
const plan = {
  id: 2,
  stage: 'plan',
  model: 'sonnet',
  costUsd: 0.08,
  output: {},
  outputMd: '## Summary\nGuard it.',
  createdAt: '2026-12-05T11:00:00Z',
};
const keys = (h: readonly (readonly [string, string])[]) => h.map(([k]) => k);

describe('footer hints', () => {
  it('offer only what works for the item now', () => {
    expect(keys(itemHints(base))).toEqual(['p', 't']);
    const planned: Detail = {
      ...base,
      analyses: [plan],
      drafts: [
        { id: 3, itemId: 1, type: 'comment', body: 'hi', status: 'draft' },
        { id: 4, itemId: 1, type: 'issue', title: 'Other bug', body: 'x', status: 'draft' },
      ],
      suggestedNotes: 1,
    };
    expect(keys(itemHints(planned))).toEqual(['a', 'I', 'm', 'b', 'i', 'r']);
    // Implemented: open the PR and view the changes, no second implementation.
    const done: Detail = {
      ...base,
      analyses: [plan],
      impl: { branch: 'opencode/issue-12', worktree: '/w', commitSha: 'abc1234' },
    } as Detail;
    // Not reviewed yet, so w comes before o.
    expect(keys(itemHints(done))).toEqual(['w', 'o', 'v', 'r']);
    const reviewed = { ...done, impl: { ...done.impl!, review: { verdict: 'ready', mustFix: 0 } } } as Detail;
    expect(keys(itemHints(reviewed))).toEqual(['o', 'v', 'r']);
    // A closed issue can't be implemented.
    expect(keys(itemHints({ ...base, analyses: [plan], item: { ...base.item, state: 'closed' } }))).toEqual([
      'r',
    ]);
  });

  it('depend on the focused pane', () => {
    expect(keys(footerHints({ pane: 'repos', detail: null, hasItem: true }))).toContain('n');
    expect(keys(footerHints({ pane: 'repos', detail: null, hasItem: true, ownerRow: true }))).not.toContain(
      'space',
    );
    const items = keys(footerHints({ pane: 'items', detail: base, hasItem: true }));
    expect(items.slice(0, 4)).toEqual(['↑↓', 'enter', 'p', 't']);
    expect(items).toContain('x');
    expect(keys(footerHints({ pane: 'items', detail: null, hasItem: false }))).not.toContain('x');
    const detail = keys(footerHints({ pane: 'detail', detail: base, hasItem: true }));
    expect(detail).toEqual(['↑↓', 'esc', 'p', 't', 'g']); // no draft to edit, no comments
    const withAll = keys(
      footerHints({
        pane: 'detail',
        detail: { ...base, drafts: [{ id: 3, itemId: 1, type: 'comment', body: 'hi', status: 'draft' }] },
        hasItem: true,
        hasComments: true,
      }),
    );
    expect(withAll).toEqual(['↑↓', 'esc', 'a', 'p', 't', 'e', 'C', 'g']);
  });

  it('fit the width without cutting a hint, always ending with ? keys and q quit', () => {
    const hints = footerHints({ pane: 'items', detail: base, hasItem: true });
    for (const width of [30, 60, 90, 200]) {
      const line = fitHints(hints, width);
      expect(line.endsWith('? keys   q quit')).toBe(true);
      if (width >= 30) expect(line.length).toBeLessThanOrEqual(width);
    }
    expect(fitHints(hints, 60)).toBe('↑↓ move   enter open   p plan   t triage   ? keys   q quit');
    expect(fitHints(hints, 10)).toBe('? keys   q quit');
  });
});

describe('help', () => {
  it('groups every key under a heading', () => {
    expect(HELP_GROUPS.map((g) => g.title)).toContain('Write code (in a local worktree)');
    const all = HELP_GROUPS.flatMap((g) => g.keys.map(([k]) => k));
    expect(new Set(all).size).toBe(all.length);
    for (const k of ['a', 'I', 'i', 'o', 'b', 'm', 'q']) expect(all).toContain(k);
    expect(HELP_ROWS.filter((r) => 'heading' in r)).toHaveLength(HELP_GROUPS.length);
  });
});
