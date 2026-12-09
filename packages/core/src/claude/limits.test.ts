import { describe, expect, it } from 'vitest';
import { mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadClaudeLimits, parseRateLimitEvent, saveClaudeLimits } from './limits.js';

const now = new Date('2026-12-09T07:00:00Z');

describe('parseRateLimitEvent', () => {
  it('reads every window of a real event', () => {
    const l = parseRateLimitEvent(
      {
        type: 'rate_limit_event',
        rate_limit_info: {
          status: 'allowed',
          resetsAt: 1796812200,
          rateLimitType: 'five_hour',
          overageStatus: 'rejected',
          isUsingOverage: false,
          unifiedWindows: {
            five_hour: { utilization: 0.05, resetsAt: 1796812200, status: 'allowed' },
            seven_day: { utilization: 0.49, resetsAt: 1797267600, status: 'allowed' },
          },
        },
      },
      now,
    );
    expect(l).toEqual({
      windows: [
        { name: 'five_hour', usedFraction: 0.05, resetsAt: '2026-12-09T10:30:00.000Z', status: 'allowed' },
        { name: 'seven_day', usedFraction: 0.49, resetsAt: '2026-12-14T17:00:00.000Z', status: 'allowed' },
      ],
      status: 'allowed',
      usingOverage: false,
      observedAt: now.toISOString(),
    });
  });

  it('falls back to the single window older CLIs report, and clamps', () => {
    const l = parseRateLimitEvent({
      type: 'rate_limit_event',
      rate_limit_info: { status: 'allowed_warning', rateLimitType: 'seven_day', utilization: 1.3 },
    });
    expect(l?.windows).toEqual([
      { name: 'seven_day', usedFraction: 1, resetsAt: null, status: 'allowed_warning' },
    ]);
  });

  it('ignores anything else, and never lets odd names reach the terminal', () => {
    expect(parseRateLimitEvent({ type: 'result' })).toBeNull();
    expect(parseRateLimitEvent('garbage')).toBeNull();
    expect(
      parseRateLimitEvent({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } }),
    ).toBeNull();
    const l = parseRateLimitEvent({
      type: 'rate_limit_event',
      rate_limit_info: {
        status: '\u001b[2Jrejected',
        unifiedWindows: {
          '\u001b]8;;evil': { utilization: 0.5 },
          seven_day: { utilization: 'x' },
          five_hour: { utilization: 0.5, status: '\u001b[31m' },
        },
      },
    });
    expect(l?.status).toBe('unknown');
    expect(l?.windows).toEqual([{ name: 'five_hour', usedFraction: 0.5, resetsAt: null, status: 'unknown' }]);
    // A reached limit is worth reporting even with no window details.
    expect(
      parseRateLimitEvent({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } })?.status,
    ).toBe('rejected');
  });
});

describe('saveClaudeLimits / loadClaudeLimits', () => {
  it('round-trips the latest reading in a private file, and never returns a malformed one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'opencode-limits-'));
    const path = join(dir, 'home', 'claude-usage.json');
    expect(loadClaudeLimits(path)).toBeNull();
    const reading = (used: number) => ({
      windows: [
        { name: 'seven_day', usedFraction: used, resetsAt: '2026-12-14T17:00:00.000Z', status: 'allowed' },
      ],
      status: 'allowed',
      usingOverage: false,
      observedAt: now.toISOString(),
    });
    saveClaudeLimits(path, reading(0.1));
    saveClaudeLimits(path, reading(0.4));
    expect(loadClaudeLimits(path)).toEqual(reading(0.4));
    expect(statSync(path).mode & 0o777).toBe(0o600);
    writeFileSync(path, JSON.stringify({ windows: 'nope' }));
    expect(loadClaudeLimits(path)).toBeNull();
    writeFileSync(path, 'not json');
    expect(loadClaudeLimits(path)).toBeNull();
  });

  it('treats a reset time in milliseconds as unknown instead of throwing', () => {
    expect(
      parseRateLimitEvent({
        type: 'rate_limit_event',
        rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.5, resetsAt: 1796812200000 } } },
      })?.windows,
    ).toEqual([{ name: 'five_hour', usedFraction: 0.5, resetsAt: null, status: 'allowed' }]);
  });
});
