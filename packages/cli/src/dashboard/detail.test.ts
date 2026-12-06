import { describe, expect, it } from 'vitest';
import type { Detail } from './data.js';
import { detailLines, nextSteps, postableDraft, prDraft, wrap, wrapLines } from './detail.js';

const NOW = Date.parse('2026-12-05T12:00:00Z');
const base: Detail = {
  item: {
    id: 1,
    repoId: 1,
    number: 12,
    kind: 'issue',
    title: 'Crash on start',
    state: 'open',
    status: 'analyzed',
    starred: false,
    seen: true,
    htmlUrl: 'https://github.com/octo/repo/issues/12',
    author: 'alice',
    labels: ['bug', 'good first issue'],
    ghUpdatedAt: '2026-12-05T10:00:00Z',
  },
  repo: { id: 1, owner: 'octo', name: 'repo', settings: {}, lastPolledAt: null },
  analyses: [],
  drafts: [],
  notes: [],
  impl: null,
};
const plan = {
  id: 2,
  stage: 'plan',
  model: 'sonnet',
  costUsd: 0.08,
  output: {},
  outputMd: '## Plan\n\n**Guard** the config.\n\n```ts\nif (!cfg) return;\n```',
  createdAt: '2026-12-05T11:00:00Z',
};
const triage = {
  id: 3,
  stage: 'triage',
  model: 'haiku',
  costUsd: 0.001,
  output: {
    relevant: true,
    category: 'bug',
    difficulty: 'easy',
    summary: 'Startup crash',
    reason: 'Clear repro',
  },
  outputMd: null,
  createdAt: '2026-12-05T11:00:00Z',
};

describe('detail pane', () => {
  it('shows the header, labels, triage, plan, drafts and next steps', () => {
    const d: Detail = {
      ...base,
      analyses: [plan, triage],
      drafts: [
        { id: 7, itemId: 1, type: 'comment', body: 'I can take this.', status: 'draft' },
        { id: 6, itemId: 1, type: 'comment', body: 'old', status: 'posted' },
      ],
      notes: [{ id: 1, body: 'Ask about Windows' }],
    };
    const text = detailLines(d, NOW).map((l) => l.text);
    expect(text[0]).toBe('Crash on start');
    expect(text[1]).toBe('octo/repo#12  ·  issue  ·  open  ·  analyzed  ·  by alice  ·  updated 2h ago');
    expect(text).toContain('[bug] [good first issue]');
    expect(text).toContain('relevant  ·  bug  ·  easy');
    expect(text).toContain('Plan  ·  sonnet  ·  $0.08  ·  1h ago');
    expect(text).toContain('Guard the config.');
    expect(text).toContain('  if (!cfg) return;');
    expect(text).toContain('Comment draft #7  ·  only on your machine');
    expect(text).toContain('I can take this.');
    expect(text).toContain('1 earlier draft posted or discarded');
    expect(text).toContain('• Ask about Windows');
    expect(nextSteps(d)).toEqual([
      'a  review and post the draft    e  edit it    d  discard it',
      'i  implement the plan in a local worktree',
      'r  refine the plan',
    ]);
  });

  it('makes control characters in untrusted text visible', () => {
    const d: Detail = { ...base, item: { ...base.item, title: 'evil\x1b[2Jtitle‮' } };
    const [title] = detailLines(d, NOW);
    expect(title!.text).not.toContain('\x1b');
    expect(title!.text).not.toContain('‮');
    expect(title!.text).toContain('evil');
  });

  it('suggests planning first and separates PR descriptions from postable drafts', () => {
    expect(nextSteps(base)).toEqual(['p  plan this item']);
    const d: Detail = {
      ...base,
      analyses: [plan],
      drafts: [{ id: 9, itemId: 1, type: 'pr', body: 'Closes #12', status: 'draft' }],
      impl: { branch: 'opencode/issue-12', worktree: '/w', commitSha: 'abcdef1234', summary: 'Done' },
    };
    expect(postableDraft(d)).toBeUndefined();
    expect(prDraft(d)?.id).toBe(9);
    expect(nextSteps(d)).toEqual([
      'o  push and open the pull request',
      'v  view the changes',
      'r  refine the plan',
    ]);
    expect(detailLines(d, NOW).map((l) => l.text)).toContain('commit abcdef1  ·  tests not run');
  });

  it('wraps long lines on word boundaries, keeping indentation', () => {
    expect(wrap('aaa bbb ccc', 7)).toEqual(['aaa bbb', 'ccc']);
    expect(wrap('  aaa bbb ccc', 9)).toEqual(['  aaa bbb', '  ccc']);
    expect(wrap('abcdefghij', 4)).toEqual(['abcd', 'efgh', 'ij']);
    expect(wrap('', 10)).toEqual(['']);
    expect(wrapLines([{ text: 'aaa bbb', tone: 'dim' }], 4)).toEqual([
      { text: 'aaa', tone: 'dim' },
      { text: 'bbb', tone: 'dim' },
    ]);
  });
});
