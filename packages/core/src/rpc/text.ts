// Text cleaning shared by the daemon and its clients (no native modules, like all of rpc/).

/**
 * Invisible characters removed from untrusted text: every Unicode format character (`\p{Cf}`:
 * bidi controls, BOM, soft hyphen, word joiners, the U+E0000 "tag" block used for ASCII
 * smuggling, …) plus the combining grapheme joiner and the variation-selector supplement
 * (U+E0100–E01EF, another smuggling vector). ZWJ/ZWNJ are KEPT because emoji sequences and
 * scripts like Persian or Hindi need them; `fence` tolerates them inside tag lookalikes instead.
 */
export function stripInvisible(text: string): string {
  return text.replace(/\p{Cf}|\u034F|[\u{E0100}-\u{E01EF}]/gu, (ch) =>
    ch === '\u200C' || ch === '\u200D' ? ch : '',
  );
}

/**
 * One-off instructions as a run gets them (ADR 0017): invisible characters removed, line breaks
 * made `\n`, trimmed. Clients stage exactly this; core also checks the length.
 */
export function cleanInstructions(text: string): string {
  return stripInvisible(text).replace(/\r\n?/g, '\n').trim();
}
