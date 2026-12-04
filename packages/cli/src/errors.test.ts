import { DaemonUnavailableError, RpcError, RpcErrorCode } from '@opencode/core/rpc';
import { describe, expect, it } from 'vitest';
import { describeError } from './errors.js';
import { DaemonControlError } from './daemon.js';
import { UsageError } from './refs.js';

describe('describeError', () => {
  it('shows actionable messages without stacks', () => {
    expect(describeError(new UsageError('bad ref'))).toBe('bad ref');
    expect(describeError(new DaemonControlError('exited during startup'))).toBe('exited during startup');
    expect(describeError(new DaemonUnavailableError('/s'))).toMatch(/opencode daemon start/);
    expect(describeError(new RpcError(RpcErrorCode.NotFound, 'item 9 not found'))).toBe('item 9 not found');
    expect(describeError(new RpcError(RpcErrorCode.BudgetExceeded, 'Daily budget reached'))).toMatch(
      /budget\.dailyUsd/,
    );
    expect(describeError(new RpcError(RpcErrorCode.Internal, 'Internal error'))).toMatch(/daemon logs/);
    const msg = describeError(new Error('boom'));
    expect(msg).toMatch(/--debug/);
    expect(msg).not.toMatch(/at .*\.js/);
    expect(describeError(new Error('boom'), true)).toMatch(/at /);
  });
});
