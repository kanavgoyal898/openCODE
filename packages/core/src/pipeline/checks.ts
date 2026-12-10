import { spawn } from 'node:child_process';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { z } from 'zod';
import type { ProfileCommands, RepoSettings } from '../db/schema.js';
import { checksHash } from '../rpc/checks.js';
import { showDeceptiveChars } from '../rpc/drafts.js';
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

/** What `runSetup` needs from the mirror. */
export interface SetupMirror {
  git(args: readonly string[], cwd?: string, input?: string): Promise<string>;
  /** Keep these untracked paths out of everything openCODE commits in the worktree. */
  excludeFromCommits(worktree: string, paths: readonly string[]): Promise<void>;
  /** Stop excluding the paths an earlier setup excluded that `which` picks. */
  includeAgain(worktree: string, which: (path: string) => boolean): void;
}

/**
 * Run the setup step in the worktree. What the install changes is never part of the change:
 * tracked files it rewrote (a lockfile) are put back, and files it created that git doesn't
 * ignore (a `vendor/` or `.venv/`) are kept out of openCODE's commits.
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
  opts: { exec: CommandExecutor; env: NodeJS.ProcessEnv },
  /** Before Claude starts: how to stop the run. Without it (a later install) nothing throws. */
  fail?: (message: string) => Error,
  /**
   * Keep what the install changes in dependency files (a lockfile): a reinstall after the change
   * added a dependency, whose lockfile update belongs to the change. Other rewrites are put back.
   */
  keepTracked = false,
): Promise<CheckResult> {
  // NUL-separated: git would quote unusual names otherwise, and quoted names match nothing.
  const list = async (args: string[]) =>
    (await mirror.git([...args, '-z'], worktree)).split('\0').filter(Boolean);
  const untracked = () => list(['ls-files', '--others', '--exclude-standard', '--directory']);
  const modified = () => list(['diff', '--name-only']);
  const [untrackedBefore, modifiedBefore] = [new Set(await untracked()), new Set(await modified())];
  // Edits already there (the user's, before a re-check) are put back as they were, not as HEAD has them.
  // The repository's code runs in between and may swap a path for a symlink: only regular files
  // inside the worktree are read or written, never through a link (this runs outside the sandbox).
  // That covers files the user created (untracked) and deletions too.
  const edited = new Map<string, Buffer>();
  for (const p of [...modifiedBefore, ...(await list(['ls-files', '--others', '--exclude-standard']))]) {
    const content = readInside(worktree, p);
    if (content) edited.set(p, content);
  }
  const deletedBefore = await list(['diff', '--name-only', '--diff-filter=D']);
  const [r] = await runChecks(worktree, [setup], opts);
  const keep = (p: string) => keepTracked && isDependencyFile(p);
  {
    const rewritten = (await modified()).filter((p) => !modifiedBefore.has(p) && !keep(p));
    if (rewritten.length) {
      // On stdin, NUL-separated: an install can rewrite more files than fit on a command line.
      await mirror.git(
        ['checkout', '--quiet', '--pathspec-from-file=-', '--pathspec-file-nul'],
        worktree,
        rewritten.map((p) => `:(literal)${p}`).join('\0'),
      );
    }
    const lost: string[] = [];
    for (const [p, content] of edited) {
      if (keep(p)) continue;
      if (!readInside(worktree, p)?.equals(content) && !writeInside(worktree, p, content)) lost.push(p);
    }
    // A file the user deleted stays deleted, even if the install wrote it back.
    for (const p of deletedBefore) if (!keep(p)) removeInside(worktree, p);
    if (lost.length) {
      // Never lose the user's work silently: keep it where they can find it, and say so.
      const saved = mkdtempSync(join(tmpdir(), 'opencode-edits-'));
      for (const p of lost) writeFileSync(join(saved, encodeURIComponent(p)), edited.get(p)!);
      throw (fail ?? ((m: string) => new Error(m)))(
        `The setup step replaced files you had edited, and openCODE couldn't put them back: ${lost.map((p) => showDeceptiveChars(p)).join(', ')}. Your versions are saved in ${saved}.`,
      );
    }
  }
  // After a dependency change, a lockfile the install made is part of the change, even a new one.
  if (keepTracked) mirror.includeAgain(worktree, isDependencyFile);
  await mirror.excludeFromCommits(
    worktree,
    (await untracked()).filter((p) => !untrackedBefore.has(p) && !keep(p)),
  );
  if (fail && !checkPassed(r!) && setup.source === 'repo setting') throw fail(setupFailure(r!));
  return r!;
}

/** Whether `p`'s folder really is inside `worktree` (no symlinked folder on the way). */
function folderInside(worktree: string, p: string): boolean {
  try {
    const root = realpathSync(worktree);
    const dir = realpathSync(dirname(join(worktree, p)));
    return dir === root || dir.startsWith(root + sep);
  } catch {
    return false;
  }
}

/** A regular file's content inside the worktree, never through a symlink; null otherwise. */
function readInside(worktree: string, p: string): Buffer | null {
  if (!folderInside(worktree, p)) return null;
  let fd: number | undefined;
  try {
    fd = openSync(join(worktree, p), constants.O_RDONLY | constants.O_NOFOLLOW);
    return fstatSync(fd).isFile() ? readFileSync(fd) : null;
  } catch {
    return null; // deleted, a symlink, or unreadable: nothing to keep
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Write a regular file inside the worktree, creating missing folders; a symlink in its place is
 * removed, never followed. False when it can't (a folder is a symlink or a file, or the path is a
 * folder now).
 */
function writeInside(worktree: string, p: string, content: Buffer): boolean {
  try {
    let dir = worktree;
    for (const part of p.split('/').slice(0, -1)) {
      dir = join(dir, part);
      const st = lstatSync(dir, { throwIfNoEntry: false });
      if (!st) mkdirSync(dir);
      else if (!st.isDirectory()) return false; // a symlink or a file where a folder was
    }
    if (!folderInside(worktree, p)) return false;
    const path = join(worktree, p);
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) unlinkSync(path);
    else if (st && !st.isFile()) return false;
    const fd = openSync(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
    );
    try {
      writeFileSync(fd, content);
    } finally {
      closeSync(fd);
    }
    return true;
  } catch {
    return false;
  }
}

/** Remove a file (or a symlink, never followed) inside the worktree, if one is there. */
function removeInside(worktree: string, p: string): void {
  if (!folderInside(worktree, p)) return;
  const st = lstatSync(join(worktree, p), { throwIfNoEntry: false });
  if (st && !st.isDirectory()) unlinkSync(join(worktree, p));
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
