import { spawn } from 'node:child_process';
import { z } from 'zod';
import type { ProfileCommands, RepoSettings } from '../db/schema.js';

/**
 * openCODE's own run of a repo's checks (lint, tests) in an implementation's worktree. The result
 * is what the commands actually did (exit codes and output), not what Claude says it saw.
 */

export const CHECK_KINDS = ['lint', 'test'] as const;
export type CheckKind = (typeof CHECK_KINDS)[number];

export const CheckResultSchema = z.object({
  kind: z.enum(CHECK_KINDS),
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
  kind: CheckKind;
  command: string;
  source: 'repo setting' | 'profile';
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

/** Runs one shell command; the seam a sandbox (or a test) replaces. */
export type CommandExecutor = (
  command: string,
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<{ exitCode: number | null; timedOut: boolean; output: string }>;

export const OUTPUT_TAIL = 8 * 1024;
export const CHECK_TIMEOUT_MS = 15 * 60 * 1000;

/** Keep the last `max` bytes of output, starting at a line boundary when one is near. */
export function tail(text: string, max = OUTPUT_TAIL): string {
  if (Buffer.byteLength(text) <= max) return text;
  const cut = Buffer.from(text).subarray(-max).toString('utf8');
  const nl = cut.indexOf('\n');
  return `…\n${nl >= 0 && nl < 200 ? cut.slice(nl + 1) : cut}`;
}

/**
 * Run `sh -c command` on this machine. The process gets its own group, so a timeout stops the
 * whole tree (test runners start children). Output is kept to a bounded tail as it streams.
 */
export const hostExecutor: CommandExecutor = (command, { cwd, env, timeoutMs }) =>
  new Promise((resolve) => {
    let output = '';
    let timedOut = false;
    const append = (chunk: Buffer) => {
      output = tail(output + chunk.toString('utf8'), OUTPUT_TAIL * 2);
    };
    const child = spawn('sh', ['-c', command], {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const kill = (signal: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, signal);
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill('SIGTERM');
      setTimeout(() => kill('SIGKILL'), 5000).unref();
    }, timeoutMs);
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ exitCode: null, timedOut: false, output: `Could not start the command: ${err.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: timedOut ? null : code, timedOut, output });
    });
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
    const r = await exec(c.command, { cwd, env: opts.env, timeoutMs: opts.timeoutMs ?? CHECK_TIMEOUT_MS });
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
