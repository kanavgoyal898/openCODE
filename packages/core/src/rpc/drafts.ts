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

/** C0/C1 controls (terminal escapes) other than tab and newlines, and DEL. */
const isControl = (code: number) =>
  code !== 0x09 && code !== 0x0a && code !== 0x0d && (code < 0x20 || (code >= 0x7f && code <= 0x9f));

/**
 * Characters that can make displayed text differ from the actual text: controls and every
 * invisible character. Draft bodies come from Claude reading untrusted issues, so all of these
 * are shown as visible escapes wherever a draft is shown for approval: the approver sees exactly
 * where each one is, joiners and direction marks included.
 */
function isDeceptive(ch: string): boolean {
  return isControl(ch.codePointAt(0)!) || INVISIBLE.test(ch);
}

/**
 * The ones that have no use in normal text and can hide a link or reorder what a reader sees,
 * so posting refuses them: controls, bidi overrides and isolates, zero-width space, word joiner
 * and invisible operators, BOM, interlinear annotation marks, the deprecated language tag. The
 * other invisible characters are only shown: direction marks (right-to-left text), ZWJ/ZWNJ
 * (emoji, Persian), the soft hyphen, Arabic number signs, tag characters (subdivision flags) and
 * variation selectors (CJK names) all occur in normal text.
 */
function isRefused(code: number): boolean {
  return (
    isControl(code) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069) ||
    code === 0x200b ||
    (code >= 0x2060 && code <= 0x2064) ||
    code === 0xfeff ||
    (code >= 0xfff9 && code <= 0xfffb) ||
    code === 0xe0001
  );
}

/**
 * Whether the text holds anything `isRefused` names, or a lone carriage return (one not part of
 * `\r\n`): a terminal writes what follows it over the start of the line. Displays show a lone
 * `\r` as a line break, as GitHub renders it, but posting refuses it so nothing depends on that.
 * (`showDeceptiveChars` leaves `\r` alone: command output uses it for progress lines.)
 */
export function hasDeceptiveChars(text: string): boolean {
  if (/\r(?!\n)/.test(text)) return true;
  for (const ch of text) if (isRefused(ch.codePointAt(0)!)) return true;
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
