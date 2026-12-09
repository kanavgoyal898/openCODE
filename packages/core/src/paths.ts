import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Root of all openCODE runtime data. Defaults to `~/.opencode`; override with
 * `OPENCODE_HOME` (used by tests and for running multiple isolated instances).
 */
export function opencodeHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.OPENCODE_HOME?.trim() || join(homedir(), '.opencode');
}

export interface OpencodePaths {
  home: string;
  config: string;
  db: string;
  /** Bare mirrors and worktrees: `<repos>/<owner>/<name>`. */
  repos: string;
  /** Rendered plans/drafts: `<out>/<owner>/<name>/<number>/`. */
  out: string;
  socket: string;
  logs: string;
  /** The latest reading of the Claude plan's usage (ADR 0011). */
  claudeUsage: string;
}

export function opencodePaths(home: string = opencodeHome()): OpencodePaths {
  return {
    home,
    config: join(home, 'config.json'),
    db: join(home, 'opencode.db'),
    repos: join(home, 'repos'),
    out: join(home, 'out'),
    socket: join(home, 'opencode.sock'),
    logs: join(home, 'logs'),
    claudeUsage: join(home, 'claude-usage.json'),
  };
}
