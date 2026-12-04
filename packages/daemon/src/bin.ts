#!/usr/bin/env node
// `opencode-daemon`: runs in the foreground; `opencode daemon start` spawns it detached.
import { startDaemon } from './main.js';

try {
  const daemon = await startDaemon();
  const shutdown = () => {
    void daemon.stop().then(() => process.exit(0));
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
