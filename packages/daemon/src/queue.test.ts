import { describe, expect, it } from 'vitest';
import { IO_CONCURRENCY, JobQueue } from './queue.js';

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

  it('cancels only the pending jobs of one priority in a group when asked', async () => {
    const q = new JobQueue(1);
    const a = gate('a');
    const running = q.enqueue({ key: 'a', group: 'g', priority: 'background', run: a.run });
    const bg = q.enqueue({ key: 'b', group: 'g', priority: 'background', run: async () => 'b' });
    const user = q.enqueue({ key: 'c', group: 'g', priority: 'user', run: async () => 'c' });
    const other = q.enqueue({ key: 'd', group: 'h', priority: 'background', run: async () => 'd' });
    expect(q.cancelGroup('g', 'paused', 'background')).toBe(1);
    await expect(bg).rejects.toThrow('paused');
    a.release();
    expect(await running).toBe('a'); // running jobs are unaffected
    expect(await user).toBe('c');
    expect(await other).toBe('d');
  });

  it('runs io jobs (polls) in their own lane, never behind busy Claude slots', async () => {
    const q = new JobQueue(2);
    const a = gate('a');
    const b = gate('b');
    void q.enqueue({ key: 'a', group: 'repo:1', priority: 'user', run: a.run });
    void q.enqueue({ key: 'b', group: 'repo:2', priority: 'user', run: b.run });
    // Both Claude slots are taken: another Claude job waits, but a poll runs at once.
    const c = q.enqueue({ key: 'c', group: 'repo:3', priority: 'user', run: async () => 'c' });
    const poll = q.enqueue({
      key: 'poll',
      group: 'poll:1',
      priority: 'background',
      lane: 'io',
      run: async () => 'p',
    });
    expect(await poll).toBe('p');
    expect(q.stats.pending).toBe(1); // c still waits for a Claude slot
    // The io lane has its own limit.
    const io = Array.from({ length: IO_CONCURRENCY + 1 }, (_, i) => gate(`io${i}`));
    io.forEach(
      (g, i) =>
        void q.enqueue({
          key: `io${i}`,
          group: `poll:${i + 10}`,
          priority: 'background',
          lane: 'io',
          run: g.run,
        }),
    );
    await tick();
    expect(q.stats.running).toBe(2 + IO_CONCURRENCY);
    for (const g of io) g.release();
    a.release();
    b.release();
    expect(await c).toBe('c');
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

  it('cancel() aborts the signal of a running job and drops a pending one', async () => {
    const q = new JobQueue(1);
    let seen: AbortSignal | undefined;
    const running = q.enqueue({
      key: 'run:1',
      group: '1',
      priority: 'user',
      run: (signal) => {
        seen = signal;
        // A job that only ends when stopped, as a Claude run does.
        return new Promise((_, rej) => signal.addEventListener('abort', () => rej(new Error('stopped'))));
      },
    });
    const pending = q.enqueue({ key: 'wait:1', group: '1', priority: 'user', run: async () => 'never' });
    await tick();
    expect(seen?.aborted).toBe(false);
    expect(q.cancel(['wait:1'], new Error('Stopped by you'))).toBe(1);
    await expect(pending).rejects.toThrow('Stopped by you');
    expect(q.cancel(['run:1', 'nope'], new Error('Stopped by you'))).toBe(1);
    expect(seen?.aborted).toBe(true);
    await expect(running).rejects.toThrow('stopped');
    expect(q.stats).toMatchObject({ running: 0, pending: 0 });
    expect(q.cancel(['run:1'], new Error('again'))).toBe(0); // nothing left to stop
  });

  it('a job asked for again after it was stopped runs anew, not as the stopped one', async () => {
    const q = new JobQueue(1);
    let finish!: () => void;
    const stopped = q.enqueue({
      key: 'plan:7',
      group: '1',
      priority: 'user',
      // Still exiting after the stop (the CLI takes a moment to die).
      run: (signal) =>
        new Promise((_, rej) =>
          signal.addEventListener('abort', () => (finish = () => rej(new Error('stopped')))),
        ),
    });
    await tick();
    q.cancel(['plan:7'], new Error('Stopped by you'));
    const again = q.enqueue({ key: 'plan:7', group: '1', priority: 'user', run: async () => 'fresh' });
    finish();
    await expect(stopped).rejects.toThrow('stopped');
    await expect(again).resolves.toBe('fresh');
    expect(q.stats).toMatchObject({ running: 0, pending: 0 });
  });

  it("userItems lists the items whose running job is the user's, and a join that makes one theirs is reported", async () => {
    const changes: number[][] = [];
    const q = new JobQueue(2, () => changes.push(q.userItems));
    const bg = gate('x');
    const user = gate('y');
    void q.enqueue({
      key: 'process-plan:3',
      group: 'repo:1',
      priority: 'background',
      itemId: 3,
      run: bg.run,
    });
    void q.enqueue({ key: 'plan:4', group: 'repo:2', priority: 'user', itemId: 4, run: user.run });
    void q.enqueue({ key: 'poll:3', group: 'poll:3', lane: 'io', priority: 'user', run: gate(1).run });
    await tick();
    expect(q.userItems).toEqual([4]); // not a background job's item, nor a poll's repo id
    const before = changes.length;
    void q.enqueue({ key: 'process-plan:3', group: 'repo:1', priority: 'user', itemId: 3, run: bg.run });
    expect(q.userItems).toEqual([3, 4]);
    expect(changes.length).toBe(before + 1); // the join is reported, so clients see it
    void q.enqueue({ key: 'process-plan:3', group: 'repo:1', priority: 'user', itemId: 3, run: bg.run });
    expect(changes.length).toBe(before + 1); // already the user's: nothing changed
    bg.release();
    user.release();
  });

  it('keysFor lists only the jobs tagged with that item', async () => {
    const q = new JobQueue(1);
    const g = gate('x');
    void q.enqueue({ key: 'plan:3', group: 'repo:1', priority: 'user', itemId: 3, run: g.run });
    void q.enqueue({ key: 'poll:3', group: 'poll:3', lane: 'io', priority: 'user', run: async () => 1 });
    void q.enqueue({ key: 'profile:3', group: 'repo:3', priority: 'user', run: async () => 1 });
    expect(q.keysFor(3)).toEqual(['plan:3']);
    expect(q.hasPending(3, 'plan')).toBe(false); // running, not pending
    void q.enqueue({
      key: 'process-plan:3',
      group: 'repo:1',
      priority: 'user',
      itemId: 3,
      run: async () => 1,
    });
    expect(q.hasPending(3, 'process-')).toBe(true);
    g.release();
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
