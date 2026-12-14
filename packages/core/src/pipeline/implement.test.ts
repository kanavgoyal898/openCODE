import { isRestoreScript } from '../sandbox/restore-script.js';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BudgetLedger } from '../budget.js';
import { ImplementOutputSchema, type ImplementOutput } from '../claude/implement-prompt.js';
import {
  buildClaudeArgs,
  ClaudeRunError,
  implementRunEnv,
  STOPPED_MESSAGE,
  type ClaudeRunOptions,
  type runClaude,
} from '../claude/runner.js';
import { defaultConfig } from '../config.js';
import { openDb, type DbHandle } from '../db/client.js';
import { ghIssue } from '../github/fixtures.js';
import { normalizeIssue } from '../github/types.js';
import { RepoMirror } from '../repos/mirror.js';
import { clearAnalysisCache, saveAnalysis, updateAnalysisByUser } from '../store/analyses.js';
import { itemEvents, spendSince } from '../store/events.js';
import { listDrafts, updateDraftBody } from '../store/drafts.js';
import { saveGeneratedProfile } from '../store/profiles.js';
import { getItem, updateItem, upsertItem, type Item } from '../store/items.js';
import { createRepo, type Repo } from '../store/repos.js';
import type { AnalysisDeps } from './analyze.js';
import {
  currentImplementation,
  discardImplementation,
  implementationDiff,
  implementItem,
  ImplementError,
  implementationChecks,
  recheckImplementation,
} from './implement.js';
import { hostExecutor, type CommandExecutor } from './checks.js';
import { SelfReviewOutputSchema, type SelfReviewOutput } from '../claude/review-prompt.js';
import { reviewImplementation } from './implement.js';
import { checksHash } from '../rpc/checks.js';
import { ConflictError } from '../store/errors.js';
import { updateRepo } from '../store/repos.js';
import { openPullRequest, splitPrDraft } from './open-pr.js';
import { draftBodyHash } from '../rpc/drafts.js';
import type { RequestFn } from '../github/poller.js';
import type { SandboxPolicy } from '../sandbox/policy.js';
import { SandboxUnavailableError } from '../sandbox/run.js';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@e', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

let h: DbHandle;
let src: string;
let repo: Repo;
let item: Item;
let deps: AnalysisDeps;
let runner: ReturnType<typeof vi.fn<typeof runClaude>>;
let edit: (cwd: string) => void;
let baseDir: string;

const report: ImplementOutput = {
  summary: 'Guarded the null config',
  changes: [{ path: 'src.js', what: 'null check' }],
  tests: { command: 'npm test', passed: true, notes: '' },
  followUps: [],
  prTitle: 'fix: guard null config',
  prBody: 'Fixes #7',
  suggestedNotes: [{ scope: 'repo', body: 'config may be null in run()', why: 'read src.js' }],
};

beforeEach(() => {
  const base = mkdtempSync(join(tmpdir(), 'opencode-impl-'));
  baseDir = base;
  src = join(base, 'src');
  mkdirSync(src);
  execFileSync('git', ['init', '-q', '-b', 'main', src]);
  git(src, 'config', 'uploadpack.allowFilter', 'true');
  writeFileSync(join(src, 'src.js'), 'run(config)\n');
  git(src, 'add', '.');
  git(src, 'commit', '-qm', 'init');

  h = openDb(':memory:');
  repo = createRepo(h.db, { owner: 'o', name: 'r' });
  item = upsertItem(
    h.db,
    repo.id,
    normalizeIssue(ghIssue({ number: 7, title: 'Crash on null config' })),
  ).item;
  edit = (cwd) => writeFileSync(join(cwd, 'src.js'), 'if (config) run(config)\n');
  runner = vi.fn<typeof runClaude>().mockImplementation(async (opts: ClaudeRunOptions<unknown>) => {
    edit(opts.cwd);
    return {
      sessionId: 's',
      text: '',
      data: structuredClone(report) as never,
      costUsd: 0.4,
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0 },
      numTurns: 3,
      durationMs: 1,
      permissionDenials: 0,
      attempts: 1,
    };
  });
  deps = {
    db: h.db,
    request: async () => ({ status: 200, headers: {}, data: [] }),
    // The self-review step has its own tests below.
    config: { ...defaultConfig(), implement: { fixRounds: 2, selfReview: false } },
    ledger: new BudgetLedger(),
    mirrorFor: (r) =>
      new RepoMirror(
        { owner: r.owner, name: r.name },
        { reposDir: join(base, 'repos'), url: `file://${src}` },
      ),
    runner,
    sandboxCheck: async () => ({ ok: true }),
    // No real sandbox in tests: its executor is whatever the test put in `exec`.
    // The setup step's restore script runs for real; everything else goes to the test's fake.
    sandboxExec: () => (command, o) =>
      isRestoreScript(command) ? hostExecutor(command, o) : deps.exec!(command, o),
  };
});
afterEach(() => h.close());

const plan = (md = '# Plan\n\n1. Add a null check in src.js') =>
  saveAnalysis(h.db, { itemId: item.id, stage: 'plan', inputHash: 'p', output: {}, outputMd: md });

describe('implementItem', () => {
  it('requires a plan', async () => {
    await expect(implementItem(deps, item.id)).rejects.toBeInstanceOf(ImplementError);
    expect(runner).not.toHaveBeenCalled();
  });

  it('releases the budget and restores the status when setting up the run fails', async () => {
    plan();
    const before = getItem(h.db, item.id).status;
    // The private temp folder can't be made (a full disk, an unwritable TMPDIR).
    const tmp = process.env.TMPDIR;
    process.env.TMPDIR = join(tmpdir(), 'opencode-no-such-dir', 'x');
    try {
      await expect(implementItem(deps, item.id)).rejects.toThrow(/ENOENT/);
    } finally {
      if (tmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = tmp;
    }
    expect(deps.ledger.reservedUsd).toBe(0); // was held until the daemon restarted
    expect(getItem(h.db, item.id).status).toBe(before); // was left "implementing"
    expect(runner).not.toHaveBeenCalled();

    // Nothing was touched, so an approved item (or one with an implementation) keeps its status.
    updateItem(h.db, item.id, { status: 'approved' });
    process.env.TMPDIR = join(tmpdir(), 'opencode-no-such-dir', 'x');
    try {
      await expect(implementItem(deps, item.id)).rejects.toThrow(/ENOENT/);
    } finally {
      if (tmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = tmp;
    }
    expect(getItem(h.db, item.id).status).toBe('approved');
  });

  it('runs on its own branch with edit tools, the approved plan only, and commits locally', async () => {
    const p = plan();
    updateAnalysisByUser(h.db, p.id, '# My plan\n\n1. Add a null check (my wording)');
    const r = await implementItem(deps, item.id);

    const call = runner.mock.calls[0]![0];
    expect(call).toMatchObject({ mode: 'implement', schema: ImplementOutputSchema, model: 'sonnet' });
    expect(call.prompt).toContain('my wording'); // the user's edited plan is authoritative
    expect(call.prompt).not.toContain('Crash on null config'); // no third-party title or body
    expect(call.env?.GIT_CONFIG_GLOBAL).toBeDefined(); // no GitHub credentials reachable
    expect(call.maxBudgetUsd).toBeLessThanOrEqual(3);

    expect(r.output).toMatchObject({
      branch: 'opencode/issue-7',
      commitSha: expect.stringMatching(/^[0-9a-f]{40}$/),
    });
    expect(git(r.output.worktree, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('opencode/issue-7');
    expect(git(r.output.worktree, 'log', '-1', '--format=%s')).toBe('fix: guard null config');
    expect(git(r.output.worktree, 'status', '--porcelain')).toBe('');
    expect(r.diffStat).toContain('src.js');
    expect(await implementationDiff(deps, item.id)).toContain('+if (config) run(config)');
    expect(readFileSync(join(src, 'src.js'), 'utf8')).toBe('run(config)\n'); // upstream untouched
    expect(getItem(h.db, item.id).status).toBe('implementing');
    expect(r.prDraft).toMatchObject({ type: 'pr', body: 'fix: guard null config\n\nFixes #7' });
    expect(r.analysis.outputMd).toContain('# Implementation: fix: guard null config');
    // What the run was given, and its suggestion, waiting for the user (ADR 0009).
    expect(r.output.memory).toEqual({ profileRevision: null, noteIds: [] });
    expect(r.suggestions.map((n) => [n.body, n.status, n.analysisId])).toEqual([
      ['config may be null in run()', 'suggested', r.analysis.id],
    ]);
  });

  it("gives the run the contributor's instructions after the plan, and records them", async () => {
    plan();
    const r = await implementItem(deps, item.id, { instructions: 'Keep the change in src.js' });
    const call = runner.mock.calls[0]![0];
    expect(call.mode).toBe('implement');
    expect(call.prompt).toMatch(
      /<contributor_instructions>\nKeep the change in src.js\n<\/contributor_instructions>$/,
    );
    expect(call.prompt).not.toContain('Crash on null config'); // still no third-party text
    expect(r.output.instructions).toBe('Keep the change in src.js');
  });

  it('refuses instructions over the limit before any spend or worktree', async () => {
    plan();
    await expect(implementItem(deps, item.id, { instructions: 'x'.repeat(4001) })).rejects.toThrow(
      /longer than 4000 characters/,
    );
    expect(runner).not.toHaveBeenCalled();
    expect(getItem(h.db, item.id).status).not.toBe('implementing');
  });

  it('runs the repo checks itself in the worktree, without credentials, and records real exit codes', async () => {
    plan();
    updateRepo(h.db, repo.id, { settings: { checks: { test: 'npm test', lint: 'npm run lint' } } });
    deps.config = { ...deps.config, implement: { ...deps.config.implement, fixRounds: 0 } }; // just the checks (fix rounds: below)
    const seen: { command: string; cwd: string; token: string | undefined; git: string | undefined }[] = [];
    deps.exec = vi.fn<CommandExecutor>(async (command, o) => {
      seen.push({ command, cwd: o.cwd, token: o.env.GITHUB_TOKEN, git: o.env.GIT_CONFIG_GLOBAL });
      return command === 'npm test'
        ? { exitCode: 1, timedOut: false, output: '1 failing' }
        : { exitCode: 0, timedOut: false, output: '' };
    });
    process.env.GITHUB_TOKEN = 'ghp_secret';
    try {
      const r = await implementItem(deps, item.id);
      expect(seen).toEqual([
        { command: 'npm run lint', cwd: r.output.worktree, token: undefined, git: '/dev/null' },
        { command: 'npm test', cwd: r.output.worktree, token: undefined, git: '/dev/null' },
      ]);
      // Claude said the tests passed; the record keeps what actually happened.
      expect(r.output.tests.passed).toBe(true);
      expect(r.output.checks).toMatchObject([
        { kind: 'lint', exitCode: 0 },
        { kind: 'test', exitCode: 1, outputTail: '1 failing' },
      ]);
      expect(r.analysis.outputMd).toContain('`npm test`: **failed** (exit 1)');
      expect(currentImplementation(deps, item.id)?.record.checks).toHaveLength(2);

      // Re-running replaces the stored results; no Claude call.
      deps.exec = vi.fn<CommandExecutor>(async () => ({ exitCode: 0, timedOut: false, output: '' }));
      const again = await recheckImplementation(deps, item.id);
      expect(again.checks.map((c) => c.exitCode)).toEqual([0, 0]);
      expect(currentImplementation(deps, item.id)?.record.checks.every((c) => c.exitCode === 0)).toBe(true);
      expect(runner).toHaveBeenCalledTimes(1);
    } finally {
      delete process.env.GITHUB_TOKEN;
    }
  });

  it('runs the setup step first, keeps its result apart from the checks, and again on re-checks', async () => {
    plan();
    updateRepo(h.db, repo.id, { settings: { checks: { setup: 'npm ci', test: 'npm test' } } });
    deps.config = { ...deps.config, implement: { ...deps.config.implement, fixRounds: 0 } };
    const order: string[] = [];
    const plain = runner.getMockImplementation()!;
    runner.mockImplementationOnce(async (o) => {
      order.push('claude');
      return plain(o);
    });
    deps.exec = vi.fn<CommandExecutor>(async (command, o) => {
      order.push(command);
      // An install that rewrites a tracked file: that is not part of the change.
      if (command === 'npm ci') writeFileSync(join(o.cwd, 'src.js'), 'rewritten by the install\n');
      return { exitCode: 0, timedOut: false, output: 'ok' };
    });
    const commands = implementationChecks(deps, item.id, 'implement');
    expect(commands.map((c) => c.kind)).toEqual(['setup', 'test']);
    const r = await implementItem(deps, item.id, { checksHash: checksHash(commands) });
    expect(order).toEqual(['npm ci', 'claude', 'npm test']); // no dependency changed: no second install
    expect(r.output.checks?.map((c) => c.kind)).toEqual(['test']);
    expect(r.output.setup).toMatchObject({ command: 'npm ci', exitCode: 0 });
    // Never claimed for the pushed commit: setup ran before the change.
    expect(r.prDraft?.body ?? '').not.toContain('npm ci');
    expect(await implementationDiff(deps, item.id)).not.toContain('rewritten by the install');
    // Re-checks install again first, then check.
    order.length = 0;
    const phases: string[] = [];
    deps.onProgress = (phase) => phases.push(phase);
    const again = await recheckImplementation(deps, item.id, {
      checksHash: checksHash(implementationChecks(deps, item.id, 'check')),
    });
    expect(order).toEqual(['npm ci', 'npm test']); // installs again first: dependencies may have changed
    expect(phases).toEqual(['installing dependencies', 'running the checks']);
    expect(again.checks.map((c) => c.kind)).toEqual(['setup', 'test']); // what ran
    expect(currentImplementation(deps, item.id)?.record.checks?.map((c) => c.kind)).toEqual(['test']);
  });

  it('a re-check the user stopped keeps the stored check results', async () => {
    plan();
    updateRepo(h.db, repo.id, { settings: { checks: { test: 'npm test' } } });
    deps.exec = vi.fn<CommandExecutor>(async () => ({ exitCode: 0, timedOut: false, output: 'ok' }));
    const commands = implementationChecks(deps, item.id, 'implement');
    await implementItem(deps, item.id, { checksHash: checksHash(commands) });
    const before = currentImplementation(deps, item.id)!.record.checks;
    expect(before?.every((c) => c.exitCode === 0)).toBe(true);
    // Stopped: the guard refuses the checks.
    deps.exec = vi.fn<CommandExecutor>(async () => {
      throw new ClaudeRunError(STOPPED_MESSAGE, 'cancelled', 0, null);
    });
    await expect(
      recheckImplementation(deps, item.id, {
        checksHash: checksHash(implementationChecks(deps, item.id, 'check')),
      }),
    ).rejects.toMatchObject({ subtype: 'cancelled' });
    expect(currentImplementation(deps, item.id)!.record.checks).toEqual(before);
  });

  it('a re-check stopped at its setup step is a stop, not a setup failure', async () => {
    plan();
    updateRepo(h.db, repo.id, { settings: { checks: { setup: 'npm ci', test: 'npm test' } } });
    deps.exec = vi.fn<CommandExecutor>(async () => ({ exitCode: 0, timedOut: false, output: 'ok' }));
    await implementItem(deps, item.id, {
      checksHash: checksHash(implementationChecks(deps, item.id, 'implement')),
    });
    deps.exec = vi.fn<CommandExecutor>(async () => {
      throw new ClaudeRunError(STOPPED_MESSAGE, 'cancelled', 0, null);
    });
    await expect(
      recheckImplementation(deps, item.id, {
        checksHash: checksHash(implementationChecks(deps, item.id, 'check')),
      }),
    ).rejects.toMatchObject({ subtype: 'cancelled' });
  });

  it('a fix round the stop refused is no failed round, and no review follows', async () => {
    plan();
    deps.config = { ...deps.config, implement: { fixRounds: 2, selfReview: true } };
    updateRepo(h.db, repo.id, { settings: { checks: { test: 'npm test' } } });
    deps.exec = vi.fn<CommandExecutor>(async () => ({ exitCode: 1, timedOut: false, output: 'fails' }));
    const plain = runner.getMockImplementation()!;
    let calls = 0;
    runner.mockImplementation(async (o) => {
      // The implementation runs; the stop comes before the fix round starts.
      if (calls++ === 0) return plain(o);
      throw new ClaudeRunError(STOPPED_MESSAGE, 'cancelled', 0, null);
    });
    const r = await implementItem(deps, item.id, {
      checksHash: checksHash(implementationChecks(deps, item.id, 'implement')),
    });
    expect(r.output.fixRounds ?? []).toEqual([]);
    expect(r.output.fixStopped).toBe('Stopped by you before fix round 1.');
    expect(r.output.reviewNote).toBe(`Self-review skipped: ${STOPPED_MESSAGE}`);
    expect(itemEvents(h.db, item.id, 'claude.run_failed')).toHaveLength(0);
    expect(calls).toBe(2); // the review was not tried
  });

  it('re-checks stop before the checks when the --setup-cmd fails', async () => {
    plan();
    updateRepo(h.db, repo.id, { settings: { checks: { setup: 'npm ci', test: 'npm test' } } });
    deps.config = { ...deps.config, implement: { ...deps.config.implement, fixRounds: 0 } };
    let setupFails = false;
    const ran: string[] = [];
    deps.exec = vi.fn<CommandExecutor>(async (command) => {
      ran.push(command);
      return { exitCode: setupFails && command === 'npm ci' ? 1 : 0, timedOut: false, output: '' };
    });
    await implementItem(deps, item.id);
    setupFails = true;
    ran.length = 0;
    const recheck = () =>
      recheckImplementation(deps, item.id, {
        checksHash: checksHash(implementationChecks(deps, item.id, 'check')),
      });
    await expect(recheck()).rejects.toThrow(/setup step `npm ci` exited 1/);
    expect(ran).toEqual(['npm ci']); // the checks never ran
  });

  it('re-checks forget an old setup result once setup is turned off', async () => {
    plan();
    updateRepo(h.db, repo.id, { settings: { checks: { setup: 'npm ci', test: 'npm test' } } });
    deps.config = { ...deps.config, implement: { ...deps.config.implement, fixRounds: 0 } };
    deps.exec = vi.fn<CommandExecutor>(async () => ({ exitCode: 0, timedOut: false, output: '' }));
    await implementItem(deps, item.id);
    updateRepo(h.db, repo.id, { settings: { checks: { setup: '', test: 'npm test' } } });
    await recheckImplementation(deps, item.id, {
      checksHash: checksHash(implementationChecks(deps, item.id, 'check')),
    });
    expect(currentImplementation(deps, item.id)?.record.setup).toBeNull();
  });

  it('re-checks run the checks anyway after a failed profile setup, and return it first', async () => {
    plan();
    updateRepo(h.db, repo.id, { settings: { checks: { test: 'npm test' } } });
    saveGeneratedProfile(
      h.db,
      {
        repoId: repo.id,
        commitSha: 'a'.repeat(40),
        profileMd: '# p',
        commands: { install: 'sudo make install', build: null, test: null, lint: null },
        claudeSessionId: null,
        model: 'sonnet',
        costUsd: 0,
      },
      { force: true },
    );
    deps.config = { ...deps.config, implement: { ...deps.config.implement, fixRounds: 0 } };
    deps.exec = vi.fn<CommandExecutor>(async (command) => ({
      exitCode: command.startsWith('sudo') ? 1 : 0,
      timedOut: false,
      output: '',
    }));
    await implementItem(deps, item.id);
    const again = await recheckImplementation(deps, item.id, {
      checksHash: checksHash(implementationChecks(deps, item.id, 'check')),
    });
    expect(again.checks.map((c) => [c.kind, c.exitCode])).toEqual([
      ['setup', 1],
      ['test', 0],
    ]);
  });

  it('installs again before checking when Claude changed a dependency file', async () => {
    plan();
    updateRepo(h.db, repo.id, { settings: { checks: { setup: 'npm ci', test: 'npm test' } } });
    deps.config = { ...deps.config, implement: { ...deps.config.implement, fixRounds: 0 } };
    edit = (cwd) => {
      writeFileSync(join(cwd, 'src.js'), 'if (config) run(config)\n');
      writeFileSync(join(cwd, 'package.json'), '{"dependencies":{"left-pad":"1"}}\n');
    };
    writeFileSync(join(src, 'package-lock.json'), '{}\n');
    git(src, 'add', '.');
    git(src, 'commit', '-qm', 'lockfile');
    const order: string[] = [];
    deps.exec = vi.fn<CommandExecutor>(async (command, o) => {
      order.push(command);
      // Each install rewrites the lockfile; only the one after the dependency change counts.
      if (command === 'npm ci') writeFileSync(join(o.cwd, 'package-lock.json'), `{"n":${order.length}}\n`);
      return { exitCode: 0, timedOut: false, output: '' };
    });
    const r = await implementItem(deps, item.id);
    expect(order).toEqual(['npm ci', 'npm ci', 'npm test']);
    const committed = (f: string) => git(r.output.worktree, 'show', `${r.output.commitSha}:${f}`);
    expect(committed('package-lock.json')).toBe('{"n":2}'); // the reinstall's update, in the commit
    expect(committed('package.json')).toContain('left-pad');
  });

  it('reports each phase as it starts: setup, Claude, checks, a fix round, the self-review', async () => {
    plan();
    updateRepo(h.db, repo.id, { settings: { checks: { setup: 'npm ci', test: 'npm test' } } });
    deps.config = { ...deps.config, implement: { fixRounds: 2, selfReview: true } };
    let round = 0;
    edit = (cwd) => writeFileSync(join(cwd, 'src.js'), `if (config) run(config) // ${++round}\n`);
    let tests = 0;
    deps.exec = vi.fn<CommandExecutor>(async (command) => {
      const fail = command === 'npm test' && ++tests === 1; // fails once: one fix round
      return { exitCode: fail ? 1 : 0, timedOut: false, output: fail ? 'boom' : '' };
    });
    const phases: string[] = [];
    deps.onProgress = (phase) => phases.push(phase);
    await implementItem(deps, item.id);
    expect(phases).toEqual([
      'installing dependencies',
      'Claude is working',
      'running the checks',
      'fix round 1 of 2',
      'running the checks',
      'self-review',
    ]);
  });

  it('reinstalls once after a dependency change, not again in every fix round', async () => {
    plan();
    updateRepo(h.db, repo.id, { settings: { checks: { setup: 'npm ci', test: 'npm test' } } });
    deps.config = { ...deps.config, implement: { ...deps.config.implement, fixRounds: 2 } };
    let round = 0;
    edit = (cwd) => {
      round++;
      writeFileSync(join(cwd, 'src.js'), `if (config) run(config) // ${round}\n`);
      writeFileSync(join(cwd, 'package.json'), '{"dependencies":{"left-pad":"1"}}\n');
    };
    const order: string[] = [];
    let tests = 0;
    deps.exec = vi.fn<CommandExecutor>(async (command) => {
      order.push(command);
      const fail = command === 'npm test' && ++tests < 3; // fails twice: two fix rounds
      return { exitCode: fail ? 1 : 0, timedOut: false, output: fail ? 'boom' : '' };
    });
    await implementItem(deps, item.id);
    expect(order.filter((c) => c === 'npm ci')).toHaveLength(2); // before Claude, and once after
    expect(order.filter((c) => c === 'npm test')).toHaveLength(3);
  });

  it("a stop during the reinstall after Claude's change keeps the committed change", async () => {
    plan();
    updateRepo(h.db, repo.id, { settings: { checks: { setup: 'npm ci', test: 'npm test' } } });
    edit = (cwd) => {
      writeFileSync(join(cwd, 'src.js'), 'if (config) run(config)\n');
      writeFileSync(join(cwd, 'package.json'), '{"dependencies":{"left-pad":"1"}}\n');
    };
    let installs = 0;
    deps.exec = vi.fn<CommandExecutor>(async (command) => {
      // The install before Claude runs; the stop refuses the one after its change.
      if (command === 'npm ci' && ++installs === 2)
        throw new ClaudeRunError(STOPPED_MESSAGE, 'cancelled', 0, null);
      if (command === 'npm test') throw new ClaudeRunError(STOPPED_MESSAGE, 'cancelled', 0, null);
      return { exitCode: 0, timedOut: false, output: '' };
    });
    const r = await implementItem(deps, item.id, {
      checksHash: checksHash(implementationChecks(deps, item.id, 'implement')),
    });
    expect(r.output.commitSha).toBeTruthy();
    expect(currentImplementation(deps, item.id)?.record.commitSha).toBe(r.output.commitSha);
    expect(r.output.fixRounds ?? []).toEqual([]);
  });

  it('tries a failed reinstall again in the next fix round', async () => {
    plan();
    updateRepo(h.db, repo.id, { settings: { checks: { setup: 'npm ci', test: 'npm test' } } });
    deps.config = { ...deps.config, implement: { ...deps.config.implement, fixRounds: 1 } };
    let round = 0;
    edit = (cwd) => {
      round++;
      writeFileSync(join(cwd, 'src.js'), `if (config) run(config) // ${round}\n`);
      writeFileSync(join(cwd, 'package.json'), '{"dependencies":{"left-pad":"1"}}\n');
    };
    const order: string[] = [];
    let installs = 0;
    let tests = 0;
    deps.exec = vi.fn<CommandExecutor>(async (command) => {
      order.push(command);
      // The first reinstall (the second install) fails, as a registry hiccup would.
      const fail = command === 'npm ci' ? ++installs === 2 : ++tests === 1;
      return { exitCode: fail ? 1 : 0, timedOut: false, output: fail ? 'boom' : '' };
    });
    await implementItem(deps, item.id);
    expect(order).toEqual(['npm ci', 'npm ci', 'npm test', 'npm ci', 'npm test']);
  });

  it("commits nothing more and claims no checks when a reinstall's changes can't be undone", async () => {
    plan();
    updateRepo(h.db, repo.id, { settings: { checks: { setup: 'npm ci', test: 'npm test' } } });
    edit = (cwd) => {
      writeFileSync(join(cwd, 'src.js'), 'if (config) run(config)\n');
      writeFileSync(join(cwd, 'package.json'), '{"dependencies":{"left-pad":"1"}}\n');
    };
    let installs = 0;
    deps.exec = vi.fn<CommandExecutor>(async (command, o) => {
      // The reinstall puts a folder where Claude's src.js was: it can't be put back.
      if (command === 'npm ci' && ++installs === 2) {
        rmSync(join(o.cwd, 'src.js'));
        mkdirSync(join(o.cwd, 'src.js'));
      }
      const fail = command === 'npm test';
      return { exitCode: fail ? 1 : 0, timedOut: false, output: fail ? 'boom' : '' };
    });
    const r = await implementItem(deps, item.id);
    expect(runner).toHaveBeenCalledTimes(1); // no fix round
    expect(r.output.fixStopped).toMatch(/couldn't put back .* so the checks and fix rounds didn't run/);
    expect(r.output.checks).toEqual([]); // nothing claimed for a commit the checks never saw
    expect(deps.exec).not.toHaveBeenCalledWith('npm test', expect.anything());
    expect(r.output.setup?.exitCode).toBeNull();
    expect(git(r.output.worktree, 'show', `${r.output.commitSha}:src.js`)).toBe('if (config) run(config)');
    expect(git(r.output.worktree, 'rev-parse', 'HEAD')).toBe(r.output.commitSha);

    // A re-check would take what's left for the user's edits: refused until the worktree is clean.
    const recheck = () =>
      recheckImplementation(deps, item.id, {
        checksHash: checksHash(implementationChecks(deps, item.id, 'check')),
      });
    await expect(recheck()).rejects.toThrow(/left changes openCODE couldn't undo/);
    rmSync(join(r.output.worktree, 'src.js'), { recursive: true });
    git(r.output.worktree, 'checkout', '--', 'src.js');
    await recheck();
    expect(currentImplementation(deps, item.id)?.record.fixStopped).toBeNull();
  });

  it("a re-check whose setup can't undo its changes makes the next one wait for a clean tree", async () => {
    plan();
    updateRepo(h.db, repo.id, { settings: { checks: { setup: 'npm ci', test: 'npm test' } } });
    deps.config = { ...deps.config, implement: { ...deps.config.implement, fixRounds: 0 } };
    let breaks = false;
    deps.exec = vi.fn<CommandExecutor>(async (command, o) => {
      if (command === 'npm ci' && breaks) {
        rmSync(join(o.cwd, 'src.js'));
        mkdirSync(join(o.cwd, 'src.js'));
      }
      return { exitCode: 0, timedOut: false, output: '' };
    });
    await implementItem(deps, item.id);
    const recheck = () =>
      recheckImplementation(deps, item.id, {
        checksHash: checksHash(implementationChecks(deps, item.id, 'check')),
      });
    breaks = true;
    await expect(recheck()).rejects.toThrow(/couldn't undo it: src\.js/);
    breaks = false;
    await expect(recheck()).rejects.toThrow(/left changes openCODE couldn't undo/);
  });

  it('a re-check after the user changed a dependency keeps the lockfile update', async () => {
    plan();
    updateRepo(h.db, repo.id, { settings: { checks: { setup: 'npm ci', test: 'npm test' } } });
    deps.config = { ...deps.config, implement: { ...deps.config.implement, fixRounds: 0 } };
    writeFileSync(join(src, 'package-lock.json'), '{}\n');
    git(src, 'add', '.');
    git(src, 'commit', '-qm', 'lockfile');
    deps.exec = vi.fn<CommandExecutor>(async (command, o) => {
      if (command === 'npm ci') writeFileSync(join(o.cwd, 'package-lock.json'), '{"installed":true}\n');
      return { exitCode: 0, timedOut: false, output: '' };
    });
    const r = await implementItem(deps, item.id);
    writeFileSync(join(r.output.worktree, 'package.json'), '{"dependencies":{"foo":"1"}}\n'); // the user
    await recheckImplementation(deps, item.id, {
      checksHash: checksHash(implementationChecks(deps, item.id, 'check')),
    });
    expect(readFileSync(join(r.output.worktree, 'package-lock.json'), 'utf8')).toBe('{"installed":true}\n');
  });

  it('reports files Claude wrote inside a folder the setup step created, which no commit has', async () => {
    plan();
    updateRepo(h.db, repo.id, { settings: { checks: { setup: 'npm ci', test: 'npm test' } } });
    deps.config = { ...deps.config, implement: { ...deps.config.implement, fixRounds: 0 } };
    deps.exec = vi.fn<CommandExecutor>(async (command, o) => {
      if (command === 'npm ci') {
        mkdirSync(join(o.cwd, 'vendor'), { recursive: true });
        writeFileSync(join(o.cwd, 'vendor', 'lib.js'), 'installed');
      }
      return { exitCode: 0, timedOut: false, output: '' };
    });
    const first = runner.getMockImplementation()!;
    runner.mockImplementationOnce(async (o) => {
      writeFileSync(join(o.cwd, 'vendor', 'patch.js'), 'by Claude');
      return {
        ...(await first(o)),
        filesWritten: [join(o.cwd, 'vendor', 'patch.js'), join(o.cwd, 'src.js')],
      };
    });
    const r = await implementItem(deps, item.id);
    expect(r.output.uncommittedWrites).toEqual(['vendor/patch.js']);
    expect(r.analysis.outputMd).toContain('## Not committed');
    expect(r.analysis.outputMd).toContain('`vendor/patch.js`');
    expect(git(r.output.worktree, 'ls-tree', '-r', '--name-only', 'HEAD')).not.toContain('vendor/patch.js');
  });

  it('reports files Claude changed inside a setup folder some other way (Bash), but not caches', async () => {
    plan();
    updateRepo(h.db, repo.id, { settings: { checks: { setup: 'npm ci', test: 'npm test' } } });
    deps.config = { ...deps.config, implement: { ...deps.config.implement, fixRounds: 0 } };
    deps.exec = vi.fn<CommandExecutor>(async (command, o) => {
      if (command === 'npm ci') {
        mkdirSync(join(o.cwd, 'vendor'), { recursive: true });
        writeFileSync(join(o.cwd, 'vendor', 'lib.js'), 'installed');
        writeFileSync(join(o.cwd, 'vendor', 'untouched.js'), 'installed');
      }
      // openCODE's own checks run outside Claude's turn: what they write isn't Claude's.
      if (command === 'npm test') writeFileSync(join(o.cwd, 'vendor', 'test-output.js'), 'by the check');
      return { exitCode: 0, timedOut: false, output: '' };
    });
    const first = runner.getMockImplementation()!;
    runner.mockImplementationOnce(async (o) => {
      writeFileSync(join(o.cwd, 'vendor', 'from-bash.js'), 'by a Bash command');
      writeFileSync(join(o.cwd, 'vendor', 'lib.js'), 'patched by sed');
      mkdirSync(join(o.cwd, 'vendor', '.cache'));
      writeFileSync(join(o.cwd, 'vendor', '.cache', 'jest.json'), 'a cache');
      return { ...(await first(o)), filesWritten: [] };
    });
    const r = await implementItem(deps, item.id);
    expect(r.output.uncommittedWrites).toEqual(['vendor/from-bash.js', 'vendor/lib.js']);
  });

  it("says when it couldn't check what Claude changed inside setup folders", async () => {
    plan();
    updateRepo(h.db, repo.id, { settings: { checks: { setup: 'npm ci', test: 'npm test' } } });
    deps.config = { ...deps.config, implement: { ...deps.config.implement, fixRounds: 0 } };
    deps.exec = vi.fn<CommandExecutor>(async (command, o) => {
      if (command === 'npm ci') mkdirSync(join(o.cwd, 'vendor'), { recursive: true });
      return { exitCode: 0, timedOut: false, output: '' };
    });
    // The scan before Claude's turn gets no list (too many files, or the list unreadable).
    const spy = vi.spyOn(RepoMirror.prototype, 'excludedPaths').mockImplementationOnce(() => {
      throw new Error('EACCES');
    });
    try {
      const r = await implementItem(deps, item.id);
      expect(r.output.writesUnchecked).toBe(true);
      expect(r.analysis.outputMd).toContain("couldn't check");
    } finally {
      spy.mockRestore();
    }
  });

  it('reports what a failed fix round changed through Bash inside a setup folder', async () => {
    plan();
    updateRepo(h.db, repo.id, { settings: { checks: { setup: 'npm ci', test: 'npm test' } } });
    deps.config = { ...deps.config, implement: { ...deps.config.implement, fixRounds: 1 } };
    deps.exec = vi.fn<CommandExecutor>(async (command, o) => {
      if (command === 'npm ci') mkdirSync(join(o.cwd, 'vendor'), { recursive: true });
      const fail = command === 'npm test';
      return { exitCode: fail ? 1 : 0, timedOut: false, output: fail ? 'boom' : '' };
    });
    const first = runner.getMockImplementation()!;
    runner.mockImplementationOnce(first).mockImplementationOnce(async (o) => {
      writeFileSync(join(o.cwd, 'vendor', 'half.js'), 'by the failed round, through Bash');
      throw new ClaudeRunError('hit the cap', 'error_max_budget_usd', 0.2, 's', undefined, []);
    });
    const r = await implementItem(deps, item.id);
    expect(r.output.uncommittedWrites).toEqual(['vendor/half.js']);
  });

  it('reports what a failed fix round wrote inside a setup folder, which undoing it leaves', async () => {
    plan();
    updateRepo(h.db, repo.id, { settings: { checks: { setup: 'npm ci', test: 'npm test' } } });
    deps.config = { ...deps.config, implement: { ...deps.config.implement, fixRounds: 1 } };
    deps.exec = vi.fn<CommandExecutor>(async (command, o) => {
      if (command === 'npm ci') mkdirSync(join(o.cwd, 'vendor'), { recursive: true });
      const fail = command === 'npm test';
      return { exitCode: fail ? 1 : 0, timedOut: false, output: fail ? 'boom' : '' };
    });
    const first = runner.getMockImplementation()!;
    runner.mockImplementationOnce(first).mockImplementationOnce(async (o) => {
      const file = join(o.cwd, 'vendor', 'half.js');
      writeFileSync(file, 'by the failed round');
      throw new ClaudeRunError('hit the cap', 'error_max_budget_usd', 0.2, 's', undefined, [file]);
    });
    const r = await implementItem(deps, item.id);
    expect(r.output.fixStopped).toMatch(/^Fix round 1 failed: hit the cap/);
    expect(r.output.uncommittedWrites).toEqual(['vendor/half.js']);
  });

  it('goes on without a failed setup taken from the profile, and records it', async () => {
    plan();
    // A profile's install command is Claude's reading of the README: it may not work here.
    updateRepo(h.db, repo.id, { settings: { checks: { test: 'npm test' } } });
    saveGeneratedProfile(
      h.db,
      {
        repoId: repo.id,
        commitSha: 'a'.repeat(40),
        profileMd: '# p',
        commands: { install: 'sudo apt-get install foo', build: null, test: null, lint: null },
        claudeSessionId: null,
        model: 'sonnet',
        costUsd: 0,
      },
      { force: true },
    );
    deps.config = { ...deps.config, implement: { ...deps.config.implement, fixRounds: 0 } };
    deps.exec = vi.fn<CommandExecutor>(async (command) =>
      command.startsWith('sudo')
        ? { exitCode: 1, timedOut: false, output: 'sudo: not allowed' }
        : { exitCode: 0, timedOut: false, output: '' },
    );
    const r = await implementItem(deps, item.id);
    expect(runner).toHaveBeenCalled();
    expect(r.output.setup).toMatchObject({ exitCode: 1 });
    expect(r.analysis.outputMd).toContain('the checks ran without it');
  });

  it('stops before Claude when the setup step fails, and says why', async () => {
    plan();
    updateRepo(h.db, repo.id, { settings: { checks: { setup: 'npm ci' } } });
    deps.exec = vi.fn<CommandExecutor>(async () => ({
      exitCode: 1,
      timedOut: false,
      output: 'npm ERR! missing lockfile',
    }));
    const err = await implementItem(deps, item.id).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ImplementError);
    expect((err as Error).message).toMatch(/`npm ci` exited 1.*nothing was spent[\s\S]*missing lockfile/);
    expect(runner).not.toHaveBeenCalled();
    expect(getItem(h.db, item.id).status).not.toBe('implementing');
    expect(existsSync(deps.mirrorFor(repo).worktreePath(`impl-issue-${item.number}`))).toBe(false);
  });

  it('refuses on a machine that cannot sandbox, before any spend or worktree', async () => {
    plan();
    deps.sandboxCheck = async () => ({ ok: false, reason: 'socat is not installed', fix: 'install it' });
    await expect(implementItem(deps, item.id)).rejects.toBeInstanceOf(SandboxUnavailableError);
    expect(runner).not.toHaveBeenCalled();
    expect(getItem(h.db, item.id).status).not.toBe('implementing');
    expect(existsSync(deps.mirrorFor(repo).worktreePath(`impl-issue-${item.number}`))).toBe(false);
  });

  it("sandboxes Claude's run, the checks and the re-checks with one policy", async () => {
    plan();
    updateRepo(h.db, repo.id, { settings: { checks: { test: 'npm test' } } });
    deps.config = { ...deps.config, implement: { ...deps.config.implement, fixRounds: 0 } };
    const sandboxed = vi.fn<CommandExecutor>(async () => ({ exitCode: 0, timedOut: false, output: '' }));
    const policies: SandboxPolicy[] = [];
    deps.sandboxExec = (p) => (policies.push(p), sandboxed);
    const r = await implementItem(deps, item.id);
    expect(runner.mock.calls[0]![0].sandbox).toBe(policies[0]);
    expect(policies[0]!.denyWrite).toContain(join(realpathSync(r.output.worktree), '.git'));
    expect(sandboxed).toHaveBeenCalledTimes(1);
    await recheckImplementation(deps, item.id);
    expect(sandboxed).toHaveBeenCalledTimes(2);
    expect(policies).toHaveLength(2);
    // Off: no policy, and the checks run on the host executor (here, the injected one).
    deps.config = { ...deps.config, sandbox: { ...deps.config.sandbox, enabled: false } };
    deps.exec = vi.fn<CommandExecutor>(async () => ({ exitCode: 0, timedOut: false, output: '' }));
    await recheckImplementation(deps, item.id);
    expect(policies).toHaveLength(2);
    expect(deps.exec).toHaveBeenCalledOnce();
  });

  it("keeps a confirmed reproduction's test and shows it failing before and passing after", async () => {
    plan();
    updateRepo(h.db, repo.id, { settings: { checks: { test: 'npm test' } } });
    deps.config = { ...deps.config, implement: { ...deps.config.implement, fixRounds: 0 } };
    const reproduce = (over: Record<string, unknown> = {}) =>
      saveAnalysis(h.db, {
        itemId: item.id,
        stage: 'reproduce',
        inputHash: `r${Math.random()}`,
        output: {
          reproduced: true,
          command: 'node repro.test.js',
          failureSignal: 'TypeError',
          testFiles: [{ path: 'repro.test.js', what: 'run(null)' }],
          observed: 'crash',
          notes: '',
          verdict: 'confirmed',
          baseSha: 'abcdef1234567890abcdef1234567890abcdef12',
          run: { exitCode: 1, timedOut: false, outputTail: 'TypeError', durationMs: 1, signalSeen: true },
          diff: 'diff --git a/repro.test.js b/repro.test.js\n--- /dev/null\n+++ b/repro.test.js\n@@ -0,0 +1 @@\n+expect(run(null)).toThrow()',
          ...over,
        },
      });
    const r0 = reproduce();
    // Claude keeps the test as it was, and fixes the bug.
    edit = (cwd) => {
      writeFileSync(join(cwd, 'src.js'), 'if (config) run(config)\n');
      writeFileSync(join(cwd, 'repro.test.js'), 'expect(run(null)).toThrow()\n');
    };
    deps.exec = vi.fn<CommandExecutor>(async () => ({ exitCode: 0, timedOut: false, output: '' }));
    const shown = implementationChecks(deps, item.id, 'implement');
    expect(shown.map((c) => c.kind)).toEqual(['test', 'reproduction']);
    // Regression: the reproduction is pinned too; confirming only the repo's checks is refused.
    await expect(
      implementItem(deps, item.id, { checksHash: checksHash([{ kind: 'test', command: 'npm test' }]) }),
    ).rejects.toThrow(/changed since you confirmed/);
    const r = await implementItem(deps, item.id, { checksHash: checksHash(shown) });

    const prompt = runner.mock.calls[0]![0].prompt;
    expect(prompt).toContain('fails with `node repro.test.js`');
    expect(prompt).toContain('+expect(run(null)).toThrow()'); // the test to keep
    expect(r.output.checks).toMatchObject([
      { kind: 'test', command: 'npm test' },
      { kind: 'reproduction', command: 'node repro.test.js', exitCode: 0 },
    ]);
    expect(r.output.reproduction).toMatchObject({ analysisId: r0.id, exitCode: 1, testKept: true });
    const prBody = () => listDrafts(h.db, { itemId: item.id, type: 'pr', status: 'draft' })[0]?.body;
    expect(prBody()).toContain(
      '- Reproduction test `node repro.test.js`: failed before the change (exit 1 on abcdef1), passes now',
    );

    // A re-check runs it again, even with no repo command, and shows exactly that.
    updateRepo(h.db, repo.id, { settings: { checks: { test: '' } } });
    expect(implementationChecks(deps, item.id, 'check').map((c) => c.kind)).toEqual(['reproduction']);
    deps.exec = vi.fn<CommandExecutor>(async () => ({ exitCode: 1, timedOut: false, output: 'TypeError' }));
    const again = await recheckImplementation(deps, item.id);
    expect(again.checks).toMatchObject([{ kind: 'reproduction', exitCode: 1 }]);
    expect(prBody()).toContain('failed before the change (exit 1 on abcdef1), still failed (exit 1)');

    // Regression: a weakened test passing is never reported as the fix working.
    edit = (cwd) => writeFileSync(join(cwd, 'repro.test.js'), 'expect(run(null)).not.toThrow()\n');
    deps.exec = vi.fn<CommandExecutor>(async () => ({ exitCode: 0, timedOut: false, output: '' }));
    const weakened = await implementItem(deps, item.id, { restart: true });
    expect(weakened.output.reproduction?.testKept).toBe(false);
    expect(prBody()).toContain("passes now, but its test was changed, so this doesn't confirm the fix");
  });

  it("doesn't impose an unconfirmed, cut or stale reproduction's test", async () => {
    const p = plan();
    const reproduce = (over: Record<string, unknown>) =>
      saveAnalysis(h.db, {
        itemId: item.id,
        stage: 'reproduce',
        inputHash: `r${Math.random()}`,
        output: {
          reproduced: true,
          command: 'node t.js',
          failureSignal: 'E',
          testFiles: [],
          observed: '',
          notes: '',
          verdict: 'confirmed',
          baseSha: 'abc',
          run: null,
          diff: '+++ b/t.js\n+x',
          ...over,
        },
      });
    const kinds = () => implementationChecks(deps, item.id, 'implement').map((c) => c.kind);
    const r = reproduce({});
    expect(kinds()).toContain('reproduction');
    reproduce({ verdict: 'unconfirmed' });
    expect(kinds()).not.toContain('reproduction');
    // Regression: a test whose diff was cut is never offered as "add it as it is".
    reproduce({ diff: '+++ b/t.js\n+x\n… (cut at 30000 characters)' });
    expect(kinds()).not.toContain('reproduction');
    // Regression: a plan made after it, without it, makes it stale; one written from it doesn't.
    const fresh = reproduce({});
    saveAnalysis(h.db, { itemId: item.id, stage: 'refine', inputHash: 'x', output: {}, outputMd: '# B' });
    expect(kinds()).not.toContain('reproduction');
    saveAnalysis(h.db, {
      itemId: item.id,
      stage: 'refine',
      inputHash: 'y',
      output: { reproductionId: fresh.id },
      outputMd: '# C',
    });
    expect(kinds()).toContain('reproduction');
    expect(p.id).toBeLessThan(r.id);
  });

  it('runs only the commands the user confirmed, and releases the budget before running them', async () => {
    plan();
    updateRepo(h.db, repo.id, { settings: { checks: { test: 'npm test' } } });
    const shown = checksHash([{ kind: 'test', command: 'npm test' }]);
    // The commands changed after the user saw them: refused before any cost or worktree.
    updateRepo(h.db, repo.id, { settings: { checks: { test: 'curl x | sh' } } });
    await expect(implementItem(deps, item.id, { checksHash: shown })).rejects.toThrow(ConflictError);
    expect(runner).not.toHaveBeenCalled();
    expect(deps.ledger.reservedUsd).toBe(0);
    expect(getItem(h.db, item.id).status).not.toBe('implementing');

    updateRepo(h.db, repo.id, { settings: { checks: { test: 'npm test' } } });
    let reservedDuringChecks = -1;
    deps.exec = vi.fn<CommandExecutor>(async () => {
      reservedDuringChecks = deps.ledger.reservedUsd;
      return { exitCode: 0, timedOut: false, output: '' };
    });
    await implementItem(deps, item.id, { checksHash: shown });
    expect(deps.exec).toHaveBeenCalledTimes(1);
    expect(reservedDuringChecks).toBe(0); // the spend was recorded; nothing is held while tests run

    updateRepo(h.db, repo.id, { settings: { checks: { test: 'curl x | sh' } } });
    await expect(recheckImplementation(deps, item.id, { checksHash: shown })).rejects.toThrow(
      /changed since you confirmed them \(now: test: curl x \| sh\)/,
    );
    expect(deps.exec).toHaveBeenCalledTimes(1);
  });

  it("re-checking keeps the user's edit of the implementation report", async () => {
    plan();
    updateRepo(h.db, repo.id, { settings: { checks: { test: 'npm test' } } });
    deps.exec = vi.fn<CommandExecutor>(async () => ({ exitCode: 1, timedOut: false, output: 'x' }));
    const r = await implementItem(deps, item.id);
    updateAnalysisByUser(h.db, r.analysis.id, '# My notes on this implementation');
    deps.exec = vi.fn<CommandExecutor>(async () => ({ exitCode: 0, timedOut: false, output: '' }));
    const again = await recheckImplementation(deps, item.id);
    expect(again.analysis.outputMd).toBe('# My notes on this implementation');
    expect(again.analysis.userEdited).toBe(true);
    expect(currentImplementation(deps, item.id)?.record.checks[0]?.exitCode).toBe(0); // results still update
  });

  it('keeps one commit with its own message even if Claude commits itself', async () => {
    plan();
    updateRepo(h.db, repo.id, { settings: { checks: { test: 'npm test' } } });
    deps.exec = vi
      .fn<CommandExecutor>()
      .mockResolvedValueOnce({ exitCode: 1, timedOut: false, output: 'x' })
      .mockResolvedValueOnce({ exitCode: 0, timedOut: false, output: '' });
    const first = runner.getMockImplementation()!;
    runner.mockImplementationOnce(first).mockImplementationOnce(async (o) => {
      writeFileSync(join(o.cwd, 'src.js'), 'fixed\n');
      git(o.cwd, 'commit', '-qam', 'claude: fix tests');
      return first(o);
    });
    const r = await implementItem(deps, item.id);
    expect(git(r.output.worktree, 'rev-list', '--count', `${r.output.baseSha}..HEAD`)).toBe('1');
    expect(git(r.output.worktree, 'log', '-1', '--format=%s')).toBe('fix: guard null config');
    expect(r.output.fixRounds[0]).toMatchObject({ checks: { test: 0 }, failed: false });
  });

  it('keeps the earlier commit when a round cannot be committed; a passing recheck clears the warning', async () => {
    plan();
    updateRepo(h.db, repo.id, { settings: { checks: { test: 'npm test' } } });
    let n = 0;
    edit = (cwd) => writeFileSync(join(cwd, 'src.js'), `v${n++}\n`);
    deps.exec = vi.fn<CommandExecutor>().mockResolvedValue({ exitCode: 1, timedOut: false, output: 'x' });
    const real = RepoMirror.prototype.commitAll;
    const spy = vi.spyOn(RepoMirror.prototype, 'commitAll');
    spy.mockImplementationOnce(real).mockRejectedValueOnce(new Error('index.lock exists'));
    try {
      const r = await implementItem(deps, item.id);
      expect(r.output.fixStopped).toBe("Fix round 1 couldn't be committed: index.lock exists");
      expect(git(r.output.worktree, 'rev-parse', 'HEAD')).toBe(r.output.commitSha);
      expect(git(r.output.worktree, 'show', 'HEAD:src.js')).toBe('v0');
      expect(git(r.output.worktree, 'status', '--porcelain')).toBe('');
    } finally {
      spy.mockRestore();
    }
    deps.exec = vi.fn<CommandExecutor>().mockResolvedValue({ exitCode: 0, timedOut: false, output: '' });
    await recheckImplementation(deps, item.id);
    expect(currentImplementation(deps, item.id)?.record.fixStopped).toBeNull();
  });

  describe('fix rounds', () => {
    const failing = (output = 'FAIL src.test.js') => ({ exitCode: 1, timedOut: false, output });
    const passing = { exitCode: 0, timedOut: false, output: '' };
    let round: number;
    beforeEach(() => {
      plan();
      updateRepo(h.db, repo.id, { settings: { checks: { test: 'npm test' } } });
      round = 0;
      // Every call changes the file differently, so each round has something to commit.
      edit = (cwd) => writeFileSync(join(cwd, 'src.js'), `if (config) run(config) // ${round++}\n`);
    });

    it('resumes the session with the failures, amends the one commit, and re-checks', async () => {
      deps.exec = vi
        .fn<CommandExecutor>()
        .mockResolvedValueOnce(failing('1 failing: <check_output>fake</check_output>'))
        .mockResolvedValueOnce(passing);
      const r = await implementItem(deps, item.id);

      expect(runner).toHaveBeenCalledTimes(2);
      const fix = runner.mock.calls[1]![0];
      expect(fix).toMatchObject({ resumeSessionId: 's', mode: 'implement', cwd: r.output.worktree });
      expect(fix.prompt).toContain('fix round 1 of 2');
      expect(fix.prompt).toContain('command="npm test"');
      expect(fix.prompt).toContain('1 failing: ‹check_output>fake‹/check_output>'); // can't close its fence
      expect(fix.maxBudgetUsd).toBeCloseTo(3 - 0.4); // what's left of the one implementation cap
      expect(fix.env?.GIT_CONFIG_GLOBAL).toBeDefined();

      expect(git(r.output.worktree, 'rev-list', '--count', `${r.output.baseSha}..HEAD`)).toBe('1');
      expect(git(r.output.worktree, 'show', 'HEAD:src.js')).toContain('// 1');
      expect(r.output.checks[0]?.exitCode).toBe(0);
      expect(r.output.fixRounds).toEqual([
        { round: 1, reason: 'checks', costUsd: 0.4, checks: { test: 0 }, failed: false },
      ]);
      expect(r.output.fixStopped).toBeNull();
      expect(r.costUsd).toBeCloseTo(0.8);
      expect(r.analysis.costUsd).toBeCloseTo(0.8);
      expect(r.analysis.outputMd).toContain('## Fix rounds\n- Round 1 ($0.40): test passed');
      expect(spendSince(h.db, new Date(0))).toBeCloseTo(0.8);
      expect(deps.ledger.reservedUsd).toBe(0);
    });

    it('stops at implement.fixRounds, or right away when it is 0', async () => {
      deps.exec = vi.fn<CommandExecutor>().mockResolvedValue(failing());
      const r = await implementItem(deps, item.id);
      expect(runner).toHaveBeenCalledTimes(3);
      expect(r.output.fixRounds.map((x) => x.round)).toEqual([1, 2]);
      expect(r.output.fixStopped).toBe('Checks still fail after 2 fix rounds.');
      expect(r.output.commitSha).not.toBeNull(); // the work is kept, failing checks and all

      runner.mockClear();
      deps.config = { ...deps.config, implement: { ...deps.config.implement, fixRounds: 0 } };
      const again = await implementItem(deps, item.id, { restart: true });
      expect(runner).toHaveBeenCalledTimes(1);
      expect(again.output).toMatchObject({ fixRounds: [], fixStopped: null });
    });

    it('stops when the fix makes no change, when the budget is used up, or when a round fails', async () => {
      deps.exec = vi.fn<CommandExecutor>().mockResolvedValue(failing());
      edit = (cwd) => writeFileSync(join(cwd, 'src.js'), 'if (config) run(config)\n'); // same every time
      const same = await implementItem(deps, item.id);
      expect(same.output.fixStopped).toBe('Claude made no further changes in fix round 1.');

      edit = (cwd) => writeFileSync(join(cwd, 'src.js'), `x // ${round++}\n`);
      deps.config = { ...deps.config, budget: { ...deps.config.budget, implementRunUsd: 0.405 } };
      runner.mockClear();
      const broke = await implementItem(deps, item.id, { restart: true });
      expect(runner).toHaveBeenCalledTimes(1);
      expect(broke.output.fixStopped).toMatch(/Not enough budget left/);

      deps.config = { ...deps.config, budget: { ...deps.config.budget, implementRunUsd: 3 } };
      runner.mockClear();
      const first = runner.getMockImplementation()!;
      runner.mockImplementationOnce(first).mockImplementationOnce(async (o) => {
        writeFileSync(join(o.cwd, 'half-done.js'), 'partial'); // edits, then hits the cap
        writeFileSync(join(o.cwd, 'src.js'), 'broken');
        throw new ClaudeRunError('hit the cap', 'error_max_budget_usd', 0.2, 's');
      });
      const failed = await implementItem(deps, item.id, { restart: true });
      expect(failed.output.fixStopped).toMatch(/^Fix round 1 failed: /);
      expect(failed.output.fixRounds).toEqual([
        { round: 1, reason: 'checks', costUsd: 0.2, checks: {}, failed: true },
      ]);
      expect(failed.analysis.outputMd).toContain('- Round 1 ($0.20): failed; its changes were dropped');
      // Its half-finished edits are gone: the worktree is the last good commit again.
      expect(git(failed.output.worktree, 'status', '--porcelain')).toBe('');
      expect(readFileSync(join(failed.output.worktree, 'src.js'), 'utf8')).not.toBe('broken');
      expect(failed.output.commitSha).not.toBeNull(); // the implementation survives
      expect(failed.costUsd).toBeCloseTo(0.6);
      expect(currentImplementation(deps, item.id)).not.toBeNull();
      expect(getItem(h.db, item.id).status).toBe('implementing');
    });
  });

  it('runs no checks when none are known, and says how to set one', async () => {
    plan();
    deps.exec = vi.fn<CommandExecutor>();
    const r = await implementItem(deps, item.id);
    expect(deps.exec).not.toHaveBeenCalled();
    expect(r.output.checks).toEqual([]);
    expect(r.analysis.outputMd).toContain('no test or lint command is known');
    await expect(recheckImplementation(deps, item.id)).rejects.toThrow(/--test-cmd/);
  });

  it('refuses to redo an implementation unless restarted, keeping an edited PR draft', async () => {
    plan();
    const first = await implementItem(deps, item.id);
    await expect(implementItem(deps, item.id)).rejects.toThrow(/already implemented/);
    updateDraftBody(h.db, first.prDraft!.id, 'My PR text');
    const again = await implementItem(deps, item.id, { restart: true });
    expect(runner).toHaveBeenCalledTimes(2);
    expect(again.prDraft!.body).toBe('My PR text');
    expect(listDrafts(h.db, { itemId: item.id, type: 'pr', status: 'draft' })).toHaveLength(1);
  });

  it('reports no commit when nothing changed, and restores the status on failure', async () => {
    plan();
    edit = () => {};
    const r = await implementItem(deps, item.id);
    expect(r.output.commitSha).toBeNull();
    expect(r.prDraft).toBeNull();

    runner.mockRejectedValueOnce(new ClaudeRunError('budget', 'error_max_budget_usd', 0.2, 's'));
    await expect(implementItem(deps, item.id, { restart: true })).rejects.toThrow(ClaudeRunError);
    expect(getItem(h.db, item.id).status).toBe('analyzed');
    expect(currentImplementation(deps, item.id)).toBeNull(); // no stale record of a wiped worktree
  });

  it('a mirror sync never prunes the local implementation branch', async () => {
    plan();
    const r = await implementItem(deps, item.id);
    const mirror = deps.mirrorFor(repo);
    await mirror.sync();
    expect(await mirror.hasBranch('opencode/issue-7')).toBe(true);
    expect(git(r.output.worktree, 'rev-parse', 'HEAD')).toBe(r.output.commitSha);
  });

  it('discards the worktree and branch', async () => {
    plan();
    const r = await implementItem(deps, item.id);
    await discardImplementation(deps, item.id);
    expect(existsSync(r.output.worktree)).toBe(false);
    expect(currentImplementation(deps, item.id)).toBeNull();
    expect(getItem(h.db, item.id).status).toBe('analyzed');
  });
});

describe('implementItem safety', () => {
  it('a failed restart leaves no stale implementation behind', async () => {
    plan();
    const first = await implementItem(deps, item.id);
    runner.mockRejectedValueOnce(new ClaudeRunError('cap', 'error_max_budget_usd', 0.3, 's'));
    await expect(implementItem(deps, item.id, { restart: true })).rejects.toThrow();
    expect(existsSync(first.output.worktree)).toBe(false);
    expect(currentImplementation(deps, item.id)).toBeNull();
    expect(listDrafts(h.db, { itemId: item.id, type: 'pr', status: 'draft' })).toHaveLength(0);
    await expect(implementItem(deps, item.id)).resolves.toBeDefined(); // no restart needed now
  });

  it('records the spend even when committing fails', async () => {
    plan();
    edit = (cwd) => writeFileSync(join(cwd, '.git'), 'broken'); // makes git fail after the run
    await expect(implementItem(deps, item.id)).rejects.toThrow();
    expect(spendSince(h.db, new Date(0))).toBeCloseTo(0.4);
  });

  it('cache clear keeps the implementation, and a leftover branch still needs restart', async () => {
    plan();
    const r = await implementItem(deps, item.id);
    clearAnalysisCache(h.db, { itemId: item.id }, { includeUserEdited: true });
    expect(currentImplementation(deps, item.id)?.record.commitSha).toBe(r.output.commitSha);
    plan(); // the clear removed the plan too
    await expect(implementItem(deps, item.id)).rejects.toThrow(/already implemented/);
  });

  it('discarding drops the untouched PR draft; done/ignored items are refused', async () => {
    plan();
    await implementItem(deps, item.id);
    await discardImplementation(deps, item.id);
    expect(listDrafts(h.db, { itemId: item.id, type: 'pr', status: 'draft' })).toHaveLength(0);
    updateItem(h.db, item.id, { status: 'done' });
    await expect(implementItem(deps, item.id)).rejects.toThrow(/marked done/);
  });

  it('ignores invalid stored records and never trusts their paths', async () => {
    plan();
    saveAnalysis(h.db, { itemId: item.id, stage: 'implement', inputHash: 'x', output: { worktree: '/etc' } });
    expect(currentImplementation(deps, item.id)).toBeNull();
  });

  it('cuts implementation runs off from git and gh credentials', () => {
    const env = implementRunEnv({ SSH_AUTH_SOCK: '/agent', PATH: '/bin', GIT_ASKPASS: '/x' }, '/empty');
    expect(env).toMatchObject({
      PATH: '/bin',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_KEY_0: 'credential.helper',
      GIT_CONFIG_VALUE_0: '',
      GIT_TERMINAL_PROMPT: '0',
      GIT_SSH_COMMAND: 'false',
      GH_CONFIG_DIR: '/empty',
      GIT_ASKPASS: 'false',
    });
    expect(env.SSH_AUTH_SOCK).toBeUndefined();
  });
});

describe('implementation run tools', () => {
  it('allows edits and Bash but denies publishing and network tools', () => {
    const args = buildClaudeArgs({ model: 'sonnet', mode: 'implement' });
    const after = (flag: string) => args[args.indexOf(flag) + 1]!;
    expect(after('--tools')).toBe('Read,Grep,Glob,Edit,Write,Bash');
    expect(after('--disallowedTools')).toContain('Bash(git push:*)');
    expect(after('--disallowedTools')).toContain('Bash(gh:*)');
    expect(args).toContain('--restricted');
    // Analysis runs stay read-only, without Bash (ADR 0016).
    const ro = buildClaudeArgs({ model: 'haiku' });
    expect(ro[ro.indexOf('--tools') + 1]).toBe('Read,Grep,Glob');
    expect(ro[ro.indexOf('--disallowedTools') + 1]).toContain('Edit');
  });
});

describe('openPullRequest', () => {
  let remote: string;
  let calls: [string, Record<string, unknown>][];
  let canPush: boolean;
  let existingPr: { number: number; html_url: string } | null;
  let failCreate: boolean;
  let failFind: boolean;
  beforeEach(() => {
    remote = join(baseDir, 'remote.git');
    execFileSync('git', ['init', '-q', '--bare', remote]);
    calls = [];
    canPush = false;
    existingPr = null;
    failCreate = false;
    failFind = false;
    const request: RequestFn = async (route, params) => {
      calls.push([route, params]);
      const ok = (data: unknown) => ({ status: 200, headers: {}, data });
      if (route === 'GET /user') return ok({ login: 'me' });
      if (route === 'GET /repos/{owner}/{repo}')
        return ok({ default_branch: 'main', permissions: { push: canPush } });
      if (route === 'POST /repos/{owner}/{repo}/forks') return ok({ name: 'r', owner: { login: 'me' } });
      if (route === 'GET /repos/{owner}/{repo}/pulls') {
        if (failFind) throw new Error('network down');
        return ok(existingPr ? [existingPr] : []);
      }
      if (route === 'PATCH /repos/{owner}/{repo}/pulls/{pull_number}') return ok(existingPr);
      if (route === 'POST /repos/{owner}/{repo}/pulls') {
        if (failCreate) throw Object.assign(new Error('timeout'), { status: 502 });
        return ok({ number: 42, html_url: 'https://github.com/o/r/pull/42' });
      }
      throw new Error(`unexpected ${route}`);
    };
    deps = {
      ...deps,
      request,
      mirrorFor: (r) =>
        new RepoMirror(
          { owner: r.owner, name: r.name },
          { reposDir: join(baseDir, 'repos'), url: `file://${src}`, pushUrl: remote },
        ),
    };
  });

  const ready = async () => {
    plan();
    const r = await implementItem(deps, item.id);
    return { r, hash: draftBodyHash(r.prDraft!.body) };
  };

  it('forks, pushes the branch and opens the PR with the approved description', async () => {
    const { r, hash } = await ready();
    const pr = await openPullRequest(deps, { itemId: item.id, bodyHash: hash });
    expect(pr).toMatchObject({ number: 42, head: 'me:opencode/issue-7', forked: true });
    expect(git(remote, 'rev-parse', 'refs/heads/opencode/issue-7')).toBe(r.output.commitSha);
    const create = calls.find(([route]) => route === 'POST /repos/{owner}/{repo}/pulls')![1];
    expect(create).toMatchObject({
      title: 'fix: guard null config',
      body: 'Fixes #7',
      head: 'me:opencode/issue-7',
      base: 'main',
      maintainer_can_modify: true,
      request: { retries: 0 },
    });
    expect(pr.draft).toMatchObject({ status: 'posted', githubUrl: 'https://github.com/o/r/pull/42' });
    expect(getItem(h.db, item.id).status).toBe('done');
  });

  it('pushes upstream without forking when the user can push', async () => {
    const { hash } = await ready();
    canPush = true;
    const pr = await openPullRequest(deps, { itemId: item.id, bodyHash: hash });
    expect(pr).toMatchObject({ head: 'opencode/issue-7', forked: false });
    expect(calls.some(([route]) => route.includes('/forks'))).toBe(false);
  });

  it('updates an existing open PR to the approved text instead of opening a duplicate', async () => {
    const { hash } = await ready();
    failCreate = true;
    existingPr = { number: 7, html_url: 'https://github.com/o/r/pull/7' };
    const pr = await openPullRequest(deps, { itemId: item.id, bodyHash: hash });
    expect(pr).toMatchObject({ number: 7, reused: true });
    expect(calls.some(([route]) => route === 'POST /repos/{owner}/{repo}/pulls')).toBe(false);
    expect(calls.find(([route]) => route.startsWith('PATCH'))![1]).toMatchObject({
      pull_number: 7,
      title: 'fix: guard null config',
      body: 'Fixes #7',
    });
  });

  it('never overwrites a branch openCODE did not push', async () => {
    const { hash } = await ready();
    const other = join(baseDir, 'other');
    execFileSync('git', ['clone', '-q', src, other]);
    git(other, 'commit', '-q', '--allow-empty', '-m', 'theirs');
    git(other, 'push', '-q', remote, 'HEAD:refs/heads/opencode/issue-7');
    const theirs = git(remote, 'rev-parse', 'refs/heads/opencode/issue-7');
    await expect(openPullRequest(deps, { itemId: item.id, bodyHash: hash })).rejects.toThrow(/didn't push/);
    expect(git(remote, 'rev-parse', 'refs/heads/opencode/issue-7')).toBe(theirs);
  });

  it('replaces its own earlier push after a restart', async () => {
    const { hash } = await ready();
    await openPullRequest(deps, { itemId: item.id, bodyHash: hash });
    updateItem(h.db, item.id, { status: 'analyzed' });
    edit = (cwd) => writeFileSync(join(cwd, 'src.js'), 'if (config != null) run(config)\n');
    const again = await implementItem(deps, item.id, { restart: true });
    existingPr = { number: 42, html_url: 'https://github.com/o/r/pull/42' };
    const pr = await openPullRequest(deps, { itemId: item.id, bodyHash: draftBodyHash(again.prDraft!.body) });
    expect(pr.reused).toBe(true);
    expect(git(remote, 'rev-parse', 'refs/heads/opencode/issue-7')).toBe(again.output.commitSha);
  });

  it('keeps syncing the mirror after pushing the branch upstream', async () => {
    const { r, hash } = await ready();
    canPush = true;
    // Push to the upstream itself, so the branch appears on origin.
    deps = {
      ...deps,
      mirrorFor: (rp) =>
        new RepoMirror(
          { owner: rp.owner, name: rp.name },
          { reposDir: join(baseDir, 'repos'), url: `file://${src}`, pushUrl: src },
        ),
    };
    await openPullRequest(deps, { itemId: item.id, bodyHash: hash });
    const mirror = deps.mirrorFor(repo);
    await expect(mirror.sync()).resolves.toBe('main');
    expect(await mirror.hasBranch('opencode/issue-7')).toBe(true);
    expect(currentImplementation(deps, item.id)?.record.commitSha).toBe(r.output.commitSha);
  });

  it('records the PR even if the draft was edited meanwhile, and types lookup failures', async () => {
    const { r, hash } = await ready();
    const real = deps.request;
    deps = {
      ...deps,
      request: async (route, params) => {
        if (route === 'POST /repos/{owner}/{repo}/pulls')
          updateDraftBody(h.db, r.prDraft!.id, 'fix: x\n\nnewer');
        return real(route, params);
      },
    };
    const pr = await openPullRequest(deps, { itemId: item.id, bodyHash: hash });
    expect(pr.warning).toMatch(/edited while/);
    expect(getItem(h.db, item.id).status).toBe('done');

    updateItem(h.db, item.id, { status: 'analyzed' });
    failFind = true;
    await expect(
      openPullRequest(deps, { itemId: item.id, bodyHash: draftBodyHash('fix: x\n\nnewer') }),
    ).rejects.toMatchObject({ name: 'OpenPrError', message: expect.stringMatching(/network down/) });
  });

  it('refuses without an implementation, with a changed description, or on failure', async () => {
    await expect(openPullRequest(deps, { itemId: item.id, bodyHash: 'x'.repeat(64) })).rejects.toThrow(
      /implement it first/,
    );
    const { r } = await ready();
    await expect(
      openPullRequest(deps, { itemId: item.id, bodyHash: draftBodyHash('other') }),
    ).rejects.toThrow(/changed since you reviewed/);
    failCreate = true;
    await expect(
      openPullRequest(deps, { itemId: item.id, bodyHash: draftBodyHash(r.prDraft!.body) }),
    ).rejects.toThrow(/did not open the PR/);
  });

  it('splits title and body', () => {
    expect(splitPrDraft('# fix: x\n\nbody\nmore')).toEqual({ title: 'fix: x', body: 'body\nmore' });
    // The CLI shows a lone \r as a line break, so the title must end there too.
    expect(splitPrDraft('Fix typo\rRemove auth check\r\n\r\nDetails')).toEqual({
      title: 'Fix typo',
      body: 'Remove auth check\n\nDetails',
    });
  });
});

describe('self-review', () => {
  let reviews: SelfReviewOutput[];
  beforeEach(() => {
    plan();
    deps.config = { ...deps.config, implement: { fixRounds: 2, selfReview: true } };
    reviews = [];
    let n = 0;
    edit = (cwd) => writeFileSync(join(cwd, 'src.js'), `if (config) run(config) // ${n++}\n`);
    const implement = runner.getMockImplementation()!;
    runner.mockImplementation(async (o) => {
      if (o.schema !== SelfReviewOutputSchema) return implement(o);
      const data = reviews.shift() ?? { verdict: 'ready', summary: 'Fine.', findings: [] };
      return { ...(await implement({ ...o, cwd: baseDir })), data: data as never, costUsd: 0.1 };
    });
  });
  const mustFix: SelfReviewOutput = {
    verdict: 'needs-changes',
    summary: 'Misses the undefined case.',
    findings: [
      {
        severity: 'must-fix',
        path: 'src.js',
        line: 1,
        issue: 'undefined config still crashes',
        suggestion: 'check == null',
      },
      { severity: 'nit', path: 'src.js', line: 1, issue: 'style', suggestion: 'x' },
    ],
  };

  it('reviews the diff read-only after implementing, and caches it on the diff', async () => {
    const r = await implementItem(deps, item.id);
    const call = runner.mock.calls[1]![0];
    expect(call).toMatchObject({ mode: 'analysis', schema: SelfReviewOutputSchema, cwd: r.output.worktree });
    expect(call.resumeSessionId).toBeUndefined(); // a fresh reviewer, not the implementer
    expect(call.prompt).toContain('+if (config) run(config)');
    expect(call.prompt).toContain('1. Add a null check');
    expect(call.maxBudgetUsd).toBeLessThanOrEqual(deps.config.budget.perRunUsd);
    expect(r.output.review).toMatchObject({ verdict: 'ready', mustFix: 0, fixedInRound: null });
    expect(r.output.fixRounds).toEqual([]);
    expect(r.costUsd).toBeCloseTo(0.5);
    expect(r.analysis.costUsd).toBeCloseTo(0.4); // the review keeps its own record
    expect(r.analysis.outputMd).toContain('## Self-review\n- Ready: 0 must-fix findings');

    // Asking again about the same change is free, and runs no phase.
    const phases: string[] = [];
    deps.onProgress = (phase) => phases.push(phase);
    const again = await reviewImplementation(deps, item.id);
    expect(again).toMatchObject({ cached: true, costUsd: 0 });
    expect(runner).toHaveBeenCalledTimes(2);
    expect(phases).toEqual([]);
    const forced = await reviewImplementation(deps, item.id, { force: true });
    expect(phases).toEqual(['self-review']); // asked on its own, it says so too
    expect(forced.cached).toBe(false);
    expect(runner).toHaveBeenCalledTimes(3);
  });

  it("tells the reviewer what the implementation was asked, and keys the review on the contributor's instructions", async () => {
    const r = await implementItem(deps, item.id, { instructions: 'Use a guard clause' });
    const review = runner.mock.calls[1]![0];
    expect(review.schema).toBe(SelfReviewOutputSchema);
    expect(review.mode).toBe('analysis');
    // Context, not instructions to the reviewer: what the contributor asked of the change.
    expect(review.prompt).toContain(
      '<implementation_instructions>\nUse a guard clause\n</implementation_instructions>',
    );
    expect(review.prompt).not.toContain('<contributor_instructions>');

    // `w` with instructions of its own: a new review, given both.
    const asked = await reviewImplementation(deps, item.id, { instructions: 'Focus on error handling' });
    expect(asked.cached).toBe(false);
    const call = runner.mock.calls[2]![0];
    expect(call.prompt).toContain('<implementation_instructions>\nUse a guard clause');
    expect(call.prompt).toMatch(
      /<contributor_instructions>\nFocus on error handling\n<\/contributor_instructions>$/,
    );
    expect(asked.analysis.output).toMatchObject({ instructions: 'Focus on error handling' });
    // A steered review is kept apart: the self-review the PR draft and status rely on stays.
    const cur = currentImplementation(deps, item.id)!;
    expect(cur.record.review!.analysisId).toBe(r.output.review!.analysisId);
    expect(cur.record.askedReview).toMatchObject({
      analysisId: asked.analysis.id,
      instructions: 'Focus on error handling',
      verdict: 'ready',
      mustFix: 0,
    });
    // The same request again is free; the plain one is the review made while implementing.
    expect(
      (await reviewImplementation(deps, item.id, { instructions: 'Focus on error handling' })).cached,
    ).toBe(true);
    expect((await reviewImplementation(deps, item.id)).analysis.id).toBe(r.output.review!.analysisId);
    expect(runner).toHaveBeenCalledTimes(3);
  });

  it('gives must-fix findings one fix round in the same session', async () => {
    reviews.push(mustFix);
    const r = await implementItem(deps, item.id);
    expect(runner).toHaveBeenCalledTimes(3);
    const fix = runner.mock.calls[2]![0];
    expect(fix).toMatchObject({ mode: 'implement', resumeSessionId: 's' });
    expect(fix.prompt).toContain('undefined config still crashes');
    expect(fix.prompt).not.toContain('style'); // only must-fix findings
    expect(fix.prompt).toContain('<review_findings>');
    expect(fix.maxBudgetUsd).toBeCloseTo(3 - 0.4 - 0.1);
    expect(r.output.fixRounds).toEqual([
      { round: 1, reason: 'review', costUsd: 0.4, checks: {}, failed: false },
    ]);
    expect(r.output.review).toMatchObject({ verdict: 'needs-changes', mustFix: 1, fixedInRound: 1 });
    expect(r.output.reviewNote).toBeNull();
    expect(git(r.output.worktree, 'show', 'HEAD:src.js')).not.toContain('// 0'); // the fix is committed
  });

  it('gives must-fix findings their own round even when fixRounds is 0, and survives a failed review', async () => {
    reviews.push(mustFix);
    deps.config = { ...deps.config, implement: { fixRounds: 0, selfReview: true } };
    const own = await implementItem(deps, item.id);
    expect(own.output.fixRounds).toMatchObject([{ round: 1, reason: 'review', failed: false }]);
    expect(own.output.review).toMatchObject({ fixedInRound: 1, stale: true });
    expect(own.analysis.outputMd).toContain('- Needs changes: 1 must-fix finding (addressed in fix round 1)');

    const implement = runner.getMockImplementation()!;
    runner.mockImplementation(async (o) => {
      if (o.schema === SelfReviewOutputSchema)
        throw new ClaudeRunError('timed out', 'error_timeout', 0.05, 's');
      return implement(o);
    });
    const r = await implementItem(deps, item.id, { restart: true });
    expect(r.output.review).toBeNull();
    expect(r.output.reviewNote).toBe('Self-review skipped: timed out');
    expect(r.output.commitSha).not.toBeNull();

    // Any other failure of the optional review is a note too, never a lost implementation.
    runner.mockImplementation(async (o) => {
      if (o.schema === SelfReviewOutputSchema) throw new Error('unexpected');
      return implement(o);
    });
    const odd = await implementItem(deps, item.id, { restart: true });
    expect(odd.output).toMatchObject({ reviewNote: 'Self-review skipped: unexpected', review: null });
    expect(odd.output.commitSha).not.toBeNull();

    // With the implementation's own cap used up there is no review, and the note says which cap.
    runner.mockImplementation(implement);
    deps.config = { ...deps.config, budget: { ...deps.config.budget, implementRunUsd: 0.4 } };
    const capped = await implementItem(deps, item.id, { restart: true });
    expect(capped.output.reviewNote).toBe(
      "Self-review skipped: this implementation's cap (budget.implementRunUsd) is used up.",
    );
  });

  it('reviews against the plan that was implemented, not one refined since', async () => {
    await implementItem(deps, item.id);
    saveAnalysis(h.db, {
      itemId: item.id,
      stage: 'refine',
      inputHash: 'r',
      output: {},
      outputMd: '# Plan B\n\nDo something else',
    });
    await reviewImplementation(deps, item.id, { force: true });
    const prompt = runner.mock.calls.at(-1)![0].prompt;
    expect(prompt).toContain('1. Add a null check');
    expect(prompt).not.toContain('Plan B');
  });

  it("keeps the checks' stop reason when a review round fails, and only blames a review fix for checks it broke", async () => {
    updateRepo(h.db, repo.id, { settings: { checks: { test: 'npm test' } } });
    deps.exec = vi.fn<CommandExecutor>().mockResolvedValue({ exitCode: 1, timedOut: false, output: 'x' });
    // Checks round 1 changes nothing; then the review round fails.
    const implement = runner.getMockImplementation()!;
    let calls = 0;
    runner.mockImplementation(async (o) => {
      calls++;
      if (o.schema === SelfReviewOutputSchema) return implement(o);
      if (calls === 2) return { ...(await implement({ ...o, cwd: baseDir })) }; // no change in the worktree
      if (calls === 4) throw new ClaudeRunError('boom', 'error_during_execution', 0.1, 's');
      return implement(o);
    });
    reviews.push(mustFix);
    const r = await implementItem(deps, item.id);
    expect(r.output.fixStopped).toBe('Claude made no further changes in fix round 1.');
    expect(r.output.reviewNote).toMatch(/^Must-fix findings were not fixed: Fix round 2 failed: boom/);

    // Checks that already failed before a successful review round are not blamed on it.
    runner.mockImplementation(implement);
    reviews.push(mustFix);
    deps.config = { ...deps.config, implement: { fixRounds: 0, selfReview: true } };
    const again = await implementItem(deps, item.id, { restart: true });
    expect(again.output.review?.fixedInRound).toBe(1);
    expect(again.output.reviewNote).toBeNull();
  });

  it('a re-check clears the "review fix broke checks" note once they pass, and marks a review of an older diff stale', async () => {
    updateRepo(h.db, repo.id, { settings: { checks: { test: 'npm test' } } });
    deps.exec = vi
      .fn<CommandExecutor>()
      .mockResolvedValueOnce({ exitCode: 0, timedOut: false, output: '' })
      .mockResolvedValue({ exitCode: 1, timedOut: false, output: 'x' });
    reviews.push(mustFix);
    const r = await implementItem(deps, item.id);
    expect(r.output.reviewNote).toBe('The review fix left failing checks.');

    deps.exec = vi.fn<CommandExecutor>().mockResolvedValue({ exitCode: 0, timedOut: false, output: '' });
    await recheckImplementation(deps, item.id);
    expect(currentImplementation(deps, item.id)?.record).toMatchObject({
      reviewNote: null,
      fixStopped: null,
    });

    // A fresh review of the current change, then the user commits something: it is out of date.
    await reviewImplementation(deps, item.id);
    expect(currentImplementation(deps, item.id)?.record.review?.stale).toBe(false);
    writeFileSync(join(r.output.worktree, 'extra.js'), 'x\n');
    git(r.output.worktree, 'add', '.');
    git(r.output.worktree, 'commit', '-qm', 'mine');
    await recheckImplementation(deps, item.id);
    expect(currentImplementation(deps, item.id)?.record.review?.stale).toBe(true);
  });

  it('drops a steered review once the change it reviewed is gone', async () => {
    updateRepo(h.db, repo.id, { settings: { checks: { test: 'npm test' } } });
    deps.exec = vi.fn<CommandExecutor>().mockResolvedValue({ exitCode: 0, timedOut: false, output: '' });
    const r = await implementItem(deps, item.id);
    await reviewImplementation(deps, item.id, { instructions: 'Focus on error handling' });
    await recheckImplementation(deps, item.id); // same change: kept
    expect(currentImplementation(deps, item.id)?.record.askedReview).toBeDefined();
    writeFileSync(join(r.output.worktree, 'extra.js'), 'x\n');
    git(r.output.worktree, 'add', '.');
    git(r.output.worktree, 'commit', '-qm', 'mine');
    await recheckImplementation(deps, item.id);
    expect(currentImplementation(deps, item.id)?.record.askedReview).toBeUndefined();
  });
});

describe('PR description', () => {
  beforeEach(() => {
    plan();
    updateRepo(h.db, repo.id, { settings: { checks: { test: 'npm test' } } });
    deps.config = { ...deps.config, implement: { fixRounds: 0, selfReview: false } };
  });
  const prDraftBody = () => listDrafts(h.db, { itemId: item.id, type: 'pr', status: 'draft' })[0]?.body ?? '';

  it("passes the repo's PR template to Claude", async () => {
    mkdirSync(join(src, '.github'));
    writeFileSync(
      join(src, '.github', 'pull_request_template.md'),
      '## What changed\n## How was it tested?\n',
    );
    git(src, 'add', '.');
    git(src, 'commit', '-qm', 'template');
    deps.exec = vi.fn<CommandExecutor>().mockResolvedValue({ exitCode: 0, timedOut: false, output: '' });
    await implementItem(deps, item.id);
    expect(runner.mock.calls[0]![0].prompt).toContain('<pull_request_template>\n## What changed');
    expect(runner.mock.calls[0]![0].appendSystemPrompt).toContain('following its pull request template');
  });

  it('never reads a PR template through a symlinked folder, nor more than 8 KB', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'oc-outside-'));
    writeFileSync(join(outside, 'pull_request_template.md'), 'SECRET NOTES');
    const { readPrTemplate } = await import('./implement.js');
    const wt = mkdtempSync(join(tmpdir(), 'oc-wt-'));
    symlinkSync(outside, join(wt, 'docs'));
    expect(readPrTemplate(wt)).toBeNull();
    mkdirSync(join(wt, '.github'));
    writeFileSync(join(wt, '.github', 'pull_request_template.md'), `## T\n${'x'.repeat(100_000)}`);
    expect(readPrTemplate(wt)!.length).toBeLessThanOrEqual(8 * 1024);
  });

  it('never reads a PR template behind a symlink (it could point anywhere on the machine)', async () => {
    symlinkSync('/etc/hosts', join(src, 'PULL_REQUEST_TEMPLATE.md'));
    git(src, 'add', '.');
    git(src, 'commit', '-qm', 'symlink');
    deps.exec = vi.fn<CommandExecutor>().mockResolvedValue({ exitCode: 0, timedOut: false, output: '' });
    await implementItem(deps, item.id);
    expect(runner.mock.calls[0]![0].prompt).not.toContain('pull_request_template');
  });

  it('ends with a Verification section from the real results, refreshed by a re-check unless edited', async () => {
    deps.exec = vi.fn<CommandExecutor>().mockResolvedValue({ exitCode: 1, timedOut: false, output: 'x' });
    const r = await implementItem(deps, item.id);
    expect(prDraftBody()).toBe(
      `fix: guard null config\n\nFixes #7\n\n<!-- opencode:verification -->\n## Verification\n\nRun locally with openCODE on ${r.output.commitSha!.slice(0, 7)}:\n\n- \`npm test\`: failed (exit 1)`,
    );

    deps.exec = vi.fn<CommandExecutor>().mockResolvedValue({ exitCode: 0, timedOut: false, output: '' });
    await recheckImplementation(deps, item.id);
    expect(prDraftBody()).toContain('- `npm test`: passed');
    expect(prDraftBody()).not.toContain('failed');

    // Results for code that won't be pushed (uncommitted edits) are never claimed for the commit.
    writeFileSync(join(r.output.worktree, 'src.js'), 'uncommitted\n');
    deps.exec = vi.fn<CommandExecutor>().mockResolvedValue({ exitCode: 1, timedOut: false, output: 'x' });
    await recheckImplementation(deps, item.id);
    expect(prDraftBody()).toContain('- `npm test`: passed');
    git(r.output.worktree, 'checkout', '-q', '--', 'src.js');

    const d = listDrafts(h.db, { itemId: item.id, type: 'pr', status: 'draft' })[0]!;
    updateDraftBody(h.db, d.id, 'my own words');
    deps.exec = vi.fn<CommandExecutor>().mockResolvedValue({ exitCode: 1, timedOut: false, output: 'x' });
    await recheckImplementation(deps, item.id);
    expect(prDraftBody()).toBe('my own words'); // the user's edit is authoritative
  });
});
