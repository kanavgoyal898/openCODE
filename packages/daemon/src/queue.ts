export type Priority = 'user' | 'background';

export interface JobSpec<T> {
  /** Identical keys are deduplicated: enqueueing a pending/running key returns the same promise. */
  key: string;
  /**
   * Jobs with the same group never run concurrently (we use the repo id: analyses of one repo
   * share its mirror's worktrees, so two at once would reset a worktree under a running Claude).
   */
  group: string;
  priority: Priority;
  /**
   * `claude` (default) jobs share the configured concurrency. `io` jobs (polls: GitHub API only)
   * have their own small limit, so they never wait behind long Claude runs.
   */
  lane?: Lane;
  /** The item the job works on, if any: `keysFor` finds an item's jobs by it, never by key text. */
  itemId?: number;
  /** `signal` aborts when the job is cancelled (`cancel`); the job should stop soon after. */
  run: (signal: AbortSignal) => Promise<T>;
}

export type Lane = 'claude' | 'io';
/** Concurrent `io` jobs (polls of different repos), independent of the Claude concurrency. */
export const IO_CONCURRENCY = 4;

interface Entry {
  spec: JobSpec<unknown>;
  promise: Promise<unknown>;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
  seq: number;
  stop: AbortController;
}

export interface QueueStats {
  running: number;
  pending: number;
  /** Keys of running jobs (for `status`). */
  active: string[];
}

/**
 * In-memory job queue: bounded concurrency, user requests before background work, one running
 * job per group, dedupe by key. (Durability comes from item statuses: on startup the daemon
 * re-enqueues open items still in `new`.)
 */
export class JobQueue {
  private readonly pending: Entry[] = [];
  private readonly running = new Map<string, Entry>();
  private readonly busyGroups = new Set<string>();
  private seq = 0;
  private stopped = false;
  private idleWaiters: (() => void)[] = [];

  constructor(
    private concurrency: number,
    private readonly onChange: (stats: QueueStats) => void = () => {},
  ) {}

  enqueue<T>(spec: JobSpec<T>): Promise<T> {
    // A stopped job still exiting is not joined: asked for again, the job runs anew after it.
    const running = this.running.get(spec.key);
    const existing =
      (running && !running.stop.signal.aborted ? running : undefined) ??
      this.pending.find((e) => e.spec.key === spec.key);
    if (existing) {
      // A user asking for queued background work makes it urgent, and theirs (`userItems`).
      if (spec.priority === 'user' && existing.spec.priority !== 'user') {
        existing.spec.priority = 'user';
        this.onChange(this.stats);
      }
      return existing.promise as Promise<T>;
    }
    if (this.stopped) return Promise.reject(new Error('The daemon is shutting down'));
    let resolve!: (v: unknown) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<unknown>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    this.pending.push({
      spec: spec as JobSpec<unknown>,
      promise,
      resolve,
      reject,
      seq: this.seq++,
      stop: new AbortController(),
    });
    this.pump();
    return promise as Promise<T>;
  }

  /**
   * Items whose running job is the user's (`queue.changed`): a client tells its own job, queued
   * behind another, from one that runs. Background jobs and jobs without an item are left out.
   */
  get userItems(): number[] {
    return [...this.running.values()]
      .filter((e) => e.spec.priority === 'user' && e.spec.itemId !== undefined)
      .map((e) => e.spec.itemId!)
      .sort((a, b) => a - b);
  }

  get stats(): QueueStats {
    return { running: this.running.size, pending: this.pending.length, active: [...this.running.keys()] };
  }

  /** Change the concurrency limit; takes effect immediately for queued work. */
  setConcurrency(n: number): void {
    this.concurrency = Math.max(1, Math.floor(n));
    this.pump();
  }

  /** Reject every pending job of `group`, or only those of `priority` (running ones are unaffected). */
  cancelGroup(group: string, reason: string, priority?: Priority): number {
    let n = 0;
    for (let i = this.pending.length - 1; i >= 0; i--) {
      const e = this.pending[i]!;
      if (e.spec.group !== group || (priority && e.spec.priority !== priority)) continue;
      this.pending.splice(i, 1);
      e.reject(new Error(reason));
      n++;
    }
    if (n) this.onChange(this.stats);
    return n;
  }

  /**
   * Stop the jobs with these keys: a pending one is dropped (rejected with `reason`, so it fails
   * as a stopped running one does), a running one has its signal aborted and settles when it
   * stops. Returns how many were stopped.
   */
  cancel(keys: readonly string[], reason: Error): number {
    let n = 0;
    for (const key of keys) {
      const running = this.running.get(key);
      if (running && !running.stop.signal.aborted) {
        running.stop.abort(reason);
        n++;
        continue;
      }
      // Already stopped and still exiting: a newer request with the key may be waiting.
      const i = this.pending.findIndex((e) => e.spec.key === key);
      if (i < 0) continue;
      this.pending.splice(i, 1)[0]!.reject(reason);
      n++;
    }
    if (n) this.onChange(this.stats);
    return n;
  }

  /** The key of the user's running (not yet stopped) or pending job on the item, if any. */
  userJobOn(itemId: number): string | undefined {
    return [...[...this.running.values()].filter((e) => !e.stop.signal.aborted), ...this.pending].find(
      (e) => e.spec.itemId === itemId && e.spec.priority === 'user',
    )?.spec.key;
  }

  /** Keys of the item's running (not yet stopped) and pending jobs (`jobs.cancel`). */
  keysFor(itemId: number): string[] {
    return [...[...this.running.values()].filter((e) => !e.stop.signal.aborted), ...this.pending]
      .filter((e) => e.spec.itemId === itemId)
      .map((e) => e.spec.key);
  }

  /** Whether a job for the item whose key starts with `prefix` is waiting to run. */
  hasPending(itemId: number, prefix: string): boolean {
    return this.pending.some((e) => e.spec.itemId === itemId && e.spec.key.startsWith(prefix));
  }

  /** Resolves once no job of `group` is running. */
  async groupIdle(group: string): Promise<void> {
    while (this.busyGroups.has(group)) {
      const running = [...this.running.values()].find((e) => e.spec.group === group);
      await running?.promise.catch(() => {});
    }
  }

  /** Stop accepting work, drop pending background jobs, and wait for running ones. */
  async drain(): Promise<void> {
    this.stopped = true;
    for (const e of this.pending.splice(0)) e.reject(new Error('The daemon is shutting down'));
    this.onChange(this.stats);
    if (this.running.size === 0) return;
    await new Promise<void>((r) => this.idleWaiters.push(r));
  }

  private limit(lane: Lane): number {
    return lane === 'io' ? IO_CONCURRENCY : this.concurrency;
  }

  private runningIn(lane: Lane): number {
    let n = 0;
    for (const e of this.running.values()) if ((e.spec.lane ?? 'claude') === lane) n++;
    return n;
  }

  private pump(): void {
    while (!this.stopped) {
      const next = this.pickNext();
      if (!next) break;
      this.pending.splice(this.pending.indexOf(next), 1);
      this.start(next);
    }
    this.onChange(this.stats);
  }

  /**
   * Highest priority first, then FIFO, skipping groups that already have a running job and lanes
   * that are full.
   */
  private pickNext(): Entry | undefined {
    const full = new Set<Lane>((['claude', 'io'] as const).filter((l) => this.runningIn(l) >= this.limit(l)));
    let best: Entry | undefined;
    for (const e of this.pending) {
      if (this.busyGroups.has(e.spec.group) || full.has(e.spec.lane ?? 'claude')) continue;
      if (
        !best ||
        (e.spec.priority === 'user' && best.spec.priority !== 'user') ||
        (e.spec.priority === best.spec.priority && e.seq < best.seq)
      ) {
        best = e;
      }
    }
    return best;
  }

  private start(e: Entry): void {
    this.running.set(e.spec.key, e);
    this.busyGroups.add(e.spec.group);
    void (async () => {
      try {
        e.resolve(await e.spec.run(e.stop.signal));
      } catch (err) {
        e.reject(err);
      } finally {
        // The key may already name a newer job (asked for again after a stop).
        if (this.running.get(e.spec.key) === e) this.running.delete(e.spec.key);
        this.busyGroups.delete(e.spec.group);
        if (this.running.size === 0) for (const w of this.idleWaiters.splice(0)) w();
        this.pump();
      }
    })();
  }
}
