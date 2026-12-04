#!/usr/bin/env node
// `opencode-daemon`: runs in the foreground; `opencode daemon start` spawns it detached.
import { startDaemon } from './main.js';

try {
  const daemon = await startDaemon();
  let signals = 0;
  const shutdown = () => {
    // First signal: graceful (lets a running Claude analysis finish). Second: exit now.
    if (++signals > 1) process.exit(130);
    process.stdout.write('Stopping (finishing running jobs; press Ctrl-C again to force)…\n');
    daemon.stop().then(
      () => process.exit(0),
      (err: unknown) => {
        process.stderr.write(`Shutdown failed: ${err instanceof Error ? err.message : String(err)}\n`);
        process.exit(1);
      },
    );
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.stdout.write(`openCODE daemon listening on ${daemon.paths.socket}\n`);
} catch (err) {
  process.stderr.write(
    `openCODE daemon failed to start: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
}
