import { DaemonUnavailableError, RpcError, RpcErrorCode } from '@opencode/core/rpc';
import { describe, expect, it } from 'vitest';
import { describeError } from './errors.js';
import { DaemonControlError } from './daemon.js';
import { UsageError } from './refs.js';

describe('describeError', () => {
  it('hints at a restart for unknown methods and at --force for blocked posts', () => {
    expect(describeError(new RpcError(RpcErrorCode.MethodNotFound, 'Method not found: drafts.post'))).toMatch(
      /opencode daemon restart/,
    );
    expect(
      describeError(
        new RpcError(RpcErrorCode.Conflict, 'may already be on GitHub', { type: 'PostBlockedError' }),
      ),
    ).toMatch(/--force/);
    expect(describeError(new RpcError(RpcErrorCode.Conflict, 'plain', { type: 'ConflictError' }))).toBe(
      'plain',
    );
  });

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

describe('describeError on untrusted text', () => {
  it('shows escapes and carriage returns in messages visibly', () => {
    // Daemon messages can quote Claude or GitHub text, e.g. a failed run's output.
    const msg = describeError(new RpcError(RpcErrorCode.Conflict, 'Claude said: ok\x1b[2K\x1b[1A\rhidden'));
    expect(msg).toBe('Claude said: ok\\u{1b}[2K\\u{1b}[1A\nhidden');
    expect(describeError(new DaemonControlError('The daemon exited: \x1b]0;x\x07'))).not.toContain('\x1b');
  });
});
