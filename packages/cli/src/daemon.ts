import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ConnectionClosedError,
  DaemonUnavailableError,
  RpcClient,
  RpcError,
  RpcErrorCode,
  opencodePaths,
  type OpencodePaths,
} from '@opencode/core/rpc';

/** Starting or stopping the daemon failed (shown to the user as-is). */
export class DaemonControlError extends Error {
  override name = 'DaemonControlError';
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export interface DaemonControlOptions {
  paths?: OpencodePaths;
  env?: NodeJS.ProcessEnv;
  /** Client name for the handshake, e.g. `cli/0.1.0`. */
  client: string;
  /** Path of the daemon entry point (default: `@opencode/daemon/bin`). */
  daemonBin?: string;
  /** How long `start()` waits for the socket. */
  startTimeoutMs?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Starts, stops and connects to the background daemon. */
export class DaemonControl {
  readonly paths: OpencodePaths;
  private readonly env: NodeJS.ProcessEnv;

  constructor(private readonly o: DaemonControlOptions) {
    this.env = o.env ?? process.env;
    this.paths = o.paths ?? opencodePaths(this.env.OPENCODE_HOME?.trim() || undefined);
  }

  /** The daemon entry point (absolute path). */
  get daemonBin(): string {
    return this.o.daemonBin ?? fileURLToPath(import.meta.resolve('@opencode/daemon/bin'));
  }

  get logFile(): string {
    return join(this.paths.logs, 'daemon.log');
  }
  /** stdout/stderr of the detached daemon (startup failures land here). */
  get outFile(): string {
    return join(this.paths.logs, 'daemon.out');
  }

  /** Connect; with `autostart`, start the daemon first if it isn't running. */
  async connect(opts: { autostart?: boolean; onStart?: () => void } = {}): Promise<RpcClient> {
    try {
      return await RpcClient.connect(this.paths.socket, { client: this.o.client });
    } catch (err) {
      if (!(err instanceof DaemonUnavailableError) || !opts.autostart) throw err;
    }
    opts.onStart?.();
    await this.start();
    return RpcClient.connect(this.paths.socket, { client: this.o.client });
  }

  /** Is a daemon answering on the socket? Returns its pid/version if so. */
  async probe(): Promise<{ pid: number; version: string; compatible: boolean } | null> {
    try {
      const c = await RpcClient.connect(this.paths.socket, { client: this.o.client, timeoutMs: 2000 });
      c.close();
      return { pid: c.server.pid, version: c.server.daemonVersion, compatible: true };
    } catch (err) {
      if (err instanceof DaemonUnavailableError || err instanceof ConnectionClosedError) return null;
      // An older/newer daemon (protocol mismatch) is running: report it so stop/restart work.
      const pid = err instanceof RpcError && err.code === RpcErrorCode.Protocol ? err.data?.pid : undefined;
      if (typeof pid === 'number') return { pid, version: 'incompatible', compatible: false };
      throw err;
    }
  }

  /** Spawn the daemon detached and wait until it accepts connections. */
  async start(): Promise<{ pid: number; alreadyRunning: boolean }> {
    const running = await this.probe();
    if (running) return { pid: running.pid, alreadyRunning: true };

    mkdirSync(this.paths.logs, { recursive: true, mode: 0o700 });
    const out = openSync(this.outFile, 'a', 0o600);
    const bin = this.daemonBin;
    const child = spawn(process.execPath, [bin], {
      detached: true,
      stdio: ['ignore', out, out],
      env: { ...this.env, OPENCODE_HOME: this.paths.home },
    });
    closeSync(out);
    let exited: number | null = null;
    child.on('exit', (code) => (exited = code ?? 1));
    child.unref();

    const deadline = Date.now() + (this.o.startTimeoutMs ?? 15_000);
    while (Date.now() < deadline) {
      const up = await this.probe();
      if (up) return { pid: up.pid, alreadyRunning: exited !== null };
      // Our child exited and nobody answers. (If another client won the startup race, our child
      // exits "already running" but the probe above succeeds.)
      if (exited !== null) {
        throw new DaemonControlError(
          `The daemon exited during startup (code ${exited}):\n${this.tail(this.outFile, 5)}`,
        );
      }
      await sleep(150);
    }
    throw new DaemonControlError(
      `The daemon did not start within ${(this.o.startTimeoutMs ?? 15_000) / 1000}s; see ${this.outFile}`,
    );
  }

  /**
   * Ask the daemon to stop (SIGTERM: it finishes running jobs first) and wait until it's gone.
   * Returns false if it wasn't running.
   */
  async stop(opts: { timeoutMs?: number } = {}): Promise<boolean> {
    const running = await this.probe();
    if (!running) return false;
    process.kill(running.pid, 'SIGTERM');
    const deadline = Date.now() + (opts.timeoutMs ?? 120_000);
    while (Date.now() < deadline) {
      if (!pidAlive(running.pid)) return true; // gone (even if it left a stale socket behind)
      if (!existsSync(this.paths.socket) && !(await this.probe())) return true;
      await sleep(200);
    }
    throw new DaemonControlError(
      `The daemon (pid ${running.pid}) is still finishing a job; it will stop when done. ` +
        `Use \`kill -9 ${running.pid}\` to force it.`,
    );
  }

  /** Last `n` lines of a log file ('' if missing). */
  tail(file: string, n: number): string {
    try {
      return readFileSync(file, 'utf8').trimEnd().split('\n').slice(-n).join('\n');
    } catch {
      return '';
    }
  }
}
