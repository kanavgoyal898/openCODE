import { describe, expect, it } from 'vitest';
import { JobQueue } from './queue.js';

/** A job that finishes when `release()` is called. */
function gate<T>(value: T) {
  let release!: () => void;
  const done = new Promise<void>((r) => (release = r));
  return { run: async () => (await done, value), release };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('JobQueue', () => {
  it('bounds concurrency and dedupes by key', async () => {
    const q = new JobQueue(2);
    const a = gate('a');
    const b = gate('b');
    const pa = q.enqueue({ key: 'a', group: '1', priority: 'background', run: a.run });
    const pa2 = q.enqueue({ key: 'a', group: '1', priority: 'background', run: async () => 'other' });
    const pb = q.enqueue({ key: 'b', group: '2', priority: 'background', run: b.run });
    const pc = q.enqueue({ key: 'c', group: '3', priority: 'background', run: async () => 'c' });
    expect(pa2).toBe(pa);
    expect(q.stats).toMatchObject({ running: 2, pending: 1 });
    a.release();
    expect(await pa).toBe('a');
    expect(await pc).toBe('c');
    b.release();
    expect(await pb).toBe('b');
    expect(q.stats).toEqual({ running: 0, pending: 0, active: [] });
  });

  it('never runs two jobs of the same group at once', async () => {
    const q = new JobQueue(4);
    const a = gate('a');
    const order: string[] = [];
    const pa = q
      .enqueue({ key: 'a', group: 'repo:1', priority: 'background', run: a.run })
      .then((v) => order.push(v));
    const pb = q
      .enqueue({ key: 'b', group: 'repo:1', priority: 'user', run: async () => 'b' })
      .then((v) => order.push(v));
    const pc = q
      .enqueue({ key: 'c', group: 'repo:2', priority: 'background', run: async () => 'c' })
      .then((v) => order.push(v));
    await pc;
    expect(order).toEqual(['c']); // b waits for its group despite free slots
    a.release();
    await Promise.all([pa, pb]);
    expect(order).toEqual(['c', 'a', 'b']);
  });

  it('runs user jobs before background ones, and a user request upgrades queued work', async () => {
    const q = new JobQueue(1);
    const blocker = gate('x');
    const order: string[] = [];
    const run = (v: string) => async () => (order.push(v), v);
    const p0 = q.enqueue({ key: 'x', group: 'g0', priority: 'background', run: blocker.run });
    const p1 = q.enqueue({ key: 'bg1', group: 'g1', priority: 'background', run: run('bg1') });
    const p2 = q.enqueue({ key: 'bg2', group: 'g2', priority: 'background', run: run('bg2') });
    const p3 = q.enqueue({ key: 'user', group: 'g3', priority: 'user', run: run('user') });
    void q.enqueue({ key: 'bg2', group: 'g2', priority: 'user', run: run('dup') }); // upgrade bg2
    blocker.release();
    await Promise.all([p0, p1, p2, p3]);
    // bg2 was upgraded to user priority and was queued before `user`, so FIFO among user jobs.
    expect(order).toEqual(['bg2', 'user', 'bg1']);
  });

  it('propagates failures and keeps going', async () => {
    const q = new JobQueue(1);
    await expect(
      q.enqueue({ key: 'f', group: 'g', priority: 'user', run: () => Promise.reject(new Error('nope')) }),
    ).rejects.toThrow('nope');
    expect(await q.enqueue({ key: 'ok', group: 'g', priority: 'user', run: async () => 1 })).toBe(1);
  });

  it('drain() rejects pending work, waits for running jobs, and refuses new work', async () => {
    const q = new JobQueue(1);
    const a = gate('a');
    const pa = q.enqueue({ key: 'a', group: 'g', priority: 'user', run: a.run });
    const pb = q.enqueue({ key: 'b', group: 'g', priority: 'user', run: async () => 'b' });
    pb.catch(() => {});
    let drained = false;
    const d = q.drain().then(() => (drained = true));
    await expect(pb).rejects.toThrow(/shutting down/);
    await tick();
    expect(drained).toBe(false);
    a.release();
    await d;
    expect(await pa).toBe('a');
    await expect(q.enqueue({ key: 'c', group: 'g', priority: 'user', run: async () => 1 })).rejects.toThrow(
      /shutting down/,
    );
  });
});
