import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * No emoji anywhere in the repository: code, dashboard and CLI text, docs (AGENTS.md §5).
 * Tests that need emoji as untrusted input write them as escapes (`'\u{1F680}'`).
 */
const root = fileURLToPath(new URL('../../../', import.meta.url));
// CHANGELOG.md is written by release-please, whose "BREAKING CHANGES" heading carries a sign.
const SKIP = new Set(['CHANGELOG.md', 'package-lock.json']);
const PICTOGRAPHIC = /\p{Extended_Pictographic}/u;

describe('the repository', () => {
  it('has no emoji in any tracked text file', () => {
    const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
      .split('\0')
      .filter((f) => f && !SKIP.has(f));
    expect(files.length).toBeGreaterThan(50);
    const found: string[] = [];
    for (const file of files) {
      let text: string;
      try {
        text = readFileSync(`${root}${file}`, 'utf8');
      } catch {
        continue; // deleted in the working tree
      }
      if (text.includes('\0')) continue; // binary (images, old .vsix builds)
      text.split('\n').forEach((line, i) => {
        const m = PICTOGRAPHIC.exec(line);
        if (m) found.push(`${file}:${i + 1}: ${m[0]} (U+${m[0].codePointAt(0)!.toString(16).toUpperCase()})`);
      });
    }
    expect(found).toEqual([]);
  });
});
