import { RpcError, RpcErrorCode } from '@opencode/core/rpc';
import { ZodError, z } from 'zod';

/** Core error class name → RPC code. Everything else is an internal error (logged, not shown). */
const CODES: Record<string, number> = {
  NotFoundError: RpcErrorCode.NotFound,
  ConflictError: RpcErrorCode.Conflict,
  PostBlockedError: RpcErrorCode.Conflict,
  ProfileConflictError: RpcErrorCode.Conflict,
  BudgetExceededError: RpcErrorCode.BudgetExceeded,
  // Failures the user can act on: show the message as-is.
  AnalysisError: RpcErrorCode.Failed,
  AnalysisInputError: RpcErrorCode.Failed,
  ImportError: RpcErrorCode.Failed,
  ConfigError: RpcErrorCode.Failed,
  GitHubAuthError: RpcErrorCode.Failed,
  GitHubDataError: RpcErrorCode.Failed,
  ClaudeCliError: RpcErrorCode.Failed,
  ClaudeRunError: RpcErrorCode.Failed,
  CommandError: RpcErrorCode.Failed,
  PostError: RpcErrorCode.Failed,
  ImplementError: RpcErrorCode.Failed,
  InstructionsError: RpcErrorCode.Failed,
  ReproduceError: RpcErrorCode.Failed,
  OpenPrError: RpcErrorCode.Failed,
  WorktreeTamperedError: RpcErrorCode.Failed,
  SandboxUnavailableError: RpcErrorCode.Failed,
  DaemonAlreadyRunningError: RpcErrorCode.Failed,
};

/**
 * Map a handler error to what the client sees: typed core errors keep their message and class
 * name (`data.type`), invalid params list the zod issues, and anything unexpected is reported
 * as an internal error without its stack (which goes to the daemon log instead).
 */
export function mapError(err: unknown): RpcError {
  if (err instanceof RpcError) return err;
  if (err instanceof ZodError) {
    return new RpcError(RpcErrorCode.InvalidParams, `Invalid parameters:\n${z.prettifyError(err)}`, {
      type: 'ZodError',
    });
  }
  if (err instanceof Error) {
    const code = CODES[err.name];
    if (code !== undefined) return new RpcError(code, err.message, { type: err.name });
  }
  return new RpcError(RpcErrorCode.Internal, 'Internal error (see the daemon log)', {
    type: err instanceof Error ? err.name : 'Error',
  });
}
