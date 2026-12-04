import { and, eq } from 'drizzle-orm';
import type { z } from 'zod';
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
  type PlanOutput,
  type TriageOutput,
} from '../claude/analysis-prompts.js';
import { ClaudeRunError, runClaude, type ClaudeRunResult } from '../claude/runner.js';
import type { RequestFn } from '../github/poller.js';
import { fetchThread, type ThreadComment } from '../github/thread.js';
import type { NormalizedItem } from '../github/types.js';
import type { Config } from '../config.js';
import type { Db } from '../db/client.js';
import { drafts } from '../db/schema.js';
import type { RepoMirror } from '../repos/mirror.js';
import {
  findCachedAnalysis,
  latestAnalysisOf,
  saveAnalysis,
  type Analysis,
  type AnalysisStage,
} from '../store/analyses.js';
import { createDraft, discardDraft, type Draft } from '../store/drafts.js';
import { recordEvent } from '../store/events.js';
import { getItem, updateItem, type Item } from '../store/items.js';
import { listNotes } from '../store/notes.js';
import { getProfile } from '../store/profiles.js';
import { getRepo, type Repo } from '../store/repos.js';
import { applyFilters, resolveFilters } from '../github/filters.js';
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
}

export type ModelTier = 'triage' | 'plan' | 'deep';

export interface AnalysisResult<T> {
  analysis: Analysis;
  output: T;
  /** True when served from the cache (no Claude call, $0). */
  cached: boolean;
  costUsd: number;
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
}

async function prepare(deps: AnalysisDeps, itemId: number) {
  const item = getItem(deps.db, itemId);
  const repo = getRepo(deps.db, item.repoId);
  const mirror = deps.mirrorFor(repo);
  const defaultBranch = mirror.exists ? await mirror.defaultBranch() : await mirror.sync();

  // The repo profile is the cached context every prompt builds on; build it once if missing.
  // Done before ANY stage so cache keys (which include the profile) are stable from the start.
  let profile = getProfile(deps.db, repo.id);
  if (!profile) {
    const reservation = reserveBudget(deps.db, deps.ledger, deps.config.budget);
    try {
      profile = (
        await ensureProfile({
          db: deps.db,
          mirror,
          repoId: repo.id,
          model: modelFor(repo, deps.config, 'plan'),
          maxBudgetUsd: reservation.nextRunCapUsd,
          runner: deps.runner,
        })
      ).profile;
    } finally {
      reservation.release();
    }
  }

  const comments = await fetchThread(deps.request, repo.owner, repo.name, item.number, { kind: item.kind });
  const notes = listNotes(deps.db, { repoId: repo.id, itemId: item.id }).map((n) => n.body);

  let rev = await mirror.resolve(defaultBranch);
  let label = 'analysis';
  let pr: ItemContext['pr'];
  let headSha = item.headSha;
  if (item.kind === 'pr') {
    headSha = await mirror.fetchPullHead(item.number);
    const baseSha = await mirror.mergeBase(rev, headSha);
    pr = { baseSha, diffStat: await mirror.diffStat(baseSha, headSha) };
    rev = headSha;
    label = `pr-${item.number}`;
  }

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
  },
): Promise<AnalysisResult<T>> {
  const reservation = reserveBudget(deps.db, deps.ledger, deps.config.budget);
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
    const output = result.data as T;
    const analysis = saveAnalysis(deps.db, {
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
    recordEvent(deps.db, {
      type: 'claude.run',
      repoId: p.repo.id,
      itemId: p.item.id,
      costUsd: result.costUsd,
      detail: { stage: args.stage, model: args.model, analysisId: analysis.id, turns: result.numTurns },
    });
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
 * Store the plan's comment/review drafts. An open draft of the same type that the user edited is
 * kept as-is; an untouched one is superseded (discarded) by the new draft.
 */
function syncDrafts(deps: AnalysisDeps, itemId: number, analysisId: number, plan: PlanOutput): Draft[] {
  const wanted: { type: 'comment' | 'review'; body: string | null }[] = [
    { type: 'comment', body: plan.commentDraft },
    { type: 'review', body: plan.reviewDraft ? renderReviewMd(plan.reviewDraft) : null },
  ];
  const out: Draft[] = [];
  for (const w of wanted) {
    if (!w.body?.trim()) continue;
    const open = deps.db
      .select()
      .from(drafts)
      .where(and(eq(drafts.itemId, itemId), eq(drafts.type, w.type), eq(drafts.status, 'draft')))
      .all();
    if (open.some((d) => d.userEdited)) continue;
    for (const d of open) discardDraft(deps.db, d.id);
    out.push(createDraft(deps.db, { itemId, analysisId, type: w.type, body: w.body }));
  }
  return out;
}

function advanceStatus(deps: AnalysisDeps, item: Item, to: 'triaged' | 'analyzed'): void {
  const order = ['new', 'triaged', 'analyzed'] as const;
  const from = order.indexOf(item.status as (typeof order)[number]);
  // Only move forward through the automatic states; never override user-set statuses.
  if (from !== -1 && from < order.indexOf(to)) updateItem(deps.db, item.id, { status: to });
}

// ------------------------------------------------------------------ public API

/** Quick, cheap triage (Haiku by default). Cached by input hash. */
export async function triageItem(deps: AnalysisDeps, itemId: number): Promise<AnalysisResult<TriageOutput>> {
  const p = await prepare(deps, itemId);
  const model = modelFor(p.repo, deps.config, 'triage');
  const inputHash = computeInputHash({ ...p.keyBase, stage: 'triage', model });
  const hit = findCachedAnalysis(deps.db, p.item.id, 'triage', inputHash);
  const res = hit
    ? fromCache<TriageOutput>(hit)
    : await runStage(deps, p, {
        stage: 'triage',
        model,
        prompt: buildTriagePrompt(p.ctx),
        schema: TriageOutputSchema,
        inputHash,
      });
  advanceStatus(deps, p.item, 'triaged');
  return res;
}

export interface PlanResult extends AnalysisResult<PlanOutput> {
  drafts: Draft[];
}

/** Full plan of action (Sonnet by default; `tier: 'deep'` for Opus). Cached by input hash. */
export async function planItem(
  deps: AnalysisDeps,
  itemId: number,
  opts: { tier?: 'plan' | 'deep' } = {},
): Promise<PlanResult> {
  const p = await prepare(deps, itemId);
  const model = modelFor(p.repo, deps.config, opts.tier ?? 'plan');
  const inputHash = computeInputHash({ ...p.keyBase, stage: 'plan', model });
  const hit = findCachedAnalysis(deps.db, p.item.id, 'plan', inputHash);
  if (hit) {
    advanceStatus(deps, p.item, 'analyzed');
    return { ...fromCache<PlanOutput>(hit), drafts: [] };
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
    prompt: buildPlanPrompt(p.ctx),
    schema: PlanOutputSchema,
    inputHash,
    render: (out) => renderPlanMd(out, meta),
  });
  const created = syncDrafts(deps, p.item.id, res.analysis.id, res.output);
  advanceStatus(deps, p.item, 'analyzed');
  return { ...res, drafts: created };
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
  const inputHash = computeInputHash({ ...p.keyBase, stage: 'refine', model, extra: `${base.id}\n${text}` });
  const hit = findCachedAnalysis(deps.db, p.item.id, 'refine', inputHash);
  if (hit) return { ...fromCache<PlanOutput>(hit), drafts: [] };
  // Repeat of the request that produced the latest version (e.g. a double submit): reuse it.
  if (base.stage === 'refine') {
    const prev = latestAnalysisOf(deps.db, itemId, ['refine', 'plan'], base.id);
    const sameRequest =
      prev &&
      computeInputHash({ ...p.keyBase, stage: 'refine', model, extra: `${prev.id}\n${text}` }) ===
        base.inputHash;
    if (sameRequest) return { ...fromCache<PlanOutput>(base), drafts: [] };
  }

  const since = base.createdAt.toISOString();
  const newComments = p.comments.filter((c) => c.createdAt > since);
  const meta = {
    owner: p.repo.owner,
    name: p.repo.name,
    number: p.item.number,
    kind: p.item.kind,
    title: p.item.title,
    model,
  };
  const res = await runStage(deps, p, {
    stage: 'refine',
    model,
    prompt: buildRefinePrompt(text, newComments),
    schema: PlanOutputSchema,
    inputHash,
    resumeSessionId: base.claudeSessionId,
    render: (out) => renderPlanMd(out, meta),
  });
  return { ...res, drafts: syncDrafts(deps, p.item.id, res.analysis.id, res.output) };
}

export type ProcessOutcome =
  | { action: 'filtered'; reason: string }
  | { action: 'triaged'; triage: AnalysisResult<TriageOutput> }
  | { action: 'planned'; triage: AnalysisResult<TriageOutput>; plan: PlanResult };

/**
 * The daemon's per-item entry point after a poll: free pre-filter, then cheap triage, then a
 * full plan only for relevant items (unless lazy mode defers plans until the user opens one).
 */
export async function processItem(deps: AnalysisDeps, itemId: number): Promise<ProcessOutcome> {
  const item = getItem(deps.db, itemId);
  const repo = getRepo(deps.db, item.repoId);
  // Automatic processing is for open work only; the user can still plan any item explicitly.
  if (item.state !== 'open') return { action: 'filtered', reason: `item is ${item.state}` };
  const filters = resolveFilters(deps.config.defaultFilters, repo.filters);
  const verdict = applyFilters(toNormalized(item), filters);
  if (!verdict.pass) {
    if (item.status === 'new') updateItem(deps.db, item.id, { status: 'ignored' });
    return { action: 'filtered', reason: verdict.reason };
  }
  const triage = await triageItem(deps, itemId);
  const lazy = repo.settings.lazy ?? deps.config.analysis.lazy;
  if (!triage.output.relevant || lazy) return { action: 'triaged', triage };
  return { action: 'planned', triage, plan: await planItem(deps, itemId) };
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
    authorIsBot: i.author?.endsWith('[bot]') ?? false,
    htmlUrl: i.htmlUrl ?? '',
    isDraft: i.isDraft,
    headSha: i.headSha,
    commentsCount: i.commentsCount,
    ghUpdatedAt: i.ghUpdatedAt ?? new Date(0),
  };
}
