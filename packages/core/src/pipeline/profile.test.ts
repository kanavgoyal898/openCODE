import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProfileOutput } from '../claude/profile-prompt.js';
import { ClaudeRunError, type runClaude } from '../claude/runner.js';
import { openDb, type DbHandle } from '../db/client.js';
import { events, repos } from '../db/schema.js';
import { RepoMirror } from '../repos/mirror.js';
import { updateProfileByUser } from '../store/profiles.js';
import { BudgetExceededError } from '../budget.js';
import { decideProfileAction, ensureProfile } from './profile.js';

describe('decideProfileAction', () => {
  const existing = { commitSha: 'old', userEdited: false };
  const d = (over: Partial<Parameters<typeof decideProfileAction>[0]>) =>
    decideProfileAction({ existing, headSha: 'new', changedFiles: [], commitsBehind: 1, ...over }).action;

  it('builds when missing, skips when current', () => {
    expect(d({ existing: undefined })).toBe('build');
    expect(d({ headSha: 'old' })).toBe('skip');
  });
  it('skips minor source changes, refreshes on key files or structure', () => {
    expect(d({ changedFiles: ['src/a/b.ts', 'docs/guide.md'] })).toBe('skip');
    expect(d({ changedFiles: ['package.json'] })).toBe('refresh');
    expect(d({ changedFiles: ['crates/x/Cargo.toml'] })).toBe('refresh');
    expect(d({ changedFiles: ['CONTRIBUTING.md'] })).toBe('refresh');
    expect(d({ changedFiles: ['.github/workflows/ci.yml'] })).toBe('refresh');
    expect(d({ changedFiles: ['newtoplevel'] })).toBe('refresh');
    expect(d({ changedFiles: ['NOTES.md'] })).toBe('skip');
  });
  it('refreshes after too many commits; rebuilds when history was rewritten', () => {
    expect(d({ changedFiles: ['src/x.ts'], commitsBehind: 201 })).toBe('refresh');
    expect(d({ changedFiles: ['src/x.ts'], commitsBehind: 5, policy: { maxCommitsBehind: 3 } })).toBe(
      'refresh',
    );
    expect(d({ changedFiles: null })).toBe('build');
  });
  it('never overwrites user edits automatically, but force rebuilds', () => {
    const edited = { commitSha: 'old', userEdited: true };
    expect(d({ existing: edited, changedFiles: ['package.json'] })).toBe('conflict');
    expect(d({ existing: edited, changedFiles: ['src/x.ts'] })).toBe('skip');
    expect(d({ existing: edited, force: true })).toBe('build');
  });
});

// --- ensureProfile against a real git mirror and a fake Claude runner ---

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@e', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

const output: ProfileOutput = {
  summary: 'A demo.',
  languages: ['TypeScript'],
  architecture: 'One file.',
  modules: [{ path: 'src/', purpose: 'code' }],
  commands: { install: 'npm ci', build: null, test: 'npm test', lint: null },
  conventions: ['Conventional Commits'],
  contributing: [],
  gotchas: [],
};

let h: DbHandle;
let src: string;
let mirror: RepoMirror;
let repoId: number;
let runner: ReturnType<typeof vi.fn<typeof runClaude>>;

function commit(file: string, content: string) {
  writeFileSync(join(src, file), content);
  git(src, 'add', file);
  git(src, 'commit', '-qm', `edit ${file}`);
}

beforeEach(() => {
  const base = mkdtempSync(join(tmpdir(), 'opencode-profile-'));
  src = join(base, 'src');
  execFileSync('git', ['init', '-q', '-b', 'main', src]);
  git(src, 'config', 'uploadpack.allowFilter', 'true');
  commit('package.json', '{}');
  execFileSync('mkdir', ['-p', join(src, 'src')]);
  commit('src/a.ts', 'a');
  mirror = new RepoMirror({ owner: 'o', name: 'r' }, { reposDir: join(base, 'repos'), url: `file://${src}` });
  h = openDb(':memory:');
  repoId = h.db.insert(repos).values({ owner: 'o', name: 'r' }).returning().get().id;
  runner = vi.fn<typeof runClaude>().mockImplementation(async () => ({
    sessionId: 'sess',
    text: '',
    data: output as never,
    costUsd: 0.2,
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0 },
    numTurns: 3,
    durationMs: 1,
    permissionDenials: 0,
    attempts: 1,
  }));
});
afterEach(() => h.close());

const ensure = (over: Partial<Parameters<typeof ensureProfile>[0]> = {}) =>
  ensureProfile({ db: h.db, mirror, repoId, model: 'sonnet', runner, ...over });

describe('ensureProfile', () => {
  it('builds once, then reuses the cached profile without calling Claude', async () => {
    const first = await ensure();
    expect(first.decision.action).toBe('build');
    expect(first.profile?.profileMd).toContain('# o/r');
    expect(first.profile?.profileMd).toContain('`npm test`');
    expect(runner.mock.calls[0]![0]).toMatchObject({
      model: 'sonnet',
      cwd: expect.stringContaining('wt/analysis'),
    });

    const second = await ensure();
    expect(second).toMatchObject({ decision: { action: 'skip' }, costUsd: 0 });
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it('skips minor upstream changes, refreshes incrementally on key-file changes', async () => {
    await ensure();
    commit('src/a.ts', 'a2');
    expect((await ensure()).decision.action).toBe('skip');
    commit('package.json', '{"scripts":{}}');
    const r = await ensure();
    expect(r.decision).toMatchObject({ action: 'refresh', reason: 'key file changed: package.json' });
    const prompt = runner.mock.calls[1]![0].prompt;
    expect(prompt).toContain('<previous_profile>');
    expect(prompt).toContain('package.json');
    expect(r.profile?.revision).toBe(2);
  });

  it('reports a conflict instead of overwriting user edits', async () => {
    await ensure();
    updateProfileByUser(h.db, repoId, '# my notes');
    commit('package.json', '{"x":1}');
    const r = await ensure();
    expect(r.decision.action).toBe('conflict');
    expect(r.profile?.profileMd).toBe('# my notes');
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it('records spend for successful and failed runs', async () => {
    await ensure();
    runner.mockRejectedValueOnce(new ClaudeRunError('over budget', 'error_max_budget_usd', 0.07, 's'));
    await expect(ensure({ force: true })).rejects.toThrow('over budget');
    const rows = h.db.select().from(events).all();
    expect(rows.map((e) => [e.type, e.costUsd])).toEqual([
      ['profile.built', 0.2],
      ['claude.run_failed', 0.07],
    ]);
  });

  it('reserves budget only when Claude runs, and releases it afterwards', async () => {
    const released: number[] = [];
    const reserve = vi.fn(() => ({ nextRunCapUsd: 0.4, release: () => released.push(0.4) }));
    await ensure({ reserve });
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(runner.mock.calls[0]![0]).toMatchObject({ maxBudgetUsd: 0.4 });
    expect(released).toEqual([0.4]);

    // Up to date: no run, so an exhausted budget doesn't matter.
    const broke = vi.fn((): never => {
      throw new BudgetExceededError(5, 5);
    });
    expect(await ensure({ reserve: broke })).toMatchObject({ decision: { action: 'skip' }, costUsd: 0 });
    expect(broke).not.toHaveBeenCalled();
    // A rebuild that is needed still refuses before calling Claude.
    await expect(ensure({ reserve: broke, force: true })).rejects.toBeInstanceOf(BudgetExceededError);
    expect(runner).toHaveBeenCalledTimes(1);

    // Released when the run fails too.
    runner.mockRejectedValueOnce(new ClaudeRunError('boom', 'error_during_execution', 0.01, 's'));
    await expect(ensure({ reserve, force: true })).rejects.toThrow('boom');
    expect(released).toEqual([0.4, 0.4]);
  });

  it('records spend when the user edits the profile while Claude rebuilds it', async () => {
    await ensure();
    commit('package.json', '{"x":2}');
    const inner = runner.getMockImplementation()!;
    runner.mockImplementationOnce(async (o) => {
      updateProfileByUser(h.db, repoId, '# my notes'); // saved from the dashboard meanwhile
      return inner(o);
    });
    await expect(ensure()).rejects.toThrow();
    const rows = h.db.select().from(events).all();
    expect(rows.reduce((sum, e) => sum + e.costUsd, 0)).toBeCloseTo(0.4); // both runs counted
  });
});
