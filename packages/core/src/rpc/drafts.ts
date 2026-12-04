import { createHash } from 'node:crypto';

/**
 * Fingerprint of the draft text the user approved. `drafts.post` refuses to post when the stored
 * body no longer matches, so what reaches GitHub is exactly what the user reviewed.
 */
export function draftBodyHash(body: string): string {
  return createHash('sha256').update(body, 'utf8').digest('hex');
}

/**
 * Characters that can make displayed text differ from the actual text: C0/C1 controls (terminal
 * escapes) other than tab and newlines, DEL, and bidirectional overrides. Draft bodies come from
 * Claude reading untrusted issues, so these are never shown for approval or posted.
 */
function isDeceptive(code: number): boolean {
  if (code === 0x09 || code === 0x0a || code === 0x0d) return false;
  return (
    code < 0x20 ||
    (code >= 0x7f && code <= 0x9f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

export function hasDeceptiveChars(text: string): boolean {
  for (const ch of text) if (isDeceptive(ch.codePointAt(0)!)) return true;
  return false;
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
