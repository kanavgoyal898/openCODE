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

  it('shows every invisible character, and refuses only those with no use in normal text', () => {
    const shown = (ch: string) => `a\\u{${ch.codePointAt(0)!.toString(16)}}b`;
    // Refused: bidi overrides and isolates, zero-width space, word joiner and invisible operators,
    // BOM, interlinear annotation marks, the deprecated language tag. They can hide a link or text.
    const refused = ['\u202E', '\u2066', '\u200B', '\u2060', '\u2064', '\uFEFF', '\uFFF9', '\u{E0001}'];
    for (const ch of refused) {
      expect(hasDeceptiveChars(`see https://ex${ch}ample.com`)).toBe(true);
      expect(showDeceptiveChars(`a${ch}b`)).toBe(shown(ch));
    }
    // Shown, so the approver sees exactly where they are, but posted: normal text uses them.
    // Direction marks (RTL text), joiners (emoji, Persian), soft hyphen, Arabic number signs,
    // tag characters (subdivision flags), ideographic variation selectors (CJK names), U+034F.
    const postable = [
      '\u200E',
      '\u200F',
      '\u061C',
      '\u200D',
      '\u200C',
      '\u00AD',
      '\u0600',
      '\u{E0067}',
      '\u{E0100}',
      '\u034F',
    ];
    for (const ch of postable) {
      expect(hasDeceptiveChars(`a${ch}b`)).toBe(false);
      expect(showDeceptiveChars(`a${ch}b`)).toBe(shown(ch));
    }
    // So a joiner hidden in a link is visible for approval.
    expect(showDeceptiveChars('https://ex\u200Dample.com')).toBe('https://ex\\u{200d}ample.com');
  });

  it('flags a lone carriage return, but not a Windows line ending', () => {
    for (const t of ['token abc\rThanks!', 'ends with\r', '\r\rn']) expect(hasDeceptiveChars(t)).toBe(true);
    expect(hasDeceptiveChars('one\r\ntwo\r\n')).toBe(false);
  });
});
