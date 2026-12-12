import {
  ConnectionClosedError,
  DaemonUnavailableError,
  RpcError,
  RpcErrorCode,
  RpcTimeoutError,
} from '@opencode/core/rpc';
import { showDeceptiveChars } from '@opencode/core/rpc';
import { CommanderError } from 'commander';
import { DaemonControlError } from './daemon.js';
import { UsageError } from './refs.js';

/**
 * Turn any error into a short message for the terminal (never a stack trace; AGENTS.md §5).
 * Unexpected errors get a pointer to `--debug` instead. Messages can quote GitHub or Claude text
 * (a failed run's output, the daemon log), so escapes and carriage returns are shown visibly.
 */
export function describeError(err: unknown, debug = false): string {
  return showDeceptiveChars(describe(err, debug).replace(/\r\n?/g, '\n'));
}

function describe(err: unknown, debug: boolean): string {
  if (
    err instanceof UsageError ||
    err instanceof DaemonControlError ||
    err instanceof DaemonUnavailableError ||
    err instanceof ConnectionClosedError
  ) {
    return err.message;
  }
  if (err instanceof RpcTimeoutError) return `${err.message}. The daemon may still be working on it.`;
  if (err instanceof RpcError) {
    switch (err.code) {
      case RpcErrorCode.MethodNotFound:
        // Adding methods is compatible, so an older daemon passes the handshake but lacks them.
        return `${err.message}. The daemon may be older than this CLI: run \`opencode daemon restart\`.`;
      case RpcErrorCode.Conflict:
        return err.data?.type === 'PostBlockedError'
          ? `${err.message}\nIf it is not on GitHub, re-run with --force.`
          : err.message;
      case RpcErrorCode.BudgetExceeded:
        return err.message.startsWith('Daily')
          ? `${err.message}\nRaise it with \`opencode config set budget.dailyUsd <usd>\` (or \`off\` for no daily limit), or wait until tomorrow.`
          : `${err.message}\nRaise \`budget.perRunUsd\` or \`budget.implementRunUsd\` with \`opencode config set\`.`;
      case RpcErrorCode.Internal:
        return `${err.message}${debug ? '' : ' (`opencode daemon logs` shows details)'}`;
      default:
        return err.message;
    }
  }
  if (err instanceof CommanderError) return err.message;
  if (debug && err instanceof Error) return err.stack ?? err.message;
  return `Unexpected error: ${err instanceof Error ? err.message : String(err)} (re-run with --debug for details)`;
}
