import { describe, expect, it } from 'vitest';
import { failedCheckKinds } from './checks.js';

describe('failedCheckKinds', () => {
  it('counts failed checks but never a failed setup step', () => {
    const r = (kind: string, exitCode: number | null) => ({ kind, exitCode });
    expect(failedCheckKinds([r('setup', 1), r('test', 0)])).toEqual([]);
    expect(failedCheckKinds([r('setup', 0), r('lint', 3), r('test', null)])).toEqual(['lint', 'test']);
  });
});
