/**
 * Editing a proposed issue (an `issue` draft, ADR 0013) in `$EDITOR` as one text: the title on
 * the first line, then a blank line, then the body.
 */

/** The text opened in the editor for an issue draft. */
export function issueEditText(title: string, body: string): string {
  return `${title}\n\n${body}`;
}

/**
 * The title and body back from the edited text. The first non-blank line is the title (a leading
 * Markdown heading mark, `# `, is dropped, since people write titles as headings); the rest,
 * trimmed, is the body. Either may come back empty; the caller decides what that means.
 */
export function parseIssueEdit(text: string): { title: string; body: string } {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const first = lines.findIndex((l) => l.trim() !== '');
  if (first === -1) return { title: '', body: '' };
  // Only a Markdown heading mark (`# `): a title like `#45 breaks on Windows` is kept as is.
  const title = lines[first]!.replace(/^\s*#{1,6}\s+/, '').trim();
  const body = lines
    .slice(first + 1)
    .join('\n')
    .trim();
  return { title, body };
}
