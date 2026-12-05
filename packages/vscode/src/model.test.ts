import { describe, expect, it } from 'vitest';
import {
  escapeMarkdown,
  filteredRepoChildren,
  kindChildren,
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
  it('renders items with GitHub labels as tags, status colors and an open command', () => {
    const v = view(
      { type: 'item', repo, item: { ...item, labels: ['bug', 'good first issue'] }, triage },
      NOW,
    );
    expect(v).toMatchObject({
      id: 'item:5',
      label: '#12 Fix it',
      description: '★ · bug · good first issue · by a 2h',
      contextValue: 'item.pr.analyzed.starred',
      icon: 'git-pull-request',
      iconColor: 'charts.orange', // unseen
      command: { id: 'opencode.openItem' },
    });
    expect(v.tooltip).toContain('Labels: bug, good first issue');
    expect(v.tooltipMarkdown).toContain('**Triage:** relevant · bug · easy');

    const seen = view(
      { type: 'item', repo, item: { ...item, seen: true, starred: false, kind: 'issue' } },
      NOW,
    );
    expect(seen).toMatchObject({ icon: 'issues', iconColor: 'charts.blue', description: 'bug · by a 2h' });
    expect(
      view({ type: 'item', repo, item: { ...item, labels: [], starred: false, author: null } }, NOW)
        .description,
    ).toBe('2h');
    const done = view({ type: 'item', repo, item: { ...item, status: 'done' } }, NOW);
    expect(done).toMatchObject({ icon: 'pass', iconColor: 'testing.iconPassed' });
    const irrelevant = view({ type: 'item', repo, item, triage: { ...triage, relevant: false } }, NOW);
    expect(irrelevant).toMatchObject({ iconColor: 'disabledForeground' });
    expect(irrelevant.tooltipMarkdown).toContain('not relevant');
  });

  it('escapes untrusted text in hover cards', () => {
    const v = view({ type: 'item', repo, item: { ...item, title: '[x](command:evil) <img> **b**' } }, NOW);
    expect(v.tooltipMarkdown).not.toContain('[x](command:evil)');
    expect(v.tooltipMarkdown).toContain('\\[x\\]\\(command:evil\\)');
    expect(escapeMarkdown('a_b <c>')).toBe('a\\_b \\<c\\>');
    const labelled = view({ type: 'item', repo, item: { ...item, labels: ['$(warning) x'] } }, NOW);
    expect(labelled.tooltipMarkdown).toContain(String.raw`\$\(warning\) x`);
  });

  it('splits a repo into Issues and Pull requests tabs, like GitHub', () => {
    // 43 not done in openCODE, but only 41 still open on GitHub (GitHub's tab count wins).
    const issueCounts = {
      byStatus: { new: 2, analyzed: 1, backlog: 40, done: 3, ignored: 1 },
      unseen: 2,
      open: 41,
    };
    const prCounts = { byStatus: { new: 1, done: 2 }, unseen: 0, open: 1 };
    const counts = {
      byStatus: { new: 3, analyzed: 1, backlog: 40, done: 5, ignored: 1 },
      unseen: 2,
      byKind: { issue: issueCounts, pr: prCounts },
    };
    expect(
      view({ type: 'repo', repo: { ...repo, lastPolledAt: '2026-12-05T11:58:00Z' }, counts }, NOW),
    ).toMatchObject({ description: '2 new · 4 active · polled 2m', iconColor: 'charts.orange' });

    const tabs = repoChildren(repo, counts);
    expect(tabs.map((n) => view(n))).toMatchObject([
      {
        id: 'kind:1:issue',
        label: 'Issues',
        icon: 'issues',
        description: '41 open · 2 new',
        collapsible: 'expanded',
      },
      { id: 'kind:1:pr', label: 'Pull requests', icon: 'git-pull-request', description: '1 open' },
    ]);
    // An older daemon without byKind: tabs still render, just without counts.
    expect(view(repoChildren(repo, { byStatus: {}, unseen: 0 })[0]!).description).toBeUndefined();

    const children = kindChildren(repo, 'issue', [item], { counts: issueCounts, triage: { 5: triage } });
    expect(children.map((n) => view(n)).map((v) => [v.id, v.description])).toEqual([
      ['item:5', expect.any(String)],
      ['group:1:issue:backlog', '40'],
      ['group:1:issue:closed', '4'],
    ]);
    expect(children[0]).toMatchObject({ triage });
    // Group ids are unique per tab.
    expect(view(kindChildren(repo, 'pr', [])[0]!).id).toBe('group:1:pr:backlog');
  });

  it('splits filter matches by kind and hides empty tabs', () => {
    const issue = { ...item, id: 6, kind: 'issue' as const };
    const tabs = filteredRepoChildren(repo, [item, issue], { 6: triage });
    expect(tabs[0]).toMatchObject({ matches: [issue], triage: { 6: triage } }); // triage passed down
    expect(tabs.map((n) => view(n))).toMatchObject([
      { label: 'Issues', description: '1 match' },
      { label: 'Pull requests', description: '1 match' },
    ]);
    expect(filteredRepoChildren(repo, [issue]).map((n) => view(n).label)).toEqual(['Issues']);
  });

  it('marks paused repos', () => {
    expect(view({ type: 'repo', repo: { ...repo, settings: { paused: true } } })).toMatchObject({
      contextValue: 'repo.paused',
      description: 'paused',
      icon: 'debug-pause',
    });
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
