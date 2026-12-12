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

  it('flags invisible characters and direction marks, but not the joiners emoji and scripts need', () => {
    // Zero-width space, the direction marks, word joiner and invisible operators, and the BOM can
    // hide text or change how it reads without showing anything.
    for (const ch of ['\u200B', '\u200E', '\u200F', '\u061C', '\u2060', '\u2064', '\uFEFF']) {
      expect(hasDeceptiveChars(`see https://ex${ch}ample.com`)).toBe(true);
      expect(showDeceptiveChars(`a${ch}b`)).toBe(`a\\u{${ch.codePointAt(0)!.toString(16)}}b`);
    }
    // ZWJ and ZWNJ: emoji sequences and scripts such as Persian need them.
    expect(
      hasDeceptiveChars('\u{1F469}\u200D\u{1F4BB} \u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645'),
    ).toBe(false);
  });

  it('flags a lone carriage return, but not a Windows line ending', () => {
    for (const t of ['token abc\rThanks!', 'ends with\r', '\r\rn']) expect(hasDeceptiveChars(t)).toBe(true);
    expect(hasDeceptiveChars('one\r\ntwo\r\n')).toBe(false);
  });
});
