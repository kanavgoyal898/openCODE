import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  defaultConfig,
  openDb,
  opencodePaths,
  ImplementOutputSchema,
  ProfileOutputSchema,
  TriageOutputSchema,
  type DbHandle,
  type RequestFn,
  type runClaude,
} from '@opencode/core';
import { DaemonService, mapError, RpcServer } from '@opencode/daemon';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DaemonControl } from './daemon.js';
import type { Io } from './io.js';
import { runCli, type CliOptions } from './program.js';

// ---------------------------------------------------------------- in-process daemon with fakes

const issues: Record<string, unknown>[] = [
  {
    number: 1,
    title: 'Crash on start',
    state: 'open',
    updated_at: '2026-01-01T00:00:00Z',
    labels: [{ name: 'bug' }, { name: 'good first issue' }],
  },
  { number: 2, title: 'Docs typo', state: 'open', updated_at: '2026-01-02T00:00:00Z' },
  {
    number: 3,
    title: 'Bump deps',
    state: 'open',
    updated_at: '2026-01-03T00:00:00Z',
    labels: [{ name: 'dependencies' }],
    pull_request: { merged_at: null },
  },
];
const posted: Record<string, unknown>[] = [];
const request: RequestFn = async (route, params) => {
  if (route === 'GET /user') return { status: 200, headers: {}, data: { login: 'me' } };
  if (route === 'POST /repos/{owner}/{repo}/forks') {
    return { status: 202, headers: {}, data: { name: 'repo', owner: { login: 'me' } } };
  }
  if (route === 'GET /repos/{owner}/{repo}/pulls') return { status: 200, headers: {}, data: [] };
  if (route === 'POST /repos/{owner}/{repo}/pulls') {
    posted.push(params);
    return { status: 201, headers: {}, data: { number: 5, html_url: 'https://github.com/octo/repo/pull/5' } };
  }
  if (route.startsWith('POST ')) {
    posted.push(params);
    return {
      status: 201,
      headers: {},
      data: { html_url: 'https://github.com/octo/repo/issues/1#issuecomment-9' },
    };
  }
  if (route === 'GET /repos/{owner}/{repo}') {
    return {
      status: 200,
      headers: {},
      data: { name: 'repo', owner: { login: 'octo' }, default_branch: 'main' },
    };
  }
  if (route === 'GET /repos/{owner}/{repo}/issues') {
    return {
      status: 200,
      headers: {},
      data: issues.map((i) => ({
        labels: [],
        ...i,
        html_url: `https://github.com/octo/repo/issues/${i.number}`,
        comments: 0,
        user: { login: 'a', type: 'User' },
      })),
    };
  }
  if (route.endsWith('/comments')) return { status: 200, headers: {}, data: [] };
  throw new Error(`unexpected ${route} ${JSON.stringify(params)}`);
};
const outputs = {
  implement: {
    summary: 'Updated the README',
    changes: [{ path: 'README.md', what: 'note' }],
    tests: { command: null, passed: null, notes: 'no tests' },
    followUps: [],
    prTitle: 'docs: note the fix',
    prBody: 'Closes #1',
  },
  triage: {
    relevant: true,
    category: 'bug',
    difficulty: 'easy',
    summary: 'Startup crash',
    needsComment: true,
    reason: 'r',
  },
  profile: {
    summary: 'p',
    languages: [],
    architecture: 'a',
    modules: [],
    commands: { install: null, build: null, test: null, lint: null },
    conventions: [],
    contributing: [],
    gotchas: [],
  },
  plan: {
    summary: 'Guard the null config',
    rootCause: 'config is null',
    affectedFiles: [{ path: 'README.md', why: 'x' }],
    steps: ['Add a guard'],
    risks: [],
    testPlan: ['npm test'],
    effort: 'S',
    openQuestions: [],
    commentDraft: 'I can take this.',
    reviewDraft: null,
  },
};

let base: string;
let remote: string;
let h: DbHandle;
let server: RpcServer;
let svc: DaemonService;
let control: DaemonControl;
let runner: ReturnType<typeof vi.fn<typeof runClaude>>;

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), 'oc-cli-'));
  const src = join(base, 'src');
  mkdirSync(src);
  const git = (...a: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@e', ...a], { cwd: src });
  git('init', '-q', '-b', 'main');
  git('config', 'uploadpack.allowFilter', 'true');
  writeFileSync(join(src, 'README.md'), '# r');
  git('add', '.');
  git('commit', '-qm', 'i');

  remote = join(base, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  const paths = opencodePaths(join(base, 'home'));
  h = openDb(':memory:');
  runner = vi.fn<typeof runClaude>().mockImplementation(async (o) => {
    if (o.schema === ImplementOutputSchema) writeFileSync(join(o.cwd, 'README.md'), '# r\n\nFixed.\n');
    return {
      sessionId: 's',
      text: '',
      data: (o.schema === ImplementOutputSchema
        ? outputs.implement
        : o.schema === TriageOutputSchema
          ? outputs.triage
          : o.schema === ProfileOutputSchema
            ? outputs.profile
            : outputs.plan) as never,
      costUsd: 0.05,
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0 },
      numTurns: 1,
      durationMs: 1,
      permissionDenials: 0,
      attempts: 1,
    };
  });
  svc = new DaemonService({
    db: h.db,
    config: defaultConfig(),
    configPath: paths.config,
    request,
    reposDir: paths.repos,
    version: '9.9.9',
    cloneUrl: () => `file://${src}`,
    pushUrl: () => remote,
    runner,
  });
  server = new RpcServer(svc.handlers(), { daemonVersion: '9.9.9', mapError });
  await server.listen(paths.socket);
  control = new DaemonControl({ client: 'cli/test', paths });
});
afterEach(async () => {
  await svc.stop();
  await server.close();
  h.close();
});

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
const settle = async () => {
  for (let i = 0; i < 300 && (svc.queue.stats.running || svc.queue.stats.pending); i++)
    await new Promise((r) => setTimeout(r, 10));
};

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
      new RegExp(`Next\\n {2}opencode draft post ${draftId}\\n {2}opencode implement octo/repo#1`),
    );

    expect((await cli('history octo/repo#1')).out).toMatch(/plan\s+sonnet\s+\$0\.05/);
    expect((await cli('cost')).out).toMatch(/Today: \$0\.10 of \$5\.00/); // profile + plan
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

  it('config set/get, repo settings, item status', async () => {
    await cli('add octo/repo');
    await settle();
    expect((await cli('config set budget.dailyUsd 2.5')).out).toBe('Set budget.dailyUsd = 2.5');
    expect((await cli('config get budget.dailyUsd')).out).toBe('2.5');
    expect(JSON.parse(readFileSync(control.paths.config, 'utf8')).budget.dailyUsd).toBe(2.5);
    expect((await cli('config set pollIntervalSec 5')).code).toBe(1); // validated by the daemon
    expect((await cli('repo set octo/repo --pause --labels bug,ui')).out).toContain('Updated');
    expect((await cli('repos')).out).toMatch(/octo\/repo\s+paused\s.*labels: bug,ui/);
    await cli('set octo/repo#2 --status ignored --star');
    expect((await cli('items --status ignored')).out).toMatch(
      /Issues \(1\)[\s\S]*★\s+octo\/repo#2\s+ignored/,
    );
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

  it('implements only after confirmation, then shows, diffs and discards the change', async () => {
    await cli('add octo/repo');
    await settle();
    expect((await cli('implement octo/repo#1 --yes')).err).toMatch(/no plan yet/i);
    await cli('plan octo/repo#1');
    expect((await cli('implement octo/repo#1')).err).toContain('--yes'); // not a TTY
    const r = await cli('implement octo/repo#1', { isTTY: true, confirm: async () => true });
    expect(r.code).toBe(0);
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
    expect(badId.err).toMatch(/positive integer/);
    await cli('plan octo/repo#1');
    expect((await cli('draft edit 1 --body ""')).err).toMatch(/cannot be empty/);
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
