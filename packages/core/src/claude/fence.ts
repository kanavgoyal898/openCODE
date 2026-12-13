// Untrusted text in prompts: fences, and what is stripped or marked inside them. Its own module so
// every prompt builder can use it without importing another (profile-prompt <-> analysis-prompts).

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const escapeAttr = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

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
 * Invisible and text-direction characters (the ones `stripInvisible` removes, plus the joiners it
 * keeps) shown as visible `\u{…}` escapes. For a change under review (a diff, its file names):
 * there they are a finding (Trojan Source, a zero-width character in an identifier), and `fence`
 * would otherwise delete them before the reviewer sees them.
 */
export function markInvisible(text: string): string {
  return text.replace(
    /\p{Cf}|\u034F|[\u{E0100}-\u{E01EF}]/gu,
    (ch) => `\\u{${ch.codePointAt(0)!.toString(16)}}`,
  );
}

/**
 * A path from the repository (a changed file's name) for a prompt, on one line: control
 * characters (a newline could fake another path) and hidden ones shown as `\u{…}` escapes.
 */
export function pathForPrompt(path: string): string {
  let out = '';
  for (const ch of markInvisible(path)) {
    const code = ch.codePointAt(0)!;
    // C0 and C1 controls, DEL, and the line and paragraph separators: anything that could start
    // a new line, as a line in a list of paths.
    const breaks = code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
    out += breaks ? `\\u{${code.toString(16)}}` : ch;
  }
  return out;
}

/** How a review prompt says that hidden characters were marked, and tag lookalikes neutralised. */
export const MARKED_NOTE =
  'Invisible or text-direction characters in the change are shown as \\u{...} escapes; flag any that do not belong. ' +
  "A ‹ just before a tag name stands for a < that openCODE changed so the text cannot pose as one of this prompt's blocks; it is not in the change.";

/**
 * Blocks a prompt tells Claude to trust: what the contributor wrote or approved (their notes and
 * the repo profile they can edit too). No fenced text
 * may hold a lookalike of these, so issue text, a diff or command output can't pose as one
 * (a fake `<contributor_instructions>` inside an issue body, ADR 0017).
 */
const RESERVED_TAGS = [
  'contributor_instructions',
  'implementation_instructions',
  'contributor_request',
  'contributor_plan',
  'approved_plan',
  'maintainer_notes',
  'repo_profile',
] as const;

/** A tag name as a pattern; its letters may be separated by the joiners we keep (ZWJ/ZWNJ). */
const tagPattern = (tag: string) => [...tag].map(escapeRe).join('[\\u200C\\u200D]*');

/**
 * Wrap untrusted text in a tag, neutralising anything inside that looks like an opening or
 * closing tag of the same name (`</item>`, `< /item>`, `<\/item>`, `<ITEM>` …), or of a block the
 * prompt trusts (`RESERVED_TAGS`), so the content can't "escape" its block and pose as
 * instructions or as another block.
 */
export function fence(
  tag: string,
  text: string,
  attrs: Record<string, string | number | boolean | null | undefined> = {},
): string {
  // Letters of the tag may be separated by the joiners we keep (ZWJ/ZWNJ): `</it\u200Dem>` counts.
  const name = `(?:${[tag, ...RESERVED_TAGS].map(tagPattern).join('|')})`;
  // A whole name only: `<items>` or `<approved_planner>` is someone's own text, left as written.
  const safe = stripInvisible(text).replace(
    new RegExp(`<[\\s/\\\\\\u200C\\u200D]*${name}(?![\\p{L}\\p{N}_])`, 'giu'),
    (m) => `‹${m.slice(1)}`,
  );
  const attrText = Object.entries(attrs)
    .filter(([, v]) => v !== undefined && v !== null && v !== false)
    .map(([k, v]) => ` ${k}="${escapeAttr(String(v))}"`)
    .join('');
  return `<${tag}${attrText}>\n${safe}\n</${tag}>`;
}
