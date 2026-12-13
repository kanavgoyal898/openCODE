import { createHash } from 'node:crypto';

/**
 * Fingerprint of the draft text the user approved. `drafts.post` refuses to post when the stored
 * body no longer matches, so what reaches GitHub is exactly what the user reviewed.
 */
export function draftBodyHash(body: string): string {
  return createHash('sha256').update(body, 'utf8').digest('hex');
}

/**
 * The whole text the user approves for a draft, which `draftBodyHash` pins: the body, and for an
 * issue draft its title first (ADR 0013), so editing either one needs a new review.
 */
export function draftText(draft: { type: string; title?: string | null; body: string }): string {
  return draft.type === 'issue' ? `${draft.title ?? ''}\n\n${draft.body}` : draft.body;
}

/**
 * Invisible characters: Unicode's default-ignorable code points (format characters, variation
 * selectors, tags, Hangul fillers, unassigned ignorables, ...), the Braille blank, and the
 * interlinear annotation marks (format characters with no use in normal text).
 */
const IGNORABLE = /^[\p{Default_Ignorable_Code_Point}\u2800\uFFF9-\uFFFB]$/u;
const isIgnorable = (code: number) => IGNORABLE.test(String.fromCodePoint(code));

/** C0/C1 controls (terminal escapes) other than tab and newlines, and DEL. */
const isControl = (code: number) =>
  code !== 0x09 && code !== 0x0a && code !== 0x0d && (code < 0x20 || (code >= 0x7f && code <= 0x9f));

const HAN = /^\p{Script=Han}$/u;
const MONGOLIAN = /^\p{Script=Mongolian}$/u;
const KEYCAP_BASE = /^[0-9#*]$/;
const KEYCAP = 0x20e3;
const BLACK_FLAG = 0x1f3f4;
const CANCEL_TAG = 0xe007f;
const isTag = (code: number | undefined) => code !== undefined && code >= 0xe0020 && code <= CANCEL_TAG;
/**
 * The subdivision flags Unicode recommends (England, Scotland, Wales), as the tag text they spell.
 * Any other tag run, even one shaped like a flag, can spell hidden text.
 */
const FLAG_TAGS = new Set(['gbeng', 'gbsct', 'gbwls']);
/** A visible ASCII character (not a space): part of a link, a command, a word. */
const isAsciiVisible = (code: number | undefined) => code !== undefined && code > 0x20 && code < 0x7f;
const EMOJI = /^\p{Emoji}$/u;
/** Next to another invisible character: a run, which carries bits (zero-width steganography). */
const inRun = (prev: number | undefined, next: number | undefined) =>
  (prev !== undefined && isIgnorable(prev)) || (next !== undefined && isIgnorable(next));
/** A character an emoji variation selector can follow: an emoji, or a keycap base before U+20E3. */
const emojiBase = (prev: number | undefined, next: number | undefined) =>
  prev !== undefined &&
  (prev >= 0x80
    ? EMOJI.test(String.fromCodePoint(prev))
    : KEYCAP_BASE.test(String.fromCharCode(prev)) && next === KEYCAP);

/** Right-to-left scripts: a text with none of them has no use for a direction mark. */
const RTL =
  /[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Samaritan}\p{Script=Mandaic}]/u;
/** Scripts that use ZWNJ/ZWJ between their letters: Arabic (Persian), Syriac, Mongolian, N'Ko, Indic. */
const JOINING =
  /^[\p{Script=Arabic}\p{Script=Syriac}\p{Script=Mongolian}\p{Script=Nko}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Gurmukhi}\p{Script=Gujarati}\p{Script=Oriya}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Sinhala}]$/u;
const LETTER = /^\p{L}$/u;
const isLetter = (code: number | undefined) => code !== undefined && LETTER.test(String.fromCodePoint(code));
const isEmoji = (code: number | undefined) =>
  code !== undefined && code >= 0x80 && EMOJI.test(String.fromCodePoint(code));

/**
 * Whether one character (not a tag) is deceptive where it stands, in a text that has
 * right-to-left letters or not: a control, or an invisible character that normal text doesn't
 * use there. Normal use, never in a run of invisible characters (a run carries bits):
 * - direction marks only in a text with right-to-left letters, and not between two visible
 *   ASCII characters, where they hide in a link, a command or a word;
 * - the soft hyphen only between two letters, at least one of them non-ASCII;
 * - ZWNJ/ZWJ after a letter of a script that uses them (Arabic and Persian, Syriac, Mongolian,
 *   N'Ko, Indic), not before an ASCII letter or digit; ZWJ in an emoji sequence;
 * - an emoji selector (U+FE0E/FE0F) after an emoji or a keycap base (it may precede a ZWJ);
 * - a Mongolian selector after a visible Mongolian letter, an ideographic one after a CJK
 *   ideograph.
 * Anywhere else they hide text (smuggling).
 */
function deceptiveAt(
  code: number,
  prev: number | undefined,
  next: number | undefined,
  rightToLeft: boolean,
): boolean {
  if (isControl(code)) return true;
  if (!isIgnorable(code)) return false;
  if (code === 0x200e || code === 0x200f || code === 0x061c)
    return !rightToLeft || inRun(prev, next) || (isAsciiVisible(prev) && isAsciiVisible(next));
  if (code === 0x00ad) return !(isLetter(prev) && isLetter(next) && (prev! >= 0x80 || next! >= 0x80));
  if (code === 0x200c || code === 0x200d) {
    // An emoji sequence (with or without the emoji's U+FE0F before the ZWJ): emoji on both sides.
    if (code === 0x200d && (isEmoji(prev) || prev === 0xfe0f)) return !isEmoji(next);
    const joining = prev !== undefined && JOINING.test(String.fromCodePoint(prev));
    return !joining || inRun(prev, next) || isAsciiVisible(next) || next === undefined;
  }
  if (code === 0xfe0e || code === 0xfe0f)
    return !emojiBase(prev, next) || (next !== 0x200d && inRun(undefined, next));
  if (code >= 0x180b && code <= 0x180f && code !== 0x180e)
    return !(prev !== undefined && !isIgnorable(prev) && MONGOLIAN.test(String.fromCodePoint(prev)));
  // Only the first 16 ideographic selectors (the commonly registered variants): the full range
  // would carry about a byte per ideograph.
  if (code >= 0xe0100 && code <= 0xe01ef)
    return code > 0xe010f || !(prev !== undefined && HAN.test(String.fromCodePoint(prev)));
  return true;
}

/**
 * Which characters of the text are deceptive, in one pass (a long run costs linear time). Tag
 * characters are judged as a run: normal only as one of the three recommended subdivision flags
 * (U+1F3F4, gbeng/gbsct/gbwls, U+E007F); any other run spells hidden text and all of it is
 * deceptive.
 */
function deceptiveFlags(codes: readonly number[]): boolean[] {
  const out = new Array<boolean>(codes.length).fill(false);
  const rightToLeft = codes.some((c) => RTL.test(String.fromCodePoint(c)));
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i]!;
    if (isTag(code)) {
      let end = i;
      while (isTag(codes[end + 1])) end++;
      // Every recommended flag spells 5 tags; checking the length first also keeps a huge run
      // from being spread as call arguments (which overflowed the stack).
      const flag =
        codes[i - 1] === BLACK_FLAG &&
        codes[end] === CANCEL_TAG &&
        end - i === 5 &&
        FLAG_TAGS.has(String.fromCharCode(...codes.slice(i, end).map((c) => c - 0xe0000)));
      if (!flag) out.fill(true, i, end + 1);
      i = end;
      continue;
    }
    out[i] = deceptiveAt(code, codes[i - 1], codes[i + 1], rightToLeft);
  }
  return out;
}

/**
 * Whether posting refuses the text: one rule decides both this and what `showDeceptiveChars`
 * shows, so the approver always sees what blocks a post, and normal text is never touched.
 * Also refused: a lone carriage return (one not part of `\r\n`), which a terminal would use to
 * write over the line; displays show it as a line break, as GitHub renders it.
 * (`showDeceptiveChars` leaves `\r` alone: command output uses it for progress lines.)
 */
export function hasDeceptiveChars(text: string): boolean {
  if (/\r(?!\n)/.test(text)) return true;
  return deceptiveFlags(Array.from(text, (ch) => ch.codePointAt(0)!)).includes(true);
}

/**
 * Draft text as it is stored: a lone carriage return becomes a line break (`\r\n` is kept). Clients
 * compare an edit with the stored text through this too, so saving a draft that still holds a lone
 * `\r` (stored before drafts were normalized) is a change even when the editor kept it.
 */
export function normalizeDraftText(text: string): string {
  // A leading BOM comes from editors that save UTF-8 with one (Notepad, some VS Code settings).
  return text.replace(/^\uFEFF/, '').replace(/\r(?!\n)/g, '\n');
}

/** The text with deceptive characters shown as visible `\u{…}` escapes (for display only). */
export function showDeceptiveChars(text: string): string {
  const chars = Array.from(text);
  const flags = deceptiveFlags(chars.map((ch) => ch.codePointAt(0)!));
  return chars.map((ch, i) => (flags[i] ? `\\u{${ch.codePointAt(0)!.toString(16)}}` : ch)).join('');
}
