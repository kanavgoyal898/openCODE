import type { GhIssue } from './types.js';

/** Test helper: a GitHub issue payload with sensible defaults. */
export function ghIssue(over: Partial<GhIssue> & { number: number }): GhIssue {
  return {
    title: `Issue ${over.number}`,
    body: 'body',
    state: 'open',
    html_url: `https://github.com/o/r/issues/${over.number}`,
    comments: 0,
    updated_at: '2026-12-01T00:00:00Z',
    user: { login: 'alice', type: 'User' },
    labels: [],
    ...over,
  };
}
