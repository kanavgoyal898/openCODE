import {
  appendFileSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { devNull, homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { CommandError, run } from '../util/exec.js';

/** Separates the copy of the user's global ignore file from setup's lines in an excludes file. */
const SETUP_MARK = '# openCODE: paths a setup step created';

/**
 * Local copies of watched repos, under `<reposDir>/<owner>/<name>/`:
 *
 *   mirror.git/        bare, blobless partial clone (blobs fetched on demand)
 *   wt/<label>/        detached git worktrees, e.g. `analysis`, `pr`, `impl-issue-7`
 *
 * Analysis always runs in a worktree reset to a known commit, never in the user's own checkout.
 */
export interface MirrorRef {
  owner: string;
  name: string;
}

export interface MirrorOptions {
  reposDir: string;
  /** Override the clone URL (tests use a local path). */
  url?: string;
  /** Override the git binary. */
  git?: string;
  /** Override the push URL (tests use a local path). */
  pushUrl?: string;
}

const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;

/**
 * Per-mirror mutex (keyed by git dir, shared across RepoMirror instances in this process): git
 * operations that write refs or worktrees must not run concurrently on the same repository.
 */
const locks = new Map<string, Promise<unknown>>();
/** Last successful fetch per mirror, for `freshen()` throttling. */
const lastFetch = new Map<string, number>();

function assertSafe(kind: string, value: string): void {
  if (!SAFE_SEGMENT.test(value) || value === '.' || value === '..') {
    throw new Error(`Unsafe ${kind}: ${JSON.stringify(value)}`);
  }
}

/**
 * Implementation branches (`opencode/*`) are local work: never fetched over or pruned by a sync,
 * even after they are pushed to the upstream repo (which would otherwise also make every fetch
 * fail while the branch is checked out in its worktree).
 */
const IMPLEMENT_REFSPEC = '^refs/heads/opencode/*';

/** Use `gh` for HTTPS credentials so private repos work without storing tokens. */
const CRED_ARGS = ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential'];

/**
 * A plain unified diff whatever the user's git config says (`color.ui`, `diff.external`, textconv
 * drivers, `diff.noprefix`): its text goes into prompts and onto the terminal.
 */
const PLAIN_DIFF = ['--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/'];

/** A PR diff larger than this is not built for its prompt (which keeps only the first 60k chars). */
const PROMPT_DIFF_MAX_BYTES = 4 * 1024 * 1024;
/**
 * In a worktree, git never runs a command the repository chose: no hooks, no fsmonitor, and it
 * never looks inside a submodule (a nested repository a run created has its own config).
 */
const NO_REPO_COMMANDS = [
  '-c',
  `core.hooksPath=${devNull}`,
  '-c',
  'core.fsmonitor=false',
  '-c',
  // `dirty`: submodule pointer changes still count, but git never runs inside a submodule.
  'diff.ignoreSubmodules=dirty',
  '-c',
  'submodule.recurse=false',
  '-c',
  'status.submoduleSummary=false',
];

/** A worktree's `.git` no longer points into its mirror: openCODE won't run git there. */
export class WorktreeTamperedError extends Error {
  override name = 'WorktreeTamperedError';
}

export class RepoMirror {
  readonly root: string;
  readonly gitDir: string;
  private readonly gitBin: string;
  private readonly url: string;
  /** Tests only: push here instead of github.com. */
  private readonly pushUrl?: string;

  constructor(
    readonly ref: MirrorRef,
    opts: MirrorOptions,
  ) {
    assertSafe('owner', ref.owner);
    assertSafe('repo name', ref.name);
    this.root = join(opts.reposDir, ref.owner, ref.name);
    this.gitDir = join(this.root, 'mirror.git');
    this.gitBin = opts.git ?? 'git';
    this.url = opts.url ?? `https://github.com/${ref.owner}/${ref.name}.git`;
    this.pushUrl = opts.pushUrl;
  }

  /**
   * Run git against the bare mirror, or in one of its worktrees (`cwd`). A worktree is where an
   * approved run's code ran, so git there never runs a hook or an fsmonitor command, and its `.git`
   * must still point into this mirror (`assertWorktree`).
   */
  git(args: readonly string[], cwd?: string, input?: string, maxBuffer?: number): Promise<string> {
    // Every `cwd` is one of this mirror's worktrees: check it, however its path is spelled.
    if (cwd) {
      try {
        this.assertWorktree(cwd);
      } catch (err) {
        return Promise.reject(err);
      }
    }
    const excludes = cwd ? this.excludesFile(cwd) : null;
    const base = cwd
      ? [
          '-C',
          cwd,
          ...NO_REPO_COMMANDS,
          ...(excludes && existsSync(excludes) ? ['-c', `core.excludesFile=${excludes}`] : []),
        ]
      : ['--git-dir', this.gitDir];
    return run(this.gitBin, [...CRED_ARGS, ...base, ...args], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      input,
      ...(maxBuffer === undefined ? {} : { maxBuffer }),
    });
  }

  /**
   * A worktree's `.git` must be a plain file pointing at an admin folder of THIS mirror, whose own
   * pointer leads back to the worktree. Otherwise something rewrote it (a run's code, for example)
   * to aim openCODE's git at another config: refuse instead of running git there.
   */
  assertWorktree(path: string): void {
    const fail = (why: string) => {
      throw new WorktreeTamperedError(
        `Refusing to run git in ${path}: ${why}. Restart the run to recreate the worktree.`,
      );
    };
    const dotGit = join(path, '.git');
    let content: string;
    try {
      if (!lstatSync(dotGit).isFile()) fail('its .git is not a file');
      content = readFileSync(dotGit, 'utf8');
    } catch (err) {
      if (err instanceof WorktreeTamperedError) throw err;
      return fail('its .git is missing');
    }
    const m = /^gitdir: (.+?)\s*$/.exec(content);
    if (!m) return fail('its .git is not a gitdir pointer');
    let admin: string;
    let worktrees: string;
    try {
      admin = realpathSync(resolve(path, m[1]!));
      worktrees = realpathSync(join(this.gitDir, 'worktrees'));
    } catch {
      return fail('its .git points nowhere');
    }
    if (dirname(admin) !== worktrees) fail('its .git points outside this mirror');
    let back: string;
    try {
      // git may write this pointer relative to the admin folder (worktree.useRelativePaths).
      back = realpathSync(dirname(resolve(admin, readFileSync(join(admin, 'gitdir'), 'utf8').trim())));
    } catch {
      return fail('its admin folder has no way back');
    }
    if (back !== realpathSync(path)) fail('its admin folder belongs to another worktree');
  }

  private worktreeIntact(path: string): boolean {
    try {
      this.assertWorktree(path);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * A nested repository a run created never becomes (or moves) a submodule, whose own config later
   * git calls could run: its `.git` is removed, so its files count as ordinary files. Untracked
   * ones are listed by git as `dir/` without looking inside, so this repeats until none is left
   * (one inside another shows up once the outer one is gone); a repository put at a tracked
   * submodule's path is removed too. Returns the tracked submodules' paths.
   */
  private async dropNestedRepos(path: string): Promise<string[]> {
    const root = resolve(path);
    const drop = (rel: string) => {
      const dir = resolve(root, rel);
      if (!dir.startsWith(root + sep)) return false;
      const g = join(dir, '.git');
      if (!existsSync(g)) return false;
      rmSync(g, { recursive: true, force: true });
      return true;
    };
    const gitlinks = (await this.git(['ls-files', '--stage', '-z'], path))
      .split('\0')
      .filter((l) => l.startsWith('160000 '))
      .map((l) => l.slice(l.indexOf('\t') + 1));
    for (const p of gitlinks) drop(p);
    for (let i = 0; i < 100; i++) {
      const nested = (await this.git(['ls-files', '--others', '--exclude-standard', '-z'], path))
        .split('\0')
        .filter((p) => p.endsWith('/'));
      if (!nested.map(drop).includes(true)) break;
    }
    return gitlinks;
  }

  /** Per-worktree ignore list, outside the worktree (a sandboxed run can't change it). */
  private excludesFile(worktree: string): string {
    return join(this.root, 'excludes', basename(resolve(worktree)));
  }

  /**
   * Keep these untracked paths (relative to the worktree, as git lists them) out of everything
   * openCODE's git sees in it: commits, status and diffs. Used for what a setup step installs.
   */
  async excludeFromCommits(worktree: string, paths: readonly string[]): Promise<void> {
    const file = this.excludesFile(worktree);
    // A line break can't be written in an ignore file (it would start a new pattern, maybe one
    // matching everything): such paths stay visible rather than hiding what they'd match.
    const safe = paths.filter((p) => !/[\r\n]/.test(p));
    if (!safe.length) return;
    mkdirSync(dirname(file), { recursive: true });
    // `core.excludesFile` replaces the user's global ignore file: start from a copy of it.
    if (!existsSync(file)) writeFileSync(file, `${await this.globalExcludes()}\n${SETUP_MARK}\n`);
    // Anchored, with gitignore's special characters escaped: each line matches that path only.
    const lines = safe.map((p) => `/${p.replace(/[\\*?[\]!# ]/g, (c) => `\\${c}`)}`);
    appendFileSync(file, `${lines.join('\n')}\n`);
  }

  /**
   * Write the worktree's index version of `paths` (what `git checkout -- <path>` would restore,
   * staged changes included) under `dest`, a private folder, keeping modes and symlinks. It works
   * from a copy of the worktree's index, so that index is never touched, and the content comes
   * from the object store, never from the worktree's files.
   */
  async exportIndexed(worktree: string, paths: readonly string[], dest: string): Promise<void> {
    const index = resolve(worktree, (await this.git(['rev-parse', '--git-path', 'index'], worktree)).trim());
    mkdirSync(dest, { recursive: true });
    // Beside the export, not in it, so no repository path can collide with the copies.
    const at = mkdtempSync(`${dest}-index-`);
    const copy = join(at, 'index');
    copyFileSync(index, copy);
    // A split index (core.splitIndex) needs its shared part, which git looks for beside the index.
    for (const f of readdirSync(dirname(index)).filter((f) => f.startsWith('sharedindex.'))) {
      copyFileSync(join(dirname(index), f), join(at, f));
    }
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_INDEX_FILE: copy };
    // A path the index doesn't have is left out (git says so and goes on); the restore reports it.
    await run(
      this.gitBin,
      [...CRED_ARGS, '--git-dir', this.gitDir, '--work-tree', dest, 'checkout-index', '-z', '--stdin'],
      {
        env,
        input: paths.join('\0'),
      },
    ).catch(() => {});
    rmSync(at, { recursive: true, force: true });
  }

  /** The paths setup steps excluded in this worktree (relative, as git listed them). */
  excludedPaths(worktree: string): string[] {
    const file = this.excludesFile(worktree);
    if (!existsSync(file)) return [];
    const text = readFileSync(file, 'utf8');
    const at = text.indexOf(`${SETUP_MARK}\n`);
    if (at < 0) return [];
    return text
      .slice(at + SETUP_MARK.length + 1)
      .split('\n')
      .filter(Boolean)
      .map((l) => l.slice(1).replace(/\\(.)/g, '$1'));
  }

  /** Stop excluding the paths a setup step excluded that `which` picks (its own lines only). */
  includeAgain(worktree: string, which: (path: string) => boolean): void {
    const file = this.excludesFile(worktree);
    if (!existsSync(file)) return;
    const text = readFileSync(file, 'utf8');
    const at = text.indexOf(`${SETUP_MARK}\n`);
    if (at < 0) return;
    const head = text.slice(0, at + SETUP_MARK.length + 1);
    // Each line is an anchored, escaped path: compare the path itself.
    const kept = text
      .slice(head.length)
      .split('\n')
      .filter((l) => l && !which(l.slice(1).replace(/\\(.)/g, '$1')));
    writeFileSync(file, `${head}${kept.map((l) => `${l}\n`).join('')}`);
  }

  /** The user's global ignore file's content (git's default location when none is set). */
  private async globalExcludes(): Promise<string> {
    const set = await run(this.gitBin, ['config', '--global', '--path', '--get', 'core.excludesFile']).catch(
      () => '',
    );
    const xdg = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config');
    const path = set.trim() || join(xdg, 'git', 'ignore');
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return '';
    }
  }

  /** Run `fn` while holding this mirror's lock. */
  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const prev = locks.get(this.gitDir) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    locks.set(
      this.gitDir,
      next.catch(() => {}),
    );
    return next;
  }

  get exists(): boolean {
    return existsSync(join(this.gitDir, 'HEAD'));
  }

  /** Clone on first use, otherwise fetch. Returns the remote default branch name. */
  sync(): Promise<string> {
    return this.locked(async () => {
      if (!this.exists) {
        mkdirSync(this.root, { recursive: true, mode: 0o700 });
        await run(
          this.gitBin,
          [...CRED_ARGS, 'clone', '--bare', '--filter=blob:none', this.url, this.gitDir],
          {
            env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
          },
        );
        await this.git(['config', 'remote.origin.fetch', '+refs/heads/*:refs/heads/*']);
        await this.git(['config', '--add', 'remote.origin.fetch', IMPLEMENT_REFSPEC]);
      } else {
        // Older mirrors lack the exclusion: add it before fetching.
        const specs = await this.git(['config', '--get-all', 'remote.origin.fetch']).catch(() => '');
        if (!specs.split('\n').includes(IMPLEMENT_REFSPEC)) {
          await this.git(['config', '--add', 'remote.origin.fetch', IMPLEMENT_REFSPEC]);
        }
        await this.git(['fetch', '--prune', '--quiet', 'origin']);
      }
      lastFetch.set(this.gitDir, Date.now());
      return this.defaultBranch();
    });
  }

  /**
   * Like `sync()`, but skips the network fetch if this mirror was fetched within `maxAgeMs`
   * (so a burst of analyses after one poll doesn't fetch N times).
   */
  async freshen(maxAgeMs = 60_000): Promise<string> {
    const last = lastFetch.get(this.gitDir);
    if (this.exists && last !== undefined && Date.now() - last < maxAgeMs) return this.defaultBranch();
    return this.sync();
  }

  async defaultBranch(): Promise<string> {
    const head = (await this.git(['symbolic-ref', '--short', 'HEAD'])).trim();
    return head.replace(/^origin\//, '');
  }

  async resolve(rev: string): Promise<string> {
    return (await this.git(['rev-parse', '--verify', `${rev}^{commit}`])).trim();
  }

  /** Fetch a PR head into `refs/pull/<n>/head` and return its SHA. */
  async fetchPullHead(number: number): Promise<string> {
    if (!Number.isInteger(number) || number <= 0) throw new Error(`Invalid PR number ${number}`);
    return this.locked(async () => {
      await this.git(['fetch', '--quiet', 'origin', `+refs/pull/${number}/head:refs/pull/${number}/head`]);
      return this.resolve(`refs/pull/${number}/head`);
    });
  }

  /** Best common ancestor of two commits (the base a PR's changes are measured against). */
  async mergeBase(a: string, b: string): Promise<string> {
    return (await this.git(['merge-base', a, b])).trim();
  }

  /** Changed paths between two commits, exactly (`-z`: no quoting of odd names). */
  async changedFiles(from: string, to: string): Promise<string[]> {
    const out = await this.git(['diff', '--name-only', '-z', `${from}..${to}`]);
    return out.split('\0').filter(Boolean);
  }

  async diffStat(from: string, to: string): Promise<string> {
    return this.git(['diff', '--stat', `${from}..${to}`]);
  }

  /**
   * The diff between two commits for a prompt (a PR's change): a plain unified diff whatever the
   * user's git config says. `null` when it is larger than `maxBytes` (a vendored bundle, say):
   * the prompt then lists the changed files instead of failing the plan.
   */
  async diffForPrompt(from: string, to: string, maxBytes = PROMPT_DIFF_MAX_BYTES): Promise<string | null> {
    try {
      return await this.git(['diff', ...PLAIN_DIFF, `${from}..${to}`], undefined, undefined, maxBytes);
    } catch (err) {
      if (err instanceof CommandError && err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return null;
      throw err;
    }
  }

  async commitCount(from: string, to: string): Promise<number> {
    return Number((await this.git(['rev-list', '--count', `${from}..${to}`])).trim());
  }

  worktreePath(label: string): string {
    assertSafe('worktree label', label);
    return join(this.root, 'wt', label);
  }

  /**
   * Create or reset a detached worktree at `rev`, discarding any local changes in it.
   * Returns the worktree path.
   */
  async worktree(label: string, rev: string): Promise<string> {
    const path = this.worktreePath(label);
    return this.locked(async () => {
      const sha = await this.resolve(rev);
      // A fresh start: nothing installed yet.
      rmSync(this.excludesFile(path), { force: true });
      if (existsSync(join(path, '.git'))) await this.dropNestedRepos(path).catch(() => {});
      // A worktree whose .git was tampered with is thrown away and created again, never reused.
      if (existsSync(path) && !this.worktreeIntact(path)) {
        rmSync(path, { recursive: true, force: true });
      }
      if (existsSync(join(path, '.git'))) {
        await this.git(['checkout', '--quiet', '--detach', '--force', sha], path);
        // -ff: nested repositories too.
        await this.git(['clean', '-ffdxq'], path);
      } else {
        mkdirSync(join(this.root, 'wt'), { recursive: true });
        await this.git(['worktree', 'prune']);
        await this.git(['worktree', 'add', '--quiet', '--detach', '--force', path, sha]);
      }
      return path;
    });
  }

  /**
   * Fresh worktree for an implementation run: `branch` is (re)created at `rev`, discarding any
   * earlier attempt on it. Returns the worktree path.
   */
  async branchWorktree(label: string, rev: string, branch: string): Promise<string> {
    assertSafe('branch', branch.replaceAll('/', '-'));
    const path = await this.worktree(label, rev);
    await this.locked(() => this.git(['checkout', '--quiet', '-B', branch], path));
    return path;
  }

  /**
   * Commit everything in a worktree (local only; never pushed here). Returns the new HEAD sha,
   * or null when there was nothing to commit. Uses the user's git identity, else openCODE's.
   */
  async commitAll(path: string, message: string, opts: { base?: string } = {}): Promise<string | null> {
    return this.locked(async () => {
      // One commit on top of `base` for everything in the worktree, whatever was staged or
      // committed in between (a run's own `git commit`), so the excludes decide every path.
      if (opts.base) await this.git(['reset', '--quiet', '--mixed', opts.base], path);
      const gitlinks = await this.dropNestedRepos(path);
      // A tracked submodule's pointer is never changed here, whatever was put in its folder.
      await this.git(['add', '--all', '--', '.', ...gitlinks.map((p) => `:(exclude,literal)${p}`)], path);
      const staged = await this.git(['diff', '--cached', '--name-only'], path);
      if (!staged.trim()) return null;
      const name = await this.git(['config', 'user.name'], path).catch(() => '');
      const email = await this.git(['config', 'user.email'], path).catch(() => '');
      const identity =
        name.trim() && email.trim()
          ? []
          : ['-c', 'user.name=openCODE', '-c', 'user.email=opencode@localhost'];
      // An internal, unattended commit: no signing prompts and no repo hooks.
      const quiet = ['-c', 'commit.gpgsign=false', '-c', `core.hooksPath=${devNull}`];
      await this.git([...identity, ...quiet, 'commit', '--quiet', '--no-verify', '-F', '-'], path, message);
      return (await this.git(['rev-parse', 'HEAD'], path)).trim();
    });
  }

  /** Full diff of a worktree's HEAD against `base` (committed changes only). */
  async worktreeDiff(path: string, base: string, stat = false): Promise<string> {
    return this.git(['diff', ...PLAIN_DIFF, ...(stat ? ['--stat'] : []), `${base}...HEAD`], path);
  }

  /** The paths a worktree's commits changed against `base`, exactly (`-z`). */
  async worktreeChangedFiles(path: string, base: string): Promise<string[]> {
    const out = await this.git(['diff', '--name-only', '-z', `${base}...HEAD`], path);
    return out.split('\0').filter(Boolean);
  }

  /**
   * Push a commit to `branch` on github.com/<owner>/<name> (the user's fork, or the upstream when
   * they have push access). Called only for an approved PR. Force is scoped to openCODE's own
   * `opencode/*` branches, so a restarted implementation can replace an earlier push.
   */
  async push(
    target: { owner: string; name: string },
    sha: string,
    branch: string,
    /** The remote tip we expect to replace (null: the branch must not exist). Checked atomically. */
    expectedRemote: string | null,
  ): Promise<void> {
    const url = this.targetUrl(target);
    if (!/^opencode\/(issue|pr)-\d+$/.test(branch)) throw new Error(`Refusing to push branch ${branch}`);
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`Invalid commit ${sha}`);
    const lease = `--force-with-lease=refs/heads/${branch}:${expectedRemote ?? ''}`;
    await this.git(['push', '--quiet', lease, url, `${sha}:refs/heads/${branch}`]);
  }

  /** The tip of `branch` on github.com/<owner>/<name>, or null if it doesn't exist there. */
  async remoteBranchSha(target: { owner: string; name: string }, branch: string): Promise<string | null> {
    const out = await this.git(['ls-remote', this.targetUrl(target), `refs/heads/${branch}`]);
    return /^([0-9a-f]{40})\s/.exec(out)?.[1] ?? null;
  }

  private targetUrl(target: { owner: string; name: string }): string {
    assertSafe('owner', target.owner);
    assertSafe('repo name', target.name);
    return this.pushUrl ?? `https://github.com/${target.owner}/${target.name}.git`;
  }

  /** Whether a local branch exists in the mirror. */
  async hasBranch(branch: string): Promise<boolean> {
    return this.git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).then(
      () => true,
      () => false,
    );
  }

  async deleteBranch(branch: string): Promise<void> {
    await this.locked(() => this.git(['branch', '-D', branch]).catch(() => ''));
  }

  async removeWorktree(label: string): Promise<void> {
    const path = this.worktreePath(label);
    await this.locked(() => this.dropWorktree(path));
  }

  /**
   * Remove every worktree whose label matches `pattern`. One that can't be removed doesn't stop
   * the others; the first failure is thrown once all were tried.
   */
  async removeWorktrees(pattern: RegExp): Promise<void> {
    const dir = join(this.root, 'wt');
    if (!existsSync(dir)) return;
    const labels = readdirSync(dir).filter((l) => pattern.test(l) && SAFE_SEGMENT.test(l));
    if (!labels.length) return;
    await this.locked(async () => {
      const failures: unknown[] = [];
      for (const l of labels) await this.dropWorktree(this.worktreePath(l)).catch((e) => failures.push(e));
      if (failures.length) throw failures[0];
    });
  }

  private async dropWorktree(path: string): Promise<void> {
    rmSync(this.excludesFile(path), { force: true });
    if (!existsSync(path)) return;
    // git won't remove a worktree whose .git was tampered with: delete it and prune instead.
    if (!this.worktreeIntact(path)) {
      rmSync(path, { recursive: true, force: true });
      await this.git(['worktree', 'prune']);
      return;
    }
    await this.git(['worktree', 'remove', '--force', path]);
  }

  /** Delete the mirror and all worktrees from disk. */
  destroy(): void {
    rmSync(this.root, { recursive: true, force: true });
    lastFetch.delete(this.gitDir);
  }
}
