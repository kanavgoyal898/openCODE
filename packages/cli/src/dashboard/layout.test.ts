import { describe, expect, it } from 'vitest';
import { paneLayout } from './layout.js';

describe('pane layout', () => {
  it('shows three panes when wide, the repos only as wide as their names, the detail widest', () => {
    const l = paneLayout(140, 'items', 15);
    expect(l.show).toEqual(['repos', 'items', 'detail']);
    expect(l.repos).toBe(30); // the minimum
    expect(l.repos + l.items + l.detail).toBe(140);
    expect(l.detail).toBeGreaterThan(l.items);
    // The detail wraps long text, so it gets three fifths of the room beside the repos.
    expect([l.items, l.detail]).toEqual([44, 66]);
    expect(paneLayout(140, 'items', 34).repos).toBe(38); // the names plus border and padding
    expect(paneLayout(140, 'items', 60).repos).toBe(40); // the maximum
  });

  it('uses the width the user chose for the repos, kept within bounds', () => {
    const l = paneLayout(140, 'items', 15, 55);
    expect(l.repos).toBe(55);
    expect(l.repos + l.items + l.detail).toBe(140);
    expect(paneLayout(140, 'items', 15, 5).repos).toBe(20); // the narrowest
    expect(paneLayout(140, 'items', 15, 200).repos).toBe(70); // leaves the items and detail 70
    expect(paneLayout(120, 'items', 15, 200).repos).toBe(50);
  });

  it('shows items and detail side by side on a medium terminal; the repos replace the items', () => {
    expect(paneLayout(100, 'items', 15).show).toEqual(['items', 'detail']);
    expect(paneLayout(100, 'detail', 15).show).toEqual(['items', 'detail']);
    const r = paneLayout(100, 'repos', 15);
    expect(r.show).toEqual(['repos', 'detail']);
    expect(r.repos + r.detail).toBe(100);
    expect(paneLayout(100, 'repos', 15, 30)).toEqual(r); // a chosen width applies to three panes only
  });

  it('shows one pane at a time on a narrow terminal', () => {
    expect(paneLayout(80, 'detail', 15)).toEqual({ show: ['detail'], repos: 80, items: 80, detail: 80 });
  });
});
