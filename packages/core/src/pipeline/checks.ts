import { ClaudeRunError, STOPPED_MESSAGE } from '../claude/runner.js';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  cpSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { z } from 'zod';
import type { ProfileCommands, RepoSettings } from '../db/schema.js';
import { checksHash } from '../rpc/checks.js';
import { showDeceptiveChars } from '../rpc/drafts.js';
import { restoreCommand, restoreResult, writeRestoreScript } from '../sandbox/restore-script.js';
import { ConflictError } from '../store/errors.js';

/**
 * openCODE's own run of a repo's checks (lint, tests) in an implementation's worktree. The result
 * is what the commands actually did (exit codes and output), not what Claude says it saw.
 */

/** The repo's own checks, from its settings or profile. */
export const CHECK_KINDS = ['lint', 'test'] as const;
export type CheckKind = (typeof CHECK_KINDS)[number];
/**
 * Everything openCODE runs on an implementation: the setup step (installing dependencies, before
 * Claude starts), the repo's checks, and a confirmed reproduction's test.
 */
export const CHECK_RESULT_KINDS = ['setup', ...CHECK_KINDS, 'reproduction'] as const;
export type CheckResultKind = (typeof CHECK_RESULT_KINDS)[number];

export const CheckResultSchema = z.object({
  kind: z.enum(CHECK_RESULT_KINDS),
  command: z.string(),
  /** null when the command didn't finish (timed out or couldn't start). */
  exitCode: z.number().int().nullable(),
  timedOut: z.boolean(),
  durationMs: z.number().int().nonnegative(),
  /** The end of the combined output (where failures usually are), at most `OUTPUT_TAIL` bytes. */
  outputTail: z.string(),
});
export type CheckResult = z.infer<typeof CheckResultSchema>;

export const checkPassed = (c: CheckResult) => c.exitCode === 0;

/** Where a command came from, so the user can tell what will run and why. */
export interface CheckCommand {
  kind: CheckResultKind;
  command: string;
  source: 'repo setting' | 'profile' | 'reproduction';
}

/**
 * The checks to run, in order: a repo setting wins over the profile (`""` turns a check off),
 * and the profile's command is used otherwise. Lint runs first because it is usually faster.
 */
export function resolveCheckCommands(
  settings: Pick<RepoSettings, 'checks'>,
  profile: ProfileCommands | null | undefined,
): CheckCommand[] {
  const out: CheckCommand[] = [];
  for (const kind of CHECK_KINDS) {
    const own = settings.checks?.[kind];
    if (own !== undefined) {
      if (own.trim()) out.push({ kind, command: own.trim(), source: 'repo setting' });
      continue;
    }
    const found = profile?.[kind]?.trim();
    if (found) out.push({ kind, command: found, source: 'profile' });
  }
  return out;
}

/**
 * The setup step, run in a fresh worktree before Claude starts so the checks and Claude's own
 * test runs have the dependencies: a repo setting (`checks.setup`; `""` turns it off) wins over
 * the profile's install command.
 */
export function resolveSetupCommand(
  settings: Pick<RepoSettings, 'checks'>,
  profile: ProfileCommands | null | undefined,
): CheckCommand | null {
  const own = settings.checks?.setup;
  if (own !== undefined)
    return own.trim() ? { kind: 'setup', command: own.trim(), source: 'repo setting' } : null;
  const found = profile?.install?.trim();
  return found ? { kind: 'setup', command: found, source: 'profile' } : null;
}

/** Refuse if what would run differs from what the user confirmed (`checksHash`). */
export function assertChecksConfirmed(
  repo: { owner: string; name: string },
  commands: readonly CheckCommand[],
  confirmed: string | undefined,
): void {
  if (confirmed !== undefined && checksHash(commands) !== confirmed) {
    const now = commands.length ? commands.map((c) => `${c.kind}: ${c.command}`).join('; ') : 'none';
    throw new ConflictError(
      `The commands for ${repo.owner}/${repo.name} changed since you confirmed them (now: ${now}). Review them and try again.`,
    );
  }
}

/** A setup step that didn't succeed: the run stops there, before any Claude spend. */
export function setupFailure(r: CheckResult): string {
  const how = r.timedOut ? 'timed out' : r.exitCode === null ? "didn't finish" : `exited ${r.exitCode}`;
  // The repository's own output: escapes and control characters are made visible, never sent
  // to the user's terminal as they are.
  const out = r.outputTail.replace(/\r\n?/g, '\n').trimEnd();
  const last = showDeceptiveChars(out.split('\n').slice(-15).join('\n'));
  return `The setup step \`${showDeceptiveChars(r.command)}\` ${how}, so the run stopped before Claude started (nothing was spent).${last ? `\nLast output:\n${last}` : ''}\nFix the command with \`opencode repo set <repo> --setup-cmd "<command>"\` (or "" to skip setup).`;
}

/** Files a dependency install reads: a change to one means setup must run again. */
const DEPENDENCY_FILES = new Set([
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  'requirements.txt',
  'pyproject.toml',
  'poetry.lock',
  'uv.lock',
  'Pipfile',
  'Pipfile.lock',
  'setup.py',
  'setup.cfg',
  'Cargo.toml',
  'Cargo.lock',
  'go.mod',
  'go.sum',
  'Gemfile',
  'Gemfile.lock',
  'composer.json',
  'composer.lock',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'settings.gradle',
  'settings.gradle.kts',
]);

/** Whether a path is a dependency manifest or lockfile. */
export const isDependencyFile = (p: string) => {
  const name = p.split('/').pop() ?? '';
  // requirements.txt, requirements-dev.txt, ...: compared as text, not with a regex.
  return DEPENDENCY_FILES.has(name) || (name.startsWith('requirements') && name.endsWith('.txt'));
};

/** Whether the worktree's dependency files differ from `base` (committed or not). */
export async function dependenciesChanged(
  mirror: { git(args: readonly string[], cwd?: string): Promise<string> },
  worktree: string,
  base: string,
): Promise<boolean> {
  const changed = [
    ...(await mirror.git(['diff', '--name-only', '-z', base], worktree)).split('\0'),
    ...(await mirror.git(['ls-files', '--others', '--exclude-standard', '-z'], worktree)).split('\0'),
  ];
  return changed.some(isDependencyFile);
}

/** Folders of tool caches (test runners, bundlers), which Claude's own test runs write: not reported. */
const CACHE_DIRS = new Set([
  '.cache',
  '.vite',
  '.vitest',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.turbo',
  '.parcel-cache',
  '.next',
]);
/** A scan of the excluded paths stops past this many files and gives no answer: bounded time and memory. */
export const MAX_SCAN_FILES = 200_000;

/** How many files and folders a scan looks at at once. */
const SCAN_WORKERS = 16;

/**
 * Each file under the paths a setup step excluded (worktree-relative, as `excludedPaths` gives
 * them), with what changes when it is written: size, times (the change time can't be set back)
 * and inode. Taken before and after each of Claude's turns, it finds what Claude changed there
 * some other way than its file tools (Bash). It runs on the host, outside the sandbox, so it
 * follows no link: a root whose parent folder isn't the real folder of that name inside the
 * worktree is skipped, and links below are recorded, not followed. Cache folders are skipped.
 * Async, so the daemon goes on answering. Null when there are more than `max` files.
 */
export async function scanExcluded(
  worktree: string,
  excluded: readonly string[],
  max = MAX_SCAN_FILES,
): Promise<Map<string, string> | null> {
  const seen = new Map<string, string>();
  let real: string;
  try {
    real = await realpath(worktree);
  } catch {
    return seen; // no worktree: nothing in it changed
  }
  const queue: string[] = [];
  for (const e of excluded) {
    const rel = e.endsWith('/') ? e.slice(0, -1) : e; // a folder has one trailing slash, as git lists it
    const parent = join(real, dirname(rel));
    try {
      if ((await realpath(parent)) === parent) queue.push(rel);
    } catch {
      // the parent is gone: nothing there
    }
  }
  let over = false;
  let active = 0;
  const visit = async (rel: string) => {
    const at = join(real, rel);
    let s;
    try {
      s = await lstat(at, { bigint: true });
    } catch {
      return; // gone, or not readable: nothing to report
    }
    if (s.isDirectory()) {
      if (CACHE_DIRS.has(basename(rel))) return;
      try {
        // Checked again just before reading: a process still running may have made it a link.
        if ((await realpath(at)) !== at) return;
        for (const n of await readdir(at)) queue.push(`${rel}/${n}`);
      } catch {
        // not readable: nothing to report
      }
      return;
    }
    seen.set(rel, `${s.size}:${s.mtimeNs}:${s.ctimeNs}:${s.ino}`);
    if (seen.size > max) over = true;
  };
  const worker = async () => {
    while (!over) {
      const next = queue.pop();
      if (next === undefined) {
        if (!active) return;
        await new Promise((r) => setImmediate(r)); // another worker may still add to the queue
        continue;
      }
      active++;
      try {
        await visit(next);
      } finally {
        active--;
      }
    }
  };
  await Promise.all(Array.from({ length: SCAN_WORKERS }, worker));
  return over ? null : seen;
}

/**
 * `scanExcluded` of a worktree's excluded paths, never throwing: it runs between spending and
 * recording or undoing, so a failure (the excludes file unreadable) is no answer instead.
 */
export async function scanExcludedOf(
  mirror: { excludedPaths(worktree: string): string[] },
  worktree: string,
): Promise<Map<string, string> | null> {
  try {
    return await scanExcluded(worktree, mirror.excludedPaths(worktree));
  } catch {
    return null;
  }
}

/** The files in `after` that are new or changed since `before` (worktree-relative). */
export function changedFiles(before: Map<string, string>, after: Map<string, string>): string[] {
  return [...after].filter(([p, sig]) => before.get(p) !== sig).map(([p]) => p);
}

/** The most files `writesKeptOut` keeps: the report shows a few, the record stays small. */
const MAX_KEPT_OUT = 1000;

/**
 * Of the files Claude wrote (absolute paths: its file tools' calls, and what `scanExcluded` found
 * changed around its turns), those under a path a setup step excluded from commits
 * (worktree-relative): they exist in the worktree but no commit or diff has them. A file removed
 * since (or never created: a failed Write) is left out. At most `MAX_KEPT_OUT`, sorted.
 */
export function writesKeptOut(
  worktree: string,
  excluded: readonly string[],
  files: Iterable<string>,
  /**
   * Is it there, inside the worktree? Its folder must be the real one of that name (paths are
   * given from the worktree's real path): a name reached through a link, which a process still
   * running could have made after a scan, is never listed.
   */
  exists = (path: string) => {
    try {
      return (
        realpathSync(dirname(path)) === dirname(path) &&
        lstatSync(path, { throwIfNoEntry: false }) !== undefined
      );
    } catch {
      return false; // ENOTDIR (a file where a folder was), EACCES: not there to commit
    }
  },
): string[] {
  if (!excluded.length) return [];
  let real = worktree;
  try {
    real = realpathSync(worktree);
  } catch {
    // gone: the spelling given is all there is
  }
  const roots = [...new Set([resolve(worktree), real])];
  const under = (p: string) =>
    excluded.some((e) => (e.endsWith('/') ? p.startsWith(e) : p === e || p.startsWith(`${e}/`)));
  const candidates = new Map<string, string>(); // worktree-relative -> its real-path spelling
  for (const f of files) {
    for (const root of roots) {
      const rel = relative(root, resolve(root, f));
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
      const p = rel.split(sep).join('/');
      if (under(p) && !candidates.has(p)) candidates.set(p, join(real, rel));
      break;
    }
  }
  // Sorted first, then looked at only until the list is full: a huge list costs no stat per file.
  const out: string[] = [];
  for (const p of [...candidates.keys()].sort()) {
    if (out.length >= MAX_KEPT_OUT) break;
    if (exists(candidates.get(p)!)) out.push(p);
  }
  return out;
}

/** What `runSetup` needs from the mirror. */
export interface SetupMirror {
  git(args: readonly string[], cwd?: string, input?: string): Promise<string>;
  /** Write the worktree's index version of these paths under `dest` (modes and symlinks kept). */
  exportIndexed(worktree: string, paths: readonly string[], dest: string): Promise<void>;
  /** Keep these untracked paths out of everything openCODE commits in the worktree. */
  excludeFromCommits(worktree: string, paths: readonly string[]): Promise<void>;
  /** Stop excluding the paths an earlier setup excluded that `which` picks. */
  includeAgain(worktree: string, which: (path: string) => boolean): void;
}

/** Where `runSetup` keeps things: a folder its executor may write, and one for saved edits. */
export interface SetupDirs {
  /** Writable by the (sandboxed) executor; temporary. */
  stageDir: string;
  /** Lasting, beside the repo's mirror and out of the sandbox's reach: edits that couldn't be put back. */
  saveDir: string;
}

const SNAPSHOT_RESULT = z.object({ snap: z.string(), digest: z.string() });
const RESTORE_RESULT = z.object({
  lost: z.array(z.string()),
  lostCount: z.number().int(),
  untrustedCount: z.number().int(),
  unrestored: z.array(z.string()),
  unrestoredCount: z.number().int(),
  saved: z.boolean().optional(),
});
const RESTORE_TIMEOUT_MS = 5 * 60 * 1000;

const MAX_HASHES_BYTES = 8 * 1024 * 1024;
const HASHES = z.record(z.string(), z.string());

/**
 * The snapshot's hashes, read before the setup runs and only if the file matches the digest the
 * script printed. The file is in the stage, so it is opened without following a link and capped.
 */
function snapshotHashes(snapshot: { snap: string; digest: string }, stageDir: string) {
  if (dirname(snapshot.snap) !== resolve(stageDir)) return null;
  let fd: number | undefined;
  try {
    fd = openSync(join(snapshot.snap, 'hashes.json'), constants.O_RDONLY | constants.O_NOFOLLOW);
    if (fstatSync(fd).size > MAX_HASHES_BYTES) return null;
    const data = readFileSync(fd);
    if (createHash('sha256').update(data).digest('hex') !== snapshot.digest) return null;
    const parsed = HASHES.safeParse(JSON.parse(data.toString('utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Move a folder the snapshot wrote to `to`, or null if it can't be moved whole. */
function moveOut(from: string, to: string): string | null {
  if (!lstatSync(from, { throwIfNoEntry: false })?.isDirectory()) return null;
  try {
    renameSync(from, to);
  } catch {
    try {
      cpSync(from, to, { recursive: true, verbatimSymlinks: true }); // another file system
    } catch {
      return null;
    }
  }
  return realFolderAt(to) ? to : null;
}

/**
 * Whether what was moved to `to` is a real folder. It came from a folder sandboxed processes can
 * write, which one could swap for a link between the check before the move and the move itself:
 * a link is removed, never kept for the user.
 */
function realFolderAt(to: string): boolean {
  if (lstatSync(to, { throwIfNoEntry: false })?.isDirectory()) return true;
  rmSync(to, { force: true });
  return false;
}

/**
 * Move the folder of saved edits out of the stage (sandbox-writable) into `saveDir`. openCODE
 * chose its name, so it is found even when the script's result was lost (a cut output, a
 * timeout); the stage is removed after the run. Only a real folder is moved.
 */
function keepSaved(
  saved: string,
  dirs: SetupDirs,
): { to: string; instead?: string } | { error: string } | null {
  if (!lstatSync(saved, { throwIfNoEntry: false })?.isDirectory()) return null;
  const move = (into: string) => {
    mkdirSync(into, { recursive: true });
    let to = join(into, basename(saved));
    // Never into an earlier run's folder: a copy would merge the two.
    if (lstatSync(to, { throwIfNoEntry: false })) to += `-${randomUUID()}`;
    try {
      renameSync(saved, to);
    } catch {
      try {
        cpSync(saved, to, { recursive: true, verbatimSymlinks: true }); // another file system
      } catch (e) {
        rmSync(to, { recursive: true, force: true }); // no half copy left to be taken for whole
        throw e;
      }
    }
    if (!realFolderAt(to)) throw new Error('not a folder');
    return to;
  };
  const why = (e: unknown) => showDeceptiveChars(e instanceof Error ? e.message : String(e));
  try {
    return { to: move(dirs.saveDir) };
  } catch (e) {
    // The folder it came from is removed after the run: a new temp folder of openCODE's own
    // (out of the sandbox's write area) beats losing the user's work.
    try {
      return { to: move(mkdtempSync(join(tmpdir(), 'opencode-saved-'))), instead: why(e) };
    } catch (e2) {
      return { error: `${why(e)}; ${why(e2)}` };
    }
  }
}

/**
 * Run the setup step in the worktree. What the install changes is never part of the change:
 * tracked files it rewrote (a lockfile) are put back, the user's own edits, new files and
 * deletions stay as they were, and files it created that git doesn't ignore (a `vendor/` or
 * `.venv/`) are kept out of openCODE's commits.
 *
 * Putting files back happens through the same executor as the setup (`restore-script.ts`): with
 * the sandbox on, the OS keeps those writes in the worktree, whatever the repository's code left
 * behind. openCODE itself only lists paths with git and exports HEAD's versions into a private
 * folder; it never reads or writes the worktree's files.
 *
 * A failure stops the run (throws via `fail`) only for a command the user chose (a repo
 * setting). The profile's install command is Claude's reading of the README, and may not work
 * in a worktree or the sandbox at all (a global or `sudo` install): its failure is returned, and
 * the run goes on without it.
 */
export async function runSetup(
  mirror: SetupMirror,
  worktree: string,
  setup: CheckCommand,
  opts: { exec: CommandExecutor; env: NodeJS.ProcessEnv } & SetupDirs,
  /**
   * Before Claude starts: how to stop the run. Without it (a later install) nothing throws.
   * `changed` says the setup ran and left changes it couldn't undo in the worktree.
   */
  fail?: (message: string, changed?: boolean) => Error,
  /**
   * Keep what the install changes in dependency files (a lockfile): a reinstall after the change
   * added a dependency, whose lockfile update belongs to the change. Other rewrites are put back.
   */
  keepTracked = false,
): Promise<CheckResult & { restoreFailed?: boolean }> {
  // Before Claude (`fail` given) a problem stops the run, once what the install created is kept
  // out of commits. A later install never throws: the run has spent already, and throwing would
  // drop it; the problem goes into the setup's result.
  const problems: string[] = [];
  const problem = (message: string) => problems.push(message);
  // NUL-separated: git would quote unusual names otherwise, and quoted names match nothing.
  const list = async (args: string[]) =>
    (await mirror.git([...args, '-z'], worktree)).split('\0').filter(Boolean);
  const untracked = () => list(['ls-files', '--others', '--exclude-standard', '--directory']);
  const modified = () => list(['diff', '--name-only']);
  const [untrackedBefore, modifiedBefore] = [new Set(await untracked()), new Set(await modified())];
  // The user's edits and new files, and their deletions: all kept as they were.
  const userFiles = [...modifiedBefore, ...(await list(['ls-files', '--others', '--exclude-standard']))];
  const deletedBefore = await list(['diff', '--name-only', '--diff-filter=D']);

  const { dir, script } = writeRestoreScript();
  let rescue: (() => string) | null = null;
  try {
    const runScript = async <T>(op: 'snapshot' | 'restore', manifest: object, schema: z.ZodType<T>) => {
      const file = join(dir, `${op}.json`);
      writeFileSync(file, JSON.stringify(manifest), { mode: 0o600 });
      // An executor that fails (the sandbox wouldn't start) is no result, never a throw: a later
      // install must not drop a run that has spent.
      const r = await opts
        .exec(restoreCommand(script, op, file), {
          cwd: worktree,
          env: opts.env,
          timeoutMs: RESTORE_TIMEOUT_MS,
        })
        .catch(() => ({ output: '' }));
      const parsed = schema.safeParse(restoreResult(r.output));
      return parsed.success ? parsed.data : null;
    };
    const snapshot = userFiles.length
      ? await runScript('snapshot', { stage: opts.stageDir, paths: userFiles }, SNAPSHOT_RESULT)
      : null;
    if (userFiles.length && !snapshot) {
      const message =
        "openCODE couldn't keep a copy of your uncommitted changes before the setup step, so it didn't run it. Commit or stash them, then try again.";
      if (fail) throw fail(message); // the setup didn't run: nothing to keep out
      return {
        kind: 'setup',
        command: setup.command,
        exitCode: null,
        timedOut: false,
        durationMs: 0,
        outputTail: message,
      };
    }

    const hashes = snapshot ? snapshotHashes(snapshot, opts.stageDir) : null;
    // The copies leave the stage (the setup's TMPDIR, which an install may wipe) for the script's
    // own folder, which the sandbox can read but not write, before the setup runs.
    const snap = snapshot && hashes ? moveOut(snapshot.snap, join(dir, basename(snapshot.snap))) : null;
    if (snapshot && !snap) {
      const message =
        "openCODE couldn't check its copy of your uncommitted changes before the setup step, so it didn't run it. Commit or stash them, then try again.";
      if (fail) throw fail(message); // the setup didn't run: nothing to keep out
      return {
        kind: 'setup',
        command: setup.command,
        exitCode: null,
        timedOut: false,
        durationMs: 0,
        outputTail: message,
      };
    }
    const keepVerified = (folder: string) => {
      const sha = (f: string) => createHash('sha256').update(readFileSync(f)).digest('hex');
      let kept = 0;
      let complete = true;
      for (const name of readdirSync(folder)) {
        const file = join(folder, name);
        let ok = false;
        try {
          const i = userFiles.indexOf(decodeURIComponent(name));
          ok = i >= 0 && !!hashes?.[i] && !!lstatSync(file).isFile() && sha(file) === hashes[i];
        } catch {
          // unreadable, or a name that isn't one of the user's files: not theirs to offer
        }
        if (ok) kept++;
        else {
          complete = false;
          rmSync(file, { recursive: true, force: true });
        }
      }
      return { kept, complete };
    };
    const keepCopies = (snap: string) => {
      const moved = keepSaved(snap, opts);
      if (!moved) return '';
      // Said, not dropped: the copies are removed with the script's folder after this.
      if (!('to' in moved))
        return ` openCODE couldn't keep copies of your uncommitted files from before the setup step in ${opts.saveDir}: ${moved.error}.`;
      const instead = moved.instead ? ` (${opts.saveDir} couldn't be used: ${moved.instead})` : '';
      // The list goes beside the folder, not in it, created new and never through a link (the
      // folder was written in the sandbox); a failure only leaves it out.
      const list = `${moved.to}.txt`;
      const lines = userFiles.flatMap((p, i) => (hashes?.[i] ? [`${i}\t${p}`] : []));
      let fd: number | undefined;
      try {
        fd = openSync(
          list,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
          0o600,
        );
        writeFileSync(fd, `${lines.join('\n')}\n`);
      } catch {
        return ` Copies of your uncommitted files from before the setup step are in ${moved.to}${instead}.`;
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
      return ` Copies of your uncommitted files from before the setup step are in ${moved.to} (${list} lists them)${instead}.`;
    };
    // From here until the restore is done, the snapshot holds the only copy of the user's edits,
    // in a folder removed below: anything that throws first keeps the copies, and says where.
    rescue = snap ? () => keepCopies(snap) : null;
    const [r] = await runChecks(worktree, [setup], opts);
    const keep = (p: string) => keepTracked && isDependencyFile(p);
    const rewritten = (await modified()).filter((p) => !modifiedBefore.has(p) && !keep(p));
    const indexed = join(dir, 'indexed');
    // A failed export leaves a path out; the restore then reports it as not undone.
    if (rewritten.length) await mirror.exportIndexed(worktree, rewritten, indexed).catch(() => {});
    const entries = [
      ...rewritten.map((p) => ({ kind: 'head', path: p, file: join(indexed, p) })),
      ...userFiles.flatMap((p, i) =>
        keep(p) || !hashes?.[i] ? [] : [{ kind: 'user', path: p, i, sha: hashes[i] }],
      ),
      ...deletedBefore.flatMap((p) => (keep(p) ? [] : [{ kind: 'delete', path: p }])),
    ];
    if (entries.length) {
      const saveTo = join(opts.stageDir, `edits-${randomUUID()}`);
      const done = await runScript('restore', { entries, snap: snap ?? '', saveTo }, RESTORE_RESULT);
      // Out of the stage, which later sandboxed commands can write, into the repo's own folder.
      // A folder the script says it couldn't make is someone else's: left where it is.
      const kept = !done || done.saved !== false ? keepSaved(saveTo, opts) : null;
      // Each saved file is the user's only if it still has its snapshot hash: it sat where
      // sandboxed processes write. Anything else (changed, a link) is removed, never offered.
      const verified = kept && 'to' in kept ? keepVerified(kept.to) : null;
      const saved = verified?.kept && kept && 'to' in kept ? kept.to : null;
      const instead = kept && 'instead' in kept ? ` (${opts.saveDir} couldn't be used: ${kept.instead})` : '';
      const savedNote = saved ? ` Your versions are saved in ${saved}${instead}.` : '';
      if (kept && 'error' in kept) {
        problem(`openCODE couldn't save the edits it couldn't put back in ${opts.saveDir}: ${kept.error}.`);
      }
      // Saved only if the moved folder verifiably holds every edit the script saved there (a
      // folder gone, emptied or changed holds less): otherwise the snapshot's copies are kept too.
      const fullySaved =
        !!done && !!verified?.complete && verified.kept === done.lostCount - done.untrustedCount;
      const name = (ps: string[], count: number) =>
        `${ps.map((p) => showDeceptiveChars(p)).join(', ')}${count > ps.length ? ` and ${count - ps.length} more` : ''}`;
      // The restore may not have run, or couldn't save what it lost: keep the snapshot's copies
      // too, which the stage's removal would otherwise delete.
      // Copies the restore distrusted are kept too: the user decides what they are.
      const copiesNote =
        snap && (!done || done.untrustedCount > 0 || (done.lostCount > 0 && !fullySaved))
          ? keepCopies(snap)
          : '';
      if (!done) {
        problem(
          `The setup step ran, but openCODE couldn't check that your changes and the committed files are as they were. Look at \`git status\` in the worktree before you commit.${saved ? ` Edits it couldn't put back are saved in ${saved}.` : ''}${copiesNote}`,
        );
      } else {
        if (done.lostCount) {
          const changed = done.untrustedCount
            ? ` The setup step changed openCODE's copy of ${done.untrustedCount === done.lostCount ? 'them' : `${done.untrustedCount} of them`}, so ${done.untrustedCount === done.lostCount ? 'they were' : 'those were'} not written back.`
            : '';
          problem(
            `The setup step replaced files you had edited, and openCODE couldn't put them back: ${name(done.lost, done.lostCount)}.${savedNote}${changed}${copiesNote}`,
          );
        }
        if (done.unrestoredCount) {
          problem(
            `The setup step changed committed files, and openCODE couldn't undo it: ${name(done.unrestored, done.unrestoredCount)}. Restore them with \`git checkout -- <file>\` in the worktree.`,
          );
        }
      }
    }
    rescue = null;
    // After a dependency change, a lockfile the install made is part of the change, even a new one.
    if (keepTracked) mirror.includeAgain(worktree, isDependencyFile);
    await mirror.excludeFromCommits(
      worktree,
      (await untracked()).filter((p) => !untrackedBefore.has(p) && !keep(p)),
    );
    if (fail && problems.length) throw fail(problems.join(' '), true);
    // Refused by the user's stop before Claude (`fail` given): a stop, not a setup that failed. A
    // later install never throws (that would drop a run that has spent): its result says stopped.
    if (fail && stoppedCheck(r)) throw new ClaudeRunError(STOPPED_MESSAGE, 'cancelled', 0, null);
    if (fail && !checkPassed(r!) && setup.source === 'repo setting') throw fail(setupFailure(r!));
    if (problems.length) {
      return {
        ...r!,
        exitCode: null,
        outputTail: tail(`${r!.outputTail}\n${problems.join('\n')}`),
        restoreFailed: true,
      };
    }
    return r!;
  } catch (err) {
    const note = rescue?.();
    if (note && err instanceof Error) err.message += note;
    throw err;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Runs one shell command; the seam a sandbox (or a test) replaces. */
export type CommandExecutor = (
  command: string,
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<{ exitCode: number | null; timedOut: boolean; output: string }>;

export const OUTPUT_TAIL = 8 * 1024;
export const CHECK_TIMEOUT_MS = 15 * 60 * 1000;

/** Keep the last `max` bytes of output, starting at a line boundary when one is near. */
export function tail(text: string, max = OUTPUT_TAIL): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= max) return text;
  let start = bytes.length - max;
  // Never start inside a multi-byte character (continuation bytes are 0b10xxxxxx).
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  const cut = bytes.subarray(start).toString('utf8');
  const nl = cut.indexOf('\n');
  return `…\n${nl >= 0 && nl < 200 ? cut.slice(nl + 1) : cut}`;
}

/** How long to wait for output after the command exits (pipes held by leftover processes). */
const EXIT_GRACE_MS = 2000;
/** How long after SIGTERM before SIGKILL. */
const KILL_GRACE_MS = 5000;

/**
 * Run `sh -c command` on this machine. The process gets its own group: when the command exits,
 * or on timeout, the whole group is stopped (test runners start children, and a server left
 * running would hold the output pipes open). Output is decoded safely across chunk boundaries and
 * kept to a bounded tail as it streams. Always settles, even if a descendant escaped the group.
 */
export const hostExecutor: CommandExecutor = (command, opts) => spawnCommand('sh', ['-c', command], opts);

/**
 * Spawn `file args` with the guarantees above. Shared by the host executor and the sandbox's
 * (which spawns the sandbox runtime around `sh -c command`).
 */
export const spawnCommand = (
  file: string,
  args: readonly string[],
  { cwd, env, timeoutMs }: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
): ReturnType<CommandExecutor> =>
  new Promise((resolve) => {
    let output = '';
    let timedOut = false;
    let exitCode: number | null = null;
    let settled = false;
    const timers: NodeJS.Timeout[] = [];
    const later = (ms: number, fn: () => void) => timers.push(setTimeout(fn, ms));

    const child = spawn(file, args, {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (const stream of [child.stdout, child.stderr]) {
      const decoder = new StringDecoder('utf8');
      stream.on('data', (chunk: Buffer) => {
        output = tail(output + decoder.write(chunk), OUTPUT_TAIL * 2);
      });
      stream.on('end', () => {
        output = tail(output + decoder.end(), OUTPUT_TAIL * 2);
      });
    }
    const kill = (signal: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, signal);
      } catch {
        // already gone
      }
    };
    const settle = (r: { exitCode: number | null; timedOut: boolean; output: string }) => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      // Nothing of the group outlives the command: SIGTERM can be trapped, SIGKILL can't. What
      // runs next (setup's restore, outside the sandbox) must not race a leftover process.
      kill('SIGKILL');
      child.stdout.destroy();
      child.stderr.destroy();
      resolve(r);
    };
    const finish = () => settle({ exitCode: timedOut ? null : exitCode, timedOut, output });

    later(timeoutMs, () => {
      timedOut = true;
      kill('SIGTERM');
      later(KILL_GRACE_MS, () => {
        kill('SIGKILL');
        // Pipes still open now belong to something outside the group: stop waiting for them.
        later(EXIT_GRACE_MS, finish);
      });
    });
    child.on('error', (err) =>
      settle({ exitCode: null, timedOut: false, output: `Could not start the command: ${err.message}` }),
    );
    child.on('exit', (code) => {
      exitCode = code;
      // The command is done: stop whatever it left running in its group, then collect the rest of
      // the output (or give up on pipes held by a process that escaped the group).
      kill('SIGTERM');
      later(EXIT_GRACE_MS, finish);
    });
    child.on('close', finish);
  });

/** Run the checks one after another (they may share build output) and report each one. */
/** A check the user's stop refused (`jobs.cancel`): no result, and not a failure of the change. */
export const stoppedCheck = (c: CheckResult | null | undefined) =>
  !!c && c.exitCode === null && c.outputTail === `Could not run the check: ${STOPPED_MESSAGE}`;

export async function runChecks(
  cwd: string,
  commands: readonly CheckCommand[],
  opts: { exec?: CommandExecutor; env: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<CheckResult[]> {
  const exec = opts.exec ?? hostExecutor;
  const results: CheckResult[] = [];
  for (const c of commands) {
    const started = Date.now();
    // An executor failure (e.g. a sandbox that won't start) is a failed check, never a lost run.
    const r = await Promise.resolve()
      .then(() =>
        exec(c.command, {
          cwd,
          env: opts.env,
          timeoutMs: opts.timeoutMs ?? CHECK_TIMEOUT_MS,
        }),
      )
      .catch((err: unknown) => ({
        exitCode: null,
        timedOut: false,
        output: `Could not run the check: ${err instanceof Error ? err.message : String(err)}`,
      }));
    results.push({
      kind: c.kind,
      command: c.command,
      exitCode: r.exitCode,
      timedOut: r.timedOut,
      durationMs: Date.now() - started,
      outputTail: tail(r.output),
    });
  }
  return results;
}
