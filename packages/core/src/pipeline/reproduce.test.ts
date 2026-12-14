import { isRestoreScript } from '../sandbox/restore-script.js';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BudgetLedger } from '../budget.js';
import {
  ReproduceOutputSchema,
  renderReproduceMd,
  type ReproduceOutput,
} from '../claude/reproduce-prompt.js';
import { ClaudeRunError, type ClaudeRunOptions, type runClaude } from '../claude/runner.js';
import { defaultConfig } from '../config.js';
import { openDb, type DbHandle } from '../db/client.js';
import { ghIssue } from '../github/fixtures.js';
import { normalizeIssue } from '../github/types.js';
import { RepoMirror } from '../repos/mirror.js';
import { saveAnalysis, updateAnalysisByUser } from '../store/analyses.js';
import { spendForItem } from '../store/events.js';
import { updateItem, upsertItem, type Item } from '../store/items.js';
import { addNote, addSuggestedNotes } from '../store/notes.js';
import { createRepo, updateRepo, type Repo } from '../store/repos.js';
import { checksHash } from '../rpc/checks.js';
import type { AnalysisDeps } from './analyze.js';
import { hostExecutor, type CommandExecutor } from './checks.js';
import { latestReproduction, reproduceItem, ReproduceError } from './reproduce.js';
import type { SandboxPolicy } from '../sandbox/policy.js';
import { SandboxUnavailableError } from '../sandbox/run.js';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@e', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

let h: DbHandle;
let repo: Repo;
let item: Item;
let deps: AnalysisDeps;
let runner: ReturnType<typeof vi.fn<typeof runClaude>>;
let exec: ReturnType<typeof vi.fn<CommandExecutor>>;
let report: ReproduceOutput;
let worktrees: string[];

beforeEach(() => {
  const base = mkdtempSync(join(tmpdir(), 'opencode-repro-'));
  const src = join(base, 'src');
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
    normalizeIssue(ghIssue({ number: 7, title: 'Crash on null config', body: 'SECRET-ISSUE-BODY' })),
  ).item;
  report = {
    reproduced: true,
    command: 'node repro.test.js',
    failureSignal: 'TypeError: boom',
    testFiles: [{ path: 'repro.test.js', what: 'calls run(null)' }],
    observed: 'TypeError on a null config, as the plan says',
    notes: '',
    suggestedNotes: [],
  };
  worktrees = [];
  runner = vi.fn<typeof runClaude>().mockImplementation(async (opts: ClaudeRunOptions<unknown>) => {
    worktrees.push(opts.cwd);
    writeFileSync(join(opts.cwd, 'repro.test.js'), 'run(null)\n');
    return {
      sessionId: 's',
      text: '',
      data: structuredClone(report) as never,
      costUsd: 0.3,
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0 },
      numTurns: 2,
      durationMs: 1,
      permissionDenials: 0,
      attempts: 1,
    };
  });
  exec = vi
    .fn<CommandExecutor>()
    .mockResolvedValue({ exitCode: 1, timedOut: false, output: 'TypeError: boom\n' });
  deps = {
    db: h.db,
    request: async () => ({ status: 200, headers: {}, data: [] }),
    config: defaultConfig(),
    ledger: new BudgetLedger(),
    mirrorFor: (r) =>
      new RepoMirror(
        { owner: r.owner, name: r.name },
        { reposDir: join(base, 'repos'), url: `file://${src}` },
      ),
    runner,
    exec,
    sandboxCheck: async () => ({ ok: true }),
    // No real sandbox in tests: its executor is whatever the test put in `exec`.
    // The setup step's restore script runs for real; everything else goes to the test's fake.
    sandboxExec: () => (command, o) =>
      isRestoreScript(command) ? hostExecutor(command, o) : deps.exec!(command, o),
  };
});
afterEach(() => h.close());

const plan = (md = '# Plan\n\n## Root cause\nrun() dereferences a null config') =>
  saveAnalysis(h.db, { itemId: item.id, stage: 'plan', inputHash: 'p', output: {}, outputMd: md });

describe('reproduceItem stopped by the user', () => {
  it('saves and caches nothing when the stop refuses the reproduction command', async () => {
    plan();
    // Claude finished; the stop arrives before openCODE runs its command (the guard refuses it).
    exec.mockRejectedValueOnce(
      new ClaudeRunError('Stopped by you before Claude finished', 'cancelled', 0, null),
    );
    await expect(reproduceItem(deps, item.id, { checksHash: checksHash([]) })).rejects.toMatchObject({
      subtype: 'cancelled',
    });
    expect(latestReproduction(deps, item.id)).toBeNull();
    // Asked again, Claude runs again: no false "couldn't run" verdict was cached.
    const calls = runner.mock.calls.length;
    const r = await reproduceItem(deps, item.id, { checksHash: checksHash([]) });
    expect(r.cached).toBe(false);
    expect(runner.mock.calls.length).toBeGreaterThan(calls);
  });
});

describe('reproduceItem progress', () => {
  it('reports Claude, then the reproduction command', async () => {
    plan();
    const phases: string[] = [];
    deps.onProgress = (phase) => phases.push(phase);
    await reproduceItem(deps, item.id, { checksHash: checksHash([]) });
    expect(phases).toEqual(['Claude is working', 'running the reproduction']);
  });

  it('reports the setup step first when the repo has one', async () => {
    plan();
    updateRepo(h.db, repo.id, { settings: { checks: { setup: 'npm ci' } } });
    exec.mockImplementation(async (command) =>
      command === 'npm ci'
        ? { exitCode: 0, timedOut: false, output: '' }
        : { exitCode: 1, timedOut: false, output: 'TypeError: boom\n' },
    );
    const phases: string[] = [];
    deps.onProgress = (phase) => phases.push(phase);
    await reproduceItem(deps, item.id, { checksHash: checksHash([{ kind: 'setup', command: 'npm ci' }]) });
    expect(phases[0]).toBe('installing dependencies');
  });
});

describe('reproduceItem setup step', () => {
  it('reports a test Claude wrote inside a folder the setup step created, which the diff leaves out', async () => {
    plan();
    updateRepo(h.db, repo.id, { settings: { checks: { setup: 'npm ci' } } });
    exec.mockImplementation(async (command, o) => {
      if (command === 'npm ci') mkdirSync(join(o.cwd, 'tests', 'fixtures'), { recursive: true });
      return command === 'npm ci'
        ? { exitCode: 0, timedOut: false, output: '' }
        : { exitCode: 1, timedOut: false, output: 'TypeError: boom\n' };
    });
    const first = runner.getMockImplementation()!;
    runner.mockImplementationOnce(async (o) => {
      writeFileSync(join(o.cwd, 'tests', 'fixtures', 'repro.test.js'), 'run(null)\n');
      return { ...(await first(o)), filesWritten: [join(o.cwd, 'tests', 'fixtures', 'repro.test.js')] };
    });
    const r = await reproduceItem(deps, item.id, {
      checksHash: checksHash([{ kind: 'setup', command: 'npm ci' }]),
    });
    expect(r.record.uncommittedWrites).toEqual(['tests/fixtures/repro.test.js']);
    expect(r.analysis.outputMd).toContain('## Not committed');
    expect(r.analysis.outputMd).toContain("removed with the reproduction's worktree"); // not `git add -f`
    expect(r.analysis.outputMd).not.toContain('git add -f');
    expect(r.record.diff).not.toContain('tests/fixtures/repro.test.js');
  });

  it('reports a file Claude wrote through Bash inside a setup folder', async () => {
    plan();
    updateRepo(h.db, repo.id, { settings: { checks: { setup: 'npm ci' } } });
    exec.mockImplementation(async (command, o) => {
      if (command === 'npm ci') mkdirSync(join(o.cwd, 'tests', 'fixtures'), { recursive: true });
      return command === 'npm ci'
        ? { exitCode: 0, timedOut: false, output: '' }
        : { exitCode: 1, timedOut: false, output: 'TypeError: boom\n' };
    });
    const first = runner.getMockImplementation()!;
    runner.mockImplementationOnce(async (o) => {
      writeFileSync(join(o.cwd, 'tests', 'fixtures', 'data.json'), '{}\n');
      return { ...(await first(o)), filesWritten: [] };
    });
    const r = await reproduceItem(deps, item.id, {
      checksHash: checksHash([{ kind: 'setup', command: 'npm ci' }]),
    });
    expect(r.record.uncommittedWrites).toEqual(['tests/fixtures/data.json']);
  });

  it('runs setup before Claude and keeps its result; a failure stops before any spend', async () => {
    plan();
    updateRepo(h.db, repo.id, { settings: { checks: { setup: 'npm ci' } } });
    const order: string[] = [];
    exec.mockImplementation(async (command) => {
      order.push(command);
      return command === 'npm ci'
        ? { exitCode: 0, timedOut: false, output: 'installed' }
        : { exitCode: 1, timedOut: false, output: 'TypeError: boom\n' };
    });
    const r = await reproduceItem(deps, item.id, {
      checksHash: checksHash([{ kind: 'setup', command: 'npm ci' }]),
    });
    expect(order[0]).toBe('npm ci');
    expect(r.record.setup).toMatchObject({ kind: 'setup', command: 'npm ci', exitCode: 0 });
    expect(r.analysis.outputMd).toContain('Setup: `npm ci`');

    runner.mockClear();
    exec.mockResolvedValue({ exitCode: 2, timedOut: false, output: 'ERR! no lockfile' });
    await expect(reproduceItem(deps, item.id, { force: true })).rejects.toThrow(
      /`npm ci` exited 2[\s\S]*no lockfile/,
    );
    expect(runner).not.toHaveBeenCalled();
    // A setup step changed since it was confirmed is refused.
    await expect(reproduceItem(deps, item.id, { force: true, checksHash: checksHash([]) })).rejects.toThrow(
      /changed since you confirmed/,
    );
  });
});

describe('reproduceItem budget', () => {
  it('releases the budget when setting up the run fails', async () => {
    plan();
    // The private temp folder can't be made (a full disk, an unwritable TMPDIR).
    const tmp = process.env.TMPDIR;
    process.env.TMPDIR = join(tmpdir(), 'opencode-no-such-dir', 'x');
    try {
      await expect(reproduceItem(deps, item.id, {})).rejects.toThrow(/ENOENT/);
    } finally {
      if (tmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = tmp;
    }
    expect(deps.ledger.reservedUsd).toBe(0); // was held until the daemon restarted
    expect(runner).not.toHaveBeenCalled();
  });
});

describe('reproduceItem in the sandbox', () => {
  it('refuses on a machine that cannot sandbox, before any spend, with the fix', async () => {
    plan();
    deps.sandboxCheck = async () => ({ ok: false, reason: 'bubblewrap is not installed', fix: 'install it' });
    const err = await reproduceItem(deps, item.id).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxUnavailableError);
    expect((err as Error).message).toMatch(/bubblewrap is not installed.*install it/);
    expect(runner).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
  });

  it("sandboxes Claude's run and openCODE's re-run of its command", async () => {
    plan();
    deps.exec = undefined;
    const sandboxed = vi
      .fn<CommandExecutor>()
      .mockResolvedValue({ exitCode: 1, timedOut: false, output: 'TypeError: boom\n' });
    let policy: SandboxPolicy | undefined;
    deps.sandboxExec = (p) => ((policy = p), sandboxed);
    await reproduceItem(deps, item.id);
    const call = runner.mock.calls[0]![0];
    expect(call.sandbox).toBeDefined();
    expect(call.sandbox).toBe(policy);
    expect(policy!.allowWrite[0]).toMatch(/wt[\\/]/);
    expect(sandboxed).toHaveBeenCalledOnce();
    // Package managers are pointed at the repository's cache in both.
    expect(call.env?.npm_config_cache).toBe(join(policy!.cacheDir, 'npm'));
    expect(sandboxed.mock.calls[0]![1].env.npm_config_cache).toBe(join(policy!.cacheDir, 'npm'));
  });

  it('runs unsandboxed only when the user turned the sandbox off', async () => {
    plan();
    deps.config = { ...deps.config, sandbox: { ...deps.config.sandbox, enabled: false } };
    deps.sandboxCheck = vi.fn(async () => ({ ok: false as const, reason: 'x', fix: 'y' }));
    await reproduceItem(deps, item.id);
    expect(deps.sandboxCheck).not.toHaveBeenCalled();
    expect(runner.mock.calls[0]![0].sandbox).toBeUndefined();
    expect(exec).toHaveBeenCalledOnce();
  });
});

describe('reproduceItem', () => {
  it('runs with edit tools on the approved plan only, then checks the command itself', async () => {
    const p = plan();
    updateAnalysisByUser(h.db, p.id, '# My plan\n\nCall run(null) (my wording)');
    const r = await reproduceItem(deps, item.id);

    const call = runner.mock.calls[0]![0];
    expect(call).toMatchObject({ mode: 'implement', schema: ReproduceOutputSchema, model: 'sonnet' });
    expect(call.prompt).toContain('my wording'); // the user's edited plan is authoritative
    expect(call.prompt).not.toContain('Crash on null config'); // no third-party title…
    expect(call.prompt).not.toContain('SECRET-ISSUE-BODY'); // …or body
    expect(call.env?.GITHUB_TOKEN).toBeUndefined();
    expect(call.env?.GH_CONFIG_DIR).toBeDefined(); // gh's stored login is out of reach
    expect(call.maxBudgetUsd).toBeLessThanOrEqual(defaultConfig().budget.perRunUsd);

    // openCODE ran Claude's command again, in the worktree, with the same credential-free env.
    expect(exec).toHaveBeenCalledWith('node repro.test.js', expect.objectContaining({ cwd: call.cwd }));
    expect(exec.mock.calls[0]![1].env.GITHUB_TOKEN).toBeUndefined();

    expect(r.cached).toBe(false);
    expect(r.record).toMatchObject({
      verdict: 'confirmed',
      run: { exitCode: 1, timedOut: false, outputTail: 'TypeError: boom\n' },
    });
    expect(r.record.diff).toContain('+run(null)'); // the test is kept as a diff…
    expect(existsSync(worktrees[0]!)).toBe(false); // …and the worktree is gone
    expect(r.analysis).toMatchObject({ stage: 'reproduce', costUsd: 0.3 });
    expect(r.analysis.outputMd).toContain('# Reproduction: confirmed');
    expect(latestReproduction(deps, item.id)?.record.verdict).toBe('confirmed');
    expect(spendForItem(h.db, item.id)).toBeCloseTo(0.3);
  });

  it('records the memory it was given and keeps suggested notes for review', async () => {
    plan();
    const mine = addNote(h.db, { repoId: repo.id, body: 'Use node 24' });
    const waiting = addSuggestedNotes(h.db, {
      repoId: repo.id,
      itemId: item.id,
      analysisId: null,
      suggestions: [{ scope: 'repo', body: 'NOT-YET-ACCEPTED' }],
    })[0]!;
    report.suggestedNotes = [{ scope: 'repo', body: 'Tests run with node --test', why: 'ran it' }];
    const r = await reproduceItem(deps, item.id);
    expect(runner.mock.calls[0]![0].prompt).toContain('Use node 24');
    expect(runner.mock.calls[0]![0].prompt).not.toContain('NOT-YET-ACCEPTED');
    expect(r.record.memory).toEqual({ profileRevision: null, noteIds: [mine.id] });
    expect(r.suggestions?.map((n) => [n.body, n.status, n.analysisId])).toEqual([
      ['Tests run with node --test', 'suggested', r.analysis.id],
    ]);
    expect(waiting.status).toBe('suggested');
  });

  it('confirms only a run that fails with the reported failure, not any failure', async () => {
    plan();
    // Regression: a fresh worktree without dependencies fails too, but not with the bug's signal.
    exec.mockResolvedValueOnce({
      exitCode: 1,
      timedOut: false,
      output: "Error: Cannot find module 'vitest'",
    });
    const missing = await reproduceItem(deps, item.id);
    expect(missing.record).toMatchObject({ verdict: 'unconfirmed', run: { signalSeen: false } });
    expect(missing.analysis.outputMd).toContain(
      "Not confirmed: the output doesn't show the reported failure.",
    );
    // Regression: "command not found" never counts, even if the text happens to match.
    exec.mockResolvedValueOnce({ exitCode: 127, timedOut: false, output: 'TypeError: boom: not found' });
    expect((await reproduceItem(deps, item.id, { force: true })).record.verdict).toBe('unconfirmed');
    // No signal to check against: not confirmed.
    report = { ...report, failureSignal: null };
    expect((await reproduceItem(deps, item.id, { force: true })).record.verdict).toBe('unconfirmed');
  });

  it('keeps only what Claude wrote in the diff, not what the check run leaves behind', async () => {
    plan();
    exec.mockImplementationOnce(async (_cmd, o) => {
      writeFileSync(join(o.cwd, 'coverage.json'), '{"lots":"of output"}');
      return { exitCode: 1, timedOut: false, output: 'TypeError: boom' };
    });
    const r = await reproduceItem(deps, item.id);
    expect(r.record.diff).toContain('repro.test.js');
    expect(r.record.diff).not.toContain('coverage.json');
  });

  it("doesn't count a claim the command contradicts, or a timeout", async () => {
    plan();
    exec.mockResolvedValueOnce({ exitCode: 0, timedOut: false, output: 'ok' });
    expect((await reproduceItem(deps, item.id)).record.verdict).toBe('unconfirmed');
    exec.mockResolvedValueOnce({ exitCode: null, timedOut: true, output: '' });
    expect((await reproduceItem(deps, item.id, { force: true })).record.verdict).toBe('unconfirmed');
    // An executor that throws is a result too, never a lost run.
    exec.mockRejectedValueOnce(new Error('no shell'));
    const r = await reproduceItem(deps, item.id, { force: true });
    expect(r.record).toMatchObject({ verdict: 'unconfirmed', run: { exitCode: null } });
    expect(r.record.run!.outputTail).toContain('no shell');

    report = { ...report, reproduced: false, command: null, testFiles: [], observed: 'Works for me' };
    const none = await reproduceItem(deps, item.id, { force: true });
    expect(none.record).toMatchObject({ verdict: 'not-reproduced', run: null });
    expect(exec).toHaveBeenCalledTimes(3); // nothing to run without a command
  });

  it("gives the run the contributor's instructions, records them, and caches on them", async () => {
    plan();
    const r = await reproduceItem(deps, item.id, { instructions: 'Write the test with node:test' });
    const call = runner.mock.calls[0]![0];
    expect(call.prompt).toMatch(
      /<contributor_instructions>\nWrite the test with node:test\n<\/contributor_instructions>$/,
    );
    expect(call.prompt).not.toContain('SECRET-ISSUE-BODY'); // still no third-party text
    expect(r.record.instructions).toBe('Write the test with node:test');
    // Other instructions, or none, are another request.
    const plain = await reproduceItem(deps, item.id);
    expect(plain.cached).toBe(false);
    expect(runner.mock.calls[1]![0].prompt).not.toContain('contributor_instructions');
    expect((await reproduceItem(deps, item.id)).cached).toBe(true);
    // Asking for the steered one again is free, and says the plain one is what plans now use.
    const again = await reproduceItem(deps, item.id, { instructions: 'Write the test with node:test' });
    expect(again).toMatchObject({ cached: true, supersededBy: plain.analysis.id });
    expect(latestReproduction(deps, item.id)?.analysis.id).toBe(plain.analysis.id);
    expect(runner).toHaveBeenCalledTimes(2);
  });

  it('a reproduction this version cannot read neither supersedes a cached one nor stops the cache', async () => {
    plan();
    const first = await reproduceItem(deps, item.id);
    // Written by a newer openCODE, say: unreadable here.
    saveAnalysis(h.db, { itemId: item.id, stage: 'reproduce', inputHash: 'future', output: { v: 99 } });
    const again = await reproduceItem(deps, item.id);
    expect(again).toMatchObject({ cached: true, analysis: { id: first.analysis.id } });
    expect(again.supersededBy).toBeUndefined();
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it('reuses a reproduction of the same plan against the same code', async () => {
    plan();
    await reproduceItem(deps, item.id);
    const again = await reproduceItem(deps, item.id);
    expect(again).toMatchObject({ cached: true, costUsd: 0 });
    expect(runner).toHaveBeenCalledTimes(1);
    await reproduceItem(deps, item.id, { force: true });
    expect(runner).toHaveBeenCalledTimes(2);
    plan('# Plan\n\nA different plan');
    await reproduceItem(deps, item.id);
    expect(runner).toHaveBeenCalledTimes(3);
  });

  it('refuses what it cannot reproduce, before spending anything', async () => {
    await expect(reproduceItem(deps, item.id)).rejects.toThrow(/no plan yet/);
    plan();
    updateItem(h.db, item.id, { status: 'ignored' });
    await expect(reproduceItem(deps, item.id)).rejects.toThrow(ReproduceError);
    const pr = upsertItem(h.db, repo.id, {
      ...normalizeIssue(ghIssue({ number: 8, title: 'PR' })),
      kind: 'pr',
    }).item;
    await expect(reproduceItem(deps, pr.id)).rejects.toThrow(/pull request/);
    expect(runner).not.toHaveBeenCalled();
  });

  it('records the spend of a failed run and still removes the worktree', async () => {
    plan();
    runner.mockImplementationOnce(async (opts) => {
      worktrees.push(opts.cwd);
      throw new ClaudeRunError('hit the cap', 'error_max_budget_usd', 0.2, 's');
    });
    await expect(reproduceItem(deps, item.id)).rejects.toThrow(ClaudeRunError);
    expect(spendForItem(h.db, item.id)).toBeCloseTo(0.2);
    expect(existsSync(worktrees[0]!)).toBe(false);
    expect(latestReproduction(deps, item.id)).toBeNull();
  });
});

describe('renderReproduceMd', () => {
  it("keeps the repo's output inside its code block", () => {
    const md = renderReproduceMd({
      verdict: 'confirmed',
      output: { ...report, command: 'npm test' },
      run: { exitCode: 1, timedOut: false, outputTail: 'before\n```\n# Not a heading\n' },
    });
    expect(md).toContain('Command: `npm test` (exit 1)');
    expect(md).toContain('````\nbefore\n```\n# Not a heading\n````');
  });
});
