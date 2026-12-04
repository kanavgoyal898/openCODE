import { describe, expect, it } from 'vitest';
import { codeSpan, renderProfileMd, type ProfileOutput } from './profile-prompt.js';

describe('codeSpan', () => {
  it('wraps plain text', () => {
    expect(codeSpan('npm test')).toBe('`npm test`');
  });
  it('needs no escaping for pipes and backslashes', () => {
    expect(codeSpan('make a | grep b \\')).toBe('`make a | grep b \\`');
  });
  it('uses a longer fence when the text contains backticks', () => {
    expect(codeSpan('echo `date`')).toBe('`` echo `date` ``');
    expect(codeSpan('a ``b``')).toBe('``` a ``b`` ```');
  });
  it('collapses newlines', () => {
    expect(codeSpan('a &&\n  b')).toBe('`a && b`');
  });
  it('stays linear on pathological whitespace', () => {
    const start = performance.now();
    codeSpan(' '.repeat(200_000) + 'x');
    expect(performance.now() - start).toBeLessThan(200);
  });
});

describe('renderProfileMd', () => {
  const p: ProfileOutput = {
    summary: 'S',
    languages: [],
    architecture: 'A',
    modules: [],
    commands: { install: 'npm ci', build: null, test: 'cmd | tee out \\', lint: 'echo `x`' },
    conventions: [],
    contributing: ['Sign the CLA'],
    gotchas: [],
  };
  it('renders all sections with safe command spans', () => {
    const md = renderProfileMd(p, { owner: 'o', name: 'r', commitSha: 'abcdef0123456789' });
    expect(md).toContain('# o/r');
    expect(md).toContain('`abcdef012345`');
    expect(md).toContain('- **Install:** `npm ci`');
    expect(md).toContain('- **Build:** —');
    expect(md).toContain('- **Test:** `cmd | tee out \\`');
    expect(md).toContain('- **Lint:** `` echo `x` ``');
    expect(md).toContain('- Sign the CLA');
    expect(md).toContain('## Gotchas\n_None noted._');
  });
});
