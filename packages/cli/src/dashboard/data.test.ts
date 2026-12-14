import { describe, expect, it, vi } from 'vitest';
import { loadLists } from './data.js';
import type { WireItem } from './model.js';

const item = (id: number, kind: WireItem['kind'], status: string): WireItem => ({
  id,
  repoId: 1,
  number: id,
  kind,
  title: `#${id}`,
  state: 'open',
  status,
  starred: false,
  seen: true,
  htmlUrl: null,
  author: null,
  labels: [],
});

describe('loadLists', () => {
  it('asks the daemon for the top list and the open groups in one call', async () => {
    const top = [item(1, 'issue', 'triaged'), item(2, 'pr', 'new')];
    const backlog = [item(3, 'issue', 'backlog')];
    const call = vi.fn(async () => [top, backlog]);
    const r = await loadLists(call as never, 1, 'issue', ['backlog']);
    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith('items.lists', {
      repoId: 1,
      lists: [
        { status: ['new', 'triaged', 'analyzed', 'approved', 'implementing'] },
        { status: ['backlog'], kind: 'issue' },
      ],
      limit: 5000,
    });
    expect(r).toEqual({ active: top, groups: { backlog } });
  });
});
