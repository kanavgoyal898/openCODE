import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BudgetLedger } from '../budget.js';
import { ImplementOutputSchema, type ImplementOutput } from '../claude/implement-prompt.js';
import {
  buildClaudeArgs,
  ClaudeRunError,
  implementRunEnv,
  type ClaudeRunOptions,
  type runClaude,
} from '../claude/runner.js';
import { defaultConfig } from '../config.js';
import { openDb, type DbHandle } from '../db/client.js';
import { ghIssue } from '../github/fixtures.js';
import { normalizeIssue } from '../github/types.js';
import { RepoMirror } from '../repos/mirror.js';
import { clearAnalysisCache, saveAnalysis, updateAnalysisByUser } from '../store/analyses.js';
import { spendSince } from '../store/events.js';
import { listDrafts, updateDraftBody } from '../store/drafts.js';
import { getItem, updateItem, upsertItem, type Item } from '../store/items.js';
import { createRepo, type Repo } from '../store/repos.js';
import type { AnalysisDeps } from './analyze.js';
import {
  currentImplementation,
  discardImplementation,
  implementationDiff,
  implementItem,
  ImplementError,
} from './implement.js';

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

const report: ImplementOutput = {
  summary: 'Guarded the null config',
  changes: [{ path: 'src.js', what: 'null check' }],
  tests: { command: 'npm test', passed: true, notes: '' },
  followUps: [],
  prTitle: 'fix: guard null config',
  prBody: 'Fixes #7',
};

beforeEach(() => {
  const base = mkdtempSync(join(tmpdir(), 'opencode-impl-'));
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
    config: defaultConfig(),
    ledger: new BudgetLedger(),
    mirrorFor: (r) =>
      new RepoMirror(
        { owner: r.owner, name: r.name },
        { reposDir: join(base, 'repos'), url: `file://${src}` },
      ),
    runner,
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
    // Analysis runs are unchanged: read-only.
    const ro = buildClaudeArgs({ model: 'haiku' });
    expect(ro[ro.indexOf('--tools') + 1]).toBe('Read,Grep,Glob,Bash');
    expect(ro[ro.indexOf('--disallowedTools') + 1]).toContain('Edit');
  });
});
