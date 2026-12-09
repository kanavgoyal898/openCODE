import { describe, expect, it } from 'vitest';
import { paneLayout, repoBadges } from './layout.js';

describe('pane layout', () => {
  it('shows three panes when wide, the repos only as wide as their names, the detail widest', () => {
    const l = paneLayout(140, 'items', 15);
    expect(l.show).toEqual(['repos', 'items', 'detail']);
    expect(l.repos).toBe(26); // the minimum
    expect(l.repos + l.items + l.detail).toBe(140);
    expect(l.detail).toBeGreaterThan(l.items);
    expect(paneLayout(140, 'items', 60).repos).toBe(28); // the maximum
  });

  it('shows items and detail side by side on a medium terminal; the repos replace the items', () => {
    expect(paneLayout(100, 'items', 15).show).toEqual(['items', 'detail']);
    expect(paneLayout(100, 'detail', 15).show).toEqual(['items', 'detail']);
    const r = paneLayout(100, 'repos', 15);
    expect(r.show).toEqual(['repos', 'detail']);
    expect(r.repos + r.detail).toBe(100);
  });

  it('shows one pane at a time on a narrow terminal', () => {
    expect(paneLayout(80, 'detail', 15)).toEqual({ show: ['detail'], repos: 80, items: 80, detail: 80 });
  });

  it('names the badges in the singular and plural', () => {
    expect(repoBadges({ unseen: 2, suggestedNotes: 1 })).toEqual(['2 new', '1 note']);
    expect(repoBadges({ suggestedNotes: 3 })).toEqual(['3 notes']);
    expect(repoBadges(undefined)).toEqual([]);
  });
});
