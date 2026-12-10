import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { z } from 'zod';
import type { ProfileCommands, RepoSettings } from '../db/schema.js';

/**
 * openCODE's own run of a repo's checks (lint, tests) in an implementation's worktree. The result
 * is what the commands actually did (exit codes and output), not what Claude says it saw.
 */

/** The repo's own checks, from its settings or profile. */
export const CHECK_KINDS = ['lint', 'test'] as const;
export type CheckKind = (typeof CHECK_KINDS)[number];
/** Everything openCODE runs on an implementation: the repo's checks, and a confirmed reproduction's test. */
export const CHECK_RESULT_KINDS = [...CHECK_KINDS, 'reproduction'] as const;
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
