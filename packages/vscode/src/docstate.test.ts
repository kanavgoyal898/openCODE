import { describe, expect, it } from 'vitest';
import { DocVersions, expandHome } from './docstate.js';

describe('DocVersions', () => {
  it('keeps the mtime while content is unchanged, and advances it on change', () => {
    let now = 1000;
    const v = new DocVersions(() => now);
    const first = v.track('/o/r/1/plan.md', 'a');
    now = 5000;
    expect(v.track('/o/r/1/plan.md', 'a')).toBe(first); // stat after read: no false "newer" conflict
    expect(v.track('/o/r/1/plan.md', 'b')).toBe(5000);
    expect(v.track('/o/r/1/plan.md', 'c')).toBe(5001); // strictly increases even within one tick
    expect(v.track('/o/r/2/plan.md', 'a')).toBe(5000);
  });
});

describe('expandHome', () => {
  it.each([
    [undefined, undefined],
    ['  ', undefined],
    ['~', '/home/u'],
    ['~/oc-test', '/home/u/oc-test'],
    ['/abs/path', '/abs/path'],
    ['~other/x', '~other/x'],
  ])('%s → %s', (input, out) => expect(expandHome(input, '/home/u')).toBe(out));
});
