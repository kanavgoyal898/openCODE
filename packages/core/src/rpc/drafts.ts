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
 * Characters that can make displayed text differ from the actual text: C0/C1 controls (terminal
 * escapes) other than tab and newlines, DEL, bidirectional overrides, isolates and marks, and
 * invisible characters (zero-width space, word joiner, invisible operators, BOM). Draft bodies
 * come from Claude reading untrusted issues, so these are never shown for approval or posted.
 * ZWJ and ZWNJ (U+200D, U+200C) are allowed: emoji sequences and scripts such as Persian need
 * them, as the prompt sanitizer keeps them too.
 */
function isDeceptive(code: number): boolean {
  if (code === 0x09 || code === 0x0a || code === 0x0d) return false;
  return (
    code < 0x20 ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x061c || // Arabic letter mark
    code === 0x200b || // zero-width space
    code === 0x200e || // left-to-right mark
    code === 0x200f || // right-to-left mark
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x2064) || // word joiner, invisible operators
    (code >= 0x2066 && code <= 0x2069) ||
    code === 0xfeff // byte order mark / zero-width no-break space
  );
}

/**
 * Whether the text holds anything `isDeceptive` names, or a lone carriage return (one not part of
 * `\r\n`): a terminal writes what follows it over the start of the line. Displays show a lone
 * `\r` as a line break, as GitHub renders it, but posting refuses it so nothing depends on that.
 * (`showDeceptiveChars` leaves `\r` alone: command output uses it for progress lines.)
 */
export function hasDeceptiveChars(text: string): boolean {
  if (/\r(?!\n)/.test(text)) return true;
  for (const ch of text) if (isDeceptive(ch.codePointAt(0)!)) return true;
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
    out += isDeceptive(code) ? `\\u{${code.toString(16)}}` : ch;
  }
  return out;
}
