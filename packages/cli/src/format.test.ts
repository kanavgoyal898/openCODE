import { describe, expect, it } from 'vitest';
import { ago, stripAnsi, styles, table, truncate, usd } from './format.js';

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
});
