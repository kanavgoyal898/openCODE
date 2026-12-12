import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { opencodePaths, schema } from '@opencode/core';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DaemonControl } from './daemon.js';
import type { Io } from './io.js';
import { runCli, sandboxLine, type CliOptions } from './program.js';
import { stripAnsi } from './format.js';
import {
  implemented,
  issues,
  outputs,
  posted,
  startFakeDaemon,
  type FakeDaemon,
} from './testing/fake-daemon.js';

// ---------------------------------------------------------------- in-process daemon with fakes

let base: string;
let control: DaemonControl;
let daemon: FakeDaemon;

beforeEach(async () => {
  daemon = await startFakeDaemon();
  ({ base, control } = daemon);
});
afterEach(() => daemon.stop());

async function cli(args: string, over: Partial<Io> = {}, extra: Partial<CliOptions> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    env: {},
    isTTY: false,
    confirm: async () => false,
    edit: async (t) => t,
    ...over,
  };
  const argv = args.match(/"[^"]*"|\S+/g)!.map((a) => a.replace(/^"|"$/g, ''));
  const code = await runCli(argv, io, { version: '9.9.9', control, ...extra });
  return { code, out: out.join('\n'), err: err.join('\n') };
}
const settle = () => daemon.settle();

/** Output without ANSI colour codes. */
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
const plain = (text: string) => text.replace(ANSI, '');

// ---------------------------------------------------------------- tests

describe('opencode CLI (end-to-end over RPC)', () => {
  it('add → backlog → plan → cached → draft edit → notes → cost', async () => {
    expect(await cli('add https://github.com/Octo/Repo')).toMatchObject({
      code: 0,
      out: expect.stringContaining('Watching octo/repo'),
    });
    await settle();
    expect((await cli('inbox')).out).toContain('Nothing here');
    const backlog = (await cli('backlog')).out;
    // Issues and pull requests are separate sections, like GitHub's tabs, with labels as tags.
    expect(backlog).toMatch(/^Issues \(2\)\n\s+ITEM\s+STATUS\s+LABELS\s+UPDATED\s+TITLE/);
    expect(backlog).toMatch(/octo\/repo#2\s+backlog\s+\d+(s|m|h|d|mo|y)\s+Docs typo/);
    expect(backlog).toMatch(/octo\/repo#1\s+backlog\s+bug, good first issue\s+\S+\s+Crash on start/);
    expect(backlog).toMatch(
      /Pull requests \(1\)\n.*\n.*octo\/repo#3\s+backlog\s+dependencies\s+\S+\s+Bump deps/,
    );
    expect(backlog).toContain('2 issues · 1 pull request');
    const prs = (await cli('backlog --kind pr')).out;
    expect(prs).toContain('Pull requests (1)');
    expect(prs).not.toContain('Issues');
    expect((await cli('backlog --help')).out).toContain('●  unseen');

    const plan = await cli('plan octo/repo#1');
    expect(plan.code).toBe(0);
    expect(plan.out).toContain('# Plan: octo/repo#1');
    expect(plan.out).toContain('Guard the null config');
    expect(plan.out).toMatch(/Draft #\d+ \(comment\) created/);
    expect((await cli('plan octo/repo#1')).out).toContain('From cache: $0');

    const draftId = /Draft #(\d+)/.exec(plan.out)![1];
    expect((await cli(`draft edit ${draftId} --body "My own words"`)).out).toContain('Saved');
    expect((await cli('drafts')).out).toMatch(new RegExp(`#${draftId}\\s+comment\\s+edited\\s+My own words`));

    expect((await cli('note add octo/repo "Maintainers prefer small PRs"')).out).toMatch(/Added note #\d+/);
    expect((await cli('notes octo/repo')).out).toContain('Maintainers prefer small PRs');

    const show = await cli('show octo/repo#1');
    expect(show.out).toContain('octo/repo#1: Crash on start');
    expect(show.out).toContain('My own words');
    expect(show.out).toMatch(/Plan {2}.*sonnet · \$0\.05/);
    expect(show.out).toMatch(
      /Next\n {2}opencode draft post octo\/repo#1\n {2}opencode reproduce octo\/repo#1\n {2}opencode implement octo\/repo#1/,
    );

    expect((await cli('history octo/repo#1')).out).toMatch(/plan\s+sonnet\s+\$0\.05/);
    expect((await cli('cost')).out).toMatch(/Today: \$0\.10 of \$5\.00/); // profile + plan
    expect((await cli('status')).out).toMatch(/Claude plan: not known yet/); // the fake reports none
    expect((await cli('cost')).out).toMatch(/Claude plan: not known yet/);
    expect((await cli('inbox')).out).toMatch(/Issues \(1\)[\s\S]*octo\/repo#1\s+analyzed/);
    expect((await cli('repos')).out).toMatch(/octo\/repo\s+watching\s+2 issues\s+1 PR\s+0 new\s+2 backlog/);
  });

  it('edits the plan and profile through the editor and keeps them', async () => {
    await cli('add octo/repo');
    await settle();
    await cli('plan octo/repo#1');
    const edit = vi.fn(async (t: string) => `${t}\nMY EDIT`);
    expect((await cli('plan octo/repo#1 --edit', { edit })).out).toContain('Saved your plan');
    expect((await cli('show octo/repo#1')).out).toContain('MY EDIT');
    expect((await cli('profile edit octo/repo', { edit })).out).toContain('Saved');
    expect((await cli('profile show octo/repo')).out).toMatch(/MY EDIT[\s\S]*edited by you/);
  });

  it("lists Claude's suggested notes and lets you accept (edited) or dismiss them", async () => {
    await cli('add octo/repo');
    await settle();
    outputs.plan.suggestedNotes = [
      { scope: 'repo', body: 'Run tests with NODE_ENV=test', why: 'package.json' },
      { scope: 'item', body: 'Only the\x1b[2K v2 parser', why: 'read it' },
    ];
    expect(plain((await cli('plan octo/repo/1')).out)).toContain(
      'Claude suggested 2 notes to remember; review with `opencode memory octo/repo`.',
    );
    const mem = plain((await cli('memory octo/repo')).out);
    expect(mem).toMatch(/Suggested by Claude \(2\)[\s\S]*#(\d+)\s+repo\s+Run tests with NODE_ENV=test/);
    expect(mem).toContain('from the plan of #1');
    expect(mem).toContain('Only the\\u{1b}[2K v2 parser'); // escapes can't reach the terminal
    expect(mem).toMatch(/Notes in use \(0\)/);
    const [, first] = /#(\d+)\s+repo\s+Run tests/.exec(mem)!;
    const [, second] = /#(\d+)\s+item #1/.exec(mem)!;
    expect(plain((await cli('show octo/repo#1')).out)).toContain('2 suggested notes to review');

    const edit = vi.fn(async (t: string) => t.replace('NODE_ENV=test', 'NODE_ENV=test in CI too'));
    expect((await cli(`note accept ${first} --edit`, { edit })).out).toContain(`Accepted note #${first}`);
    expect((await cli(`note dismiss ${second}`)).out).toContain(`Dismissed note #${second}`);
    const after = plain((await cli('memory octo/repo --all')).out);
    expect(after).toMatch(/Notes in use \(1\)[\s\S]*NODE_ENV=test in CI too\s+\(suggested by Claude\)/);
    expect(after).toMatch(/Dismissed: 1[\s\S]*Only the/);
    expect((await cli('notes octo/repo')).out).toContain('NODE_ENV=test in CI too');
    expect((await cli(`note accept ${second}`)).code).not.toBe(0); // already dismissed
  });

  it('undo and reset: unseen, revert an edit, undo a refinement, delete one analysis', async () => {
    await cli('add octo/repo');
    await settle();
    await cli('show octo/repo#1'); // seen
    expect((await cli('set octo/repo#1 --unseen')).out).toBe('Updated.');
    expect((await cli('items octo/repo --unseen')).out).toMatch(/octo\/repo#1\b/);

    await cli('plan octo/repo#1');
    const edit = vi.fn(async (t: string) => `${t}\nMY EDIT`);
    await cli('plan octo/repo#1 --edit', { edit });
    expect(plain((await cli('history octo/repo#1')).out)).toContain('edited (1 earlier version)');
    // Without a terminal it asks for --yes rather than reverting silently.
    expect((await cli('plan octo/repo#1 --revert')).code).not.toBe(0);
    // Regression: at Claude's original it says there's nothing further, not "run it again".
    const reverted = (await cli('plan octo/repo#1 --revert -y')).out;
    expect(reverted).toContain("the plan is now Claude's original. There is nothing further to revert.");
    expect(reverted).not.toContain('go back further');
    expect((await cli('show octo/repo#1')).out).not.toContain('MY EDIT');
    expect((await cli('plan octo/repo#1 --revert -y')).err).toContain('no edit to revert');

    await cli('refine octo/repo#1 "smaller"');
    expect((await cli('plan octo/repo#1 --undo -y')).out).toMatch(
      /Undone\. Plan #\d+ \(plan\) is current again/,
    );
    expect((await cli('plan octo/repo#1 --undo -y')).err).toContain('not a refinement');

    const hist = plain((await cli('history octo/repo#1')).out);
    const [, id] = /#(\d+)\s+plan/.exec(hist)!;
    expect((await cli(`history octo/repo#1 --delete ${id} -y`)).out).toBe(`Deleted plan #${id}.`);
    expect(plain((await cli('history octo/repo#1')).out)).not.toMatch(new RegExp(`#${id}\\s+plan`));
  });

  it('config set/get, repo settings, item status', async () => {
    await cli('add octo/repo');
    await settle();
    expect((await cli('config set budget.dailyUsd 2.5')).out).toBe('Set budget.dailyUsd = 2.5');
    expect((await cli('config get budget.dailyUsd')).out).toBe('2.5');
    expect(JSON.parse(readFileSync(control.paths.config, 'utf8')).budget.dailyUsd).toBe(2.5);
    // No daily limit: only the per-run caps apply.
    expect((await cli('config set budget.dailyUsd off')).out).toBe('Set budget.dailyUsd = "off"');
    expect((await cli('cost')).out).toMatch(/Today: \$0\.\d+ \(no daily limit\)/);
    expect((await cli('status')).out).toMatch(/Claude spend today: \$0\.\d+ \(no daily limit\)/);
    expect((await cli('config set budget.dailyUsd 0')).code).toBe(1); // a cap must be positive
    expect((await cli('config set pollIntervalSec 5')).code).toBe(1); // validated by the daemon
    expect((await cli('repo set octo/repo --pause --labels bug,ui')).out).toContain('Updated');
    expect((await cli('repos')).out).toMatch(/octo\/repo\s+paused\s.*labels: bug,ui/);
    await cli('set octo/repo#2 --status ignored --star');
    expect((await cli('items --status ignored')).out).toMatch(
      /Issues \(1\)[\s\S]*\*\s+octo\/repo#2\s+ignored/,
    );
    expect((await cli('config get dashboard.reposWidth')).out).toBe('auto');
    expect((await cli('config set dashboard.reposWidth 36')).out).toBe('Set dashboard.reposWidth = 36');
    expect((await cli('config set dashboard.reposWidth 5')).code).toBe(1); // too narrow
    expect((await cli('config set dashboard.reposWidth auto')).out).toBe('Set dashboard.reposWidth = "auto"');
    const unknown = await cli('config set notifications.vscode false');
    expect(unknown.code).toBe(1);
    expect(unknown.err).toMatch(/Unknown setting: notifications.vscode \(nothing changed\)/);
  });

  it('exports, refuses destructive actions without confirmation, then removes', async () => {
    await cli('add octo/repo');
    await settle();
    const file = join(base, 'backup.json');
    await cli(`db export --out ${file}`);
    expect(JSON.parse(readFileSync(file, 'utf8')).repos).toHaveLength(1);
    expect(await cli('remove octo/repo')).toMatchObject({ code: 1, err: expect.stringContaining('--yes') });
    expect((await cli('remove octo/repo', { isTTY: true, confirm: async () => false })).err).toContain(
      'Cancelled',
    );
    expect((await cli('remove octo/repo --yes')).out).toContain('Removed octo/repo');
    expect((await cli('db import ' + file)).out).toMatch(/Imported: 1 repos, 0 profiles, 3 items/);
  });

  it('posts a draft only after confirmation, exactly as shown', async () => {
    posted.length = 0;
    await cli('add octo/repo');
    await settle();
    const draftId = /Draft #(\d+)/.exec((await cli('plan octo/repo#1')).out)![1];
    const refused = await cli(`draft post ${draftId}`); // not a TTY, no --yes
    expect(refused).toMatchObject({ code: 1, err: expect.stringContaining('--yes') });
    expect(refused.out).toContain('a comment on octo/repo#1');
    expect((await cli(`draft post ${draftId}`, { isTTY: true, confirm: async () => false })).err).toContain(
      'Cancelled',
    );
    expect(posted).toHaveLength(0);

    const ok = await cli(`draft post ${draftId}`, { isTTY: true, confirm: async () => true });
    expect(ok.out).toContain('Posted: https://github.com/octo/repo/issues/1#issuecomment-9');
    expect(posted).toEqual([expect.objectContaining({ body: 'I can take this.', issue_number: 1 })]);
    expect((await cli(`draft post ${draftId} --yes`)).err).toMatch(/already posted/);
    expect((await cli('drafts --status posted')).out).toContain(`#${draftId}`);
  });

  it('shows a lone carriage return as a line break, so it cannot hide text before approval', async () => {
    posted.length = 0;
    // GitHub renders a lone \r as a line break; a terminal would write the next text over the line.
    outputs.plan.commentDraft = 'Here is my token: abc\rThanks, looks good!';
    outputs.plan.proposedIssues = [{ title: 'Hidden\rShown', body: 'Secret\rVisible', evidence: 'x' }];
    await cli('add octo/repo');
    await settle();
    const planned = (await cli('plan octo/repo#1')).out;
    const comment = /Draft #(\d+) \(comment\)/.exec(planned)?.[1] ?? /Draft #(\d+)/.exec(planned)![1];
    const issue = /Draft #(\d+) \(issue\)/.exec(planned)![1];

    for (const r of [await cli(`draft post ${comment}`), await cli(`draft show ${comment}`)]) {
      expect(r.out).not.toContain('\r');
      expect(r.out).toContain('Here is my token: abc\nThanks, looks good!');
    }
    for (const r of [await cli(`draft post ${issue}`), await cli(`draft show ${issue}`)]) {
      expect(r.out).not.toContain('\r');
      expect(r.out).toContain('Title: Hidden Shown');
      expect(r.out).toContain('Secret\nVisible');
    }
    expect(posted).toHaveLength(0);
  });

  it('saves a draft that still holds a lone carriage return even when the editor changed nothing', async () => {
    await cli('add octo/repo');
    await settle();
    const id = Number(/Draft #(\d+)/.exec((await cli('plan octo/repo#1')).out)![1]);
    // A draft stored before drafts were normalized: posting refuses it and says an edit fixes it.
    const drafts = schema.drafts;
    daemon.h.db.update(drafts).set({ body: 'token abc\rThanks!' }).where(eq(drafts.id, id)).run();
    // Saved unchanged (vim keeps the ^M): it must still be saved, which stores a line break.
    const r = await cli(`draft edit ${id}`, { edit: async (t) => t });
    expect(r.out).toContain('Saved.');
    expect((await cli(`draft show ${id}`)).out).toContain('token abc\nThanks!');
    expect(daemon.h.db.select().from(drafts).where(eq(drafts.id, id)).get()!.body).toBe('token abc\nThanks!');
  });

  it('finds a draft by its item, refusing to guess', async () => {
    posted.length = 0;
    await cli('add octo/repo');
    await settle();
    // No draft yet: the error says how to get one.
    expect((await cli('draft show octo/repo#1')).err).toMatch(
      /octo\/repo#1 has no reply draft\. Run `opencode plan octo\/repo#1`/,
    );
    const planned = (await cli('plan octo/repo#1')).out;
    const draftId = /Draft #(\d+)/.exec(planned)![1];
    expect(planned).toContain('edit with `opencode draft edit octo/repo#1`');

    // Every form of the item reaches the same draft as its id.
    for (const ref of [
      'octo/repo#1',
      'octo/repo/1',
      'https://github.com/octo/repo/issues/1',
      `#${draftId}`,
    ]) {
      expect((await cli(`draft show ${ref}`)).out).toContain(`Draft #${draftId} · comment`);
    }
    expect((await cli('draft edit octo/repo#1 --body "By ref"')).out).toContain('Saved');
    expect((await cli(`draft show ${draftId}`)).out).toContain('By ref');
    // Only a PR description counts with --pr, and there is none before an implementation.
    expect((await cli('draft show octo/repo#1 --pr')).err).toMatch(
      /no PR description draft\. Run `opencode implement octo\/repo#1` first/,
    );
    expect((await cli('draft show not-a-ref')).err).toMatch(/Expected a draft id \(e\.g\. 7\) or an item/);
    expect((await cli('draft show 0')).err).toMatch(/Not a draft id/);
    expect((await cli(`draft edit ${draftId} --pr --body x`)).err).toMatch(
      /is a comment, not a PR description/,
    );
    expect((await cli('draft show octo/repo#3 --pr')).err).toMatch(
      /Pull requests have no PR description draft/,
    );

    const ok = await cli('draft post octo/repo#1', { isTTY: true, confirm: async () => true });
    expect(ok.out).toContain(`Draft #${draftId} → a comment on octo/repo#1`);
    expect(posted).toEqual([expect.objectContaining({ body: 'By ref', issue_number: 1 })]);
    // Posted drafts aren't open any more, so the item has none left to post.
    expect((await cli('draft post octo/repo#1 --yes')).err).toMatch(/has no reply draft/);
    expect((await cli('draft discard octo/repo#2')).err).toMatch(/octo\/repo#2 has no reply draft/);

    // With only a PR description left, a bare item never reaches it: that takes --pr.
    await cli('implement octo/repo#1', { isTTY: true, confirm: async () => true });
    expect((await cli('draft discard octo/repo#1')).err).toMatch(
      /has no reply draft\. It has a PR description draft: add --pr/,
    );
    expect((await cli('draft show octo/repo#1 --pr')).out).toMatch(/Draft #\d+ · pr · draft/);
    expect((await cli('draft rm octo/repo#1 --pr')).err).toContain('--yes');
    expect((await cli('draft rm octo/repo#1 --pr --yes')).out).toContain('Deleted');
    expect((await cli('draft show octo/repo#1 --pr')).err).toMatch(/no PR description draft/);
  });

  it('reproduces only after confirmation, shows the real result, and reuses it', async () => {
    await cli('add octo/repo');
    await settle();
    expect((await cli('reproduce octo/repo#1 --yes')).err).toMatch(/no plan yet/i);
    await cli('plan octo/repo#1');
    expect((await cli('reproduce octo/repo#1')).err).toContain('--yes'); // not a TTY
    const r = await cli('reproduce octo/repo#1', { isTTY: true, confirm: async () => true });
    r.out = stripAnsi(r.out);
    expect(r.code).toBe(0);
    expect(r.out).toContain('reproduced');
    expect(r.out).toMatch(/sh repro\.sh \(exit 1\)/); // openCODE ran it again itself
    expect(r.out).toContain('config is null'); // the end of its real output
    expect(r.out).toMatch(/Claude cost: \$0\.05/);
    expect((await cli('repro octo/repo#1 --yes')).out).toMatch(/From cache: \$0/);
    const show = (await cli('show octo/repo#1')).out;
    expect(show).toMatch(/Reproduction {2}.*sonnet/);
    expect(show).not.toContain('opencode reproduce'); // already done
    // The plan predates the reproduction: planning again lets it use the result…
    expect(show).toContain('opencode plan octo/repo#1');
    await cli('plan octo/repo#1');
    // …and once it has, that suggestion is gone.
    expect((await cli('show octo/repo#1')).out).not.toContain('opencode plan octo/repo#1');
    // Implementing lists the confirmed reproduction's test among the checks openCODE runs.
    expect(stripAnsi((await cli('implement octo/repo#1 --yes')).out)).toContain(
      'reproduction: sh repro.sh (reproduction)',
    );
    // Refused before asking anything: no confirmation is needed to learn it can't run.
    expect((await cli('reproduce octo/repo#3')).err).toMatch(/pull request/);
  });

  it('implements only after confirmation, then shows, diffs and discards the change', async () => {
    await cli('add octo/repo');
    await settle();
    expect((await cli('implement octo/repo#1 --yes')).err).toMatch(/no plan yet/i);
    await cli('plan octo/repo#1');
    expect((await cli('implement octo/repo#1')).err).toContain('--yes'); // not a TTY
    const r = await cli('implement octo/repo#1', { isTTY: true, confirm: async () => true });
    expect(r.code, r.err).toBe(0);
    expect(r.out).toMatch(/Branch:\s+opencode\/issue-1 @ [0-9a-f]{12}/);
    expect(r.out).toContain('README.md');
    expect(r.out).toMatch(/PR description: draft #\d+/);
    expect((await cli('implement octo/repo#1 --yes')).err).toMatch(/already implemented/);
    expect((await cli('changes octo/repo#1 --diff')).out).toContain('+Fixed.');
    expect((await cli('changes octo/repo#1')).out).toContain('Worktree:');
    // Open the PR: needs confirmation, then forks, pushes and opens it.
    expect((await cli('pr octo/repo#1')).err).toContain('--yes');
    const pr = await cli('pr octo/repo#1', { isTTY: true, confirm: async () => true });
    expect(pr.out).toContain('docs: note the fix');
    expect(pr.out).toContain('Opened from your fork: https://github.com/octo/repo/pull/5');
    expect(posted.at(-1)).toMatchObject({ title: 'docs: note the fix', head: 'me:opencode/issue-1' });
    expect((await cli('changes octo/repo#1 --discard --yes')).out).toBe('Discarded.');
    expect((await cli('changes octo/repo#1')).err).toMatch(/No implementation/);
  });

  it('runs the repo checks itself after implementing, and again on demand', async () => {
    await cli('add octo/repo');
    await settle();
    await cli('plan octo/repo#1');
    // The profile knows no commands, so nothing runs until the user sets some.
    const none = await cli('implement octo/repo#1', { isTTY: true, confirm: async () => true });
    expect(none.out).toContain('No test or lint command is known');
    expect((await cli('check octo/repo#1')).err).toMatch(
      /No test, lint or reproduction check is known for octo\/repo/,
    );

    // Real commands, run in the implementation's worktree: one passes, one fails with output.
    await cli('repo set octo/repo --test-cmd "test -f README.md" --lint-cmd "echo lint: 2 problems; exit 3"');
    const r = await cli('implement octo/repo#1 --restart', { isTTY: true, confirm: async () => true });
    r.out = plain(r.out); // a TTY gets colours
    expect(r.out).toMatch(
      /Afterwards openCODE runs these checks itself:\n {2}lint: echo lint.*\(repo setting\)\n {2}test: test -f README\.md/,
    );
    expect(r.out).toMatch(
      /Checks \(run by openCODE\):\n {2}lint failed.*\n {4}lint: 2 problems\n {2}test passed/,
    );
    // The failing lint got one fix round; this fake Claude changes nothing more, so it stops there.
    expect(r.out).toContain('If a check fails, Claude gets its output and tries to fix it');
    expect(r.out).toContain('Claude had 1 fix round for failing checks ($0.05).');
    expect(r.out).toContain('! Claude made no further changes in fix round 1.');
    // A read-only self-review ran on the final change; asking again about it is free.
    expect(r.out).toContain('Self-review: ready (details, free: opencode changes <item> --review)');
    const review = await cli('changes octo/repo#1 --review');
    expect(review.out).toContain('# Self-review: ready');
    expect(review.out).toContain('- `README.md:3`: Wording is vague');
    expect(review.out).toContain('Cached: this change was reviewed before (no cost).');
    expect((await cli('changes octo/repo#1 --force')).err).toMatch(/--force only goes with --review/);
    expect((await cli('show octo/repo#1')).out).toMatch(/commit [0-9a-f]{7} · lint failed · test passed/);
    // It lists the commands and asks first; a script must say --yes.
    expect((await cli('check octo/repo#1')).err).toMatch(/Refusing to run the checks without confirmation/);
    const asked: string[] = [];
    const failing = await cli('check octo/repo#1', {
      isTTY: true,
      confirm: async (q) => (asked.push(q), true),
    });
    expect(plain(failing.out)).toMatch(/ {2}lint: echo lint.*\(repo setting\)\n {2}test: test -f README\.md/);
    expect(asked).toEqual(['Run these commands in the worktree on your machine?']);
    expect(failing).toMatchObject({ code: 1, err: expect.stringContaining('1 of 2 checks failed') });

    // "" turns a check off; "auto" goes back to the profile's (none here).
    await cli('repo set octo/repo --lint-cmd ""');
    const passing = await cli('check octo/repo#1 --yes');
    expect(passing.code).toBe(0);
    expect(passing.out).toMatch(/test passed/);
    expect(passing.out).not.toContain('lint');
    await cli('repo set octo/repo --test-cmd auto --lint-cmd auto');
    expect((await cli('check octo/repo#1')).err).toMatch(/No test, lint or reproduction check is known/);
  });

  it('shows GitHub labels in lists, and label tags plus triage in the card', async () => {
    await cli('add octo/repo');
    await settle();
    expect((await cli('triage octo/repo#1')).code).toBe(0);
    await cli('set octo/repo#1 --status new');
    expect((await cli('inbox')).out).toMatch(
      /●\s+octo\/repo#1\s+new\s+bug, good first issue\s+\S+\s+Crash on start/,
    );
    const show = (await cli('show octo/repo#1')).out;
    expect(show).toMatch(/Triage {2}relevant · haiku · \$/);
    expect(show).toContain('  bug · easy');
    expect(show).toContain('[bug] [good first issue]'); // GitHub labels as tags
    expect(show).toMatch(/Next\n {2}opencode plan octo\/repo#1$/);
    expect((await cli('inbox')).out).not.toContain('●'); // opened by `show`
  });

  it('show never suggests a command that would fail, and neutralises terminal escapes', async () => {
    await cli('add octo/repo');
    await settle();
    await cli('plan octo/repo#1');
    expect((await cli('show octo/repo#1')).out).toContain('opencode implement octo/repo#1');
    await cli('ignore octo/repo#1');
    expect((await cli('show octo/repo#1')).out).not.toContain('opencode implement');

    await cli(`note add octo/repo#1 "fake\x1b[2K\x1b[1Aline\rover"`);
    const out = (await cli('show octo/repo#1')).out;
    expect(out.includes('\x1b') || out.includes('\r')).toBe(false);
    expect(out).toContain('fake\\u{1b}[2K\\u{1b}[1Aline over');
  });

  it("neutralises terminal escapes in Claude's output, GitHub titles and the daemon log", async () => {
    // Claude writes these after reading untrusted issue text.
    const evil = 'Safe\x1b[2K\x1b[1Aline\rover';
    const saved = structuredClone({
      plan: outputs.plan,
      triage: outputs.triage,
      implement: outputs.implement,
      profile: outputs.profile,
    });
    Object.assign(outputs.plan, { summary: evil });
    Object.assign(outputs.triage, { summary: evil, reason: evil });
    Object.assign(outputs.implement, { summary: evil, followUps: [evil] });
    Object.assign(outputs.profile, { summary: evil });
    implemented.readme = `# r\n\n${evil}\n`;
    // Log lines carry error messages, and a failed Claude run's message carries Claude's text.
    mkdirSync(dirname(control.logFile), { recursive: true });
    writeFileSync(control.logFile, `job failed: ${evil}\n`);
    issues.push({ number: 9, title: evil, state: 'open', updated_at: '2026-01-09T00:00:00Z' });
    try {
      await cli('add octo/repo');
      await settle();
      const runs = [
        await cli('triage octo/repo#2'),
        await cli('plan octo/repo#1'),
        await cli('implement octo/repo#1 --yes'),
        await cli('track octo/repo#9'),
        await cli('changes octo/repo#1 --diff'),
        await cli('profile show octo/repo'),
        await cli('daemon logs'),
      ];
      for (const r of runs) {
        expect(r.code, r.err).toBe(0);
        expect(r.out.includes('\x1b[2K') || r.out.includes('\r')).toBe(false);
        expect(r.out).toContain('Safe\\u{1b}[2K\\u{1b}[1Aline');
      }
      // In a diff a carriage return stays visible: as a line break, the text after it would look
      // like an unchanged context line.
      expect(runs[4]!.out).toContain('+Safe\\u{1b}[2K\\u{1b}[1Aline\\u{d}over');
    } finally {
      Object.assign(outputs, saved);
      issues.pop();
    }
  });

  it('inbox filters by status on the server (backlog cannot crowd it out)', async () => {
    await cli('add octo/repo');
    await settle();
    await cli('set octo/repo#1 --status new');
    expect((await cli('inbox --limit 1')).out).toMatch(/octo\/repo#1\s+new/);
  });

  it('daemon install writes a service file with this PATH and no tokens', async () => {
    const homedir = join(base, 'userhome');
    const exec = vi.fn(async () => '');
    const argv = ['daemon', 'install'];
    const out: string[] = [];
    const io: Io = {
      out: (t) => out.push(t),
      err: () => {},
      env: { PATH: '/x/bin:/usr/bin', GITHUB_TOKEN: 'secret-token' },
      isTTY: false,
      confirm: async () => false,
      edit: async (t) => t,
    };
    // A control with no daemon running: the test daemon lives in this process.
    const idle = new DaemonControl({ client: 'cli/test', paths: opencodePaths(join(base, 'idle')) });
    const code = await runCli(argv, io, {
      version: '9.9.9',
      control: idle,
      serviceHost: { platform: 'linux', homedir, uid: 1, exec },
    });
    expect(code).toBe(0);
    const unit = readFileSync(join(homedir, '.config/systemd/user/opencode-daemon.service'), 'utf8');
    expect(unit).toContain('PATH=/x/bin:/usr/bin');
    expect(unit).not.toContain('secret-token');
    expect(out.join('\n')).toMatch(/Installed .*opencode-daemon\.service/);
  });

  it('daemon install refuses an unsupported platform without stopping the daemon', async () => {
    const stop = vi.spyOn(control, 'stop');
    const exec = vi.fn(async () => '');
    const r = await cli(
      'daemon install',
      {},
      { serviceHost: { platform: 'win32', homedir: base, uid: 0, exec } },
    );
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/opencode daemon start/);
    expect(stop).not.toHaveBeenCalled();
    stop.mockRestore();
  });

  it('update checks the latest release, asks, installs it and restarts a running daemon', async () => {
    const installed: string[] = [];
    const order: string[] = [];
    const updater = (latest: string, fromSource = false, platform: NodeJS.Platform = 'linux') => ({
      latest: async () => latest,
      install: async (url: string) => {
        order.push('install');
        installed.push(url);
      },
      fromSource,
      platform,
    });
    const linux = {
      platform: 'linux' as const,
      homedir: join(base, 'h'),
      uid: 1,
      exec: vi.fn(async () => ''),
    };
    expect((await cli('update', {}, { updater: updater('9.9.9') })).out).toBe(
      'openCODE 9.9.9 is the latest version.',
    );
    expect((await cli('update', {}, { updater: updater('9.10.0') })).out).toContain('openCODE 9.10.0 is out');
    // --check only reports; without a terminal or --yes nothing is installed.
    expect((await cli('update --check', {}, { updater: updater('10.0.0') })).code).toBe(0);
    const refused = await cli('update', {}, { updater: updater('10.0.0') });
    expect(refused.err).toMatch(/pass --yes/);
    const declined = await cli(
      'update',
      { isTTY: true, confirm: async () => false },
      { updater: updater('10.0.0') },
    );
    expect(declined.err).toContain('Cancelled');
    expect(installed).toEqual([]);
    // A git checkout is updated with git, never by npm installing over it.
    const source = await cli('update --yes', {}, { updater: updater('10.0.0', true) });
    expect(source.err).toContain('git pull');
    // Windows: the command to run by hand.
    const win = await cli('update --yes', {}, { updater: updater('10.0.0', false, 'win32') });
    expect(win.err).toContain(
      'npm install -g https://github.com/kanavgoyal898/openCODE/releases/download/v10.0.0/',
    );
    expect(installed).toEqual([]);

    // A daemon still finishing a job: nothing is installed.
    const busy = vi.spyOn(control, 'stop').mockRejectedValueOnce(new Error('still finishing a job'));
    expect((await cli('update --yes', {}, { updater: updater('10.0.0') })).err).toContain('still finishing');
    expect(installed).toEqual([]);
    busy.mockRestore();

    const stop = vi.spyOn(control, 'stop').mockImplementation(async () => {
      order.push('stop');
      return true;
    });
    const start = vi.spyOn(control, 'start').mockResolvedValue({ pid: 4242 } as never);
    try {
      const r = await cli('update --yes', {}, { updater: updater('10.0.0'), serviceHost: linux });
      expect(r.code).toBe(0);
      expect(installed).toEqual([
        'https://github.com/kanavgoyal898/openCODE/releases/download/v10.0.0/opencode-10.0.0.tgz',
      ]);
      expect(r.out).toContain(
        'This runs: npm install -g https://github.com/kanavgoyal898/openCODE/releases/download/v10.0.0/opencode-10.0.0.tgz',
      );
      expect(r.out).toContain('Installed openCODE 10.0.0.');
      expect(r.out).toContain('Restarted the daemon (pid 4242).');
      expect(order).toEqual(['stop', 'install']); // never install under a running daemon
    } finally {
      stop.mockRestore();
      start.mockRestore();
    }
  });

  it('gives actionable errors', async () => {
    expect((await cli('show nope')).err).toMatch(/owner\/name#12/);
    expect((await cli('show octo/repo#1')).err).toMatch(/not watched.*opencode add octo\/repo/);
    await cli('add octo/repo');
    await settle();
    expect((await cli('show octo/repo#99')).err).toMatch(/opencode track octo\/repo#99/);
    expect((await cli('draft show 999')).err).toMatch(/draft 999 not found/);
    expect((await cli('bogus')).code).toBe(1);
    const badId = await cli('draft show abc');
    expect(badId.code).toBe(1);
    expect(badId.err).toMatch(
      /Expected a draft id \(e\.g\. 7\) or an item \(e\.g\. owner\/name#12\), not "abc"/,
    );
    await cli('plan octo/repo#1');
    expect((await cli('draft edit 1 --body ""')).err).toMatch(/cannot be empty/);
  });
  it('opens the dashboard alone in a terminal, and prints help otherwise', async () => {
    const dashboard = vi.fn(async () => {});
    const io = (isTTY: boolean, out: string[]): Io => ({
      out: (t) => out.push(t),
      err: (t) => out.push(t),
      env: {},
      isTTY,
      confirm: async () => false,
      edit: async (t) => t,
    });
    const help: string[] = [];
    expect(await runCli([], io(false, help), { version: '9.9.9', control, dashboard })).toBe(0);
    expect(help.join('\n')).toContain('dashboard|ui');
    expect(dashboard).not.toHaveBeenCalled();

    expect(await runCli([], io(true, []), { version: '9.9.9', control, dashboard })).toBe(0);
    expect(await runCli(['ui'], io(true, []), { version: '9.9.9', control, dashboard })).toBe(0);
    expect(dashboard).toHaveBeenCalledTimes(2);
    expect(dashboard).toHaveBeenCalledWith(control);

    // Piped output can't host a full-screen UI.
    expect((await cli('dashboard', {}, { dashboard })).err).toMatch(/needs an interactive terminal/);
  });

  it('files a proposed issue only after confirmation, showing the exact title, body and look-alike open issues', async () => {
    outputs.plan.proposedIssues = [
      { title: 'Broken link in README', body: 'It 404s.', evidence: 'README.md' },
    ];
    await cli('add octo/repo');
    await settle();
    const id = /Draft #(\d+) \(issue\)/.exec((await cli('plan octo/repo#1')).out)![1];

    // No look-alike yet, and the output says only fetched issues were compared.
    expect((await cli(`draft post ${id}`)).out).toContain(
      'No open issue openCODE has fetched from octo/repo has a similar title (GitHub was not searched).',
    );

    // Title and body are edited together: the title on the first line.
    const edited = await cli(`draft edit ${id}`, {
      edit: async (t) => {
        expect(t).toBe('Broken link in README\n\nIt 404s.');
        return '# Crash on start\n\nThe docs link 404s, and the app crashes on start.\n';
      },
    });
    expect(edited.out).toContain('Saved. Nothing is filed until you run `opencode draft post`.');
    expect((await cli(`draft edit ${id}`, { edit: async () => '\n\n' })).err).toMatch(/needs a title/);
    expect((await cli(`draft edit octo/repo#1 --title "T"`)).err).toMatch(
      /only proposed issues have a title/,
    );

    // Not without confirmation; then filed with exactly what was shown.
    const before = posted.length;
    const refused = await cli(`draft post ${id}`);
    expect(refused.err).toMatch(/Refusing to file an issue without confirmation/);
    expect(refused.out).toContain('Draft #' + id + ' → a new issue in octo/repo');
    expect(refused.out).toContain('Title: Crash on start');
    expect(refused.out).toContain('The docs link 404s, and the app crashes on start.');
    // The edited title is like open issue #1, so it is shown before filing.
    expect(refused.out).toMatch(/Possible duplicates[^\n]*\n\s+#1 Crash on start/);
    expect(posted).toHaveLength(before);

    let asked = '';
    const r = await cli(`draft post ${id}`, {
      isTTY: true,
      confirm: async (q) => ((asked = q), true),
    });
    expect(asked).toBe('File this issue publicly in octo/repo on GitHub?');
    expect(r.out).toContain('Filed: https://github.com/octo/repo/issues/42');
    expect(posted.at(-1)).toMatchObject({
      title: 'Crash on start',
      body: 'The docs link 404s, and the app crashes on start.',
    });
    expect((await cli('drafts --status posted')).out).toMatch(new RegExp(`#${id}\\s+issue`));
  });

  it('keeps a proposed issue apart from the reply: item refs pick the comment', async () => {
    outputs.plan.proposedIssues = [
      { title: 'Broken link in README', body: 'It 404s.', evidence: 'README.md' },
    ];
    await cli('add octo/repo');
    await settle();
    const plan = await cli('plan octo/repo#1');
    expect(plan.out).toMatch(/Draft #\d+ \(issue\) created; edit with `opencode draft edit \d+`/);
    expect(plan.out).toMatch(/Draft #\d+ \(comment\) created; edit with `opencode draft edit octo\/repo#1`/);
    expect((await cli('draft show octo/repo#1')).out).toContain('I can take this.');
    const id = /Draft #(\d+) \(issue\)/.exec(plan.out)![1];
    const before = posted.length;
    // Listed and shown by their title; `show` still counts one reply, so it suggests the item ref.
    expect((await cli('drafts')).out).toMatch(new RegExp(`#${id}\\s+issue\\s+Broken link in README`));
    expect((await cli(`draft show ${id}`)).out).toContain('Title: Broken link in README\nIt 404s.');
    const show = (await cli('show octo/repo#1')).out;
    expect(show).toContain(`#${id} issue: Broken link in README`);
    expect(show).toContain('opencode draft post octo/repo#1');
    expect(posted).toHaveLength(before);
  });
});

describe('daemon control (real process)', () => {
  it('starts, reports and stops the real daemon binary in an isolated home', async () => {
    const paths = opencodePaths(join(mkdtempSync(join(tmpdir(), 'oc-real-')), 'h'));
    const real = new DaemonControl({
      client: 'cli/test',
      paths,
      env: { ...process.env, GITHUB_TOKEN: 'dummy' },
    });
    const started = await real.start();
    try {
      expect(started.alreadyRunning).toBe(false);
      expect((await real.start()).alreadyRunning).toBe(true);
      expect((await real.probe())?.pid).toBe(started.pid);
    } finally {
      expect(await real.stop()).toBe(true);
    }
    expect(await real.probe()).toBeNull();
    expect(await real.stop()).toBe(false);
    // Two concurrent autostarts both succeed (the loser of the daemon's lock race is fine).
    const [a, b] = await Promise.all([real.start(), real.start()]);
    expect(a.pid).toBe(b.pid);
    await real.stop();
  }, 30_000);
});

describe('sandboxLine', () => {
  it('says what approved runs can do, and the fix when the machine cannot sandbox', () => {
    expect(sandboxLine({ enabled: true, available: true })).toMatch(/^Sandbox: on\. .*package registries/);
    expect(sandboxLine({ enabled: false, available: null })).toMatch(/off.*as you/);
    expect(sandboxLine({ enabled: true, available: null })).toMatch(/still checking/);
    expect(
      sandboxLine({
        enabled: true,
        available: false,
        reason: 'socat is not installed',
        fix: 'install socat',
      }),
    ).toBe(
      "Sandbox: on, but this machine can't use it (socat is not installed), so approved runs are refused. To fix: install socat.",
    );
  });
});
