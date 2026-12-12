import { describe, expect, it } from 'vitest';
import { draftBodyHash, draftText, hasDeceptiveChars, showDeceptiveChars } from './drafts.js';

describe('draft text helpers', () => {
  it('hashes the exact text', () => {
    expect(draftBodyHash('a')).toMatch(/^[0-9a-f]{64}$/);
    expect(draftBodyHash('a')).not.toBe(draftBodyHash('a\n'));
  });

  it('approves an issue draft by its title and body together, other drafts by their body', () => {
    expect(draftText({ type: 'comment', title: null, body: 'b' })).toBe('b');
    expect(draftText({ type: 'issue', title: 'T', body: 'b' })).toBe('T\n\nb');
    expect(draftText({ type: 'issue', title: 'T2', body: 'b' })).not.toBe(
      draftText({ type: 'issue', title: 'T', body: 'b' }),
    );
  });

  it('flags controls and bidi overrides but not normal text', () => {
    expect(hasDeceptiveChars('Hello\n\tworld\r\n — “quotes” émoji \u{1F44D}')).toBe(false);
    for (const t of ['\x1b[2J', '\u0085', '‮', '⁦', '\x7f', '\x00']) expect(hasDeceptiveChars(t)).toBe(true);
    expect(showDeceptiveChars('a\x1b[8mb‮c')).toBe('a\\u{1b}[8mb\\u{202e}c');
  });

  it('flags invisible characters, shows direction marks without refusing them, and allows the joiners', () => {
    // Everything the prompt sanitizer treats as invisible (\p{Cf}, U+034F, U+E0100-E01EF):
    // zero-width space, word joiner, invisible operators, BOM, soft hyphen, tag characters (ASCII
    // smuggling), interlinear annotation marks. They can hide text or a link, so they are refused.
    const hidden = [
      '\u200B',
      '\u2060',
      '\u2064',
      '\uFEFF',
      '\u00AD',
      '\u{E0041}',
      '\uFFF9',
      '\u034F',
      '\u{E0100}',
    ];
    for (const ch of hidden) {
      expect(hasDeceptiveChars(`see https://ex${ch}ample.com`)).toBe(true);
      expect(showDeceptiveChars(`a${ch}b`)).toBe(`a\\u{${ch.codePointAt(0)!.toString(16)}}b`);
    }
    // Direction marks: right-to-left text needs them next to URLs and numbers, so a draft holding
    // them can be posted, but the approval shows exactly where they are.
    for (const ch of ['\u200E', '\u200F', '\u061C']) {
      expect(hasDeceptiveChars(`\u05E9\u05DC\u05D5\u05DD ${ch}https://example.com`)).toBe(false);
      expect(showDeceptiveChars(`a${ch}b`)).toBe(`a\\u{${ch.codePointAt(0)!.toString(16)}}b`);
    }
    // ZWJ and ZWNJ: emoji sequences and scripts such as Persian need them.
    expect(
      hasDeceptiveChars('\u{1F469}\u200D\u{1F4BB} \u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645'),
    ).toBe(false);
    expect(showDeceptiveChars('a\u200Db')).toBe('a\u200Db');
  });

  it('flags a lone carriage return, but not a Windows line ending', () => {
    for (const t of ['token abc\rThanks!', 'ends with\r', '\r\rn']) expect(hasDeceptiveChars(t)).toBe(true);
    expect(hasDeceptiveChars('one\r\ntwo\r\n')).toBe(false);
  });
});
