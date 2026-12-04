import { describe, expect, it } from 'vitest';
import { parseRef } from './index.js';

describe('parseRef', () => {
  it('parses owner/repo', () => {
    expect(parseRef('octo/hello')).toEqual({ owner: 'octo', repo: 'hello' });
  });
  it('parses owner/repo#n', () => {
    expect(parseRef('octo/hello.js#42')).toEqual({ owner: 'octo', repo: 'hello.js', number: 42 });
  });
  it('rejects garbage', () => {
    expect(parseRef('not a ref')).toBeNull();
  });
});
