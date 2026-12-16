import { describe, expect, it } from 'vitest';
import type { Detail } from './data.js';
import {
  implementStopped,
  line1,
  linkLines,
  commentLines,
  descriptionPreview,
  detailLines,
  nextSteps,
  planForDisplay,
  postableDraft,
  prDraft,
  proposedIssues,
  wrap,
  wrapLines,
  reproductionVerdictText,
} from './detail.js';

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
  it('says when the item changed on GitHub after its plan, as the daemon reports it', () => {
    const changed = (planOutdated?: boolean) =>
      detailLines(
        { ...base, analyses: [plan], ...(planOutdated === undefined ? {} : { planOutdated }) },
        NOW,
      ).filter((l) => l.text.startsWith('The item changed on GitHub'));
    // GitHub's update time is not the test: the item was updated after the plan here (11:30, plan
    // at 11:00), but only the daemon knows whether what the plan read changed.
    const later = { ...base.item, ghUpdatedAt: '2026-12-05T11:30:00Z' };
    expect(
      detailLines({ ...base, item: later, analyses: [plan], planOutdated: false }, NOW).filter((l) =>
        l.text.startsWith('The item changed on GitHub'),
      ),
    ).toEqual([]);
    expect(changed(undefined)).toEqual([]); // an older daemon: nothing is claimed
    expect(changed(true)).toEqual([
      { text: 'The item changed on GitHub after this plan: p re-plans, r refines it', tone: 'warn' },
    ]);
    // No plan, nothing to say.
    expect(
      detailLines({ ...base, planOutdated: true }, NOW).some((l) => l.text.includes('after this plan')),
    ).toBe(false);
  });

  it('shows the header, labels, triage, plan, drafts and next steps', () => {
    const d: Detail = {
      ...base,
      analyses: [plan, triage],
      drafts: [
        { id: 7, itemId: 1, type: 'comment', body: 'I can take this.', status: 'draft' },
        {
          id: 6,
          itemId: 1,
          type: 'comment',
          body: 'old',
          status: 'posted',
          postedAt: '2026-12-04T12:00:00Z',
          githubUrl: 'https://github.com/octo/repo/issues/12#issuecomment-1',
        },
      ],
      notes: [{ id: 1, body: 'Ask about Windows' }],
    };
    const text = detailLines(d, NOW).map((l) => l.text);
    expect(text[0]).toBe('Crash on start');
    // The pane title names the repo (cut when long); the meta line always keeps the number.
    expect(text[1]).toBe('#12  ·  issue  ·  open  ·  analyzed  ·  by alice  ·  updated 2h ago');
    expect(text).toContain('[bug] [good first issue]');
    expect(text).toContain('relevant  ·  bug  ·  easy');
    expect(text).toContain('Plan  ·  sonnet  ·  $0.08  ·  1h ago');
    expect(text).toContain('Guard the config.');
    expect(text).toContain('  if (!cfg) return;');
    expect(text).toContain('Waiting for you  ·  only on your machine until you approve');
    expect(text).toContain('Comment #7');
    expect(text).toContain('I can take this.');
    // What to do comes first: Next, then what is waiting, then the reference material.
    const at = (t: string) => text.indexOf(t);
    expect(at('Next')).toBeGreaterThan(at('[bug] [good first issue]'));
    expect(at('Waiting for you  ·  only on your machine until you approve')).toBeGreaterThan(at('Next'));
    expect(at('Plan  ·  sonnet  ·  $0.08  ·  1h ago')).toBeGreaterThan(at('I can take this.'));
    expect(at('History')).toBeGreaterThan(at('Guard the config.'));
    expect(text).toContain('History');
    expect(text).toContain('Comment posted 1d ago  ·  https://github.com/octo/repo/issues/12#issuecomment-1');
    expect(text).toContain('Saved analyses cost $0.08'); // $0.08 plan + $0.001 triage
    expect(text).not.toContain('Description'); // no body
    expect(text).toContain('• Ask about Windows');
    expect(nextSteps(d)).toEqual([
      'a  post the reply (asks first)',
      'e  edit the reply    d  discard it',
      'b  reproduce the bug first (Claude writes a failing test)',
      'i  implement the plan locally',
      'r  refine the plan',
    ]);
  });

  it('shows the description, cut when long, and more context in the header', () => {
    const d: Detail = {
      ...base,
      item: {
        ...base.item,
        kind: 'pr',
        isDraft: true,
        commentsCount: 3,
        headSha: 'abcdef1234567',
        queuedAt: '2026-12-05T11:57:00Z',
        body: '## Steps\n\n**Run** it.\n\n\n\nevil\x1b[2J\rtext',
      },
      drafts: [{ id: 4, itemId: 1, type: 'review', body: 'x', status: 'discarded' }],
    };
    const lines = detailLines(d, NOW);
    const text = lines.map((l) => l.text);
    expect(text[1]).toBe(
      '#12  ·  pull request  ·  open  ·  analyzed  ·  draft  ·  by alice  ·  3 comments  ·  head abcdef1  ·  updated 2h ago',
    );
    expect(lines).toContainEqual({ text: 'Queued for analysis  ·  3m ago', tone: 'warn' });
    expect(text.some((t) => t.startsWith('Saved analyses cost'))).toBe(false);
    const at = text.indexOf('Description');
    expect(text.slice(at + 1, at + 4)).toEqual(['Steps', '', 'Run it.']);
    expect(text[at + 4]).toBe(''); // runs of blank lines collapse to one
    expect(text.some((t) => t.includes('\x1b') || t.includes('\r'))).toBe(false);
    expect(text).toContain('Review draft discarded');

    // Regression: the cap counts characters too, so one long paragraph can't fill the pane.
    const para = descriptionPreview('word '.repeat(1000));
    expect(para.cut).toBe(true);
    expect(para.lines).toHaveLength(1);
    expect(para.lines[0]!.text.length).toBeLessThanOrEqual(801);
    expect(para.lines[0]!.text.endsWith('…')).toBe(true);
    // Regression: template instructions in HTML comments (even unterminated) aren't shown.
    const tpl = descriptionPreview(
      '<!-- Please describe\nthe bug -->\n\nIt crashes.\n<!-- unterminated\nhidden',
    );
    expect(tpl).toEqual({ lines: [{ text: 'It crashes.' }], cut: false });
    expect(descriptionPreview('<!-- only a template -->').lines).toEqual([]);
    // Never cut inside a surrogate pair.
    const emoji = descriptionPreview('\u{1F600}'.repeat(900)).lines[0]!.text;
    expect(emoji).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);

    const long = detailLines(
      { ...base, item: { ...base.item, body: Array.from({ length: 20 }, (_, i) => `l${i}`).join('\n') } },
      NOW,
    );
    const lt = long.map((l) => l.text);
    expect(lt).toContain('l11');
    expect(lt).not.toContain('l12');
    expect(lt).toContain('… (g opens the full description on GitHub)');
  });

  it('shows the conversation: reviews, review comments, bots, and states', () => {
    const c = (over: Record<string, unknown>) => ({
      key: 'comment:1',
      kind: 'comment' as const,
      author: 'bob',
      authorIsBot: false,
      association: 'MEMBER',
      body: 'Looks good',
      createdAt: '2026-12-05T10:00:00Z',
      ...over,
    });
    const comments = [
      c({ kind: 'review', reviewState: 'CHANGES_REQUESTED', body: 'Please add a test' }),
      c({ kind: 'review_comment', path: 'src/a.ts', line: 3, association: 'NONE', author: null, body: '' }),
      c({ author: 'ci[bot]', authorIsBot: true, body: 'Build\npassed' }),
    ];
    const lines = commentLines({ state: 'ok', comments }, 3, NOW, false);
    expect(lines).toContainEqual({ text: 'bob (member)  ·  2h ago  ·  changes requested', tone: 'warn' });
    expect(lines).toContainEqual({ text: '  Please add a test' });
    expect(lines.map((l) => l.text)).toContain('ghost  ·  2h ago  ·  src/a.ts:3');
    expect(lines).toContainEqual({
      text: 'ci[bot] (member)  ·  bot  ·  2h ago  ·  Build passed',
      tone: 'dim',
    });

    // Collapsed: the latest few, each cut; all: everything, in full.
    const many = Array.from({ length: 8 }, (_, i) => c({ key: `c${i}`, body: `c${i}\n${'x'.repeat(500)}` }));
    const few = commentLines({ state: 'ok', comments: many }, 57, NOW, false).map((l) => l.text);
    // Regression: comments GitHub has but weren't fetched count as earlier too.
    expect(few[0]).toBe('… 52 earlier comments (C shows 3 more, g opens the rest on GitHub)');
    expect(commentLines({ state: 'ok', comments: many }, 8, NOW, false)[0]!.text).toBe(
      '… 3 earlier comments (C shows all)',
    );
    expect(commentLines({ state: 'ok', comments: many.slice(0, 2) }, 9, NOW, false)[0]!.text).toBe(
      '… 7 earlier comments (g opens them on GitHub)',
    );
    expect(few).not.toContain('  c2');
    expect(few).toContain('  c3');
    expect(few).toContain('  … (C shows all)');
    const all = commentLines({ state: 'ok', comments: many }, 57, NOW, true).map((l) => l.text);
    expect(all).toContain('Showing the latest 8 of 57 (g opens the rest on GitHub)');
    expect(all).toContain('  c0');
    expect(all).toContain(`  ${'x'.repeat(500)}`);
    expect(all.at(-1)).toBe('C shows fewer');

    expect(commentLines({ state: 'ok', comments: [] }, 0, NOW, false)).toEqual([
      { text: 'No comments yet.', tone: 'dim' },
    ]);
    expect(commentLines({ state: 'loading' }, 2, NOW, false)[0]!.text).toBe('Loading comments…');
    expect(commentLines({ state: 'unsupported' }, 2, NOW, false)[0]!.text).toContain(
      'opencode daemon restart',
    );
    expect(
      commentLines({ state: 'error', message: 'rate \x1b[31mlimited' }, 2, NOW, false)[0]!.text,
    ).not.toContain('\x1b');

    // The section heading counts what was fetched; nothing is shown when no thread was requested.
    const withThread = detailLines(base, NOW, { thread: { state: 'ok', comments } }).map((l) => l.text);
    expect(withThread).toContain('Comments  ·  3');
    expect(detailLines(base, NOW).map((l) => l.text)).not.toContain('Comments');
  });

  it('shows the memory the plan used and suggested notes waiting, with m in next steps', () => {
    const used = { ...plan, output: { memory: { profileRevision: 3, noteIds: [4, 5] } } };
    const d: Detail = { ...base, analyses: [used], suggestedNotes: 2 };
    const text = detailLines(d, NOW).map((l) => l.text);
    expect(text).toContain('Plan used profile rev 3 and 2 notes');
    expect(text).toContain('2 suggested notes from Claude (m)');
    expect(text.indexOf('2 suggested notes from Claude (m)')).toBeLessThan(
      text.indexOf('Plan used profile rev 3 and 2 notes'),
    );
    expect(nextSteps(d)).toContain('m  review 2 suggested notes');
    // Nothing to say: no section.
    expect(detailLines({ ...base, analyses: [plan] }, NOW).some((l) => l.text === 'Memory')).toBe(false);
  });

  it("shows a plan without openCODE's header lines, with its effort in the section heading", () => {
    const md =
      '# Plan: octo/repo#12\n\n**Crash on start** · Issue · Effort **S** · _sonnet_\n\n## Summary\nGuard it.';
    expect(planForDisplay(md)).toEqual({ md: '## Summary\nGuard it.', effort: 'S' });
    // Anything else (a plan the user rewrote) is shown as it is.
    expect(planForDisplay('# My plan\n\nDo it.')).toEqual({ md: '# My plan\n\nDo it.', effort: null });
    expect(planForDisplay('# Plan: octo/repo#12\n\nno meta line')).toEqual({
      md: '# Plan: octo/repo#12\n\nno meta line',
      effort: null,
    });
    const text = detailLines({ ...base, analyses: [{ ...plan, outputMd: md }] }, NOW).map((l) => l.text);
    expect(text).toContain('Plan  ·  effort S  ·  sonnet  ·  $0.08  ·  1h ago');
    expect(text.some((t) => t.includes('Plan: octo/repo#12'))).toBe(false);
  });

  it("wraps openCODE's own lines between fields, and leaves other text exactly as it is", () => {
    expect(wrap('#1  ·  issue  ·  open  ·  by alice', 18, true)).toEqual([
      '#1  ·  issue',
      'open  ·  by alice',
    ]);
    // Fields are never split: "* starred" and "by a" stay whole.
    expect(wrap('#1  ·  issue  ·  * starred  ·  by a', 20, true)).toEqual([
      '#1  ·  issue',
      '* starred  ·  by a',
    ]);
    expect(wrap('b  reproduce the bug first', 16, true)).toEqual(['b  reproduce the', '   bug first']);
    // Regression: text from GitHub or Claude (draft bodies, dialogs) loses nothing but the breaks,
    // so the confirm dialog shows exactly what is posted.
    for (const t of [
      'Result  ·  fails on Node 22 when the config is empty',
      '· step one is to run it',
      'a  b c d e f g h',
    ]) {
      const w = wrap(t, 12);
      expect(w.join(' ').replace(/\s+/g, ' ')).toBe(t.replace(/\s+/g, ' '));
      expect(w.every((l) => !/^\s{3}/.test(l) || /^\s{3}/.test(t))).toBe(true);
    }
    expect(
      wrapLines([{ text: '· x  ·  y  ·  z', own: false }], 6)
        .map((l) => l.text)
        .join(' '),
    ).toContain('·');
  });

  it("prefers the daemon's spend total, which includes failed runs", () => {
    const d: Detail = { ...base, analyses: [plan], spentUsd: 1.5 };
    const text = detailLines(d, NOW).map((l) => l.text);
    expect(text).toContain('Spent $1.50 on this item');
    expect(text.some((t) => t.startsWith('Saved analyses'))).toBe(false);
    // Regression: an item imported without its cost events still shows what its analyses cost.
    const imported = detailLines({ ...d, spentUsd: 0 }, NOW).map((l) => l.text);
    expect(imported).toContain('Saved analyses cost $0.08');
    expect(detailLines({ ...base, spentUsd: 0 }, NOW).some((l) => /^(Spent|Saved)/.test(l.text))).toBe(false);
  });

  it('shows the reproduction: the real result, why it was not confirmed, and safe output', () => {
    const record = {
      reproduced: true,
      command: 'npm test -- repro',
      failureSignal: 'TypeError',
      testFiles: [{ path: 'test/repro.test.js', what: 'null config' }],
      observed: 'TypeError on a null config',
      notes: '',
      verdict: 'confirmed',
      baseSha: 'abc',
      run: {
        exitCode: 1,
        timedOut: false,
        outputTail: 'ok 1\nnot ok 2 \x1b[31mTypeError\x1b[0m\n',
        durationMs: 5,
        signalSeen: true,
      },
      diff: '+x',
    };
    const repro = (over: Record<string, unknown> = {}) => ({
      id: 9,
      stage: 'reproduce',
      model: 'sonnet',
      costUsd: 0.12,
      output: { ...record, ...over },
      outputMd: '',
      createdAt: '2026-12-05T11:00:00Z',
    });
    const lines = detailLines({ ...base, analyses: [plan, repro()] }, NOW);
    const text = lines.map((l) => l.text);
    expect(text).toContain('Reproduction  ·  sonnet  ·  $0.12  ·  1h ago');
    expect(lines).toContainEqual({
      text: 'reproduced: the command fails with the reported error',
      tone: 'success',
    });
    expect(text).toContain('npm test -- repro  (exit 1)');
    expect(text).toContain('+ test/repro.test.js: null config');
    expect(text.some((t) => t.includes('\x1b'))).toBe(false); // the repo's output is made safe
    // Once reproduced, the hint is gone; implementing is still offered.
    expect(nextSteps({ ...base, analyses: [plan, repro()] })).not.toContain(
      'b  reproduce the bug first (Claude writes a failing test)',
    );

    const notConfirmed = detailLines(
      { ...base, analyses: [plan, repro({ verdict: 'unconfirmed', run: { ...record.run, exitCode: 0 } })] },
      NOW,
    );
    expect(notConfirmed).toContainEqual({ text: 'not confirmed: the command passed', tone: 'warn' });
    // Regression: a newer plan or refinement makes the reproduction stale, and b is offered again.
    const refined = { ...plan, id: 99, stage: 'refine' };
    const stale = { ...base, analyses: [refined, repro()] };
    expect(detailLines(stale, NOW).map((l) => l.text)).toContain(
      'Reproduction  ·  sonnet  ·  $0.12  ·  1h ago  ·  for an earlier plan',
    );
    expect(nextSteps(stale)).toContain('b  reproduce again (the plan changed)');
    expect(reproductionVerdictText(record)).toBe('Reproduced');
    expect(reproductionVerdictText({ ...record, verdict: 'maybe' })).toBeNull();
    // A plan made after the reproduction, with it in front of it, doesn't make it stale…
    const replanned = { ...plan, id: 99, output: { reproductionId: 9 } };
    expect(nextSteps({ ...base, analyses: [replanned, repro()] }).join('\n')).not.toMatch(
      /reproduce again|plan again/,
    );
    // …and a reproduction newer than the plan suggests planning again with it.
    expect(nextSteps({ ...base, analyses: [repro(), plan] })).toContain(
      'p  plan again with the reproduction result',
    );
    // Regression: an edited plan is refined instead, so the user's edits are kept.
    expect(nextSteps({ ...base, analyses: [repro(), { ...plan, userEdited: true }] })).toContain(
      'r  refine your edited plan with the reproduction result',
    );
    // A record this version can't read is not shown, rather than shown wrong.
    expect(
      detailLines({ ...base, analyses: [plan, repro({ verdict: 'maybe' })] }, NOW).map((l) => l.text),
    ).not.toContain('Reproduction  ·  sonnet  ·  $0.12  ·  1h ago');
  });

  it('makes control characters in untrusted text visible', () => {
    const d: Detail = { ...base, item: { ...base.item, title: 'evil\x1b[2Jtitle‮' } };
    const [title] = detailLines(d, NOW);
    expect(title!.text).not.toContain('\x1b');
    expect(title!.text).not.toContain('‮');
    expect(title!.text).toContain('evil');
  });

  it('suggests planning first and separates PR descriptions from postable drafts', () => {
    expect(nextSteps(base)).toEqual([
      'p  plan this item (P with the deep model)',
      't  quick triage with the cheap model',
    ]);
    // Once triaged, only planning is suggested.
    expect(nextSteps({ ...base, analyses: [triage] })).toEqual(['p  plan this item (P with the deep model)']);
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

  it('shows a proposed issue with its title, made safe, and never posts it as the reply', () => {
    const d: Detail = {
      ...base,
      analyses: [plan],
      drafts: [
        { id: 5, itemId: 1, type: 'issue', title: 'Broken\x1b[2Jlink', body: 'It 404s.', status: 'draft' },
      ],
    };
    expect(postableDraft(d)).toBeUndefined();
    expect(proposedIssues(d).map((x) => x.id)).toEqual([5]);
    expect(nextSteps(d)).toContain('I  file or discard 1 proposed issue');
    const text = detailLines(d, NOW).map((l) => l.text);
    expect(text).toContain('Title: Broken\\u{1b}[2Jlink');
    expect(text).toContain('It 404s.');
    // Long drafts are previewed; the dialog that asks before posting shows all of it.
    const long = detailLines(
      { ...d, drafts: [{ ...d.drafts[0]!, body: 'l1\nl2\nl3\nl4\nl5\nl6' }] },
      NOW,
    ).map((l) => l.text);
    expect(long).toContain('l4');
    expect(long).not.toContain('l5');
    expect(long).toContain('… 2 more lines, shown in full before anything is posted');
  });

  it('warns about files Claude wrote that no commit has, made safe to show', () => {
    const impl = { branch: 'opencode/issue-12', worktree: '/w', commitSha: 'abcdef1234', summary: 'Done' };
    const paths = ['vendor/a.js', 'vendor/b\x1b[2J.js', 'gen/c.ts', 'gen/d.ts'];
    const line = detailLines({ ...base, impl: { ...impl, uncommittedWrites: paths } }, NOW).find((l) =>
      l.text.startsWith('not committed'),
    );
    expect(line?.tone).toBe('warn');
    expect(line?.text).toContain('vendor/a.js');
    expect(line?.text).toContain('and 1 more');
    expect(line?.text).not.toContain('\x1b');
    const none = detailLines({ ...base, impl }, NOW).map((l) => l.text);
    expect(none.some((t) => t.startsWith('not committed'))).toBe(false);
    const unchecked = detailLines({ ...base, impl: { ...impl, writesUnchecked: true } }, NOW).find((l) =>
      l.text.includes("couldn't check"),
    );
    expect(unchecked?.tone).toBe('warn');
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

  it('names the results made with your instructions, made safe, and shows a steered review apart', () => {
    const d: Detail = {
      ...base,
      analyses: [
        { ...plan, output: { instructions: 'No new deps' } },
        { ...triage, output: { ...triage.output, instructions: 'Is it\x1b[2J a regression?' } },
        {
          id: 9,
          stage: 'review',
          model: 'sonnet',
          costUsd: 0.05,
          output: {
            verdict: 'needs-changes',
            summary: 's',
            findings: [{ severity: 'must-fix', path: 'a.ts', line: 3, issue: 'Adds a dependency' }],
          },
          outputMd: null,
          createdAt: '2026-12-05T11:30:00Z',
        },
      ],
      impl: {
        branch: 'opencode/issue-12',
        worktree: '/w',
        commitSha: 'abcdef1234',
        summary: 'Done',
        instructions: 'Keep it small',
        askedReview: {
          analysisId: 9,
          instructions: 'Check the dependency list',
          verdict: 'needs-changes',
          mustFix: 1,
          diffHash: 'h',
        },
      },
    };
    const text = detailLines(d, NOW)
      .map((l) => l.text)
      .join('\n');
    expect(text).toContain('Made with your instructions: Keep it small');
    expect(text).toContain('Made with your instructions: No new deps');
    expect(text).toContain('Made with your instructions: Is it\\u{1b}[2J a regression?');
    expect(text).not.toContain('\x1b');
    expect(text).toContain('Your review (Check the dependency list): needs changes, 1 must-fix');
    expect(text).toContain('must-fix  a.ts:3  Adds a dependency');
    // An ordinary result says nothing about instructions.
    expect(detailLines({ ...base, analyses: [plan, triage] }, NOW).map((l) => l.text)).not.toContainEqual(
      expect.stringContaining('your instructions'),
    );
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

describe('linked items', () => {
  const link = (over: Record<string, unknown>) => ({
    repo: 'octo/repo',
    number: 1,
    kind: 'issue' as const,
    title: 'T',
    state: 'open' as const,
    merged: false,
    url: 'u',
    relation: 'mentions' as const,
    ...over,
  });
  it('names the kind, the other repo, the state and how it is linked; titles are untrusted', () => {
    const lines = linkLines(
      [
        link({
          kind: 'pr',
          number: 45,
          merged: true,
          state: 'closed',
          title: 'Fix\rcrash',
          relation: 'mentioned-in',
          repo: 'Other/App',
        }),
        link({ number: 7, state: 'closed', relation: 'closes', repo: 'OCTO/Repo' }),
      ],
      'octo/repo',
    );
    expect(lines).toEqual([
      { text: 'PR    Other/App#45  merged  Fix crash  ·  mentions this', tone: 'success' },
      { text: 'Issue #7  closed  T  ·  closed by this', tone: 'dim' },
    ]);
  });
});

describe('line1', () => {
  it('shows a hidden character before collapsing whitespace (JS \\s matches a BOM)', () => {
    // Posting refuses U+FEFF in a title: the approver must see it, not a space.
    expect(line1('Crash in\uFEFFparser')).toBe('Crash in\\u{feff}parser');
    expect(line1('  two\n lines ')).toBe('two lines');
  });
});

describe('implementStopped', () => {
  const check = (outputTail: string, exitCode: number | null = null) => ({
    kind: 'test',
    command: 'npm test',
    exitCode,
    timedOut: false,
    outputTail,
  });
  it('reads the stop from what the run recorded, and nothing else', () => {
    const stop = 'Could not run the check: Stopped by you before Claude finished';
    expect(implementStopped({ checks: [check(stop)] })).toBe(true);
    expect(implementStopped({ setup: check(stop) })).toBe(true);
    expect(implementStopped({ fixStopped: 'Stopped by you before fix round 1.' })).toBe(true);
    expect(
      implementStopped({ fixStopped: 'Fix round 2 stopped: Stopped by you before Claude finished' }),
    ).toBe(true);
    // Failures that are not a stop, and a check whose own output only mentions the words.
    expect(implementStopped({ fixStopped: 'Checks still fail after 2 fix rounds.' })).toBe(false);
    expect(implementStopped({ checks: [check('Could not run the check: timed out')] })).toBe(false);
    expect(implementStopped({ checks: [check('Stopped by you', 1)] })).toBe(false);
    // A check that timed out after printing the words is no stop.
    expect(implementStopped({ checks: [{ ...check(`tests: ${stop}`), timedOut: true }] })).toBe(false);
    expect(implementStopped({ checks: [check(`tests: ${stop}`)] })).toBe(false);
    expect(implementStopped({})).toBe(false);
  });
});

describe('detail while an action runs on the item', () => {
  it('offers X only for what the daemon can stop', () => {
    const run = (stoppable?: boolean) =>
      detailLines(base, NOW, {
        running: { text: 'Posting to octo/repo#12', since: 0, ...(stoppable ? { stoppable } : {}) },
      }).map((l) => l.text);
    expect(run()).toContain('Posting to octo/repo#12…');
    expect(run()).not.toContain('X  stop it'); // a post: X couldn't stop it
    expect(run(true)).toContain('X  stop it');
  });

  it("shows what the item's job is doing, escapes made visible", () => {
    const run = (phase?: string) =>
      detailLines(base, NOW, {
        running: {
          text: 'Planning octo/repo#12',
          since: 0,
          stoppable: true,
          itemId: 1,
          ...(phase ? { phase } : {}),
        },
      }).map((l) => l.text);
    expect(run()).toContain('Planning octo/repo#12…'); // nothing known: nothing claimed
    expect(run('waiting for its turn')).toContain('Planning octo/repo#12 · waiting for its turn…');
    expect(run('running the checks\u001b[2J')).toContain(
      'Planning octo/repo#12 · running the checks\\u{1b}[2J…',
    );
  });
});
