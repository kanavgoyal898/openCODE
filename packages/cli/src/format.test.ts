import { describe, expect, it } from 'vitest';
import {
  age,
  ago,
  stripAnsi,
  styles,
  table,
  terminalMarkdown,
  truncate,
  usd,
  revertMessage,
} from './format.js';

describe('format', () => {
  it('aligns columns ignoring ANSI codes', () => {
    const c = styles(true);
    const out = table([
      [c.bold('a'), 'xx', 'end'],
      ['bbb', 'y', 'e'],
    ]).split('\n');
    expect(out[1]).toBe('bbb  y   e');
    expect(stripAnsi(out[0]!)).toBe('a    xx  end');
  });
  it('formats money, time and long text', () => {
    expect(usd(0)).toBe('$0.00');
    expect(usd(0.0027)).toBe('$0.0027');
    expect(usd(1.5)).toBe('$1.50');
    expect(ago(new Date(Date.now() - 90_000))).toBe('1m ago');
    expect(ago(null)).toBe('—');
    expect(truncate('a  b\nc', 10)).toBe('a b c');
    expect(truncate('abcdefghijk', 5)).toBe('abcd…');
    expect(styles(false).red('x')).toBe('x');
  });

  it('fits tables to the terminal and renders compact ages', () => {
    const out = table([['a', 'a long title that will not fit in the terminal']], ['X', 'TITLE'], {
      maxWidth: 25,
    });
    expect(out.split('\n')[1]).toBe(
      'a  a long title that will…'.slice(0, 3) +
        truncate('a long title that will not fit in the terminal', 22),
    );
    const now = Date.parse('2026-12-05T12:00:00Z');
    expect(age('2026-12-05T11:59:30Z', now)).toBe('30s');
    expect(age('2026-12-05T09:00:00Z', now)).toBe('3h');
    expect(age('2026-10-01T12:00:00Z', now)).toBe('2mo');
    expect(age('2023-01-01T00:00:00Z', now)).toBe('3y');
    expect(age(null)).toBe('—');
  });
  it('styles Markdown only when colour is on', () => {
    const c = styles(true);
    const md = '## Steps\nRun `npm test` and **ship** [docs](https://e.com)';
    expect(terminalMarkdown(md, c, false)).toBe(md);
    const out = stripAnsi(terminalMarkdown(md, c, true));
    expect(out).toBe('STEPS\nRun npm test and ship docs (https://e.com)');
  });
  it('handles review edge cases: widths, invalid dates, fences and code spans', () => {
    expect(age('not a date')).toBe('—');
    expect(ago('not a date')).toBe('—');
    expect(stripAnsi(table([['修复崩溃', 'x']]))).toBe('修复崩溃  x');
    expect(truncate('ab🚀🚀cd', 4)).toBe('ab…'); // never splits the emoji
    expect(truncate('修复崩溃问题', 5)).toBe('修复…');
    const c = styles(true);
    const md = [
      '~~~',
      '**not bold**',
      '~~~',
      'use ``a `b` c`` and [wiki](https://en.wikipedia.org/wiki/Foo_(bar)) **x**',
    ].join('\n');
    const out = terminalMarkdown(md, c, true);
    expect(out).toContain(c.cyan('**not bold**'));
    expect(out).toContain(c.cyan('a `b` c'));
    expect(stripAnsi(out)).toContain('wiki (https://en.wikipedia.org/wiki/Foo_(bar)) x');
  });
});

describe('revertMessage', () => {
  it('says what came back and whether reverting again does anything', () => {
    expect(revertMessage({ userEdited: true, versions: [{}] }, 'Y')).toBe(
      'the plan is now your previous edit. Y to go back further.',
    );
    expect(revertMessage({ userEdited: false, versions: [{}] }, 'Revert again')).toBe(
      "the plan is now Claude's version. Revert again to go back further.",
    );
    // Regression: at Claude's original there is nothing further.
    expect(revertMessage({ userEdited: false, versions: [] }, 'Y')).toBe(
      "the plan is now Claude's original. There is nothing further to revert.",
    );
    // An edit from before versions were kept: only Claude's stored output is left, if it renders.
    expect(revertMessage({ userEdited: true }, 'Y')).toContain("Y to get Claude's original back, if");
  });
});
