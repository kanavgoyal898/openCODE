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
  it('reads the top list and the open groups in one call, and splits them by status', async () => {
    const all = [
      item(1, 'issue', 'triaged'),
      item(2, 'pr', 'new'),
      item(3, 'issue', 'backlog'),
      item(4, 'pr', 'backlog'),
    ];
    const call = vi.fn(async () => all);
    const r = await loadLists(call as never, 1, 'issue', ['backlog']);
    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith(
      'items.list',
      expect.objectContaining({ repoId: 1, status: expect.arrayContaining(['triaged', 'backlog']) }),
    );
    expect(r.active.map((i) => i.id)).toEqual([1, 2]); // every kind, as before
    expect(r.groups).toEqual({ backlog: [all[2]] }); // the shown kind only
  });
});
