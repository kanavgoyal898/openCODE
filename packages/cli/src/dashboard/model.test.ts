import { describe, expect, it } from 'vitest';
import {
  buildRows,
  groupCount,
  isEmptyFilter,
  matchesFilter,
  parseFilter,
  repoMeta,
  fitTo,
  windowByHeight,
  wrapTitle,
  repoRowIndex,
  repoTree,
  progressOf,
  rowText,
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
    // An empty group is left out; one of unknown size stays.
    const empty = buildRows({
      kind: 'issue',
      active: [issue(1)],
      groups: {},
      open: new Set(),
      counts: { byStatus: { backlog: 1 }, unseen: 0 },
    });
    expect(empty.map((r) => (r.type === 'group' ? r.group : r.type))).toEqual(['item', 'backlog']);
    expect(
      buildRows({ kind: 'issue', active: [], groups: {}, open: new Set() }).filter((r) => r.type === 'group'),
    ).toHaveLength(2);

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

  it('lines rows up in fixed columns with a progress mark, and describes the repo', () => {
    const r = rowText({ ...item, number: 7 }, 'Crash on start', 40, 3, NOW);
    expect(r.num).toBe('  #7'); // right-aligned to the widest number (3 digits)
    expect(r.age).toBe('  2h');
    expect(4 + (r.num.length + 2) + (r.title[0]!.length + 2) + r.age.length).toBe(40); // fills the row
    expect(r.title).toEqual([expect.stringMatching(/^Crash on start +$/)]);
    // A long title wraps to a second line, cut only there.
    const long = rowText(item, 'x'.repeat(80), 40, 3, NOW).title;
    expect(long).toHaveLength(2);
    expect(long[1]!.endsWith('…')).toBe(true);
    // Wide characters count as two columns.
    expect(fitTo('\u4F60\u597D\u4F60\u597D', 5)).toBe('\u4F60\u597D…');
    expect(fitTo('ab', 4)).toBe('ab  ');
    expect(progressOf({ ...item, status: 'analyzed' }).mark).toBe('◐');
    expect(progressOf({ ...item, status: 'done' }).mark).toBe('✓');
    expect(progressOf({ ...item, status: 'analyzed', queuedAt: '2026-12-05T11:00:00Z' }).mark).toBe('⋯');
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

  it('groups repositories by owner, with single-repo owners flat', () => {
    const r = (id: number, owner: string, name: string) => ({
      id,
      owner,
      name,
      settings: {},
      lastPolledAt: null,
    });
    const repos = [r(1, 'zed', 'tool'), r(2, 'Acme', 'web'), r(3, 'acme', 'api'), r(4, 'bob', 'site')];
    const label = (t: ReturnType<typeof repoTree>[number]) =>
      t.type === 'owner' ? `${t.open ? 'v' : '>'} ${t.owner} (${t.count})` : `${t.depth}:${t.repo.name}`;
    expect(repoTree(repos, new Set()).map(label)).toEqual([
      'v acme (2)',
      '1:api',
      '1:web',
      '0:site',
      '0:tool',
    ]);
    const folded = repoTree(repos, new Set(['acme']));
    expect(folded.map(label)).toEqual(['> acme (2)', '0:site', '0:tool']);
    // A repo inside a folded owner is found at its owner's row.
    expect(repoRowIndex(folded, repos[1]!)).toBe(0);
    expect(repoRowIndex(folded, repos[0]!)).toBe(2);
    expect(repoTree([], new Set())).toEqual([]);
  });

  it('wraps a long title at a space into two lines of the same width', () => {
    const t = (title: string, cols: number) => {
      const w = wrapTitle(title, cols);
      expect(w.every((l) => l.length === cols || /[\u4F60\u597D]/.test(l))).toBe(true); // padded to the width
      return w.map((l) => l.trimEnd());
    };
    expect(t('Crash when the config file is empty', 20)).toEqual(['Crash when the', 'config file is empty']);
    expect(t('short', 8)).toEqual(['short']);
    // Too long for two lines: only the second is cut.
    expect(t('one two three four five six seven', 10)).toEqual(['one two', 'three fou…']);
    // One long word breaks mid-word.
    expect(t('abcdefghijkl', 5)).toEqual(['abcde', 'fghi…']);
    // Wide characters count as two columns.
    expect(t('\u4F60\u597D \u4F60\u597D', 4)).toEqual(['\u4F60\u597D', '\u4F60\u597D']);
  });

  it('windows rows of different heights so the selected one is fully in view', () => {
    const h = [1, 2, 1, 2, 2, 1, 1, 2];
    const fits = (w: { start: number; end: number }, i: number, lines: number) =>
      i >= w.start && i < w.end && h.slice(w.start, w.end).reduce((a, b) => a + b, 0) <= lines;
    for (const i of h.keys())
      for (const lines of [2, 3, 5, 8]) expect(fits(windowByHeight(h, i, lines), i, lines)).toBe(true);
    expect(windowByHeight(h, 0, 20)).toEqual({ start: 0, end: 8 });
    expect(windowByHeight(h, 7, 4)).toEqual({ start: 5, end: 8 }); // the end fills up from above
    expect(windowByHeight([], 0, 5)).toEqual({ start: 0, end: 0 });
  });
});
