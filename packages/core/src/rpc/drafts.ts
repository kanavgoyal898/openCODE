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

/** Invisible characters, as the prompt sanitizer (`claude/fence.ts`) defines them. */
const INVISIBLE = /^(?:\p{Cf}|\u034F|[\u{E0100}-\u{E01EF}])$/u;
const HAN = /^\p{Script=Han}$/u;

/** C0/C1 controls (terminal escapes) other than tab and newlines, and DEL. */
const isControl = (code: number) =>
  code !== 0x09 && code !== 0x0a && code !== 0x0d && (code < 0x20 || (code >= 0x7f && code <= 0x9f));

/** Variation selectors: VS1-16, the Mongolian free ones, and the supplement (ideographic). */
const isSelector = (code: number | undefined) =>
  code !== undefined &&
  ((code >= 0xfe00 && code <= 0xfe0f) ||
    (code >= 0x180b && code <= 0x180d) ||
    code === 0x180f ||
    (code >= 0xe0100 && code <= 0xe01ef));

const BLACK_FLAG = 0x1f3f4;
const CANCEL_TAG = 0xe007f;
const isTag = (code: number | undefined) => code !== undefined && code >= 0xe0020 && code <= CANCEL_TAG;
/** What a subdivision flag spells in tag characters: lowercase letters and digits. */
const isFlagTag = (code: number) =>
  (code >= 0xe0030 && code <= 0xe0039) || (code >= 0xe0061 && code <= 0xe007a);

/**
 * Invisible characters normal text uses, so a draft holding them can be posted (they are still
 * shown as escapes for approval): ZWNJ/ZWJ (emoji, Persian), direction marks (right-to-left
 * text), the soft hyphen, and the Arabic, Syriac and Kaithi number and end-of-ayah signs.
 */
const NORMAL_USE = new Set([
  0x200c, 0x200d, 0x200e, 0x200f, 0x061c, 0x00ad, 0x0600, 0x0601, 0x0602, 0x0603, 0x0604, 0x0605, 0x06dd,
  0x070f, 0x08e2, 0x110bd, 0x110cd,
]);

/**
 * What can make the text differ from what a reader sees: controls, every invisible character,
 * and a run of variation selectors (one after a base is normal, as in a red heart; more are a
 * hidden payload). Shown as visible escapes wherever a draft is shown for approval.
 */
function isShown(code: number, prev: number | undefined): boolean {
  return (
    isControl(code) || INVISIBLE.test(String.fromCodePoint(code)) || (isSelector(code) && isSelector(prev))
  );
}

/**
 * Whether posting refuses the text. The rule is to show everything (`showDeceptiveChars`) and
 * refuse only what normal text never uses:
 * - a lone carriage return (one not part of `\r\n`): a terminal writes what follows over the
 *   line. Displays show it as a line break, as GitHub renders it, but nothing depends on that;
 * - controls, and every invisible character not in `NORMAL_USE`;
 * - tag characters outside a subdivision flag (U+1F3F4, 2-6 lowercase letters or digits, U+E007F),
 *   and variation selectors in a run or without a base (an ideographic one only after an
 *   ideograph): otherwise they spell hidden text (ASCII and emoji smuggling).
 *
 * One pass, so a long run costs linear time. (`showDeceptiveChars` leaves `\r` alone: command
 * output uses it for progress lines.)
 */
export function hasDeceptiveChars(text: string): boolean {
  if (/\r(?!\n)/.test(text)) return true;
  const codes = Array.from(text, (ch) => ch.codePointAt(0)!);
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i]!;
    const prev = codes[i - 1];
    if (isTag(code)) {
      let end = i;
      while (isTag(codes[end + 1])) end++;
      const letters = codes.slice(i, end); // the run without its last character
      const flag =
        prev === BLACK_FLAG &&
        codes[end] === CANCEL_TAG &&
        letters.length >= 2 &&
        letters.length <= 6 &&
        letters.every(isFlagTag);
      if (!flag) return true;
      i = end;
      continue;
    }
    if (isSelector(code)) {
      if (prev === undefined || isSelector(prev) || isControl(prev)) return true;
      if (code >= 0xe0100 && !HAN.test(String.fromCodePoint(prev))) return true;
      continue;
    }
    if (isControl(code) || (INVISIBLE.test(String.fromCodePoint(code)) && !NORMAL_USE.has(code))) return true;
  }
  return false;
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
  let out = '';
  let prev: number | undefined;
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    out += isShown(code, prev) ? `\\u{${code.toString(16)}}` : ch;
    prev = code;
  }
  return out;
}
