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
      'w  review the changes (read-only)',
      'o  push and open the pull request',
      'v  view the changes',
      'r  refine the plan',
    ]);
    expect(detailLines(d, NOW).map((l) => l.text)).toContain('commit abcdef1  ·  no checks run');
  });

  it("shows the checks openCODE ran, with a failure's last output lines made safe", () => {
    const impl = { branch: 'opencode/issue-12', worktree: '/w', commitSha: 'abcdef1234', summary: 'Done' };
    const check = (kind: string, exitCode: number | null, outputTail = '') => ({
      kind,
      command: `npm run ${kind}`,
      exitCode,
      timedOut: false,
      outputTail,
    });
    const failing: Detail = {
      ...base,
      // Claude claimed success; the real result wins.
      impl: {
        ...impl,
        tests: { passed: true },
        checks: [check('lint', 0), check('test', 1, 'ok 1\nnot ok 2 \x1b[31mboom\x1b[0m\n')],
        fixRounds: [
          { round: 1, costUsd: 0.2 },
          { round: 2, costUsd: 0.1 },
        ],
        fixStopped: 'Checks still fail after 2 fix rounds.',
      },
    };
    const lines = detailLines(failing, NOW);
    const head = lines.find((l) => l.text.startsWith('commit abcdef1'))!;
    expect(head).toEqual({ text: 'commit abcdef1  ·  checks failed', tone: 'danger' });
    const texts = lines.map((l) => l.text);
    expect(texts).toContain('lint passed: npm run lint');
    expect(texts).toContain('test failed: npm run test');
    expect(texts).toContain('Claude had 2 fix rounds after failing checks');
    expect(lines.find((l) => l.text.startsWith('Checks still fail'))).toEqual({
      text: 'Checks still fail after 2 fix rounds.',
      tone: 'warn',
    });
    const boom = texts.find((t) => t.includes('boom'))!;
    expect(boom).not.toContain('\x1b'); // terminal escapes from the repo's output are made visible
    expect(boom).toMatch(/^ {2}not ok 2/);

    const reviewed: Detail = {
      ...base,
      analyses: [
        plan,
        {
          id: 77,
          stage: 'self-review',
          model: 'sonnet',
          costUsd: 0.1,
          outputMd: '',
          createdAt: new Date(NOW).toISOString(),
          output: {
            verdict: 'needs-changes',
            summary: 's',
            findings: [
              { severity: 'must-fix', path: 'a.js', line: 3, issue: 'null \x1b[2Jcrash', suggestion: 'x' },
              { severity: 'nit', path: 'b.js', line: null, issue: 'naming', suggestion: 'y' },
              { severity: '\x1b[2Jbad', path: 'c.js', line: '\r3', issue: 'odd', suggestion: 'z' },
            ],
          },
        },
      ],
      impl: {
        ...impl,
        review: { analysisId: 77, verdict: 'needs-changes', mustFix: 1, fixedInRound: null },
        reviewNote: 'Must-fix findings were not fixed: no fix rounds left (implement.fixRounds).',
      },
    };
    const rl = detailLines(reviewed, NOW);
    expect(rl.find((l) => l.text.startsWith('Self-review'))).toEqual({
      text: 'Self-review: needs changes, 1 must-fix',
      tone: 'warn',
    });
    const must = rl.find((l) => l.text.includes('a.js:3'))!;
    expect(must.tone).toBe('danger');
    expect(must.text).not.toContain('\x1b');
    expect(rl.map((l) => l.text)).toContain('  nit  b.js  naming');
    expect(rl.some((l) => l.text.includes('c.js'))).toBe(false); // a malformed finding is dropped
    expect(rl.map((l) => l.text)).toContain(
      'Must-fix findings were not fixed: no fix rounds left (implement.fixRounds).',
    );
    expect(nextSteps(reviewed)).not.toContain('w  review the changes (read-only)');
    const stale: Detail = {
      ...reviewed,
      impl: { ...reviewed.impl!, review: { ...reviewed.impl!.review!, stale: true } },
    };
    expect(nextSteps(stale)).toContain('w  review the changes (read-only)');
    expect(detailLines(stale, NOW).map((l) => l.text)).toContain(
      'Self-review: needs changes, 1 must-fix  ·  of an earlier version (w reviews this one)',
    );

    const passing: Detail = { ...base, impl: { ...impl, checks: [check('test', 0)] } };
    expect(detailLines(passing, NOW).find((l) => l.text.startsWith('commit'))).toEqual({
      text: 'commit abcdef1  ·  checks passed',
      tone: 'success',
    });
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
