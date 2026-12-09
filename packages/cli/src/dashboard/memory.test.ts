import { describe, expect, it } from 'vitest';
import { memoryEntries, memoryLines, type MemoryData, type MemoryNote } from './memory.js';

const note = (over: Partial<MemoryNote> & { id: number; body: string }): MemoryNote => ({
  status: 'active',
  source: 'user',
  itemId: null,
  itemNumber: null,
  fromStage: null,
  ...over,
});

const data: MemoryData = {
  profile: { revision: 4, commitSha: 'abcdef0123', userEdited: true, profileMd: 'x'.repeat(2500) },
  notes: [
    note({ id: 1, body: 'Repo note' }),
    note({ id: 2, body: 'On #7', itemId: 70, itemNumber: 7 }),
    note({ id: 3, body: 'On #9', itemId: 90, itemNumber: 9 }),
    note({
      id: 4,
      body: 'Suggested\x1b[2K text',
      status: 'suggested',
      source: 'claude',
      itemNumber: 7,
      fromStage: 'plan',
    }),
    note({ id: 5, body: 'Gone', status: 'dismissed', source: 'claude' }),
    note({ id: 6, body: 'Accepted one', source: 'claude' }),
  ],
};

describe('memory view', () => {
  it('orders suggestions first, then the open item, the repo, and other items; dismissed are only counted', () => {
    expect(memoryEntries(data, 70).map((n) => n.id)).toEqual([4, 2, 1, 6, 3]);
    expect(memoryEntries(data, null).map((n) => n.id)).toEqual([4, 1, 6, 2, 3]);
  });

  it('renders sections, provenance and the cursor, with untrusted text made visible', () => {
    const { lines, cursorLine } = memoryLines(data, { itemId: 70, itemNumber: 7, cursor: 1 });
    const text = lines.map((l) => l.text);
    expect(text).toContain('rev 4 at abcdef0 · edited by you · 3k chars   E edit · R rebuild');
    expect(text).toContain('Suggested by Claude (1)');
    expect(text).toContain('  repo   Suggested\\u{1b}[2K text'); // escapes can't reach the terminal
    expect(text).toContain('         from the plan of #7');
    expect(text).toContain('Notes for #7 (1)');
    expect(lines[cursorLine]).toEqual({ text: '› #7     On #7', tone: 'accent' });
    expect(text).toContain('Notes on other items (1)');
    expect(text).toContain('         suggested by Claude, accepted by you');
    expect(text.at(-1)).toBe('1 dismissed (never suggested again)');
  });

  it('says what to do when there is nothing yet', () => {
    const { lines } = memoryLines(
      { profile: null, notes: [] },
      { itemId: null, itemNumber: null, cursor: 0 },
    );
    const text = lines.map((l) => l.text);
    expect(text).toContain('None yet: built on the first plan, or press R to build it now.');
    expect(text).toContain('None waiting.');
    expect(text).toContain('None yet: press a to add one.');
    expect(text.some((t) => t.startsWith('Notes for'))).toBe(false);
  });
});
