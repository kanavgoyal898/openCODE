import { describe, expect, it } from 'vitest';
import { issueEditText, parseIssueEdit } from './issue-draft.js';

describe('editing a proposed issue as one text', () => {
  it('round-trips the title and body', () => {
    const text = issueEditText('Broken link in README', 'The docs link 404s.\n\nSee line 3.');
    expect(text).toBe('Broken link in README\n\nThe docs link 404s.\n\nSee line 3.');
    expect(parseIssueEdit(text)).toEqual({
      title: 'Broken link in README',
      body: 'The docs link 404s.\n\nSee line 3.',
    });
  });

  it('takes the first non-blank line as the title, without a heading mark', () => {
    expect(parseIssueEdit('\n\n# Broken link\r\nbody\r\n')).toEqual({ title: 'Broken link', body: 'body' });
    expect(parseIssueEdit('## Broken link\n\nb')).toEqual({ title: 'Broken link', body: 'b' });
    // A `#` that isn't a heading mark is part of the title.
    expect(parseIssueEdit('#45 breaks on Windows\n\nb').title).toBe('#45 breaks on Windows');
    expect(parseIssueEdit('Only a title')).toEqual({ title: 'Only a title', body: '' });
    expect(parseIssueEdit('  \n ')).toEqual({ title: '', body: '' });
  });
});
