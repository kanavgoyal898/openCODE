import { appendFileSync, chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  createGitHubClient,
  loadConfig,
  openDb,
  opencodePaths,
  resolveGitHubToken,
  VERSION,
  type OpencodePaths,
} from '@opencode/core';
import { osNotifier, type Notifier } from './notify.js';
import { mapError } from './rpc/errors.js';
import { RpcServer } from './rpc/server.js';
import { DaemonService } from './service.js';

export interface RunningDaemon {
  service: DaemonService;
  server: RpcServer;
  paths: OpencodePaths;
  /** Graceful shutdown: stop polling, finish running jobs, close the socket and DB. */
  stop(): Promise<void>;
}

/** File logger (`~/.opencode/logs/daemon.log`). Tokens are never logged (AGENTS.md §6.6). */
function fileLogger(dir: string): (line: string) => void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, 'daemon.log');
  return (line) => {
    try {
      appendFileSync(file, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
    } catch {
      // logging must never take the daemon down
    }
  };
}

/** Start the daemon: config, DB, GitHub client, service, RPC server. */
export async function startDaemon(
  opts: { home?: string; env?: NodeJS.ProcessEnv; notifier?: Notifier } = {},
): Promise<RunningDaemon> {
  const paths = opencodePaths(opts.home);
  mkdirSync(paths.home, { recursive: true, mode: 0o700 });
  chmodSync(paths.home, 0o700);
  const log = fileLogger(paths.logs);
  const config = loadConfig(paths.config);
  const github = createGitHubClient(await resolveGitHubToken(opts.env));
  const { db, close } = openDb(paths.db);

  const service = new DaemonService({
    db,
    config,
    configPath: paths.config,
    claudeUsagePath: paths.claudeUsage,
    request: github.request,
    reposDir: paths.repos,
    version: VERSION,
    notifier: opts.notifier ?? osNotifier(),
    log,
  });
  const server = new RpcServer(service.handlers(), { daemonVersion: VERSION, mapError, log });
  try {
    await server.listen(paths.socket);
  } catch (err) {
    close();
    throw err;
  }
  service.setEmitter({
    notify: (method, params) => server.notify(method, params),
    subscriberCount: () => server.subscriberCount,
  });
  service.start();
  log(`daemon ${VERSION} started (pid ${process.pid}) on ${paths.socket}`);

  let stopping: Promise<void> | null = null;
  const stop = () =>
    (stopping ??= (async () => {
      log('shutting down');
      // Finish running jobs first, while clients are still connected (so their notifications
      // and results are delivered), then close the socket.
      await service.stop();
      await server.close();
      close();
      log('stopped');
    })());
  return { service, server, paths, stop };
}
