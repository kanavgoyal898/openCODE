import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkClaudeCli, MIN_CLAUDE_SANDBOX_VERSION } from '../claude/runner.js';
import type { Config } from '../config.js';
import { opencodeHome } from '../paths.js';
import { hostExecutor, spawnCommand, type CommandExecutor, type SetupDirs } from '../pipeline/checks.js';
import { sandboxAvailability, type SandboxAvailability } from './detect.js';
import { sandboxEnv, sandboxPolicy, srtSettings, type SandboxPolicy } from './policy.js';

/** The machine can't sandbox an approved run, and the user hasn't turned the sandbox off. */
export class SandboxUnavailableError extends Error {
  override name = 'SandboxUnavailableError';
}

/** What the sandbox needs from the pipeline's dependencies (injected in tests). */
export interface SandboxDeps {
  config: Config;
  /** Runs check commands when the sandbox is off (tests inject one). */
  exec?: CommandExecutor;
  /** Can this machine sandbox? Default: the platform's tools and Claude Code's version. */
  sandboxCheck?: () => Promise<SandboxAvailability>;
  /** The executor for a policy. Default: `sandboxExecutor`. */
  sandboxExec?: (policy: SandboxPolicy) => CommandExecutor;
}

/** An executable by absolute path, or found on PATH. */
function onPath(name: string): boolean {
  if (isAbsolute(name)) return existsSync(name);
  return (process.env.PATH ?? '').split(delimiter).some((d) => d && existsSync(join(d, name)));
}

/** This machine's sandbox, and a Claude Code new enough to honour the sandbox settings. */
export async function defaultSandboxCheck(claudeBin = 'claude'): Promise<SandboxAvailability> {
  const os = sandboxAvailability(process.platform, onPath);
  if (!os.ok) return os;
  try {
    await checkClaudeCli(claudeBin, MIN_CLAUDE_SANDBOX_VERSION);
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
      fix: 'update Claude Code (claude update), or run without the sandbox: opencode config set sandbox.enabled off',
    };
  }
  return probeSandbox();
}

let lastProbeOk = 0;

/**
 * The tools being there isn't enough (Linux hosts that forbid unprivileged user namespaces have
 * bubblewrap but can't use it): start the runtime once around `true`, with no permissions at
 * all. A success is remembered for five minutes.
 */
export async function probeSandbox(cli: string = sandboxRuntimeCli()): Promise<SandboxAvailability> {
  if (Date.now() - lastProbeOk < 5 * 60_000) return { ok: true };
  const dir = mkdtempSync(join(tmpdir(), 'opencode-probe-'));
  try {
    const settings = join(dir, 'settings.json');
    writeFileSync(
      settings,
      JSON.stringify({
        network: { allowedDomains: [], deniedDomains: [] },
        filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
      }),
      { mode: 0o600 },
    );
    const r = await spawnCommand(process.execPath, [cli, '--settings', settings, '-c', 'true'], {
      cwd: dir,
      env: { PATH: process.env.PATH ?? '', HOME: homedir() },
      timeoutMs: 30_000,
    });
    if (r.exitCode === 0) {
      lastProbeOk = Date.now();
      return { ok: true };
    }
    const why = r.output.trim().split('\n').filter(Boolean).pop() ?? `exit ${String(r.exitCode)}`;
    return {
      ok: false,
      reason: `the sandbox could not start (${r.timedOut ? 'timed out' : why.slice(0, 300)})`,
      fix: 'on Linux, allow unprivileged user namespaces (Ubuntu 24.04: an AppArmor profile for bwrap), or run without the sandbox: opencode config set sandbox.enabled off',
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Before any spend: is the sandbox on, and can this machine use it? Returns false when the user
 * turned it off; throws `SandboxUnavailableError` (with the fix) when it is on but unusable.
 */
export async function assertSandboxReady(deps: SandboxDeps): Promise<boolean> {
  if (!deps.config.sandbox.enabled) return false;
  const a = await (deps.sandboxCheck ?? defaultSandboxCheck)();
  if (!a.ok) throw new SandboxUnavailableError(`Can't sandbox this run: ${a.reason}. To fix: ${a.fix}.`);
  return true;
}

/** The sandbox for one run: the policy for Claude, the executor and environment for openCODE's commands. */
export interface RunSandbox {
  /** Absent when the sandbox is off. */
  policy?: SandboxPolicy;
  exec: CommandExecutor;
  /** Added to the run's environment (package caches, TMPDIR). */
  env: Record<string, string>;
  /** Where the setup step stages and saves files (`runSetup`). */
  setupDirs: SetupDirs;
  /** Remove the run's temp folder. */
  cleanup(): void;
}

/** Real paths: the OS sandboxes match resolved paths (macOS's /tmp is /private/tmp). */
const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

/** The longest unix socket path the OS takes: 104 bytes with the NUL on macOS (108 on Linux). */
const SOCKET_PATH_MAX = 103;
/**
 * The runtime makes its sockets in its TMPDIR, which is the run's folder: `srt-mux-<pid>-<n>.sock`,
 * and on Linux `srt-obs-XXXXXX/s<8 hex>.sock` (29 bytes). Plus the run folder's own name.
 */
const RUN_SOCKET_ROOM = '/opencode-run-XXXXXX/'.length + 30;

/**
 * Where the run's folder goes: the temp folder, or /tmp when the runtime's socket paths wouldn't
 * fit under it (macOS's per-user TMPDIR is 57 bytes; one that is too long fails every command).
 */
export function runFolderParent(tmp: string): string {
  return Buffer.byteLength(tmp) + RUN_SOCKET_ROOM <= SOCKET_PATH_MAX ? tmp : '/tmp';
}

export function prepareSandbox(
  deps: SandboxDeps,
  enabled: boolean,
  at: { worktree: string; repoRoot: string },
): RunSandbox {
  // Edits a setup step couldn't put back are kept here: beside the mirror, outside the sandbox's
  // writable cache, so later commands can't change them.
  const saveDir = join(at.repoRoot, 'saved-edits');
  if (!enabled) {
    const stageDir = mkdtempSync(join(tmpdir(), 'opencode-stage-'));
    return {
      exec: deps.exec ?? hostExecutor,
      env: {},
      setupDirs: { stageDir, saveDir },
      cleanup: () => rmSync(stageDir, { recursive: true, force: true }),
    };
  }
  const tmpDir = real(mkdtempSync(join(runFolderParent(real(tmpdir())), 'opencode-run-')));
  const built = sandboxPolicy(deps.config.sandbox, {
    worktree: real(at.worktree),
    repoRoot: real(at.repoRoot),
    tmpDir,
    home: real(homedir()),
    opencodeHome: real(opencodeHome()),
    env: process.env,
  });
  // Both spellings of every denied path (the OS matches resolved ones: macOS's /tmp is
  // /private/tmp), and the srt settings folder out of reach of Claude's run as well as of the
  // commands: neither may rewrite the rules later commands run under.
  const both = (ps: string[]) => [...new Set(ps.flatMap((p) => [p, real(p)]))];
  // A fresh, private folder (mkdtemp: 0700, a name nobody could claim first).
  const settingsDir = real(mkdtempSync(join(tmpdir(), 'opencode-srt-')));
  const policy: SandboxPolicy = {
    ...built,
    settingsDir,
    denyRead: both(built.denyRead),
    denyFileTools: both(built.denyFileTools),
    denyWrite: [...built.denyWrite, settingsDir],
    denyFileToolWrites: [...built.denyFileToolWrites, settingsDir],
  };
  mkdirSync(policy.cacheDir, { recursive: true });
  return {
    policy,
    // Never `deps.exec` here: with the sandbox on, the repository's code runs only in it.
    exec: (deps.sandboxExec ?? sandboxExecutor)(policy),
    env: sandboxEnv(policy, process.env),
    setupDirs: { stageDir: tmpDir, saveDir },
    cleanup: () => {
      rmSync(tmpDir, { recursive: true, force: true });
      rmSync(settingsDir, { recursive: true, force: true });
    },
  };
}

/** `@anthropic-ai/sandbox-runtime`'s command-line entry, next to its library entry. */
export function sandboxRuntimeCli(): string {
  return join(dirname(fileURLToPath(import.meta.resolve('@anthropic-ai/sandbox-runtime'))), 'cli.js');
}

/**
 * Run openCODE's own commands (checks, a reproduction's command, setup) under the policy, through
 * the sandbox runtime: `srt --settings <file> -c <command>`.
 *
 * - The settings file is outside every writable path and explicitly write-denied: a command must
 *   not be able to rewrite the rules the next command runs under.
 * - The runtime exits 0 when its command was killed by a signal, so a wrapper shell runs the
 *   command as a child and writes its status to a file only this call reads; no status file
 *   means the wrapper itself was killed, which is never a pass. (The command could write that
 *   file, but it could as well just exit 0: a repository's tests can always claim to pass.)
 */
export function sandboxExecutor(policy: SandboxPolicy, cli: string = sandboxRuntimeCli()): CommandExecutor {
  const dir = policy.settingsDir ?? real(mkdtempSync(join(tmpdir(), 'opencode-srt-')));
  const settings = join(dir, 'sandbox-settings.json');
  const rendered = srtSettings({ ...policy, denyWrite: [...new Set([...policy.denyWrite, dir])] });
  writeFileSync(settings, JSON.stringify(rendered), { mode: 0o600 });
  chmodSync(settings, 0o600);
  return async (command, opts) => {
    const status = join(policy.tmpDir, `.opencode-status-${randomUUID()}`);
    // The command runs as a child shell, so its own `exec` or EXIT trap can't skip the status.
    const script = 'sh -c "$OPENCODE_COMMAND"\nprintf %s "$?" > "$OPENCODE_STATUS_FILE"';
    const r = await spawnCommand(process.execPath, [cli, '--settings', settings, '-c', script], {
      ...opts,
      env: {
        ...opts.env,
        ...sandboxEnv(policy, opts.env),
        OPENCODE_COMMAND: command,
        OPENCODE_STATUS_FILE: status,
      },
    });
    let written: string | null = null;
    try {
      written = readFileSync(status, 'utf8').trim();
      rmSync(status, { force: true });
    } catch {
      // the shell never got to write it: killed
    }
    if (r.exitCode === 0) {
      const code = written !== null && /^\d+$/.test(written) ? Number(written) : null;
      return { ...r, exitCode: code };
    }
    return r;
  };
}
