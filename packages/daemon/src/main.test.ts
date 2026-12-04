import { existsSync, mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RpcClient } from '@opencode/core/rpc';
import { describe, expect, it } from 'vitest';
import { startDaemon } from './main.js';

describe('startDaemon', () => {
  it('starts with an owner-only home, serves RPC, and cleans up on stop', async () => {
    const home = join(mkdtempSync(join(tmpdir(), 'oc-main-')), 'h');
    const d = await startDaemon({ home, env: { GITHUB_TOKEN: 'test-token' }, notifier: async () => {} });
    try {
      expect(statSync(home).mode & 0o777).toBe(0o700);
      const c = await RpcClient.connect(d.paths.socket, { client: 'test' });
      expect(await c.call('status')).toMatchObject({ repos: 0, pid: process.pid });
      c.close();
    } finally {
      await d.stop();
    }
    expect(existsSync(d.paths.socket)).toBe(false);
    expect(existsSync(`${d.paths.socket}.lock`)).toBe(false);
    await expect(
      startDaemon({ home, env: { GITHUB_TOKEN: 't' } }).then((x) => x.stop()),
    ).resolves.toBeUndefined();
  });
});
