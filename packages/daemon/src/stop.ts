import { ClaudeRunError, isOwnRestoreCommand, STOPPED_MESSAGE, type CommandExecutor } from '@opencode/core';

/**
 * An executor that refuses to start a command once `signal` aborted (the job was stopped). A
 * command already running finishes. openCODE's own snapshot and restore around a setup step still
 * run: they put back what the setup rewrote, so a stop never leaves its changes in the worktree.
 */
export function stopGuard(exec: CommandExecutor, signal: AbortSignal): CommandExecutor {
  return (command, opts) =>
    signal.aborted && !isOwnRestoreCommand(command)
      ? Promise.reject(new ClaudeRunError(STOPPED_MESSAGE, 'cancelled', 0, null))
      : exec(command, opts);
}
