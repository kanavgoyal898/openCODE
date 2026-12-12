import { describe, expect, it } from 'vitest';
import { buildSelfReviewPrompt } from './review-prompt.js';

const base = { owner: 'o', name: 'r', baseSha: 'b'.repeat(40), planMd: '# Plan', checks: [] };
const fileDiff = (path: string, body: string) =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n${body}\n`;

describe('buildSelfReviewPrompt', () => {
  it('never asks for git (analysis runs have no Bash, ADR 0016) and lists every changed file', () => {
    const diff = fileDiff('src/a.ts', '+a') + fileDiff('src/b.ts', '+'.padEnd(70_000, 'x'));
    const p = buildSelfReviewPrompt({ ...base, diff });
    expect(p).not.toMatch(/\bgit (diff|log|show|blame)\b/);
    // Cut, but the files left out of the diff can still be read in the worktree.
    expect(p).toContain('cut');
    expect(p).toMatch(/Read/);
    expect(p).toContain('src/a.ts');
    expect(p).toContain('src/b.ts');
    expect(p.length).toBeLessThan(diff.length);
  });

  it('includes a short diff whole', () => {
    const p = buildSelfReviewPrompt({ ...base, diff: fileDiff('README.md', '+Fixed.') });
    expect(p).toContain('+Fixed.');
    expect(p).not.toContain('cut');
  });
});
