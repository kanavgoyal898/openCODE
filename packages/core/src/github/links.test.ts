import { describe, expect, it } from 'vitest';
import {
  fetchCrossReferences,
  fetchLinkedItem,
  mergeLinks,
  parseReferences,
  type LinkedItem,
} from './links.js';
import type { RequestFn } from './poller.js';

describe('parseReferences', () => {
  it('finds #n, owner/repo#n and github.com URLs, in order, without duplicates', () => {
    const refs = parseReferences(
      'See #12 and other/lib#3, also https://github.com/x/y/pull/7 and #12 again.',
      'octo',
      'repo',
    );
    expect(refs).toEqual([
      { owner: 'octo', name: 'repo', number: 12, closes: false },
      { owner: 'other', name: 'lib', number: 3, closes: false },
      { owner: 'x', name: 'y', number: 7, closes: false },
    ]);
  });

  it('marks closing keywords, and ignores code, self references and lookalikes', () => {
    const text = [
      'Fixes #4. closes: octo/repo#5',
      '`#6` in code',
      '```\n#7 in a block\n```',
      'issue#8 a&#9; color #10abc',
      'This is #1 itself.',
    ].join('\n');
    expect(parseReferences(text, 'Octo', 'Repo', 1)).toEqual([
      { owner: 'Octo', name: 'Repo', number: 4, closes: true },
      { owner: 'Octo', name: 'Repo', number: 5, closes: true },
    ]);
  });

  it('keeps the closing mark when the same item is also mentioned plainly', () => {
    expect(parseReferences('see #4, resolves #4', 'o', 'r')).toEqual([
      { owner: 'o', name: 'r', number: 4, closes: true },
    ]);
  });
});

const source = (n: number, extra: Record<string, unknown> = {}) => ({
  event: 'cross-referenced',
  source: {
    issue: {
      number: n,
      title: `Item ${n}`,
      state: 'open',
      html_url: `https://github.com/octo/repo/issues/${n}`,
      repository: { full_name: 'octo/repo' },
      ...extra,
    },
  },
});

describe('fetchCrossReferences', () => {
  it('keeps well-formed cross-references and skips every other event', async () => {
    const request: RequestFn = async (route) => {
      expect(route).toBe('GET /repos/{owner}/{repo}/issues/{issue_number}/timeline');
      return {
        status: 200,
        headers: {},
        data: [
          { event: 'labeled' },
          source(5),
          source(9, {
            pull_request: { merged_at: '2026-01-01T00:00:00Z' },
            repository: undefined,
            html_url: 'https://github.com/Other/Lib/pull/9',
            state: 'closed',
          }),
          { event: 'cross-referenced', source: { issue: { number: 'x' } } },
        ],
      };
    };
    expect(await fetchCrossReferences(request, 'octo', 'repo', 1)).toEqual([
      {
        repo: 'octo/repo',
        number: 5,
        kind: 'issue',
        title: 'Item 5',
        state: 'open',
        merged: false,
        url: 'https://github.com/octo/repo/issues/5',
        relation: 'mentioned-in',
      },
      {
        repo: 'Other/Lib',
        number: 9,
        kind: 'pr',
        title: 'Item 9',
        state: 'closed',
        merged: true,
        url: 'https://github.com/Other/Lib/pull/9',
        relation: 'mentioned-in',
      },
    ]);
  });
});

describe('fetchLinkedItem and mergeLinks', () => {
  it('reads one referenced item, PR or issue', async () => {
    const request: RequestFn = async () => ({
      status: 200,
      headers: {},
      data: {
        number: 3,
        title: 'Fix it',
        state: 'closed',
        html_url: 'https://github.com/Other/Lib/pull/3',
        user: { login: 'a' },
        labels: [],
        comments: 0,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
        pull_request: { merged_at: null },
      },
    });
    const l = await fetchLinkedItem(
      request,
      { owner: 'other', name: 'lib', number: 3, closes: true },
      'closes',
    );
    expect(l).toMatchObject({
      repo: 'Other/Lib',
      kind: 'pr',
      merged: false,
      state: 'closed',
      relation: 'closes',
    });
  });

  it('keeps the strongest relation per item, PRs first', () => {
    const l = (
      repo: string,
      number: number,
      kind: 'issue' | 'pr',
      relation: LinkedItem['relation'],
    ): LinkedItem => ({
      repo,
      number,
      kind,
      title: '',
      state: 'open',
      merged: false,
      url: '',
      relation,
    });
    expect(
      mergeLinks([
        l('o/r', 2, 'issue', 'mentions'),
        l('o/r', 5, 'pr', 'mentioned-in'),
        l('O/R', 5, 'pr', 'closes'),
        l('o/r', 2, 'issue', 'mentioned-in'),
      ]).map((x) => `${x.kind} ${x.number} ${x.relation}`),
    ).toEqual(['pr 5 closes', 'issue 2 mentioned-in']);
  });
});
