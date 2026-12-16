import type { z } from 'zod';
import type { SandboxAvailability } from '../sandbox/detect.js';
import type { SandboxPolicy } from '../sandbox/policy.js';
import { reserveBudget, type BudgetLedger } from '../budget.js';
import { computeInputHash, type CacheKeyInput } from '../cache.js';
import { ANALYSIS_SYSTEM_PROMPT } from '../claude/profile-prompt.js';
import {
  buildPlanPrompt,
  buildRefinePrompt,
  buildTriagePrompt,
  PlanOutputSchema,
  renderPlanMd,
  renderReviewMd,
  TriageOutputSchema,
  type ItemContext,
  memoryUsed,
  type MemoryUsed,
  type PlanOutput,
  type ProposedIssue,
  type TriageOutput,
} from '../claude/analysis-prompts.js';
import {
  planReproductionId,
  renderReproductionForPrompt,
  ReproduceRecordSchema,
} from '../claude/reproduce-prompt.js';
import { normalizeInstructions } from '../claude/instructions.js';
import { ClaudeRunError, runClaude, type ClaudeRunResult } from '../claude/runner.js';
import type { RequestFn } from '../github/poller.js';
import { readThread, type ThreadComment } from '../github/thread.js';
import type { NormalizedItem } from '../github/types.js';
import type { AutoAnalysis, Config } from '../config.js';
import type { Db } from '../db/client.js';
import type { RepoMirror } from '../repos/mirror.js';
import {
  findCachedAnalysis,
  latestAnalysisOf,
  saveAnalysis,
  getAnalysis,
  revertAnalysisEdit,
  type Analysis,
  type AnalysisStage,
} from '../store/analyses.js';
import {
  createDraft,
  createProposedIssue,
  discardDraft,
  issueDraftTitles,
  listDrafts,
  type Draft,
} from '../store/drafts.js';
import { ownCommentEvents, ownCommentsStarted, recordEvent } from '../store/events.js';
import { isPlanSeen, type PlanSeen } from '../store/analyses.js';
import { sha256 } from '../util/hash.js';
import { ConflictError } from '../store/errors.js';
import {
  advanceItemStatus,
  getItem,
  SIMILAR_TITLE,
  similarOpenIssues,
  titleSimilarity,
  updateItem,
  type Item,
} from '../store/items.js';
import { keepSuggestions, listNotes, type Note } from '../store/notes.js';
import { getProfile } from '../store/profiles.js';
import { getRepo, type Repo } from '../store/repos.js';
import { applyFilters, resolveFilters } from '../github/filters.js';
import type { CommandExecutor } from './checks.js';
import { ensureProfile } from './profile.js';

export interface AnalysisDeps {
  db: Db;
  /** GitHub request function (Octokit's `request`). */
  request: RequestFn;
  config: Config;
  ledger: BudgetLedger;
  mirrorFor: (repo: Repo) => RepoMirror;
  /** Injected for tests. */
  runner?: typeof runClaude;
  /** Runs check commands (lint, tests) when the sandbox is off; tests inject one. */
  exec?: CommandExecutor;
  /** Can this machine sandbox an approved run? Default: probe the OS and Claude Code (tests inject). */
  sandboxCheck?: () => Promise<SandboxAvailability>;
  /** The executor for a sandbox policy. Default: the sandbox runtime (tests inject). */
  sandboxExec?: (policy: SandboxPolicy) => CommandExecutor;
  /** Told each phase of a run as it starts, in words for the user ("running the checks"). */
  onProgress?: (phase: string) => void;
}

/**
 * Tell `deps.onProgress` a phase has started. Only for display: a listener that throws (a client
 * gone) never fails the run, nor leaves a budget reservation held.
 */
export function reportProgress(deps: Pick<AnalysisDeps, 'onProgress'>, phase: string): void {
  try {
    deps.onProgress?.(phase);
  } catch {
    // Nothing to do: the run goes on without it.
  }
}

export type ModelTier = 'triage' | 'plan' | 'deep';

export interface AnalysisResult<T> {
  analysis: Analysis;
  output: T;
  /** True when served from the cache (no Claude call, $0). */
  cached: boolean;
  costUsd: number;
  /**
   * A cached result that is not the newest of its kind: the newer one's id. Clients show the
   * newest as the item's triage or plan, and implement follows the newest plan (ADR 0017).
   */
  supersededBy?: number;
}

/** `supersededBy` for a cached `hit`: the newest of `stages`, when that is another analysis. */
function supersededBy(deps: AnalysisDeps, hit: Analysis, stages: AnalysisStage[]) {
  const newest = latestAnalysisOf(deps.db, hit.itemId, stages);
  return newest && newest.id !== hit.id ? { supersededBy: newest.id } : {};
}

export class AnalysisError extends Error {
  override name = 'AnalysisError';
}

/** Model for a tier: per-repo override, else the global config. */
export function modelFor(repo: Repo, config: Config, tier: ModelTier): string {
  return repo.settings.models?.[tier] ?? config.models[tier];
}

// ------------------------------------------------------------------ context

interface Prepared {
  repo: Repo;
  item: Item;
  mirror: RepoMirror;
  ctx: ItemContext;
  comments: ThreadComment[];
  /** Commit to check out for the run. */
  rev: string;
  /** Worktree label. */
  label: string;
  keyBase: Omit<CacheKeyInput, 'stage' | 'model' | 'extra'>;
  /** Issues only: the latest readable reproduction, for plan and refine prompts (not triage). */
  reproduction: { id: number; md: string } | null;
  /** The profile revision and active notes the prompt includes. */
  memory: MemoryUsed;
  /** What the run reads of the item (`readSeen`). */
  seen: PlanSeen;
}

/** Bump when the plan or refine prompt or `PlanOutputSchema` changes (part of their cache key). */
const PLAN_PROMPT_VERSION = 4;

/** What a plan or refinement saves besides Claude's output: the reproduction it was given. */
export interface PlanProvenance {
  reproductionId?: number;
  /** What the run was given from the repo's memory. */
  memory?: MemoryUsed;
  /**
   * The worktree label the run's Claude session was made in: Claude Code finds a session by its
   * folder, so a refinement resumes it there. Missing on plans from before PRs shared `wt/pr`.
   */
  worktree?: string;
  /** PRs: the head the run saw. A refinement after a new push is given the current change. */
  prHead?: string;
  /** The contributor's one-off instructions the plan was made with (ADR 0017). */
  instructions?: string;
  /** What the run saw of the item (`planContext`): unchanged, automatic work keeps this version. */
  contextHash?: string;
  /** The item as the run read it (`readSeen`), for `planOutdated`. Missing on older plans. */
  seen?: PlanSeen;
}

/**
 * Where a stored plan's session was made: older PR plans ran in a worktree of their own. Only this
 * item's analysis worktrees are accepted: a stored output (a restored backup, say) can't point a
 * reset at an implementation worktree.
 */
function sessionWorktree(output: unknown, item: Item, label: string): string {
  const legacy = item.kind === 'pr' ? `pr-${item.number}` : label;
  const w = (output as { worktree?: unknown } | null)?.worktree;
  return w === label || w === legacy ? w : legacy;
}

/** The worktree each PR had before all PRs shared `wt/pr`. */
const LEGACY_PR_WORKTREE = /^pr-\d+$/;

function latestReproductionFor(db: Db, item: Item): Prepared['reproduction'] {
  if (item.kind !== 'issue') return null;
  // The newest one this version can read: one written by a newer openCODE doesn't hide older ones.
  for (
    let a = latestAnalysisOf(db, item.id, ['reproduce']);
    a;
    a = latestAnalysisOf(db, item.id, ['reproduce'], a.id)
  ) {
    const r = ReproduceRecordSchema.safeParse(a.output);
    if (r.success) return { id: a.id, md: renderReproductionForPrompt(r.data) };
  }
  return null;
}

async function prepare(deps: AnalysisDeps, itemId: number) {
  const item = getItem(deps.db, itemId);
  const repo = getRepo(deps.db, item.repoId);
  const mirror = deps.mirrorFor(repo);
  // Fetch (throttled) so analyses never run against a stale snapshot of the default branch.
  const defaultBranch = await mirror.freshen();

  // The repo profile is the cached context every prompt builds on; build it once if missing.
  // Done before ANY stage so cache keys (which include the profile) are stable from the start.
  let profile = getProfile(deps.db, repo.id);
  if (!profile) {
    reportProgress(deps, 'building the repo profile');
    profile = (
      await ensureProfile({
        db: deps.db,
        mirror,
        repoId: repo.id,
        model: modelFor(repo, deps.config, 'plan'),
        reserve: () => reserveBudget(deps.db, deps.ledger, deps.config.budget),
        runner: deps.runner,
      })
    ).profile;
  }

  const thread = await readThread(deps.request, repo.owner, repo.name, item.number, { kind: item.kind });
  const comments = thread.comments;
  // The user's own comments started so far (`draft.posting`, recorded before each is sent), taken
  // after the read: any of theirs in what this run read started before it, so `planOutdated`
  // never allows for one twice. One that failed or landed later reads as a change: a false
  // warning, never a missed one.
  const ownComments = ownCommentsStarted(deps.db, item.id);
  const activeNotes = listNotes(deps.db, { repoId: repo.id, itemId: item.id });
  const notes = activeNotes.map((n) => n.body);

  let rev = await mirror.resolve(defaultBranch);
  let label = 'analysis';
  let pr: ItemContext['pr'];
  let headSha = item.headSha;
  if (item.kind === 'pr') {
    headSha = await mirror.fetchPullHead(item.number);
    const baseSha = await mirror.mergeBase(rev, headSha);
    pr = { baseSha, diffStat: await mirror.diffStat(baseSha, headSha) };
    rev = headSha;
    // One worktree for all PRs: a repo's jobs never overlap and every run resets it to its own
    // head, while a worktree per PR would keep a full checkout for each PR ever analysed.
    label = 'pr';
    // Drop the checkouts PRs had before they shared one (inside this repo's job, so none is in use).
    // Best effort: one that can't be removed must not stop analysis; the next PR job tries again.
    await mirror.removeWorktrees(LEGACY_PR_WORKTREE).catch(() => {});
  }

  const seen = readSeen(item, headSha, thread.issueComments, ownComments, comments);

  const ctx: ItemContext = {
    owner: repo.owner,
    name: repo.name,
    item: {
      number: item.number,
      kind: item.kind,
      title: item.title,
      body: item.body,
      author: item.author,
      labels: item.labels,
      state: item.state,
    },
    comments,
    profileMd: profile?.profileMd ?? null,
    notes,
    pr,
  };
  const prepared: Prepared = {
    seen,
    reproduction: latestReproductionFor(deps.db, item),
    repo,
    item,
    mirror,
    ctx,
    comments,
    rev,
    label,
    keyBase: {
      item: { title: item.title, bodyHash: item.bodyHash, labels: item.labels, state: item.state, headSha },
      comments: comments.map((c) => ({ key: c.key, updatedAt: c.updatedAt })),
      profile: profile ? { commitSha: profile.commitSha, revision: profile.revision } : null,
      notes,
    },
    memory: { profileRevision: profile?.revision ?? null, noteIds: activeNotes.map((n) => n.id) },
  };
  return prepared;
}

// ------------------------------------------------------------------ run + record

async function runStage<T>(
  deps: AnalysisDeps,
  p: Prepared,
  args: {
    stage: AnalysisStage;
    model: string;
    prompt: string;
    schema: z.ZodType<T>;
    inputHash: string;
    resumeSessionId?: string;
    render?: (out: T) => string | null;
    /** Stored with Claude's output (e.g. which reproduction a plan was given). */
    extraOutput?: Record<string, unknown>;
  },
): Promise<AnalysisResult<T>> {
  const reservation = reserveBudget(deps.db, deps.ledger, deps.config.budget);
  reportProgress(deps, 'Claude is working');
  try {
    const cwd = await p.mirror.worktree(p.label, p.rev);
    let result: ClaudeRunResult<T>;
    try {
      result = await (deps.runner ?? runClaude)({
        prompt: args.prompt,
        cwd,
        model: args.model,
        schema: args.schema,
        appendSystemPrompt: ANALYSIS_SYSTEM_PROMPT,
        resumeSessionId: args.resumeSessionId,
        maxBudgetUsd: reservation.nextRunCapUsd,
      });
    } catch (err) {
      if (err instanceof ClaudeRunError) {
        recordEvent(deps.db, {
          type: 'claude.run_failed',
          repoId: p.repo.id,
          itemId: p.item.id,
          costUsd: err.costUsd,
          detail: { stage: args.stage, model: args.model, subtype: err.subtype },
        });
      }
      throw err;
    }
    const output = (
      args.extraOutput ? { ...(result.data as object), ...args.extraOutput } : result.data
    ) as T;
    const spent = (detail: Record<string, unknown>) =>
      recordEvent(deps.db, {
        type: 'claude.run',
        repoId: p.repo.id,
        itemId: p.item.id,
        costUsd: result.costUsd,
        detail: { stage: args.stage, model: args.model, turns: result.numTurns, ...detail },
      });
    let analysis: ReturnType<typeof saveAnalysis>;
    try {
      analysis = saveAnalysis(deps.db, {
        itemId: p.item.id,
        stage: args.stage,
        inputHash: args.inputHash,
        model: args.model,
        output,
        outputMd: args.render?.(output) ?? null,
        claudeSessionId: result.sessionId,
        costUsd: result.costUsd,
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
      });
    } catch (err) {
      // Claude was paid even if its result can't be kept (e.g. the item was deleted meanwhile).
      spent({ saved: false });
      throw err;
    }
    spent({ analysisId: analysis.id });
    return { analysis, output, cached: false, costUsd: result.costUsd };
  } finally {
    // Released only after the cost is in `events`, so the ledger never double-frees budget.
    reservation.release();
  }
}

function fromCache<T>(analysis: Analysis): AnalysisResult<T> {
  return { analysis, output: analysis.output as T, cached: true, costUsd: 0 };
}

// ------------------------------------------------------------------ drafts

/**
 * Store the plan's comment/review drafts. A user-edited open draft of a type is kept as-is.
 * Untouched open drafts are superseded (discarded): by the new draft, or with none when the new
 * plan no longer wants one (e.g. "already fixed"), so a stale draft can't be posted by mistake.
 */
function syncDrafts(deps: AnalysisDeps, itemId: number, analysisId: number, plan: PlanOutput): Draft[] {
  const wanted: { type: 'comment' | 'review'; body: string | null }[] = [
    { type: 'comment', body: plan.commentDraft },
    { type: 'review', body: plan.reviewDraft ? renderReviewMd(plan.reviewDraft) : null },
  ];
  const out: Draft[] = [];
  for (const w of wanted) {
    const open = listDrafts(deps.db, { itemId, type: w.type, status: 'draft' });
    if (open.some((d) => d.userEdited)) continue;
    for (const d of open) discardDraft(deps.db, d.id);
    if (w.body?.trim()) out.push(createDraft(deps.db, { itemId, analysisId, type: w.type, body: w.body }));
  }
  out.push(...keepProposedIssues(deps, itemId, analysisId, plan.proposedIssues ?? []));
  return out;
}

/** Most issue drafts one run adds, and the longest title and body kept (ADR 0013). */
export const PROPOSED_ISSUES_PER_RUN = 2;
const PROPOSED_TITLE_MAX = 120;
const PROPOSED_BODY_MAX = 8000;

/**
 * Store the plan's proposed issues as issue drafts for the user to file or discard. Unlike
 * comment drafts they are never superseded: each is about other code, so it stays until the user
 * decides. A proposal is skipped when its title is like any issue proposed in the repo before (so
 * a discarded one never comes back, even once deleted) or any open issue on GitHub.
 */
function keepProposedIssues(
  deps: AnalysisDeps,
  itemId: number,
  analysisId: number,
  proposals: readonly ProposedIssue[],
): Draft[] {
  const repoId = getItem(deps.db, itemId).repoId;
  const known = issueDraftTitles(deps.db, repoId);
  const out: Draft[] = [];
  for (const p of proposals.slice(0, PROPOSED_ISSUES_PER_RUN)) {
    const title = p.title.replace(/\s+/g, ' ').trim().slice(0, PROPOSED_TITLE_MAX);
    const body = p.body.trim().slice(0, PROPOSED_BODY_MAX);
    if (!title || !body) continue;
    if (known.some((t) => titleSimilarity(t, title) >= SIMILAR_TITLE)) continue;
    if (similarOpenIssues(deps.db, repoId, title, 1).length) continue;
    known.push(title);
    out.push(createProposedIssue(deps.db, { itemId, analysisId, title, body }));
  }
  return out;
}

/**
 * Advance through the automatic states only (new → triaged → analyzed), checked against the
 * status in the DB at write time, so a status the user set during a long run is never overwritten.
 */
function advanceStatus(deps: AnalysisDeps, item: Item, to: 'triaged' | 'analyzed'): void {
  advanceItemStatus(
    deps.db,
    item.id,
    to === 'triaged' ? ['backlog', 'new'] : ['backlog', 'new', 'triaged'],
    to,
  );
}

// ------------------------------------------------------------------ public API

/** The contributor's one-off instructions for a run (ADR 0017). */
export interface RunInstructions {
  instructions?: string;
}

/**
 * Automatic processing only: when the item is unchanged since the latest result of the stage
 * (the same `contextHash`), that result answers, whoever made it (plain, with instructions,
 * refined). Without it, a plain request would miss the cache after a steered run, pay, and
 * replace the user's result as the one later steps follow.
 */
interface KeepCurrent {
  keepCurrent?: boolean;
}

/**
 * The item's text a plan's prompt and cache key read from GitHub (title, body, labels, state), as
 * the poller stored it: no network, so a client can ask cheaply. Assignees, milestones and the
 * like move GitHub's update time but not this.
 */
export function itemSeen(i: Pick<Item, 'title' | 'body' | 'labels' | 'state'>): string {
  return sha256(JSON.stringify([i.title, i.body, [...i.labels].sort(), i.state]));
}

/**
 * What a run read of the item, for `planOutdated`: its text, the heads and the issue-comment
 * counts as the stored row had them and as the run read them live (the count only when
 * `readThread` read that list whole). `own`: how many comments the user had started posting from
 * openCODE by then.
 */
export function readSeen(
  item: Pick<Item, 'title' | 'body' | 'labels' | 'state' | 'headSha' | 'commentsCount'>,
  headSha: string | null,
  issueComments: number | null,
  own: number,
  comments: readonly Pick<ThreadComment, 'createdAt' | 'updatedAt'>[] = [],
): PlanSeen {
  // The newest comment time it read, by GitHub's clock: a refinement is given every comment from
  // then on, so one that landed while this run went on is never counted as read unseen.
  const times = comments
    .flatMap((c) => [Date.parse(c.createdAt), Date.parse(c.updatedAt)])
    .filter(Number.isFinite);
  return {
    texts: [itemSeen(item)],
    heads: [...new Set([item.headSha ?? null, headSha])],
    counts: [...new Set([item.commentsCount, issueComments ?? item.commentsCount])],
    own,
    readUpTo: times.length ? Math.max(...times) : null,
  };
}

/**
 * What a refinement read: its prompt carries new comments and a moved head, never the item's
 * changed text, so it keeps the text its base plan read. Unknown if the base's is.
 */
function refinedSeen(base: unknown, p: Prepared): PlanSeen | undefined {
  if (!isPlanSeen(base)) return undefined;
  return { ...p.seen, texts: base.texts, heads: [...new Set([...base.heads, ...p.seen.heads])] };
}

/**
 * Whether the item changed on GitHub after its current plan or refinement read it (`items.get`):
 * its fields match neither version the run read, or its comment count is none the run read plus
 * the user's own comments posted from openCODE since. A plan from before `seen` is unknown: false.
 */
export function planOutdated(db: Db, itemId: number): boolean {
  const seen = (latestAnalysisOf(db, itemId, ['refine', 'plan'])?.output as PlanProvenance | null)?.seen;
  if (!isPlanSeen(seen)) return false;
  const item = getItem(db, itemId);
  if (!seen.texts.includes(itemSeen(item)) || !seen.heads.includes(item.headSha ?? null)) return true;
  // Own comments posted since, whether or not a poll has counted them yet.
  const mine = Math.max(0, ownCommentEvents(db, itemId, 'draft.posted') - seen.own);
  for (const c of seen.counts) if (item.commentsCount >= c && item.commentsCount <= c + mine) return false;
  return true;
}

/** What a triage saw of the item: its text, comments, profile and notes (not the model). */
const triageContext = (p: Prepared) => computeInputHash({ ...p.keyBase, stage: 'context:triage', model: '' });

/** What a plan or refinement saw: as triage, plus the prompt version and the reproduction. */
const planContext = (p: Prepared) =>
  computeInputHash({
    ...p.keyBase,
    stage: 'context:plan',
    model: '',
    extra: `v${PLAN_PROMPT_VERSION}\nreproduction:${p.reproduction?.id ?? 'none'}`,
  });

/** The latest of `stages` when it saw exactly `context` (older rows have no `contextHash`). */
function latestWithContext(deps: AnalysisDeps, itemId: number, stages: AnalysisStage[], context: string) {
  const latest = latestAnalysisOf(deps.db, itemId, stages);
  return (latest?.output as { contextHash?: unknown } | null)?.contextHash === context ? latest : undefined;
}

/** Quick, cheap triage (Haiku by default). Cached by input hash. */
export async function triageItem(
  deps: AnalysisDeps,
  itemId: number,
  opts: RunInstructions & KeepCurrent = {},
): Promise<AnalysisResult<TriageOutput>> {
  // Checked before any work, so text that can't be used costs nothing.
  const instructions = normalizeInstructions(opts.instructions);
  const p = await prepare(deps, itemId);
  const model = modelFor(p.repo, deps.config, 'triage');
  const inputHash = computeInputHash({ ...p.keyBase, stage: 'triage', model, instructions });
  const contextHash = triageContext(p);
  if (opts.keepCurrent) {
    const kept = latestWithContext(deps, p.item.id, ['triage'], contextHash);
    const parsed = kept && TriageOutputSchema.safeParse(kept.output); // stored output (AGENTS.md §5)
    if (kept && parsed?.success) {
      advanceStatus(deps, p.item, 'triaged'); // as a cache hit does
      return { analysis: kept, output: parsed.data, cached: true, costUsd: 0 };
    }
  }
  const hit = findCachedAnalysis(deps.db, p.item.id, 'triage', inputHash);
  const res = hit
    ? { ...fromCache<TriageOutput>(hit), ...supersededBy(deps, hit, ['triage']) }
    : await runStage(deps, p, {
        stage: 'triage',
        model,
        prompt: buildTriagePrompt(p.ctx, instructions),
        schema: TriageOutputSchema,
        inputHash,
        extraOutput: { contextHash, ...(instructions ? { instructions } : {}) },
      });
  advanceStatus(deps, p.item, 'triaged');
  return res;
}

export interface PlanResult extends AnalysisResult<PlanOutput> {
  drafts: Draft[];
  /** Notes Claude suggested in this run, waiting for the user (none from the cache). */
  suggestions?: Note[];
}

/**
 * A PR plan's context with the change itself (ADR 0016: analysis runs have no Bash to run git).
 * Built only when a plan will call Claude, never for triage or a cached plan. `rev` is the head.
 */
async function withPrChange(p: Prepared): Promise<ItemContext> {
  if (!p.ctx.pr) return p.ctx;
  const { baseSha } = p.ctx.pr;
  const [diff, files] = await Promise.all([
    p.mirror.diffForPrompt(baseSha, p.rev),
    p.mirror.changedFiles(baseSha, p.rev),
  ]);
  return { ...p.ctx, pr: { ...p.ctx.pr, change: { diff, files } } };
}

const planAt = (p: Prepared, analysisId: number) => ({ repoId: p.repo.id, itemId: p.item.id, analysisId });

/** Full plan of action (Sonnet by default; `tier: 'deep'` for Opus). Cached by input hash. */
export async function planItem(
  deps: AnalysisDeps,
  itemId: number,
  opts: { tier?: 'plan' | 'deep' } & RunInstructions & KeepCurrent = {},
): Promise<PlanResult> {
  const instructions = normalizeInstructions(opts.instructions);
  const p = await prepare(deps, itemId);
  const model = modelFor(p.repo, deps.config, opts.tier ?? 'plan');
  // A new reproduction gives a new plan that uses it.
  const extra = `v${PLAN_PROMPT_VERSION}\nreproduction:${p.reproduction?.id ?? 'none'}`;
  const inputHash = computeInputHash({ ...p.keyBase, stage: 'plan', model, extra, instructions });
  // Only the current plan: implement and refine follow the latest one, so an older plan that
  // matches is planned again rather than shown while another one is carried out.
  const contextHash = planContext(p);
  if (opts.keepCurrent) {
    const kept = latestWithContext(deps, p.item.id, ['plan', 'refine'], contextHash);
    if (kept) {
      advanceStatus(deps, p.item, 'analyzed');
      return { ...fromCache<PlanOutput>(kept), drafts: [] };
    }
  }
  const hit = findCachedAnalysis(deps.db, p.item.id, 'plan', inputHash);
  if (hit) {
    advanceStatus(deps, p.item, 'analyzed');
    // An earlier answer to this same request, but a later plan or refinement may be the one
    // implement follows: say so rather than spend a run or replace the user's newer plan.
    return { ...fromCache<PlanOutput>(hit), drafts: [], ...supersededBy(deps, hit, ['plan', 'refine']) };
  }
  const meta = {
    owner: p.repo.owner,
    name: p.repo.name,
    number: p.item.number,
    kind: p.item.kind,
    title: p.item.title,
    model,
  };
  const res = await runStage(deps, p, {
    stage: 'plan',
    model,
    prompt: buildPlanPrompt(
      {
        ...(await withPrChange(p)),
        reproductionMd: p.reproduction?.md ?? null,
      },
      instructions,
    ),
    schema: PlanOutputSchema,
    inputHash,
    render: (out) => renderPlanMd(out, meta),
    extraOutput: {
      ...(p.reproduction ? { reproductionId: p.reproduction.id } : {}),
      memory: p.memory,
      worktree: p.label,
      ...(p.ctx.pr ? { prHead: p.rev } : {}),
      ...(instructions ? { instructions } : {}),
      contextHash,
      seen: p.seen,
    } satisfies PlanProvenance,
  });
  const created = syncDrafts(deps, p.item.id, res.analysis.id, res.output);
  const suggestions = keepSuggestions(deps.db, planAt(p, res.analysis.id), res.output);
  advanceStatus(deps, p.item, 'analyzed');
  return { ...res, drafts: created, suggestions };
}

/**
 * Revise the latest plan with the contributor's request, resuming the same Claude session (so
 * the repo context isn't paid for again). New comments since that plan are included.
 */
export async function refineItem(deps: AnalysisDeps, itemId: number, message: string): Promise<PlanResult> {
  const text = message.trim();
  if (!text) throw new AnalysisError('Refine message is empty');
  const base = latestAnalysisOf(deps.db, itemId, ['refine', 'plan']);
  if (!base?.claudeSessionId) throw new AnalysisError('No plan to refine yet; run a plan first.');

  const p = await prepare(deps, itemId);
  const model = base.model ?? modelFor(p.repo, deps.config, 'plan');
  // A reproduction the plan being refined wasn't given goes into this refinement.
  const baseReproId = planReproductionId(base.output);
  // Only one made after the version being refined is news to it ("since your last version").
  const newRepro =
    p.reproduction && p.reproduction.id !== baseReproId && p.reproduction.id > base.id
      ? p.reproduction
      : null;
  const refineExtra = (fromId: number) =>
    `v${PLAN_PROMPT_VERSION}\n${fromId}\nreproduction:${p.reproduction?.id ?? 'none'}\n${text}`;
  const inputHash = computeInputHash({ ...p.keyBase, stage: 'refine', model, extra: refineExtra(base.id) });
  const hit = findCachedAnalysis(deps.db, p.item.id, 'refine', inputHash);
  if (hit) return { ...fromCache<PlanOutput>(hit), drafts: [] };
  // Repeat of the request that produced the latest version (e.g. a double submit): reuse it.
  if (base.stage === 'refine') {
    const prev = latestAnalysisOf(deps.db, itemId, ['refine', 'plan'], base.id);
    const sameRequest =
      prev &&
      computeInputHash({ ...p.keyBase, stage: 'refine', model, extra: refineExtra(prev.id) }) ===
        base.inputHash;
    if (sameRequest) return { ...fromCache<PlanOutput>(base), drafts: [] };
  }

  // Compare as instants (GitHub's "…:00Z" vs JS "…:00.000Z" don't order correctly as strings),
  // and include comments EDITED since the plan, not only new ones. From the newest comment the
  // plan read (GitHub's clock, so a strict compare loses only a comment made in that same second),
  // not its save time: a comment that landed while it ran would be in no prompt. Older plans
  // don't say: their save time.
  const baseSeen = (base.output as PlanProvenance | null)?.seen;
  const readUpTo = isPlanSeen(baseSeen) && baseSeen.readUpTo !== undefined ? baseSeen.readUpTo : undefined;
  const newComments =
    readUpTo === undefined
      ? p.comments.filter(
          (c) =>
            Date.parse(c.createdAt) > base.createdAt.getTime() ||
            Date.parse(c.updatedAt) > base.createdAt.getTime(),
        )
      : p.comments.filter(
          (c) =>
            readUpTo === null || Date.parse(c.createdAt) > readUpTo || Date.parse(c.updatedAt) > readUpTo,
        );
  const meta = {
    owner: p.repo.owner,
    name: p.repo.name,
    number: p.item.number,
    kind: p.item.kind,
    title: p.item.title,
    model,
  };
  const worktree = sessionWorktree(base.output, p.item, p.label);
  const seen = refinedSeen((base.output as PlanProvenance | null)?.seen, p);
  const moved = !!p.ctx.pr && (base.output as PlanProvenance | null)?.prHead !== p.rev;
  // The next PR job removes an older plan's `wt/pr-<n>` again (`prepare`).
  const inSession = { ...p, label: worktree };
  const res = await runStage(deps, inSession, {
    stage: 'refine',
    model,
    // If the contributor edited the plan, their version is what we refine (AGENTS.md §6.4).
    prompt: buildRefinePrompt(
      text,
      newComments,
      base.userEdited ? base.outputMd : null,
      newRepro?.md ?? null,
      // The run has no Bash to see a push since that version (ADR 0016); older plans don't say.
      moved ? (await withPrChange(p)).pr!.change! : null,
    ),
    schema: PlanOutputSchema,
    inputHash,
    resumeSessionId: base.claudeSessionId,
    render: (out) => renderPlanMd(out, meta),
    // The refined plan carries forward the reproduction it (or the plan it refines) was given.
    extraOutput: {
      ...((newRepro?.id ?? baseReproId) !== undefined ? { reproductionId: newRepro?.id ?? baseReproId } : {}),
      // A refinement resumes the plan's session and adds no notes: it was given what that plan was.
      ...(memoryUsed(base.output) ? { memory: memoryUsed(base.output) } : {}),
      worktree,
      // This version has now seen the current head, either from its plan or from this prompt.
      ...(p.ctx.pr ? { prHead: p.rev } : {}),
      // And the item as it is now (new comments are in its prompt).
      contextHash: planContext(p),
      ...(seen ? { seen } : {}),
    } satisfies PlanProvenance,
  });
  return {
    ...res,
    drafts: syncDrafts(deps, p.item.id, res.analysis.id, res.output),
    suggestions: keepSuggestions(deps.db, planAt(p, res.analysis.id), res.output),
  };
}

export type ProcessOutcome =
  | { action: 'filtered'; reason: string }
  | { action: 'triaged'; triage: AnalysisResult<TriageOutput>; planHeld?: string }
  | { action: 'planned'; triage: AnalysisResult<TriageOutput>; plan: PlanResult };

/**
 * What runs on this repo's new or updated items without the user asking (ADR 0008): the repo's
 * setting, else the config's. The deprecated `lazy` caps `plan` at `triage`.
 */
export function autoAnalysisFor(repo: Pick<Repo, 'settings'>, config: Config): AutoAnalysis {
  const mode = repo.settings.auto ?? config.analysis.auto;
  return mode === 'plan' && (repo.settings.lazy ?? config.analysis.lazy) ? 'triage' : mode;
}

/**
 * The free pre-filter (bots, labels, …): no Claude. An open item it rejects is marked `ignored`
 * (unless the user already set a status). Closed items are never processed automatically.
 */
export function prefilterItem(
  deps: Pick<AnalysisDeps, 'db' | 'config'>,
  itemId: number,
): { pass: true } | { pass: false; reason: string } {
  const item = getItem(deps.db, itemId);
  if (item.state !== 'open') return { pass: false, reason: `item is ${item.state}` };
  const repo = getRepo(deps.db, item.repoId);
  const verdict = applyFilters(toNormalized(item), resolveFilters(deps.config.defaultFilters, repo.filters));
  if (verdict.pass) return { pass: true };
  if (item.status === 'new' || item.status === 'backlog') updateItem(deps.db, item.id, { status: 'ignored' });
  return { pass: false, reason: verdict.reason };
}

/**
 * Process an item: free pre-filter, then cheap triage, then a full plan only for relevant items.
 * `through: 'triage'` (or the deprecated `lazy`) stops after triage.
 */
export async function processItem(
  deps: AnalysisDeps,
  itemId: number,
  opts: { through?: 'triage' | 'plan' } = {},
): Promise<ProcessOutcome> {
  const repo = getRepo(deps.db, getItem(deps.db, itemId).repoId);
  const filtered = prefilterItem(deps, itemId);
  if (!filtered.pass) return { action: 'filtered', reason: filtered.reason };
  // An item unchanged since its latest triage and plan keeps them, whoever made them (plain,
  // with instructions, refined): automatic work spends nothing and replaces nothing.
  const triage = await triageItem(deps, itemId, { keepCurrent: true });
  const lazy = repo.settings.lazy ?? deps.config.analysis.lazy;
  if (!triage.output.relevant || lazy || opts.through === 'triage') return { action: 'triaged', triage };
  // Never auto re-plan over a plan the contributor shaped (ADR 0018): edited, refined, or made with
  // their one-off instructions, which plain automatic runs don't carry. They re-plan or refine.
  const held = heldPlan(latestAnalysisOf(deps.db, itemId, ['refine', 'plan']));
  if (held) return { action: 'triaged', triage, planHeld: `${held}; re-plan or refine to update it` };
  return { action: 'planned', triage, plan: await planItem(deps, itemId, { keepCurrent: true }) };
}

/** Why automatic processing keeps the current plan (ADR 0018), or undefined to plan again. */
function heldPlan(latest: Analysis | undefined): string | undefined {
  if (!latest) return undefined;
  if (latest.userEdited) return 'your edited plan is kept';
  if (latest.stage === 'refine') return 'your refined plan is kept';
  if ((latest.output as PlanProvenance | null)?.instructions)
    return 'your plan made with your instructions is kept';
  return undefined;
}

function toNormalized(i: Item): NormalizedItem {
  return {
    number: i.number,
    kind: i.kind,
    title: i.title,
    body: i.body,
    state: i.state,
    labels: i.labels,
    author: i.author,
    authorIsBot: i.authorIsBot,
    htmlUrl: i.htmlUrl ?? '',
    isDraft: i.isDraft,
    headSha: i.headSha,
    commentsCount: i.commentsCount,
    ghUpdatedAt: i.ghUpdatedAt ?? new Date(0),
  };
}

/**
 * Undo the latest edit of a plan or refinement (`analyses.revert`). Plans edited before openCODE
 * kept versions get Claude's text back, rendered again from the output it stored.
 */
export function revertPlanEdit(db: Db, analysisId: number, currentHash?: string): Analysis {
  const a = getAnalysis(db, analysisId);
  if (a.stage !== 'plan' && a.stage !== 'refine')
    throw new ConflictError('Only a plan or refinement you edited can be reverted');
  let original: string | undefined;
  const parsed = PlanOutputSchema.safeParse(a.output);
  if (a.userEdited && !a.versions.length && !parsed.success)
    throw new ConflictError(
      "This plan was edited before openCODE kept versions, and Claude's stored output can't be shown again (it is from an older format). Re-plan to get a fresh one",
    );
  if (a.userEdited && !a.versions.length && parsed.success) {
    const item = getItem(db, a.itemId);
    const repo = getRepo(db, item.repoId);
    original = renderPlanMd(parsed.data, {
      owner: repo.owner,
      name: repo.name,
      number: item.number,
      kind: item.kind,
      title: item.title,
      model: a.model ?? '',
    });
  }
  return revertAnalysisEdit(db, analysisId, original, currentHash);
}
