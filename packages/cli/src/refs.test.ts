import { describe, expect, it } from 'vitest';
import { formatRef, parseItemRef, parseRef, parseRepoRef, UsageError } from './refs.js';

describe('refs', () => {
  it('parses repos from names and URLs', () => {
    for (const s of ['octo/repo', 'https://github.com/octo/repo', 'github.com/octo/repo.git', 'octo/repo/']) {
      expect(parseRepoRef(s)).toEqual({ owner: 'octo', name: 'repo' });
    }
  });
  it('parses items from #n, /n and issue/PR URLs', () => {
    for (const s of [
      'octo/repo#12',
      'octo/repo/12',
      'https://github.com/octo/repo/issues/12',
      'https://github.com/octo/repo/pull/12/files',
      'https://github.com/octo/repo/issues/12#issuecomment-1',
    ]) {
      expect(parseItemRef(s)).toEqual({ owner: 'octo', name: 'repo', number: 12 });
    }
  });
  it('rejects junk with a usage error', () => {
    for (const s of ['octo', 'a/b/c', 'octo/re po', '../x', 'octo/repo#0', 'octo/repo#x']) {
      expect(() => (s.includes('#') ? parseItemRef(s) : parseRepoRef(s))).toThrow(UsageError);
    }
  });
  it('handles pathological slash runs quickly (no ReDoS)', () => {
    const t = Date.now();
    expect(() => parseRepoRef(`a${'/'.repeat(100_000)}x`)).toThrow(UsageError);
    expect(parseRepoRef(`octo/repo${'/'.repeat(100_000)}`)).toEqual({ owner: 'octo', name: 'repo' });
    expect(Date.now() - t).toBeLessThan(500);
  });
  it('parseRef picks the right kind', () => {
    expect(formatRef(parseRef('o/r#3'))).toBe('o/r#3');
    expect(formatRef(parseRef('o/r'))).toBe('o/r');
  });
});
