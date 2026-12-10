import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { runSetup } from '../pipeline/checks.js';
import { RepoMirror, WorktreeTamperedError } from './mirror.js';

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

  it('refuses git in a worktree whose .git was redirected, and recreates it for the next run', async () => {
    await mirror.sync();
    const wt = await mirror.worktree('impl-issue-1', 'main');
    const original = readFileSync(join(wt, '.git'), 'utf8');
    // What a run's code could try: point .git at a repository whose config runs a command.
    const evil = join(wt, 'evil');
    execFileSync('git', ['init', '-q', evil]);
    writeFileSync(join(wt, '.git'), `gitdir: ${join(evil, '.git')}\n`);
    await expect(mirror.git(['status'], wt)).rejects.toBeInstanceOf(WorktreeTamperedError);
    await expect(mirror.commitAll(wt, 'x')).rejects.toThrow(/points outside this mirror/);
    // A .git that is a folder, or missing, is refused too.
    rmSync(join(wt, '.git'));
    mkdirSync(join(wt, '.git'));
    await expect(mirror.git(['status'], wt)).rejects.toThrow(/not a file/);
    rmSync(join(wt, '.git'), { recursive: true });
    await expect(mirror.git(['status'], wt)).rejects.toThrow(/missing/);
    // Another worktree's admin folder is refused: its pointer leads elsewhere.
    const other = await mirror.worktree('analysis', 'main');
    writeFileSync(join(wt, '.git'), readFileSync(join(other, '.git'), 'utf8'));
    await expect(mirror.git(['status'], wt)).rejects.toThrow(/another worktree/);
    // The next run starts from a fresh worktree instead of reusing the tampered one.
    await mirror.worktree('impl-issue-1', 'main');
    expect(readFileSync(join(wt, '.git'), 'utf8')).toBe(original);
    expect(existsSync(evil)).toBe(false);
    await expect(mirror.git(['status', '--short'], wt)).resolves.toBe('');
  });

  it('accepts worktrees whose pointers git wrote as relative paths', async () => {
    await mirror.sync();
    const wt = await mirror.worktree('impl-issue-2', 'main');
    const admin = join(mirror.gitDir, 'worktrees', 'impl-issue-2');
    // What git writes with worktree.useRelativePaths=true.
    writeFileSync(join(wt, '.git'), `gitdir: ${relative(wt, admin)}\n`);
    writeFileSync(join(admin, 'gitdir'), `${relative(admin, join(wt, '.git'))}\n`);
    expect(() => mirror.assertWorktree(wt)).not.toThrow();
  });

  it('checks a worktree however its path is spelled', async () => {
    await mirror.sync();
    const wt = await mirror.worktree('impl-issue-3', 'main');
    writeFileSync(join(wt, '.git'), 'gitdir: /nowhere\n');
    const spelled = join(wt, '..', 'impl-issue-3');
    await expect(mirror.git(['status'], spelled)).rejects.toBeInstanceOf(WorktreeTamperedError);
  });

  it("commits a nested repository's files, never the repository itself", async () => {
    await mirror.sync();
    const wt = await mirror.worktree('impl-issue-4', 'main');
    const nested = join(wt, 'deep', 'sub');
    mkdirSync(nested, { recursive: true });
    execFileSync('git', ['init', '-q', nested]);
    writeFileSync(join(nested, 'f'), 'x');
    writeFileSync(join(wt, 'real.txt'), 'kept');
    const sha = await mirror.commitAll(wt, 'work');
    expect(sha).not.toBeNull();
    const tree = git(wt, 'ls-tree', '-r', 'HEAD');
    expect(tree).toContain('real.txt');
    expect(tree).not.toContain('160000'); // no gitlink
    expect(tree).toContain('deep/sub/f'); // its files, as ordinary files
    expect(existsSync(join(nested, '.git'))).toBe(false);
    expect(git(wt, 'status', '--porcelain')).toBe(''); // nothing left behind to look dirty
    await mirror.worktree('impl-issue-4', 'main');
    expect(existsSync(join(wt, 'deep'))).toBe(false);
  });

  it('drops a nested repository inside another, and one put at a tracked submodule path', async () => {
    await mirror.sync();
    const wt = await mirror.worktree('impl-issue-7', 'main');
    const head = git(wt, 'rev-parse', 'HEAD');
    // A tracked submodule, committed by openCODE.
    git(wt, 'update-index', '--add', '--cacheinfo', `160000,${head},vendored`);
    await mirror.commitAll(wt, 'submodule');
    // The run: a repo in a repo, and a repo (with its own commit) at the submodule's path.
    for (const d of ['a', 'a/b', 'vendored']) {
      mkdirSync(join(wt, d), { recursive: true });
      execFileSync('git', ['init', '-q', join(wt, d)]);
      writeFileSync(join(wt, d, `${d.replace('/', '-')}.txt`), 'x');
    }
    git(join(wt, 'vendored'), 'add', '.');
    git(join(wt, 'vendored'), 'commit', '-qm', 'moved');
    await mirror.commitAll(wt, 'work');
    const tree = git(wt, 'ls-tree', '-r', 'HEAD');
    expect(tree).toContain('a/b/a-b.txt');
    expect(tree.match(/^160000 commit (\w+)\tvendored$/m)?.[1]).toBe(head); // the pointer didn't move
    expect(tree.split('\n').filter((l) => l.startsWith('160000'))).toHaveLength(1);
  });

  it('keeps excluded paths out of commits and status, until the worktree starts over', async () => {
    await mirror.sync();
    const wt = await mirror.worktree('impl-issue-8', 'main');
    mkdirSync(join(wt, 'vendor'));
    writeFileSync(join(wt, 'vendor', 'lib.js'), 'x');
    writeFileSync(join(wt, 'odd[1].txt'), 'x');
    // The user's global ignore file keeps applying alongside the excludes.
    const home = mkdtempSync(join(tmpdir(), 'oc-home-'));
    mkdirSync(join(home, 'git'));
    writeFileSync(join(home, 'git', 'ignore'), '.idea/\n');
    mkdirSync(join(wt, '.idea'));
    writeFileSync(join(wt, '.idea', 'x.xml'), 'x');
    const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = home;
    try {
      await mirror.excludeFromCommits(wt, ['vendor/', 'odd[1].txt']);
    } finally {
      process.env.HOME = saved.HOME;
      if (saved.XDG_CONFIG_HOME === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = saved.XDG_CONFIG_HOME;
    }
    expect(await mirror.git(['status', '--porcelain'], wt)).toBe(''); // what openCODE's own git sees
    // A name with a line break can't be an ignore line: it stays visible, and hides nothing else.
    writeFileSync(join(wt, 'x\n*'), 'x');
    writeFileSync(join(wt, 'trailing '), 'x');
    await mirror.excludeFromCommits(wt, ['x\n*', 'trailing ']);
    expect(await mirror.git(['status', '--porcelain', '-z'], wt)).toBe('?? x\n*\0');
    rmSync(join(wt, 'x\n*'));
    writeFileSync(join(wt, 'real.txt'), 'x');
    await mirror.commitAll(wt, 'work');
    expect(git(wt, 'ls-tree', '-r', '--name-only', 'HEAD')).not.toContain('vendor');
    await mirror.worktree('impl-issue-8', 'main');
    writeFileSync(join(wt, 'odd[1].txt'), 'x');
    expect(await mirror.git(['status', '--porcelain'], wt)).toContain('odd[1].txt');
  });

  it("a setup step keeps the user's new files and deletions as they were", async () => {
    await mirror.sync();
    const wt = await mirror.worktree('impl-issue-11', 'main');
    const tracked = git(wt, 'ls-files').split('\n')[0]!;
    const before = readFileSync(join(wt, tracked));
    rmSync(join(wt, tracked)); // the user deleted it
    writeFileSync(join(wt, 'config.local.js'), 'mine'); // and created this
    const exec = async () => {
      writeFileSync(join(wt, tracked), before); // the install writes both back
      writeFileSync(join(wt, 'config.local.js'), 'generated');
      return { exitCode: 0, timedOut: false, output: '' };
    };
    await runSetup(mirror, wt, { kind: 'setup', command: 'x', source: 'repo setting' }, { exec, env: {} });
    expect(existsSync(join(wt, tracked))).toBe(false);
    expect(readFileSync(join(wt, 'config.local.js'), 'utf8')).toBe('mine');
  });

  it('includes a path again on request, leaving the rest excluded', async () => {
    await mirror.sync();
    const wt = await mirror.worktree('impl-issue-10', 'main');
    writeFileSync(join(wt, 'package-lock.json'), '{}');
    mkdirSync(join(wt, 'vendor'));
    writeFileSync(join(wt, 'vendor', 'x'), 'x');
    await mirror.excludeFromCommits(wt, ['package-lock.json', 'vendor/']);
    expect(await mirror.git(['status', '--porcelain'], wt)).toBe('');
    mirror.includeAgain(wt, (p) => p === 'package-lock.json');
    expect((await mirror.git(['status', '--porcelain'], wt)).trim()).toBe('?? package-lock.json');
  });

  it("commits on top of the base: a run's own commit of excluded paths is undone", async () => {
    await mirror.sync();
    const wt = await mirror.worktree('impl-issue-9', 'main');
    const base = git(wt, 'rev-parse', 'HEAD');
    mkdirSync(join(wt, 'vendor'));
    writeFileSync(join(wt, 'vendor', 'lib.js'), 'installed');
    await mirror.excludeFromCommits(wt, ['vendor/']);
    // The run commits everything itself (possible only with the sandbox off).
    writeFileSync(join(wt, 'src.js'), 'change');
    git(wt, 'add', '--all', '--force');
    git(wt, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'self');
    await mirror.commitAll(wt, 'work', { base });
    expect(git(wt, 'diff', '--name-only', `${base}..HEAD`)).toBe('src.js');
  });

  it('removes a tampered worktree that git itself would refuse to remove', async () => {
    await mirror.sync();
    const wt = await mirror.worktree('impl-issue-5', 'main');
    writeFileSync(join(wt, '.git'), 'gitdir: /nowhere\n');
    await mirror.removeWorktree('impl-issue-5');
    expect(existsSync(wt)).toBe(false);
    expect(git(mirror.gitDir, 'worktree', 'list')).not.toContain('impl-issue-5');
  });

  it('still sees a submodule pointer change, without looking inside the submodule', async () => {
    await mirror.sync();
    const wt = await mirror.worktree('impl-issue-6', 'main');
    const sha = git(wt, 'rev-parse', 'HEAD');
    git(wt, 'update-index', '--add', '--cacheinfo', `160000,${sha},vendored`);
    await expect(mirror.git(['diff', '--cached', '--name-only'], wt)).resolves.toContain('vendored');
  });

  it('never runs a hook or an fsmonitor command in a worktree', async () => {
    await mirror.sync();
    const wt = await mirror.worktree('analysis', 'main');
    const marker = join(wt, '..', 'fsmonitor-ran');
    git(mirror.gitDir, 'config', 'core.fsmonitor', `touch ${marker}; false`);
    writeFileSync(join(wt, 'new.txt'), 'x');
    await mirror.git(['status', '--short'], wt);
    await mirror.commitAll(wt, 'add');
    expect(existsSync(marker)).toBe(false);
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
