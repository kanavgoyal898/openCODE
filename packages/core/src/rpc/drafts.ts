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

/**
 * Direction marks: right-to-left text (Arabic, Hebrew, Persian) needs them next to URLs and
 * numbers. They are shown as escapes for approval, but a draft holding them can be posted.
 */
const DIRECTION_MARKS = new Set([0x200e, 0x200f, 0x061c]);

/**
 * Characters that can make displayed text differ from the actual text: C0/C1 controls (terminal
 * escapes) other than tab and newlines, DEL, and every invisible character (bidi overrides,
 * isolates and marks, zero-width space, word joiner, BOM, soft hyphen, tag characters used for
 * ASCII smuggling, ...). Draft bodies come from Claude reading untrusted issues, so these are
 * shown as escapes for approval and, apart from direction marks, never posted. ZWJ and ZWNJ
 * (U+200D, U+200C) are allowed: emoji sequences and scripts such as Persian need them, and the
 * prompt sanitizer keeps them too.
 */
function isDeceptive(ch: string): boolean {
  const code = ch.codePointAt(0)!;
  if (code === 0x09 || code === 0x0a || code === 0x0d || code === 0x200c || code === 0x200d) return false;
  return code < 0x20 || (code >= 0x7f && code <= 0x9f) || INVISIBLE.test(ch);
}

/**
 * Whether the text holds anything `isDeceptive` names (but a direction mark), or a lone carriage return (one not part of
 * `\r\n`): a terminal writes what follows it over the start of the line. Displays show a lone
 * `\r` as a line break, as GitHub renders it, but posting refuses it so nothing depends on that.
 * (`showDeceptiveChars` leaves `\r` alone: command output uses it for progress lines.)
 */
export function hasDeceptiveChars(text: string): boolean {
  if (/\r(?!\n)/.test(text)) return true;
  for (const ch of text) if (isDeceptive(ch) && !DIRECTION_MARKS.has(ch.codePointAt(0)!)) return true;
  return false;
}

/**
 * Draft text as it is stored: a lone carriage return becomes a line break (`\r\n` is kept). Clients
 * compare an edit with the stored text through this too, so saving a draft that still holds a lone
 * `\r` (stored before drafts were normalized) is a change even when the editor kept it.
 */
export function normalizeDraftText(text: string): string {
  return text.replace(/\r(?!\n)/g, '\n');
}

/** The text with deceptive characters shown as visible `\u{…}` escapes (for display only). */
export function showDeceptiveChars(text: string): string {
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    out += isDeceptive(ch) ? `\\u{${code.toString(16)}}` : ch;
  }
  return out;
}
