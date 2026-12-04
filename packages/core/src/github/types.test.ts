import { describe, expect, it } from 'vitest';
import { ghIssue } from './fixtures.js';
import { GhIssueSchema, normalizeIssue } from './types.js';

describe('normalizeIssue', () => {
  it('maps an issue', () => {
    const n = normalizeIssue(
      GhIssueSchema.parse(
        ghIssue({ number: 7, body: null, labels: [{ name: 'bug' }, 'help', { name: null }] }),
      ),
    );
    expect(n).toMatchObject({ number: 7, kind: 'issue', body: '', state: 'open', labels: ['bug', 'help'] });
    expect(n.authorIsBot).toBe(false);
    expect(n.ghUpdatedAt.toISOString()).toBe('2026-12-01T00:00:00.000Z');
  });
  it('detects PRs, merged state and bots', () => {
    const n = normalizeIssue(
      ghIssue({
        number: 8,
        state: 'closed',
        pull_request: { merged_at: '2026-12-02T00:00:00Z' },
        user: { login: 'dependabot[bot]' },
      }),
    );
    expect(n).toMatchObject({ kind: 'pr', state: 'merged', authorIsBot: true });
  });
  it('ignores unknown fields but rejects malformed payloads', () => {
    expect(GhIssueSchema.safeParse({ ...ghIssue({ number: 1 }), extra: 1 }).success).toBe(true);
    expect(GhIssueSchema.safeParse({ number: 'x' }).success).toBe(false);
  });
});
