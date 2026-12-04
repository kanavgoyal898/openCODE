import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { RepoMirror } from './mirror.js';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@e', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

let src: string;
let reposDir: string;
let mirror: RepoMirror;

function commit(file: string, content: string, msg: string): string {
  writeFileSync(join(src, file), content);
  git(src, 'add', file);
  git(src, 'commit', '-qm', msg);
  return git(src, 'rev-parse', 'HEAD');
}

beforeEach(() => {
  const base = mkdtempSync(join(tmpdir(), 'opencode-mirror-'));
  src = join(base, 'src');
  reposDir = join(base, 'repos');
  execFileSync('git', ['init', '-q', '-b', 'main', src]);
  git(src, 'config', 'uploadpack.allowFilter', 'true');
  commit('README.md', 'v1\n', 'init');
  mirror = new RepoMirror({ owner: 'octo', name: 'hello' }, { reposDir, url: `file://${src}` });
});

describe('RepoMirror', () => {
  it('clones a bare partial mirror and reports the default branch', async () => {
    expect(mirror.exists).toBe(false);
    expect(await mirror.sync()).toBe('main');
    expect(mirror.exists).toBe(true);
    expect(mirror.gitDir).toBe(join(reposDir, 'octo', 'hello', 'mirror.git'));
    expect(git(mirror.gitDir, 'config', 'remote.origin.promisor')).toBe('true');
  });

  it('creates worktrees and resets dirty ones', async () => {
    await mirror.sync();
    const wt = await mirror.worktree('analysis', 'main');
    expect(readFileSync(join(wt, 'README.md'), 'utf8')).toBe('v1\n');
    writeFileSync(join(wt, 'README.md'), 'dirty');
    writeFileSync(join(wt, 'junk.txt'), 'x');
    await mirror.worktree('analysis', 'main');
    expect(readFileSync(join(wt, 'README.md'), 'utf8')).toBe('v1\n');
    expect(existsSync(join(wt, 'junk.txt'))).toBe(false);
  });

  it('fetches new commits and reports changes between them', async () => {
    await mirror.sync();
    const before = await mirror.resolve('main');
    commit('src.ts', 'x', 'add src');
    const after = commit('README.md', 'v2\n', 'bump');
    await mirror.sync();
    expect(await mirror.resolve('main')).toBe(after);
    expect((await mirror.changedFiles(before, after)).sort()).toEqual(['README.md', 'src.ts']);
    expect(await mirror.commitCount(before, after)).toBe(2);
    expect(await mirror.diffStat(before, after)).toMatch(/2 files changed/);
  });

  it('fetches PR heads', async () => {
    await mirror.sync();
    git(src, 'switch', '-qc', 'feature');
    const sha = commit('f.ts', 'f', 'feature');
    git(src, 'update-ref', 'refs/pull/1/head', sha);
    expect(await mirror.fetchPullHead(1)).toBe(sha);
    await expect(mirror.fetchPullHead(0)).rejects.toThrow(/Invalid PR/);
  });

  it('rejects unsafe names and labels', () => {
    expect(() => new RepoMirror({ owner: '..', name: 'x' }, { reposDir })).toThrow(/Unsafe owner/);
    expect(() => new RepoMirror({ owner: 'a', name: 'b/../../etc' }, { reposDir })).toThrow(/Unsafe repo/);
    expect(() => mirror.worktreePath('../x')).toThrow(/Unsafe worktree/);
  });

  it('removes worktrees and destroys the mirror', async () => {
    await mirror.sync();
    const wt = await mirror.worktree('pr-1', 'main');
    await mirror.removeWorktree('pr-1');
    expect(existsSync(wt)).toBe(false);
    mirror.destroy();
    expect(existsSync(mirror.root)).toBe(false);
  });

  it('serialises concurrent git operations on the same mirror', async () => {
    await mirror.sync();
    const other = new RepoMirror({ owner: 'octo', name: 'hello' }, { reposDir, url: `file://${src}` });
    // Without the lock these race on git's ref/worktree locks.
    await Promise.all([
      mirror.sync(),
      other.sync(),
      mirror.worktree('a', 'main'),
      other.worktree('b', 'main'),
      mirror.sync(),
    ]);
    expect(existsSync(join(mirror.worktreePath('a'), 'README.md'))).toBe(true);
    expect(existsSync(join(mirror.worktreePath('b'), 'README.md'))).toBe(true);
  });

  it('freshen() fetches at most once per window', async () => {
    await mirror.sync();
    const sha = commit('later.txt', 'x', 'later');
    expect(await mirror.freshen()).toBe('main');
    expect(await mirror.resolve('main')).not.toBe(sha); // fetched recently: no new fetch
    await mirror.freshen(0);
    expect(await mirror.resolve('main')).toBe(sha);
  });
});
