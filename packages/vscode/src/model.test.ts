import { describe, expect, it } from 'vitest';
import { offlineNode, repoChildren, statusText, view, type WireItem, type WireRepo } from './model.js';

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
};

describe('tree model', () => {
  it('renders items with menu context and an open command', () => {
    const v = view({ type: 'item', repo, item });
    expect(v).toMatchObject({
      id: 'item:5',
      label: '● #12 Fix it',
      description: 'PR · analyzed ★',
      contextValue: 'item.pr.analyzed.starred',
      icon: 'lightbulb',
      command: { id: 'opencode.openItem' },
    });
    expect(v.tooltip).toContain('Labels: bug');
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
});
