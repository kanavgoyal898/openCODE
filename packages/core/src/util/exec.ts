import { execFile, type ExecFileOptions } from 'node:child_process';

export class CommandError extends Error {
  override name = 'CommandError';
  constructor(
    message: string,
    readonly cmd: string,
    readonly args: readonly string[],
    readonly code: number | string | null,
    readonly stderr: string,
  ) {
    super(message);
  }
}

/**
 * Run a command without a shell (args are never interpolated) and return stdout.
 * Rejects with CommandError carrying stderr on non-zero exit.
 */
export function run(
  cmd: string,
  args: readonly string[],
  opts: ExecFileOptions & { input?: string } = {},
): Promise<string> {
  const { input, ...execOpts } = opts;
  return new Promise((resolve, reject) => {
    const child = execFile(
      cmd,
      args,
      { maxBuffer: 64 * 1024 * 1024, encoding: 'utf8', ...execOpts },
      (err, stdout, stderr) => {
        if (err) {
          const code = (err as NodeJS.ErrnoException & { code?: number | string }).code ?? null;
          reject(
            new CommandError(
              `${cmd} ${args[0] ?? ''} failed (${code}): ${String(stderr).trim() || err.message}`,
              cmd,
              args,
              code,
              String(stderr),
            ),
          );
        } else resolve(String(stdout));
      },
    );
    // Always close stdin so commands that read it never hang waiting for input. If the child
    // exits without reading it, the write fails with EPIPE; the exit status already tells the story.
    child.stdin?.on('error', () => {});
    child.stdin?.end(input ?? '');
  });
}
