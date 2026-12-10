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
import { hostExecutor, spawnCommand, type CommandExecutor } from '../pipeline/checks.js';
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
  return { ok: true };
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

export function prepareSandbox(
  deps: SandboxDeps,
  enabled: boolean,
  at: { worktree: string; repoRoot: string },
): RunSandbox {
  if (!enabled) return { exec: deps.exec ?? hostExecutor, env: {}, cleanup: () => {} };
  const tmpDir = real(mkdtempSync(join(tmpdir(), 'opencode-run-')));
  const policy = sandboxPolicy(deps.config.sandbox, {
    worktree: real(at.worktree),
    repoRoot: real(at.repoRoot),
    tmpDir,
    home: real(homedir()),
    opencodeHome: real(opencodeHome()),
    env: process.env,
  });
  mkdirSync(policy.cacheDir, { recursive: true });
  return {
    policy,
    // Never `deps.exec` here: with the sandbox on, the repository's code runs only in it.
    exec: (deps.sandboxExec ?? sandboxExecutor)(policy),
    env: sandboxEnv(policy),
    cleanup: () => {
      rmSync(tmpDir, { recursive: true, force: true });
      rmSync(settingsDirOf(policy), { recursive: true, force: true });
    },
  };
}

/** `@anthropic-ai/sandbox-runtime`'s command-line entry, next to its library entry. */
export function sandboxRuntimeCli(): string {
  return join(dirname(fileURLToPath(import.meta.resolve('@anthropic-ai/sandbox-runtime'))), 'cli.js');
}

/** Where a run's sandbox settings live: next to its temp folder, never inside anything writable. */
export const settingsDirOf = (p: SandboxPolicy) => `${p.tmpDir}-srt`;

/**
 * Run openCODE's own commands (checks, a reproduction's command, setup) under the policy, through
 * the sandbox runtime: `srt --settings <file> -c <command>`.
 *
 * - The settings file is outside every writable path and explicitly write-denied: a command must
 *   not be able to rewrite the rules the next command runs under.
 * - The runtime exits 0 when its command was killed by a signal, so the command's real status is
 *   written by the shell itself (an EXIT trap) to a file only this call reads; no status file
 *   means the shell died, which is never a pass.
 */
export function sandboxExecutor(policy: SandboxPolicy, cli: string = sandboxRuntimeCli()): CommandExecutor {
  const dir = settingsDirOf(policy);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const settings = join(dir, 'sandbox-settings.json');
  const rendered = srtSettings({ ...policy, denyWrite: [...policy.denyWrite, dir] });
  writeFileSync(settings, JSON.stringify(rendered), { mode: 0o600 });
  chmodSync(settings, 0o600);
  return async (command, opts) => {
    const status = join(policy.tmpDir, `.opencode-status-${randomUUID()}`);
    const script = `trap 'printf %s "$?" > "$OPENCODE_STATUS_FILE"' EXIT\n${command}`;
    const r = await spawnCommand(process.execPath, [cli, '--settings', settings, '-c', script], {
      ...opts,
      env: { ...opts.env, ...sandboxEnv(policy), OPENCODE_STATUS_FILE: status },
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
