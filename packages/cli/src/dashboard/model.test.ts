import { describe, expect, it } from 'vitest';
import {
  buildRows,
  groupCount,
  isEmptyFilter,
  matchesFilter,
  parseFilter,
  repoMeta,
  rowMeta,
  rowRight,
  shortAge,
  type TriageSummary,
  type WireItem,
} from './model.js';

const NOW = Date.parse('2026-12-05T12:00:00Z');
const item: WireItem = {
  id: 5,
  repoId: 1,
  number: 12,
  kind: 'pr',
  title: 'Fix it',
  state: 'open',
  status: 'analyzed',
  starred: true,
  seen: false,
  htmlUrl: null,
  author: 'a',
  labels: ['bug'],
  ghUpdatedAt: '2026-12-05T10:00:00Z',
};
const triage: TriageSummary = {
  relevant: true,
  category: 'bug',
  difficulty: 'easy',
  summary: 'Crash',
  reason: 'Clear',
};
const issue = (id: number, status = 'new'): WireItem => ({ ...item, id, number: id, kind: 'issue', status });

describe('dashboard model', () => {
  it('filters items', () => {
    const match = (q: string, i: WireItem = item, t: TriageSummary | undefined = triage) =>
      matchesFilter(i, t, parseFilter(q));
    expect(match('fix')).toBe(true);
    expect(match('FIX it')).toBe(true);
    expect(match('nothing')).toBe(false);
    expect(match('is:unseen is:pr is:starred is:relevant')).toBe(true);
    expect(match('is:issue')).toBe(false);
    expect(match('label:bu difficulty:easy cat:bug author:a #12')).toBe(true);
    expect(match('#13')).toBe(false);
    expect(match('status:analyzed')).toBe(true);
    expect(matchesFilter(item, undefined, parseFilter('is:relevant'))).toBe(false); // never triaged
    expect(match('label:"good first"', { ...item, labels: ['good first issue'] })).toBe(true);
    expect(parseFilter('weird:thing').text).toEqual(['weird:thing']);
    // is:unseen means open work you haven't looked at, not untouched backlog.
    expect(match('is:unseen', { ...item, status: 'backlog' })).toBe(false);
    expect(match('difficulty:easy', item, { ...triage, difficulty: 'Easy' })).toBe(true);
    expect(isEmptyFilter(parseFilter('   '))).toBe(true);
  });

  it('lists a tab as active items, then the Backlog and Done & ignored groups', () => {
    const counts = { byStatus: { backlog: 4, done: 2, ignored: 1 }, unseen: 1 };
    const rows = buildRows({
      kind: 'issue',
      active: [issue(1), { ...item, id: 9 }],
      groups: {},
      open: new Set(),
      counts,
    });
    expect(rows).toEqual([
      { type: 'item', item: issue(1) },
      { type: 'group', group: 'backlog', count: 4, open: false },
      { type: 'group', group: 'closed', count: 3, open: false },
    ]);
    expect(groupCount(undefined, 'closed')).toBeUndefined();

    // Expanded groups list their items of this kind (or say they're loading).
    const open = buildRows({
      kind: 'issue',
      active: [],
      groups: { backlog: [issue(2, 'backlog'), { ...item, id: 8, status: 'backlog' }] },
      open: new Set(['backlog', 'closed']),
      counts,
    });
    expect(open.map((r) => (r.type === 'item' ? r.item.id : r.type === 'empty' ? r.text : r.group))).toEqual([
      'Nothing needs a look right now.',
      'backlog',
      2,
      'closed',
      'Loading…',
    ]);
  });

  it('lists only the matches of this kind while filtering', () => {
    const rows = buildRows({
      kind: 'pr',
      active: [],
      groups: {},
      open: new Set(),
      filtered: [issue(1), item],
    });
    expect(rows).toEqual([{ type: 'item', item }]);
    expect(
      buildRows({ kind: 'issue', active: [], groups: {}, open: new Set(), filtered: [item] })[0],
    ).toMatchObject({
      type: 'empty',
    });
  });

  it('formats compact ages', () => {
    expect(shortAge('2026-12-05T10:00:00Z', NOW)).toBe('2h');
    expect(shortAge('2026-12-05T11:59:30Z', NOW)).toBe('now');
    expect(shortAge(null, NOW)).toBe('');
    expect(shortAge('garbage', NOW)).toBe('');
  });

  it('tags rows with status, difficulty and comments, and describes the repo', () => {
    expect(rowMeta(item, triage)).toEqual(['analyzed', 'easy']);
    expect(rowMeta({ ...item, status: 'new', commentsCount: 4 }, undefined)).toEqual(['4c']);
    expect(rowMeta({ ...item, status: 'backlog' }, { ...triage, difficulty: 'Hard' })).toEqual(['hard']);
    expect(rowRight(item, triage, ['bug'], 90, NOW)).toBe('analyzed easy  bug  2h');
    // Regression: in a narrow pane the tags are cut too, so they can't push the title out.
    const busy = { ...item, status: 'implementing', commentsCount: 12 };
    const narrow = rowRight(busy, { ...triage, difficulty: 'hard' }, ['bug', 'docs'], 30, NOW);
    expect(narrow).toBe('implement…  2h'); // room = 30 / 3
    expect(narrow.length).toBeLessThanOrEqual(10 + 2 + 2);
    const repo = { id: 1, owner: 'o', name: 'r', settings: {}, lastPolledAt: '2026-12-05T11:57:00Z' };
    expect(repoMeta(repo, NOW)).toEqual(['polled 3m ago']);
    expect(repoMeta({ ...repo, lastPolledAt: '2026-12-05T11:59:50Z' }, NOW)).toEqual(['polled just now']);
    expect(repoMeta({ ...repo, lastPolledAt: 'garbage' }, NOW)).toEqual(['not polled yet']);
    expect(repoMeta({ ...repo, lastPolledAt: null, settings: { lazy: true, paused: true } }, NOW)).toEqual([
      'not polled yet',
      'lazy',
      'paused',
    ]);
  });
});
