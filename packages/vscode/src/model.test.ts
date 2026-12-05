import { describe, expect, it } from 'vitest';
import {
  escapeMarkdown,
  matchesFilter,
  offlineNode,
  parseFilter,
  repoChildren,
  statusText,
  view,
  type TriageSummary,
  type WireItem,
  type WireRepo,
} from './model.js';

const NOW = Date.parse('2026-12-05T12:00:00Z');

const repo: WireRepo = { id: 1, owner: 'octo', name: 'repo', settings: {}, lastPolledAt: null };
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

describe('tree model', () => {
  it('renders items with kind icons, status colors, triage badges and an open command', () => {
    const v = view({ type: 'item', repo, item, triage }, NOW);
    expect(v).toMatchObject({
      id: 'item:5',
      label: '#12 Fix it',
      description: '★ · new · bug · easy · analyzed · 2h',
      contextValue: 'item.pr.analyzed.starred',
      icon: 'git-pull-request',
      iconColor: 'charts.orange', // unseen
      command: { id: 'opencode.openItem' },
    });
    expect(v.tooltip).toContain('Labels: bug');
    expect(v.tooltipMarkdown).toContain('**Triage:** relevant · bug · easy');

    const seen = view(
      { type: 'item', repo, item: { ...item, seen: true, starred: false, kind: 'issue' } },
      NOW,
    );
    expect(seen).toMatchObject({ icon: 'issues', iconColor: 'charts.blue', description: 'analyzed · 2h' });
    const done = view({ type: 'item', repo, item: { ...item, status: 'done' } }, NOW);
    expect(done).toMatchObject({ icon: 'pass', iconColor: 'testing.iconPassed' });
    const irrelevant = view({ type: 'item', repo, item, triage: { ...triage, relevant: false } }, NOW);
    expect(irrelevant).toMatchObject({ iconColor: 'disabledForeground' });
    expect(irrelevant.description).toContain('not relevant');
  });

  it('escapes untrusted text in hover cards', () => {
    const v = view({ type: 'item', repo, item: { ...item, title: '[x](command:evil) <img> **b**' } }, NOW);
    expect(v.tooltipMarkdown).not.toContain('[x](command:evil)');
    expect(v.tooltipMarkdown).toContain('\\[x\\]\\(command:evil\\)');
    expect(escapeMarkdown('a_b <c>')).toBe('a\\_b \\<c\\>');
    const labelled = view({ type: 'item', repo, item: { ...item, labels: ['$(warning) x'] } }, NOW);
    expect(labelled.tooltipMarkdown).toContain(String.raw`\$\(warning\) x`);
  });

  it('shows repo and group counts', () => {
    const counts = { byStatus: { new: 2, analyzed: 1, backlog: 40, done: 3, ignored: 1 }, unseen: 2 };
    expect(
      view({ type: 'repo', repo: { ...repo, lastPolledAt: '2026-12-05T11:58:00Z' }, counts }, NOW),
    ).toMatchObject({
      description: '2 new · 3 active · polled 2m',
      iconColor: 'charts.orange',
    });
    const groups = repoChildren(repo, [item], { counts, triage: { 5: triage } });
    expect(groups.map((n) => (n.type === 'group' ? view(n).description : n.type))).toEqual([
      'item',
      '40',
      '4',
    ]);
    expect(groups[0]).toMatchObject({ triage });
  });

  it('marks paused repos', () => {
    expect(view({ type: 'repo', repo: { ...repo, settings: { paused: true } } })).toMatchObject({
      contextValue: 'repo.paused',
      description: 'paused',
      icon: 'debug-pause',
    });
  });

  it('lists active items, then backlog and closed groups', () => {
    expect(repoChildren(repo, [item]).map((n) => n.type + (n.type === 'group' ? `:${n.group}` : ''))).toEqual(
      ['item', 'group:backlog', 'group:closed'],
    );
  });

  it('gives message nodes unique ids and an offline node that retries', () => {
    expect(view({ type: 'message', key: '1:backlog:empty', text: 'Empty' }).id).not.toBe(
      view({ type: 'message', key: '1:closed:empty', text: 'Empty' }).id,
    );
    expect(view(offlineNode('disconnected'))).toMatchObject({ command: { id: 'opencode.refresh' } });
    expect(view(offlineNode('connecting')).command).toBeUndefined();
  });

  it('formats the status bar', () => {
    expect(statusText({ unseen: 3 }, 0.421)).toBe('3 new · $0.42');
    expect(statusText({ unseen: 0 }, null)).toBe('up to date');
  });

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
    // is:unseen means the same as the badge: open work only, not untouched backlog.
    expect(match('is:unseen', { ...item, status: 'backlog' })).toBe(false);
    expect(match('difficulty:easy', item, { ...triage, difficulty: 'Easy' })).toBe(true);
  });
});
