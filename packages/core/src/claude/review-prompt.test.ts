import { describe, expect, it } from 'vitest';
import { buildSelfReviewPrompt } from './review-prompt.js';

const base = { owner: 'o', name: 'r', baseSha: 'b'.repeat(40), planMd: '# Plan', checks: [] };
const fileDiff = (path: string, body: string) =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n${body}\n`;

describe('buildSelfReviewPrompt', () => {
  it('never asks for git (analysis runs have no Bash, ADR 0016) and lists every changed file', () => {
    const diff = fileDiff('src/a.ts', '+a') + fileDiff('src/b.ts', '+'.padEnd(70_000, 'x'));
    // The exact paths come from git, not from the diff's headers (quoted or odd names survive).
    const files = ['src/a.ts', 'src/b.ts', 'docs/café b.md'];
    const p = buildSelfReviewPrompt({ ...base, diff, files });
    expect(p).not.toMatch(/\bgit (diff|log|show|blame)\b/);
    // Cut, but the files left out of the diff can still be read in the worktree.
    expect(p).toContain('cut');
    expect(p).toMatch(/Read/);
    for (const f of files) expect(p).toContain(f);
    expect(p.length).toBeLessThan(diff.length);
  });

  it('keeps hidden characters visible and bounds the file list', () => {
    const p = buildSelfReviewPrompt({ ...base, diff: fileDiff('a.ts', '+x\u200By\u202E'), files: ['a.ts'] });
    expect(p).toContain('+x\\u{200b}y\\u{202e}');
    const files = Array.from({ length: 30_000 }, (_, i) => `vendor/pkg/file-${i}.js`);
    const big = buildSelfReviewPrompt({ ...base, diff: 'x'.repeat(70_000), files });
    expect(big.length).toBeLessThan(90_000);
    // Marking happens before cutting.
    const flood = buildSelfReviewPrompt({ ...base, diff: '+' + '\u200B'.repeat(70_000), files: ['a.ts'] });
    expect(flood.length).toBeLessThan(90_000);
  });

  it('includes a short diff whole', () => {
    const p = buildSelfReviewPrompt({
      ...base,
      diff: fileDiff('README.md', '+Fixed.'),
      files: ['README.md'],
    });
    expect(p).toContain('+Fixed.');
    expect(p).not.toContain('cut');
  });
});
