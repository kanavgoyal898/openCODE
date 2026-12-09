import { afterEach, describe, expect, it } from 'vitest';
import { startFakeDaemon, type FakeDaemon } from './fake-daemon.js';

let daemon: FakeDaemon | undefined;
let release: () => void = () => {};
afterEach(async () => {
  release();
  await daemon?.stop();
});

describe('fake daemon settle()', () => {
  it('returns once the queue is idle', async () => {
    daemon = await startFakeDaemon();
    await expect(daemon.settle()).resolves.toBeUndefined();
  });

  it('fails instead of returning while a job is still running', async () => {
    daemon = await startFakeDaemon();
    const job = daemon.svc.queue.enqueue({
      key: 'stuck',
      group: 'g',
      priority: 'user',
      run: () => new Promise<void>((r) => (release = r)),
    });
    const t0 = Date.now();
    await expect(daemon.settle(50)).rejects.toThrow(
      'job queue still busy after 50 ms (1 running, 0 pending)',
    );
    expect(Date.now() - t0).toBeGreaterThanOrEqual(50);
    release();
    await job;
  });
});
