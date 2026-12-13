import { restoreCommand } from '@opencode/core';
import { describe, expect, it, vi } from 'vitest';
import { stopGuard } from './stop.js';

const opts = { cwd: '/w', env: {}, timeoutMs: 1000 };
const ok = { exitCode: 0, timedOut: false, output: '' };

describe('stopGuard', () => {
  it('runs commands until the job is stopped, then refuses all but the setup restore', async () => {
    const exec = vi.fn(async () => ok);
    const ctl = new AbortController();
    const guarded = stopGuard(exec, ctl.signal);
    await expect(guarded('npm test', opts)).resolves.toBe(ok);
    ctl.abort();
    await expect(guarded('npm test', opts)).rejects.toMatchObject({ subtype: 'cancelled' });
    // Putting back what a setup step rewrote still happens after a stop.
    const restore = restoreCommand(
      '/tmp/opencode-setup-x/opencode-setup-restore.cjs',
      'restore',
      '/tmp/m.json',
    );
    await expect(guarded(restore, opts)).resolves.toBe(ok);
    // A command that only names the script is still refused.
    await expect(guarded('node x.js # opencode-setup-restore.cjs && npm test', opts)).rejects.toMatchObject({
      subtype: 'cancelled',
    });
    expect(exec.mock.calls.map(([c]) => c)).toEqual(['npm test', restore]);
  });
});
