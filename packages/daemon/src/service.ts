import { existsSync } from 'node:fs';
import {
  addNote,
  ClaudeRunError,
  hostExecutor,
  sandboxExecutor,
  STOPPED_MESSAGE,
  type CommandExecutor,
  loadClaudeLimits,
  saveClaudeLimits,
  type ClaudeLimits,
  type ClaudeRunOptions,
  type ClaudeRunResult,
  BudgetExceededError,
  BudgetLedger,
  budgetStatus,
  MIN_RUN_BUDGET_USD,
  clearAnalysisCache,
  clearItemQueued,
  ConflictError,
  ConfigSchema,
  autoAnalysisFor,
  createRepo,
  deleteAnalysisByUser,
  revertPlanEdit,
  undoRefinement,
  deleteDraft,
  deleteItem,
  acceptNote,
  deleteNote,
  dismissNote,
  repoMemory,
  NOTE_STATUSES,
  deleteProfile,
  deleteRepo,
  discardDraft,
  enrichPullRequest,
  ensureProfile,
  fetchThread,
  fetchCrossReferences,
  fetchLinkedItem,
  mergeLinks,
  parseReferences,
  fetchRepoDetails,
  exportDb,
  findItem,
  findRepo,
  getAnalysis,
  getDraft,
  DRAFT_TYPES,
  getItem,
  countItems,
  latestTriageByItem,
  getProfile,
  getRepo,
  GhIssueSchema,
  importDb,
  ItemListsSchema,
  ListItemsSchema,
  listAnalyses,
  listDrafts,
  similarOpenIssues,
  listItemLists,
  listItems,
  listNotes,
  listQueuedItems,
  listRepos,
  modelFor,
  normalizeIssue,
  parseGitHub,
  planItem,
  planOutdated,
  pollRepo,
  prefilterItem,
  processItem,
  recordEvent,
  refineItem,
  RepoMirror,
  reserveBudget,
  loadConfig,
  saveConfig,
  setRepoPollState,
  spendForItem,
  spendSince,
  startOfLocalDay,
  triageItem,
  updateAnalysisByUser,
  updateDraftBody,
  postDraft,
  implementItem,
  reportProgress,
  reproduceItem,
  currentImplementation,
  implementationChecks,
  recheckImplementation,
  reviewImplementation,
  resolveCheckCommands,
  implementationDiff,
  discardImplementation,
  openPullRequest,
  updateItem,
  UpdateItemSchema,
  updateNote,
  updateProfileByUser,
  updateRepo,
  upsertItem,
  UpdateRepoSchema,
  CreateRepoSchema,
  type AnalysisDeps,
  type Config,
  type Db,
  type ProcessOutcome,
  type Repo,
  type RequestFn,
  runClaude,
  type ThreadComment,
  type ItemReference,
  type LinkedItem,
  type RepoDetails,
  defaultSandboxCheck,
  type SandboxAvailability,
  MAX_INSTRUCTIONS_CHARS,
  sha256,
} from '@opencode/core';
import { z } from 'zod';
import type { Notifier } from './notify.js';
import { stopGuard } from './stop.js';
import { JobQueue, type JobSpec, type Priority } from './queue.js';
import type { Handler } from './rpc/server.js';

export interface DaemonServiceOptions {
  db: Db;
  config: Config;
  /** Where `config.update` persists changes; omitted = in-memory only (tests). */
  configPath?: string;
  /** Where the latest Claude plan usage reading is kept; in memory only without it. */
  claudeUsagePath?: string;
  request: RequestFn;
  reposDir: string;
  version: string;
  /** Clone URL override (tests use `file://` repos). */
  cloneUrl?: (owner: string, name: string) => string;
  /** Tests only: where approved PR branches are pushed (default: github.com). */
  pushUrl?: (owner: string, name: string) => string;
  runner?: typeof runClaude;
  /** Tests: whether this machine can sandbox, and the executor for a sandbox policy. */
  sandboxCheck?: AnalysisDeps['sandboxCheck'];
  sandboxExec?: AnalysisDeps['sandboxExec'];
  notifier?: Notifier;
  log?: (line: string) => void;
  /** Scheduler tick; polls repos whose interval has elapsed. */
  tickMs?: number;
}

/** `status.sandbox`: off; or on, and whether this machine can use it (with the fix if not). */
type SandboxStatus =
  | { enabled: false; available: null }
  | { enabled: true; available: true }
  /** Still being checked. */
  | { enabled: true; available: null }
  | { enabled: true; available: false; reason: string; fix: string };

/** Server-side hooks the service needs (set by `main` once the RPC server exists). */
export interface Emitter {
  notify(method: string, params?: unknown): void;
  /** Connected clients receiving events (e.g. an open dashboard); OS notifications only when there are none. */
  subscriberCount(): number;
}

/** Job kinds `jobs.cancel` leaves alone: stopped halfway, they could leave GitHub or git half done. */
const UNSTOPPABLE = ['open-pr', 'implement-discard'];
const Id = z.number().int().positive();
const RepoRef = z.object({ id: Id }).strict();
const ItemRef = z.object({ itemId: Id }).strict();
/** `checksHash` of the check commands the user was shown (see `repos.checks`). */
const ChecksHash = z.string().regex(/^[0-9a-f]{64}$/);
/**
 * The user's one-off instructions for a run (ADR 0017). Bounded here only against abuse: core
 * checks the real limit on the cleaned text and says how long it was.
 */
const Instructions = z
  .string()
  .max(MAX_INSTRUCTIONS_CHARS * 4)
  .optional();
/** Part of a job key: requests with different instructions never share a job or its result. */
const asked = (instructions: string | undefined) =>
  instructions ? `:${sha256(instructions).slice(0, 16)}` : '';

const GhRepoSchema = z.object({
  name: z.string(),
  owner: z.object({ login: z.string() }),
  default_branch: z.string(),
  archived: z.boolean().optional(),
});

/**
 * The daemon's brain: owns the job queue and poll scheduler, and exposes every store/pipeline
 * operation as an RPC handler with zod-validated params (AGENTS.md §5).
 */
export class DaemonService {
  readonly ledger = new BudgetLedger();
  /**
   * Every Claude run goes through this: it keeps the plan's usage each run reports
   * (`claude.limits`), which `status` and `cost.summary` show as remaining-credit bars.
   */
  private readonly runner = async <T>(opts: ClaudeRunOptions<T>): Promise<ClaudeRunResult<T>> => {
    try {
      const r = await (this.o.runner ?? runClaude)(opts);
      this.keepLimits(r.limits);
      return r;
    } catch (err) {
      if (err instanceof ClaudeRunError) this.keepLimits(err.limits);
      throw err;
    }
  };
  readonly queue: JobQueue;
  readonly startedAt = new Date();
  private config: Config;
  private emitter: Emitter = { notify: () => {}, subscriberCount: () => 0 };
  private timer: NodeJS.Timeout | null = null;
  private stopping = false;
  /** An analysis was stopped by the daily budget; its queued marker is kept for `resumeHeld`. */
  private budgetHeld = false;
  /** The current hold has been logged (reset when work resumes). */
  private budgetLogged = false;
  /** Repos being removed: no new jobs may start for them. */
  private readonly removing = new Set<number>();
  /** Drafts with a GitHub post in flight. */
  private readonly posting = new Set<number>();
  /** Consecutive poll failures per repo, for backoff. */
  private readonly pollFailures = new Map<number, { count: number; at: number }>();
  /**
   * When each repo's last successful poll ran. Usually the same as its `lastPolledAt`, but a
   * catch-up stores where it got to there instead (an earlier time), and the interval still
   * counts from the run. In memory: after a restart, at most one poll comes early.
   */
  private readonly pollRanAt = new Map<number, number>();
  private readonly log: (line: string) => void;
  /**
   * Item conversations fetched for clients, keyed by item, last GitHub activity and size. GitHub
   * bumps an issue's `updated_at` when someone comments, so once the repo is polled a new comment
   * misses the cache; entries also expire, for paused repos and edited comments. Holds the
   * promise, so concurrent requests share one fetch. Memory only, never persisted.
   */
  private readonly threads = new Map<string, { thread: Promise<ThreadComment[]>; at: number }>();
  /** Repository details for the dashboard, per repo id (read-only GitHub data, never stored). */
  private readonly repoDetails = new Map<number, { details: Promise<RepoDetails>; at: number }>();
  private readonly links = new Map<string, { links: Promise<LinkedItem[]>; at: number }>();

  /**
   * The GitHub conversation on an item, held in memory per item, GitHub `updated_at` and size for
   * a few minutes. Concurrent requests share one fetch; a failed fetch is not kept.
   */
  private threadFor(id: number, max: number): Promise<ThreadComment[]> {
    const db = this.o.db;
    const item = getItem(db, id);
    const repo = getRepo(db, item.repoId);
    const key = `${id}:${item.ghUpdatedAt?.getTime() ?? 0}:${max}`;
    const hit = this.threads.get(key);
    if (hit && Date.now() - hit.at < THREAD_CACHE_TTL_MS) return hit.thread;
    const thread = fetchThread(this.o.request, repo.owner, repo.name, item.number, {
      kind: item.kind,
      maxComments: max,
    });
    const entry = { thread, at: Date.now() };
    // Only remove this entry on failure, never a newer fetch stored under the same key meanwhile.
    thread.catch(() => {
      if (this.threads.get(key) === entry) this.threads.delete(key);
    });
    this.threads.delete(key); // re-insert, so eviction order follows fetch time
    this.threads.set(key, entry);
    while (this.threads.size > THREAD_CACHE_SIZE) this.threads.delete(this.threads.keys().next().value!);
    return thread;
  }

  private async fetchLinks(id: number): Promise<LinkedItem[]> {
    const db = this.o.db;
    const item = getItem(db, id);
    const repo = getRepo(db, item.repoId);
    const [mentionedIn, thread] = await Promise.all([
      // The newest 100 events: at most two requests (the first page and the last).
      fetchCrossReferences(this.o.request, repo.owner, repo.name, item.number, 100),
      // The same request as the dashboard's comments, so the two share one fetch. The comments
      // only add references: without them the links still show.
      // An issue without comments has nothing to read there: no request.
      item.kind === 'issue' && !item.commentsCount
        ? Promise.resolve([] as ThreadComment[])
        : this.threadFor(id, LINKS_THREAD_MAX).catch(() => [] as ThreadComment[]),
    ]);
    const refs = new Map<string, ItemReference>();
    for (const text of [item.body, ...thread.map((c) => c.body)])
      for (const r of parseReferences(text, repo.owner, repo.name, item.number)) {
        const k = `${r.owner.toLowerCase()}/${r.name.toLowerCase()}#${r.number}`;
        const had = refs.get(k);
        if (had) had.closes ||= r.closes;
        else refs.set(k, r);
      }
    const same = (r: ItemReference) =>
      r.owner.toLowerCase() === repo.owner.toLowerCase() && r.name.toLowerCase() === repo.name.toLowerCase();
    const mentions: LinkedItem[] = [];
    const remote: ItemReference[] = [];
    for (const r of refs.values()) {
      const local = same(r) ? findItem(db, repo.id, r.number) : undefined;
      if (!local) {
        remote.push(r);
        continue;
      }
      mentions.push({
        repo: `${repo.owner}/${repo.name}`,
        number: local.number,
        kind: local.kind,
        title: local.title,
        state: local.state === 'open' ? 'open' : 'closed',
        merged: local.state === 'merged',
        url: local.htmlUrl ?? `https://github.com/${repo.owner}/${repo.name}/issues/${local.number}`,
        relation: r.closes ? 'closes' : 'mentions',
      });
    }
    // The rest from GitHub, a few at most; one that is gone or private is left out.
    const fetched = await Promise.allSettled(
      remote
        .slice(0, LINKS_FETCH_MAX)
        .map((r) => fetchLinkedItem(this.o.request, r, r.closes ? 'closes' : 'mentions')),
    );
    for (const f of fetched) if (f.status === 'fulfilled') mentions.push(f.value);
    return mergeLinks([...mentionedIn, ...mentions]);
  }

  constructor(private readonly o: DaemonServiceOptions) {
    this.config = o.config;
    this.log = o.log ?? (() => {});
    this.queue = new JobQueue(o.config.analysis.concurrency, (stats) =>
      this.emitter.notify('queue.changed', { ...stats, userItems: this.queue.userItems }),
    );
  }

  setEmitter(e: Emitter): void {
    this.emitter = e;
  }

  // ---------------------------------------------------------------- lifecycle

  /** Start the poll scheduler and resume items left in `new` by a previous run. */
  start(): void {
    // Resume exactly the work the daemon had queued (never items merely tracked or imported).
    for (const item of listQueuedItems(this.o.db)) this.background(this.processJob(item.id, 'background'));
    const tick = () => {
      this.resumeHeld();
      for (const repo of listRepos(this.o.db)) {
        // pollJob throws for a repo being removed, and a throw here is uncaught (setInterval).
        if (repo.settings.paused || this.removing.has(repo.id) || !this.pollDue(repo)) continue;
        this.background(this.pollJob(repo.id, 'background'));
      }
    };
    tick();
    this.timer = setInterval(tick, this.o.tickMs ?? 30_000);
    this.timer.unref();
  }

  /**
   * Analyses stopped by the daily budget keep their queued marker. Once money is available again
   * (the local day rolled over, or the cap was raised), run them. Checked every tick, but only
   * while something is held, so the normal path costs one boolean check.
   */
  resumeHeld(now: Date = new Date()): number {
    if (!this.budgetHeld || this.stopping) return 0;
    const status = budgetStatus(this.o.db, this.config.budget, now, this.ledger);
    if (status.nextRunCapUsd < MIN_RUN_BUDGET_USD) return 0;
    this.budgetHeld = false;
    this.budgetLogged = false;
    let resumed = 0;
    for (const item of listQueuedItems(this.o.db, Number.MAX_SAFE_INTEGER)) {
      try {
        const repo = getRepo(this.o.db, item.repoId);
        // A paused repo spends nothing: its items stay held until it is resumed.
        if (repo.settings.paused || this.removing.has(repo.id)) {
          this.budgetHeld = true;
          continue;
        }
        // With auto off the marker is just cleared: nothing runs, so it isn't counted as resumed.
        if (autoAnalysisFor(repo, this.config) !== 'off') resumed++;
        this.background(this.processJob(item.id, 'background'));
      } catch (err) {
        // Never let one item (e.g. deleted meanwhile) break the tick or strand the others.
        this.budgetHeld = true;
        this.log(
          `budget: could not resume item ${item.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (resumed) this.log(`budget: available again; resuming ${resumed} held analyses`);
    return resumed;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.queue.drain();
  }

  /**
   * Due when the repo's interval has elapsed since the last success (when it ran, even if a
   * catch-up stored an earlier `lastPolledAt`). After failures, back off
   * exponentially from the last attempt (interval × 2^(n-1), capped at 6 h) so a rate-limited
   * or deleted repo isn't hammered every tick.
   */
  pollDue(repo: Repo, now = Date.now()): boolean {
    const interval = (repo.settings.pollIntervalSec ?? this.config.pollIntervalSec) * 1000;
    const failed = this.pollFailures.get(repo.id);
    if (failed) {
      const backoff = Math.min(interval * 2 ** (failed.count - 1), 6 * 3600_000);
      return now - failed.at >= backoff;
    }
    const last = Math.max(repo.lastPolledAt?.getTime() ?? 0, this.pollRanAt.get(repo.id) ?? 0);
    return !last || now - last >= interval;
  }

  /** Background jobs report failures to the log, never as unhandled rejections. */
  private background(p: Promise<unknown>): void {
    p.catch((err: unknown) => {
      if (err instanceof BudgetExceededError) {
        // Many held jobs fail the same way at once: log the hold once, not once per item.
        if (!this.budgetLogged) this.log(`budget: ${err.message} Analyses are held until it resets.`);
        this.budgetLogged = true;
      } else this.log(`job failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    });
  }

  // ---------------------------------------------------------------- jobs

  private get analysisDeps(): AnalysisDeps {
    return {
      db: this.o.db,
      request: this.o.request,
      config: this.config,
      ledger: this.ledger,
      mirrorFor: (r) => this.mirrorFor(r),
      runner: this.runner,
      sandboxCheck: this.o.sandboxCheck,
      sandboxExec: this.o.sandboxExec,
    };
  }

  private sandboxCache?: { at: number; value: SandboxStatus };
  private sandboxProbe?: Promise<SandboxStatus>;

  /**
   * Is the sandbox on, and can this machine use it? Probing runs `claude --version`, and clients
   * poll `status`, so the answer is kept for a few minutes (and dropped when the config changes).
   */
  private async sandboxStatus(): Promise<SandboxStatus> {
    if (!this.config.sandbox.enabled) return { enabled: false, available: null };
    if (this.sandboxCache && Date.now() - this.sandboxCache.at < 5 * 60_000) return this.sandboxCache.value;
    // One probe at a time, shared by every caller meanwhile.
    this.sandboxProbe ??= (async () => {
      try {
        const a = await (this.o.sandboxCheck ?? defaultSandboxCheck)().catch(
          (err: unknown): SandboxAvailability => ({
            ok: false,
            reason: `the sandbox check failed: ${err instanceof Error ? err.message : String(err)}`,
            fix: 'see the daemon log, or run without the sandbox: opencode config set sandbox.enabled off',
          }),
        );
        const value: SandboxStatus = a.ok
          ? { enabled: true, available: true }
          : { enabled: true, available: false, reason: a.reason, fix: a.fix };
        this.sandboxCache = { at: Date.now(), value };
        return value;
      } finally {
        this.sandboxProbe = undefined;
      }
    })();
    // A cold probe can take a while (it starts the sandbox once): status doesn't wait long for it.
    const pending = new Promise<SandboxStatus>((r) =>
      setTimeout(() => r({ enabled: true, available: null }), 2_000).unref(),
    );
    return Promise.race([this.sandboxProbe, pending]);
  }

  mirrorFor(repo: Repo): RepoMirror {
    return new RepoMirror(
      { owner: repo.owner, name: repo.name },
      {
        reposDir: this.o.reposDir,
        url: this.o.cloneUrl?.(repo.owner, repo.name),
        pushUrl: this.o.pushUrl?.(repo.owner, repo.name),
      },
    );
  }

  private assertNotRemoving(repoId: number): void {
    if (this.removing.has(repoId)) throw new ConflictError(`Repo ${repoId} is being removed`);
  }

  pollJob(repoId: number, priority: Priority) {
    this.assertNotRemoving(repoId);
    return this.queue.enqueue({
      key: `poll:${repoId}`,
      // Polls don't touch worktrees, so they don't wait behind a long analysis of the same repo,
      // and use their own lane, so they don't wait for a free Claude slot either.
      group: `poll:${repoId}`,
      lane: 'io',
      priority,
      run: () => this.pollOnce(repoId),
    });
  }

  /**
   * A job on one item. `run` gets the analysis deps bound to the job's stop signal (`jobs.cancel`):
   * stopping kills the Claude run in progress, and no later Claude call or command starts.
   */
  private analysisJob<T>(
    kind: string,
    itemId: number,
    priority: Priority,
    run: (deps: AnalysisDeps) => Promise<T>,
  ) {
    const item = getItem(this.o.db, itemId);
    this.assertNotRemoving(item.repoId);
    const key = `${kind}:${itemId}`;
    // One job the user asked for per item, from any client: `job.progress` names only the item, so
    // a second one's phases would read as the first's. The same request joins it, as before.
    const mine = priority === 'user' ? this.queue.userJobOn(itemId) : undefined;
    if (mine !== undefined && mine !== key) {
      const repo = getRepo(this.o.db, item.repoId);
      const name = /^[a-z]+/.exec(mine)?.[0] ?? 'a job';
      throw new ConflictError(
        `${repo.owner}/${repo.name}#${item.number} already has a job you asked for (${name === 'process' ? 'processing' : name}), running or waiting for its turn. Wait for it to end, or stop it (X in the dashboard).`,
      );
    }
    const spec: JobSpec<T> = {
      key,
      group: `repo:${item.repoId}`,
      priority,
      itemId,
      run: (signal) => {
        // Each phase as it starts (`job.progress`), for the dashboard's status of the item.
        // `user`: read when sent, as a user's request can join background work (and make it theirs).
        const onProgress = (phase: string) =>
          this.emitter.notify('job.progress', { itemId, phase, user: spec.priority === 'user' });
        reportProgress({ onProgress }, 'starting'); // like every phase: a failed notify is ignored
        // The last phase says the job is over, so a client never shows one that has ended.
        // A stop the job handled itself (it keeps what was done and returns) is still a stop.
        return run({ ...this.stoppableDeps(signal), onProgress }).then(
          (r) => (reportProgress({ onProgress }, signal.aborted ? 'stopped' : 'done'), r),
          (err: unknown) => {
            const stopped = signal.aborted || (err instanceof ClaudeRunError && err.subtype === 'cancelled');
            reportProgress({ onProgress }, stopped ? 'stopped' : 'failed');
            throw err;
          },
        );
      },
    };
    return this.queue.enqueue(spec);
  }

  private stoppableDeps(signal: AbortSignal): AnalysisDeps {
    const stopped = () => new ClaudeRunError(STOPPED_MESSAGE, 'cancelled', 0, null);
    const guard = (exec: CommandExecutor) => stopGuard(exec, signal);
    const base = this.analysisDeps;
    return {
      ...base,
      // Refused here once stopped, whatever runner is in use; the runner kills a run in progress.
      runner: (opts) => (signal.aborted ? Promise.reject(stopped()) : this.runner({ ...opts, signal })),
      // The same executors as without a stop signal; they only refuse to start once stopped.
      exec: guard(base.exec ?? hostExecutor),
      sandboxExec: (policy) => guard((base.sandboxExec ?? sandboxExecutor)(policy)),
    };
  }

  /** The repo's `auto` mode for an item's background processing (ADR 0008). */
  private autoFor(itemId: number) {
    return autoAnalysisFor(getRepo(this.o.db, getItem(this.o.db, itemId).repoId), this.config);
  }

  processJob(itemId: number, priority: Priority): Promise<ProcessOutcome> {
    // Background work follows the repo's `auto` setting; a user request runs as asked.
    const auto = priority === 'background' ? this.autoFor(itemId) : 'plan';
    const off = (): ProcessOutcome => {
      clearItemQueued(this.o.db, itemId); // e.g. queued before auto analysis was turned off
      return { action: 'filtered', reason: 'automatic analysis is off' };
    };
    if (auto === 'off') return Promise.resolve(off());
    // A paused repo spends nothing in the background (e.g. work queued before a restart, or by a
    // manual poll): keep the marker, and resumeHeld runs it once the repo is resumed. Checked
    // before queueing, so a user's request for the same item never joins a job that won't run.
    if (priority === 'background' && getRepo(this.o.db, getItem(this.o.db, itemId).repoId).settings.paused) {
      this.budgetHeld = true;
      return Promise.resolve({ action: 'filtered', reason: 'the repo is paused' });
    }
    // `through` is part of the key: a user's request never gets a background triage-only result.
    return this.analysisJob(`process-${auto}`, itemId, priority, async (deps) => {
      // Read again when the job starts: turning auto off stops work still waiting in the queue.
      const through = priority === 'background' ? this.autoFor(itemId) : auto;
      if (through === 'off') return off();
      let outcome: ProcessOutcome;
      try {
        outcome = await processItem(deps, itemId, { through });
      } catch (err) {
        // Out of budget: keep the marker so the work resumes later. Any other failure (e.g. a
        // Claude error, whose cost is already recorded) is not retried automatically.
        if (err instanceof BudgetExceededError) this.budgetHeld = true;
        else this.doneProcessing(itemId);
        throw err;
      }
      this.doneProcessing(itemId);
      this.afterProcess(itemId, outcome);
      return outcome;
    });
  }

  /**
   * Processing of the item ended: clear its marker, unless newer activity queued another job for
   * it (after a stop: a stopped job still exiting isn't joined), whose marker it is. That job waits
   * behind this one (same repo group), so it is pending.
   */
  private doneProcessing(itemId: number): void {
    if (this.queue.hasPending(itemId, 'process-')) return;
    clearItemQueued(this.o.db, itemId);
  }

  /**
   * One poll: import new/updated items. Items already open when the repo was first polled
   * become `backlog` and are not analysed automatically (a big repo's backlog would otherwise
   * spend the whole daily budget); anything that changes afterwards is processed.
   */
  async pollOnce(repoId: number): Promise<{ status: string; imported: number; queued: number }> {
    const db = this.o.db;
    const repo = getRepo(db, repoId);
    const first = repo.lastPolledAt === null;
    try {
      const res = await pollRepo(this.o.request, {
        owner: repo.owner,
        name: repo.name,
        etag: repo.etag,
        lastPolledAt: repo.lastPolledAt,
      });
      if (res.status === 'not-modified') {
        setRepoPollState(db, repoId, { lastPolledAt: res.polledAt });
        this.pollFailures.delete(repoId);
        this.pollRanAt.set(repoId, Date.now());
        return { status: 'not-modified', imported: 0, queued: 0 };
      }
      let imported = 0;
      let queued = 0;
      // With automatic analysis off, nothing is queued: new items are only announced (no Claude).
      const auto = autoAnalysisFor(repo, this.config);
      const announced: { itemId: number; ref: string; title: string }[] = [];
      for (const raw of res.items) {
        // On the first poll PR details are fetched lazily (when analysed) to save API calls. Later,
        // a PR stored with details at the same updated_at hasn't changed (polls re-read some
        // items, a catch-up whole pages): skip its details call and keep the details stored with it.
        const known = first || raw.kind !== 'pr' ? undefined : findItem(db, repoId, raw.number);
        const same = known?.headSha != null && known.ghUpdatedAt?.getTime() === raw.ghUpdatedAt.getTime();
        const n = first
          ? raw
          : same
            ? { ...raw, headSha: known.headSha, isDraft: known.isDraft, state: known.state }
            : await enrichPullRequest(this.o.request, repo.owner, repo.name, raw);
        // First poll: create as `backlog` atomically. Later: mark changed open items as queued in
        // the same write, so the work survives a crash or shutdown before it runs.
        const r = upsertItem(db, repoId, n, first ? { createStatus: 'backlog' } : { queue: auto !== 'off' });
        if (!r.changed) continue;
        imported++;
        if (r.item.queuedAt) {
          queued++;
          this.background(this.processJob(r.item.id, 'background'));
        } else if (!first && r.created && prefilterItem(this.analysisDeps, r.item.id).pass) {
          // The free filters still run (a bot's item is ignored without spending anything).
          announced.push({
            itemId: r.item.id,
            ref: `${repo.owner}/${repo.name}#${n.number}`,
            title: n.title,
          });
        }
        this.emitter.notify('item.changed', { itemId: r.item.id, repoId });
      }
      setRepoPollState(db, repoId, { etag: res.etag, lastPolledAt: res.polledAt });
      this.pollFailures.delete(repoId);
      this.pollRanAt.set(repoId, Date.now());
      if (res.truncated) this.log(`${repo.owner}/${repo.name}: poll truncated at the page cap`);
      this.emitter.notify('repo.polled', { repoId, imported, queued });
      if (announced.length) this.announceNew(repo, announced);
      return { status: 'ok', imported, queued };
    } catch (err) {
      const prev = this.pollFailures.get(repoId);
      this.pollFailures.set(repoId, { count: (prev?.count ?? 0) + 1, at: Date.now() });
      const message = err instanceof Error ? err.message : String(err);
      recordEvent(db, { type: 'poll.failed', repoId, detail: { message } });
      this.emitter.notify('repo.polled', { repoId, error: message });
      throw err;
    }
  }

  /** New items found by a poll while automatic analysis is off: an alert, no Claude. */
  private announceNew(repo: Repo, items: { itemId: number; ref: string; title: string }[]): void {
    this.emitter.notify('item.new', { repoId: repo.id, items });
    if (
      !this.stopping &&
      this.config.notifications.os &&
      this.emitter.subscriberCount() === 0 &&
      this.o.notifier
    ) {
      const shown = items.slice(0, 3).map((i) => `#${i.ref.split('#')[1]} ${i.title}`);
      const more = items.length > 3 ? `\n…and ${items.length - 3} more` : '';
      void this.o.notifier(
        `openCODE · ${items.length} new in ${repo.owner}/${repo.name}`,
        `${shown.join('\n')}${more}`,
      );
    }
  }

  private afterProcess(itemId: number, outcome: ProcessOutcome): void {
    const item = getItem(this.o.db, itemId);
    this.emitter.notify('item.changed', { itemId, repoId: item.repoId });
    if (outcome.action === 'filtered' || !outcome.triage.output.relevant) return;
    const repo = getRepo(this.o.db, item.repoId);
    // A plan the user shaped is kept (ADR 0018): say so, or the alert reads as a fresh plan.
    const planHeld = outcome.action === 'triaged' ? outcome.planHeld : undefined;
    this.emitter.notify('item.analyzed', {
      itemId,
      repoId: repo.id,
      ref: `${repo.owner}/${repo.name}#${item.number}`,
      title: item.title,
      action: outcome.action,
      summary: outcome.triage.output.summary,
      ...(planHeld ? { planHeld } : {}),
    });
    // An open dashboard shows its own alert; fall back to the OS when no client is listening.
    if (
      !this.stopping &&
      this.config.notifications.os &&
      this.emitter.subscriberCount() === 0 &&
      this.o.notifier
    ) {
      void this.o.notifier(
        `openCODE · ${repo.owner}/${repo.name}#${item.number}`,
        `${item.title}\n${outcome.triage.output.summary}${planHeld ? `\n${planHeld}` : ''}`,
      );
    }
  }

  // ---------------------------------------------------------------- handlers

  handlers(): Record<string, Handler> {
    const db = this.o.db;
    const h =
      <S extends z.ZodType>(schema: S, fn: (p: z.output<S>) => unknown): Handler =>
      (params) =>
        fn(schema.parse(params ?? {}));
    const none = z.object({}).strict();
    const changed = (repoId: number) => this.emitter.notify('repo.changed', { repoId });
    /** A user edit to an item's plan, draft or note: tell clients so open views refresh. */
    const touched = <T extends { itemId: number | null; repoId?: number }>(row: T): T => {
      if (row.itemId) {
        const repoId = row.repoId ?? findItemById(row.itemId)?.repoId;
        if (repoId !== undefined) this.emitter.notify('item.changed', { itemId: row.itemId, repoId });
      }
      return row;
    };
    // A note change refreshes its item, or its repo for a repo-wide note.
    const noted = <T extends { itemId: number | null; repoId: number }>(row: T): T => {
      if (row.itemId) return touched(row);
      changed(row.repoId);
      return row;
    };
    const findItemById = (id: number) => {
      try {
        return getItem(db, id);
      } catch {
        return undefined; // deleted meanwhile
      }
    };

    return {
      status: h(none, async () => ({
        version: this.o.version,
        pid: process.pid,
        startedAt: this.startedAt,
        queue: this.queue.stats,
        budget: budgetStatus(db, this.config.budget, new Date(), this.ledger),
        claudeLimits: this.claudeLimits,
        repos: listRepos(db).length,
        sandbox: await this.sandboxStatus(),
      })),

      // ------------------------------------------------------------ config
      'config.get': h(none, () => this.config),
      'config.update': h(z.object({ patch: z.record(z.string(), z.unknown()) }).strict(), ({ patch }) => {
        // Merge into the file as it is now, so edits the user made to it by hand while the daemon
        // runs aren't overwritten (the dashboard saves its pane width often).
        const path = this.o.configPath;
        const base = path && existsSync(path) ? loadConfig(path) : this.config;
        const next = ConfigSchema.parse(deepMerge(base, patch));
        if (this.o.configPath) saveConfig(next, this.o.configPath);
        this.config = next;
        this.sandboxCache = undefined;
        this.queue.setConcurrency(next.analysis.concurrency);
        return next;
      }),

      // ------------------------------------------------------------ repos
      'repos.list': h(none, () => listRepos(db)),
      'repos.get': h(RepoRef, ({ id }) => getRepo(db, id)),
      /** Case-insensitive lookup by name; null when not watched. */
      'repos.find': h(
        z.object({ owner: z.string().min(1), name: z.string().min(1) }).strict(),
        ({ owner, name }) => findRepo(db, owner, name) ?? null,
      ),
      'repos.add': h(CreateRepoSchema.strict(), async (input) => {
        // Verify it exists (and use GitHub's canonical casing) before watching it.
        const res = await this.o.request('GET /repos/{owner}/{repo}', {
          owner: input.owner,
          repo: input.name,
        });
        const gh = parseGitHub(GhRepoSchema, res.data, `${input.owner}/${input.name}`);
        const repo = createRepo(db, { ...input, owner: gh.owner.login, name: gh.name });
        setRepoPollState(db, repo.id, { defaultBranch: gh.default_branch });
        changed(repo.id);
        this.background(this.pollJob(repo.id, 'user'));
        return getRepo(db, repo.id);
      }),
      /** Description, stars, forks, contributors… for the dashboard's details panel (cached). */
      'repos.details': h(RepoRef, ({ id }) => {
        const repo = getRepo(db, id);
        const hit = this.repoDetails.get(id);
        if (hit && Date.now() - hit.at < REPO_DETAILS_TTL_MS) return hit.details;
        const details = fetchRepoDetails(this.o.request, repo.owner, repo.name);
        const entry = { details, at: Date.now() };
        // A failed fetch is not cached; only drop this entry, never a newer one.
        details.catch(() => {
          if (this.repoDetails.get(id) === entry) this.repoDetails.delete(id);
        });
        this.repoDetails.set(id, entry);
        return details;
      }),
      /** The check commands an implementation of this repo will run, and where each comes from. */
      'repos.checks': h(RepoRef, ({ id }) => {
        const repo = getRepo(db, id);
        // What the implement and check confirmations show (and pin with `checksHash`).
        return {
          commands: resolveCheckCommands(repo.settings, getProfile(db, id)?.commands),
          fixRounds: this.analysisDeps.config.implement.fixRounds,
        };
      }),
      'repos.update': h(z.object({ id: Id, patch: UpdateRepoSchema }).strict(), ({ id, patch }) => {
        const was = getRepo(db, id);
        const repo = updateRepo(db, id, patch);
        if (repo.settings.paused && !was.settings.paused) {
          // A paused repo spends nothing: drop its waiting background work. The items keep their
          // queued marker, so resumeHeld runs them once the repo is resumed. A job already running
          // finishes, and what the user asked for still runs.
          for (const group of [`repo:${id}`, `poll:${id}`]) {
            this.queue.cancelGroup(group, 'The repo was paused', 'background');
          }
          this.budgetHeld = true;
        }
        changed(id);
        return repo;
      }),
      'repos.remove': h(
        z.object({ id: Id, purge: z.boolean().default(false) }).strict(),
        async ({ id, purge }) => {
          getRepo(db, id); // NotFoundError before anything else
          // Stop new work, drop queued work, and wait for running jobs (which use the repo's
          // worktrees and rows) before deleting anything.
          this.removing.add(id);
          try {
            for (const group of [`repo:${id}`, `poll:${id}`]) {
              this.queue.cancelGroup(group, 'The repo was removed');
              await this.queue.groupIdle(group);
            }
            const repo = deleteRepo(db, id);
            if (purge) this.mirrorFor(repo).destroy();
            this.pollFailures.delete(id);
            this.pollRanAt.delete(id);
            changed(id);
            return repo;
          } finally {
            this.removing.delete(id);
          }
        },
      ),
      'repos.poll': h(RepoRef, ({ id }) => this.pollJob(id, 'user')),

      // ------------------------------------------------------------ items
      'items.list': h(ListItemsSchema, (q) => listItems(db, q)),
      'items.lists': h(ItemListsSchema, (q) => listItemLists(db, q)),
      'items.find': h(
        z.object({ repoId: Id, number: z.number().int().positive() }).strict(),
        ({ repoId, number }) => findItem(db, repoId, number) ?? null,
      ),
      'items.get': h(z.object({ id: Id }).strict(), ({ id }) => {
        const item = getItem(db, id);
        return {
          item,
          repo: getRepo(db, item.repoId),
          analyses: listAnalyses(db, id),
          drafts: listDrafts(db, { itemId: id }),
          notes: listNotes(db, { repoId: item.repoId, itemId: id }),
          /** Claude's suggested notes for this repo still waiting for the user. */
          suggestedNotes: listNotes(db, { repoId: item.repoId, status: 'suggested' }).length,
          /** Every Claude run for this item, failed and since-deleted ones included. */
          spentUsd: spendForItem(db, id),
          /** The item changed on GitHub after its current plan read it (ADR 0018). */
          planOutdated: planOutdated(db, id),
        };
      }),
      /** The item's conversation on GitHub, newest `max` comments, oldest first (for the dashboard). */
      'items.thread': h(
        z.object({ id: Id, max: z.number().int().min(1).max(100).default(40) }).strict(),
        ({ id, max }) => this.threadFor(id, max),
      ),
      /**
       * Issues and PRs linked to this one: GitHub's cross-references (who mentioned it) and the
       * references in its own description and comments. Read-only, held like the thread.
       */
      'items.links': h(z.object({ id: Id }).strict(), ({ id }) => {
        const item = getItem(db, id);
        const key = `${id}:${item.ghUpdatedAt?.getTime() ?? 0}`;
        const hit = this.links.get(key);
        if (hit && Date.now() - hit.at < THREAD_CACHE_TTL_MS) return hit.links;
        const links = this.fetchLinks(id);
        const entry = { links, at: Date.now() };
        links.catch(() => {
          if (this.links.get(key) === entry) this.links.delete(key);
        });
        this.links.delete(key);
        this.links.set(key, entry);
        while (this.links.size > THREAD_CACHE_SIZE) this.links.delete(this.links.keys().next().value!);
        return links;
      }),
      // Sidebar helpers (new methods, so older clients are unaffected).
      'items.triage': h(z.object({ itemIds: z.array(Id).max(1000) }).strict(), ({ itemIds }) =>
        latestTriageByItem(db, itemIds),
      ),
      'items.counts': h(z.object({ repoId: Id }).strict(), ({ repoId }) => {
        getRepo(db, repoId); // NotFoundError for unknown repos
        // Plus Claude's suggested notes waiting for review (the dashboard's repo badge).
        return {
          ...countItems(db, repoId),
          suggestedNotes: listNotes(db, { repoId, status: 'suggested' }).length,
        };
      }),
      'items.update': h(z.object({ id: Id, patch: UpdateItemSchema }).strict(), ({ id, patch }) => {
        const item = updateItem(db, id, patch);
        this.emitter.notify('item.changed', { itemId: id, repoId: item.repoId });
        return item;
      }),
      'items.delete': h(z.object({ id: Id }).strict(), ({ id }) => deleteItem(db, id)),
      'items.track': h(
        z.object({ repoId: Id, number: z.number().int().positive() }).strict(),
        async ({ repoId, number }) => {
          const repo = getRepo(db, repoId);
          const res = await this.o.request('GET /repos/{owner}/{repo}/issues/{issue_number}', {
            owner: repo.owner,
            repo: repo.name,
            issue_number: number,
          });
          const n = normalizeIssue(
            parseGitHub(GhIssueSchema, res.data, `${repo.owner}/${repo.name}#${number}`),
          );
          const item = upsertItem(
            db,
            repoId,
            await enrichPullRequest(this.o.request, repo.owner, repo.name, n),
          ).item;
          this.emitter.notify('item.changed', { itemId: item.id, repoId });
          return item;
        },
      ),

      // ------------------------------------------------------------ analysis (queued, user priority)
      'analyze.process': h(ItemRef, ({ itemId }) => this.processJob(itemId, 'user')),
      'analyze.triage': h(
        z.object({ itemId: Id, instructions: Instructions }).strict(),
        ({ itemId, instructions }) =>
          this.analysisJob(`triage${asked(instructions)}`, itemId, 'user', async (deps) => {
            const r = await triageItem(deps, itemId, { instructions });
            this.emitter.notify('item.changed', { itemId, repoId: getItem(db, itemId).repoId });
            return r;
          }),
      ),
      'analyze.plan': h(
        z
          .object({ itemId: Id, tier: z.enum(['plan', 'deep']).default('plan'), instructions: Instructions })
          .strict(),
        ({ itemId, tier, instructions }) =>
          this.analysisJob(`plan-${tier}${asked(instructions)}`, itemId, 'user', async (deps) => {
            const r = await planItem(deps, itemId, { tier, instructions });
            this.emitter.notify('item.changed', { itemId, repoId: getItem(db, itemId).repoId });
            return r;
          }),
      ),
      'analyze.refine': h(
        z.object({ itemId: Id, message: z.string().min(1) }).strict(),
        ({ itemId, message }) =>
          this.analysisJob(`refine:${message}`, itemId, 'user', async (deps) => {
            const r = await refineItem(deps, itemId, message);
            this.emitter.notify('item.changed', { itemId, repoId: getItem(db, itemId).repoId });
            return r;
          }),
      ),

      // ------------------------------------------------------------ implementation (approved)
      // Edits code in a dedicated worktree (AGENTS.md §6.2); only ever started by the user.
      'implement.run': h(
        z
          .object({
            itemId: Id,
            tier: z.enum(['plan', 'deep']).default('plan'),
            restart: z.boolean().default(false),
            checksHash: ChecksHash,
            instructions: Instructions,
          })
          .strict(),
        ({ itemId, tier, restart, checksHash, instructions }) =>
          this.analysisJob(`implement${asked(instructions)}`, itemId, 'user', async (deps) => {
            const { repoId } = getItem(db, itemId);
            try {
              return await implementItem(deps, itemId, {
                tier,
                restart,
                checksHash,
                instructions,
              });
            } finally {
              this.emitter.notify('item.changed', { itemId, repoId });
            }
          }),
      ),
      /** Approved: Claude writes and runs a failing test in a throwaway worktree (ADR 0007). */
      'reproduce.run': h(
        z
          .object({
            itemId: Id,
            tier: z.enum(['plan', 'deep']).default('plan'),
            force: z.boolean().default(false),
            checksHash: ChecksHash,
            instructions: Instructions,
          })
          .strict(),
        ({ itemId, tier, force, checksHash, instructions }) =>
          // Tier, force and instructions are part of the key: a request never gets another's result.
          this.analysisJob(
            `reproduce-${tier}${force ? '-force' : ''}${asked(instructions)}`,
            itemId,
            'user',
            async (deps) => {
              const { repoId } = getItem(db, itemId);
              try {
                return await reproduceItem(deps, itemId, {
                  tier,
                  force,
                  checksHash,
                  instructions,
                });
              } finally {
                this.emitter.notify('item.changed', { itemId, repoId });
              }
            },
          ),
      ),
      'implement.get': h(ItemRef, ({ itemId }) => {
        getItem(db, itemId); // NotFoundError for unknown items
        return currentImplementation(this.analysisDeps, itemId);
      }),
      'implement.diff': h(ItemRef, async ({ itemId }) => ({
        diff: await implementationDiff(this.analysisDeps, itemId),
      })),
      // A read-only review of the committed change (cached on the diff: asking again is free).
      'implement.review': h(
        z.object({ itemId: Id, force: z.boolean().default(false), instructions: Instructions }).strict(),
        ({ itemId, force, instructions }) =>
          this.analysisJob(
            `implement-review${force ? '-force' : ''}${asked(instructions)}`,
            itemId,
            'user',
            async (deps) => {
              try {
                return await reviewImplementation(deps, itemId, { force, instructions });
              } finally {
                this.emitter.notify('item.changed', { itemId, repoId: getItem(db, itemId).repoId });
              }
            },
          ),
      ),
      // Re-run the repo's checks on the current implementation: no Claude call, no cost.
      // Exactly what `implement.run`, `implement.check` or (purpose 'reproduce') `reproduce.run` will
      // run for this item: the setup step first, then the repo's checks and a reproduction's test.
      // What the confirmations show and pin with `checksHash`.
      'implement.checks': h(
        z.object({ itemId: Id, purpose: z.enum(['implement', 'check', 'reproduce']) }).strict(),
        ({ itemId, purpose }) => ({
          commands: implementationChecks(this.analysisDeps, itemId, purpose),
          fixRounds: this.analysisDeps.config.implement.fixRounds,
        }),
      ),
      'implement.check': h(
        z.object({ itemId: Id, checksHash: ChecksHash }).strict(),
        ({ itemId, checksHash }) =>
          this.analysisJob('implement-check', itemId, 'user', async (deps) => {
            try {
              return await recheckImplementation(deps, itemId, { checksHash });
            } finally {
              this.emitter.notify('item.changed', { itemId, repoId: getItem(db, itemId).repoId });
            }
          }),
      ),
      'implement.discard': h(ItemRef, ({ itemId }) =>
        this.analysisJob('implement-discard', itemId, 'user', async (deps) => {
          await discardImplementation(deps, itemId);
          this.emitter.notify('item.changed', { itemId, repoId: getItem(db, itemId).repoId });
          return { discarded: true };
        }),
      ),

      // The last approval action: fork if needed, push the implementation, open the PR.
      'pr.open': h(
        z
          .object({
            itemId: Id,
            bodyHash: z.string().regex(/^[0-9a-f]{64}$/),
            draft: z.boolean().default(false),
          })
          .strict(),
        ({ itemId, bodyHash, draft }) => {
          const { repoId } = getItem(db, itemId);
          return this.analysisJob('open-pr', itemId, 'user', async (deps) => {
            try {
              return await openPullRequest(deps, { itemId, bodyHash, draftPr: draft });
            } finally {
              this.emitter.notify('item.changed', { itemId, repoId });
            }
          });
        },
      ),

      // ------------------------------------------------------------ analyses / cache
      'analyses.list': h(ItemRef, ({ itemId }) => listAnalyses(db, itemId)),
      'analyses.get': h(z.object({ id: Id }).strict(), ({ id }) => getAnalysis(db, id)),
      'analyses.update': h(z.object({ id: Id, outputMd: z.string().min(1) }).strict(), ({ id, outputMd }) =>
        touched(updateAnalysisByUser(db, id, outputMd)),
      ),
      // The user's own delete (recorded in events; an implementation is discarded instead).
      'analyses.delete': h(z.object({ id: Id }).strict(), ({ id }) => touched(deleteAnalysisByUser(db, id))),
      /** Undo the latest edit of a plan: its previous text (Claude's, or an earlier edit) is back. */
      'analyses.revert': h(z.object({ id: Id, currentHash: z.string() }).strict(), ({ id, currentHash }) =>
        touched(revertPlanEdit(db, id, currentHash)),
      ),
      /** Undo the latest refinement (`id`, pinned): the version it refined is current again. */
      'analyses.undoRefine': h(z.object({ id: Id }).strict(), ({ id }) => {
        const r = undoRefinement(db, id);
        touched(r.current);
        return r;
      }),
      // Stop the item's Claude work: a running run is killed, queued work dropped. Opening a PR and
      // discarding an implementation can't be stopped halfway.
      'jobs.cancel': h(ItemRef, ({ itemId }) => {
        const item = getItem(db, itemId);
        const keys = this.queue
          .keysFor(itemId)
          .filter((k) => !UNSTOPPABLE.some((kind) => k.startsWith(`${kind}:`)));
        const stopped = this.queue.cancel(keys, new ClaudeRunError(STOPPED_MESSAGE, 'cancelled', 0, null));
        if (!stopped) return { stopped };
        // Stopped background processing stays stopped: without its marker, no restart resumes it.
        if (keys.some((k) => k.startsWith('process-'))) clearItemQueued(db, itemId);
        recordEvent(db, { type: 'job.cancelled', repoId: item.repoId, itemId, detail: { jobs: keys } });
        return { stopped };
      }),
      'cache.clear': h(
        z.union([
          z.object({ itemId: Id, includeUserEdited: z.boolean().optional() }).strict(),
          z.object({ repoId: Id, includeUserEdited: z.boolean().optional() }).strict(),
        ]),
        ({ includeUserEdited, ...scope }) => ({
          deleted: clearAnalysisCache(db, scope, { includeUserEdited }),
        }),
      ),

      // ------------------------------------------------------------ drafts
      'drafts.list': h(
        z
          .object({
            itemId: Id,
            type: z.enum(DRAFT_TYPES),
            status: z.enum(['draft', 'posted', 'discarded']),
          })
          .partial()
          .strict(),
        (q) => listDrafts(db, q),
      ),
      'drafts.get': h(z.object({ id: Id }).strict(), ({ id }) => getDraft(db, id)),
      // `title` is for issue drafts only (ADR 0013).
      'drafts.update': h(
        z.object({ id: Id, body: z.string(), title: z.string().optional() }).strict(),
        ({ id, body, title }) => touched(updateDraftBody(db, id, body, title)),
      ),
      // Open issues that look like a proposed issue, shown before it is filed. Local and free.
      'drafts.duplicates': h(z.object({ id: Id }).strict(), ({ id }) => {
        const d = getDraft(db, id);
        if (d.type !== 'issue' || !d.title) return [];
        return similarOpenIssues(db, getItem(db, d.itemId).repoId, d.title);
      }),
      'drafts.discard': h(z.object({ id: Id }).strict(), ({ id }) => touched(discardDraft(db, id))),
      // The approval action: posts the reviewed draft to GitHub (AGENTS.md §6.1). One post per
      // draft at a time, so a double-click can't post twice.
      'drafts.post': h(
        z
          .object({ id: Id, bodyHash: z.string().regex(/^[0-9a-f]{64}$/), force: z.boolean().default(false) })
          .strict(),
        async ({ id, bodyHash, force }) => {
          if (this.posting.has(id)) throw new ConflictError(`Draft ${id} is already being posted`);
          this.posting.add(id);
          try {
            return await postDraft(db, this.o.request, { draftId: id, bodyHash, force });
          } finally {
            this.posting.delete(id);
            // Refresh clients whatever happened (posted, failed, or posted but not recorded).
            try {
              const item = getItem(db, getDraft(db, id).itemId);
              this.emitter.notify('item.changed', { itemId: item.id, repoId: item.repoId });
            } catch {
              // the draft or item is gone: nothing to refresh
            }
          }
        },
      ),
      'drafts.delete': h(z.object({ id: Id }).strict(), ({ id }) => touched(deleteDraft(db, id))),

      // ------------------------------------------------------------ notes
      'notes.list': h(
        z
          .object({ repoId: Id, itemId: Id.optional(), status: z.enum([...NOTE_STATUSES, 'all']).optional() })
          .strict(),
        (q) => listNotes(db, q),
      ),
      'notes.accept': h(z.object({ id: Id, body: z.string().optional() }).strict(), ({ id, body }) =>
        noted(acceptNote(db, id, body)),
      ),
      'notes.dismiss': h(z.object({ id: Id }).strict(), ({ id }) => noted(dismissNote(db, id))),
      'memory.get': h(z.object({ repoId: Id }).strict(), ({ repoId }) => ({
        profile: getProfile(db, repoId) ?? null,
        notes: repoMemory(db, repoId),
      })),
      'notes.add': h(
        z.object({ repoId: Id, itemId: Id.nullable().optional(), body: z.string() }).strict(),
        (n) => touched(addNote(db, n)),
      ),
      'notes.update': h(z.object({ id: Id, body: z.string() }).strict(), ({ id, body }) =>
        touched(updateNote(db, id, body)),
      ),
      'notes.delete': h(z.object({ id: Id }).strict(), ({ id }) => touched(deleteNote(db, id))),

      // ------------------------------------------------------------ profiles
      'profile.get': h(z.object({ repoId: Id }).strict(), ({ repoId }) => getProfile(db, repoId) ?? null),
      'profile.update': h(
        z.object({ repoId: Id, profileMd: z.string().min(1) }).strict(),
        ({ repoId, profileMd }) => updateProfileByUser(db, repoId, profileMd),
      ),
      'profile.rebuild': h(
        z.object({ repoId: Id, force: z.boolean().default(false) }).strict(),
        ({ repoId, force }) => {
          const repo = getRepo(db, repoId);
          this.assertNotRemoving(repoId);
          return this.queue.enqueue({
            key: `profile:${repoId}`,
            group: `repo:${repoId}`,
            priority: 'user',
            run: () =>
              ensureProfile({
                db,
                mirror: this.mirrorFor(repo),
                repoId,
                model: modelFor(repo, this.config, 'plan'),
                // Only when a build is needed: an up-to-date profile doesn't fail on a spent budget.
                reserve: () => reserveBudget(db, this.ledger, this.config.budget),
                force,
                runner: this.runner,
              }),
          });
        },
      ),
      'profile.delete': h(z.object({ repoId: Id }).strict(), ({ repoId }) => ({
        deleted: deleteProfile(db, repoId),
      })),

      // ------------------------------------------------------------ data & cost
      'db.export': h(z.object({ repoIds: z.array(Id).optional() }).strict(), (o) => exportDb(db, o)),
      'db.import': h(
        z.object({ data: z.unknown(), onConflict: z.enum(['fail', 'skip', 'replace']).optional() }).strict(),
        ({ data, onConflict }) => {
          const summary = importDb(db, data, { onConflict });
          this.emitter.notify('repo.changed', {});
          return summary;
        },
      ),
      'cost.summary': h(none, () => ({
        today: spendSince(db, startOfLocalDay()),
        last7Days: spendSince(db, new Date(startOfLocalDay().getTime() - 6 * 86_400_000)),
        budget: budgetStatus(db, this.config.budget, new Date(), this.ledger),
        claudeLimits: this.claudeLimits,
      })),
    };
  }

  /** The latest reading of the Claude plan's usage (from any run, failed ones included). */
  private claudeLimitsCache: ClaudeLimits | null | undefined;
  get claudeLimits(): ClaudeLimits | null {
    if (this.claudeLimitsCache === undefined)
      this.claudeLimitsCache = this.o.claudeUsagePath ? loadClaudeLimits(this.o.claudeUsagePath) : null;
    return this.claudeLimitsCache;
  }

  keepLimits(limits: ClaudeLimits | undefined) {
    if (!limits) return;
    this.claudeLimitsCache = limits;
    if (!this.o.claudeUsagePath) return;
    try {
      saveClaudeLimits(this.o.claudeUsagePath, limits);
    } catch (err) {
      // Only a display aid: never fail a run over it.
      this.log(`could not save Claude usage: ${(err as Error).message}`);
    }
  }
}

/** How many item conversations the daemon keeps in memory for clients. */
const THREAD_CACHE_SIZE = 200;
/** How long a fetched conversation is reused, even if the item looks unchanged. */
const THREAD_CACHE_TTL_MS = 5 * 60_000;
/** The dashboard's comment count (`THREAD_MAX` there), so links and comments share one fetch. */
const LINKS_THREAD_MAX = 40;
/** At most this many referenced items not in the local store are looked up on GitHub. */
const LINKS_FETCH_MAX = 5;
/** Stars and forks change slowly: ask GitHub at most once an hour per repo. */
const REPO_DETAILS_TTL_MS = 60 * 60_000;

/** Recursive merge of plain objects (arrays and scalars replace). */
function deepMerge(base: unknown, patch: unknown): unknown {
  if (!isPlain(base) || !isPlain(patch)) return patch;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    out[k] = Object.hasOwn(out, k) ? deepMerge(out[k], v) : v;
  }
  return out;
}
const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
