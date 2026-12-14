import { reserveBudget } from '../budget.js';
import {
  buildSelfReviewPrompt,
  renderSelfReviewMd,
  SELF_REVIEW_PROMPT_VERSION,
  SELF_REVIEW_SYSTEM_PROMPT,
  SelfReviewOutputSchema,
  type SelfReviewOutput,
} from '../claude/review-prompt.js';
import { ClaudeRunError, runClaude } from '../claude/runner.js';
import { findCachedAnalysis, saveAnalysis, type Analysis } from '../store/analyses.js';
import { recordEvent } from '../store/events.js';
import type { Item } from '../store/items.js';
import type { Repo } from '../store/repos.js';
import { sha256 } from '../util/hash.js';
import { modelFor, reportProgress, type AnalysisDeps } from './analyze.js';

export interface SelfReviewResult {
  analysis: Analysis;
  output: SelfReviewOutput;
  /** True when an earlier review of exactly this diff was reused (no Claude call). */
  cached: boolean;
  costUsd: number;
}

/**
 * A read-only review of an implementation's diff (analysis tools only, never edit tools), cached
 * on the diff, the plan and the model: the same change is never reviewed twice.
 */
export async function runSelfReview(
  deps: AnalysisDeps,
  c: {
    repo: Repo;
    item: Item;
    worktree: string;
    baseSha: string;
    planMd: string;
    diff: string;
    checks: readonly { kind: string; command: string; exitCode: number | null }[];
    /** Upper bound for this run, e.g. what is left of an implementation's cap. */
    capUsd?: number;
    force?: boolean;
    /** What the contributor told the implementation run (context for the reviewer). */
    implementInstructions?: string;
    /** The contributor's one-off instructions for this review (ADR 0017). */
    instructions?: string;
  },
): Promise<SelfReviewResult> {
  const { db } = deps;
  const model = modelFor(c.repo, deps.config, 'plan');
  const inputHash = sha256(
    JSON.stringify({
      v: SELF_REVIEW_PROMPT_VERSION,
      diff: sha256(c.diff),
      plan: sha256(c.planMd),
      model,
      // The prompt includes the check results, so a review is only reused for the same results.
      checks: c.checks.map((k) => [k.kind, k.command, k.exitCode === 0]),
      // Only when there are some, so reviews made without them keep their cache.
      ...(c.implementInstructions ? { implementInstructions: c.implementInstructions } : {}),
      ...(c.instructions ? { instructions: c.instructions } : {}),
    }),
  );
  if (!c.force) {
    const hit = findCachedAnalysis(db, c.item.id, 'self-review', inputHash);
    const parsed = hit && SelfReviewOutputSchema.safeParse(hit.output);
    if (hit && parsed?.success) return { analysis: hit, output: parsed.data, cached: true, costUsd: 0 };
  }
  reportProgress(deps, 'self-review'); // after the cache: a cached review runs no phase
  const reservation = reserveBudget(db, deps.ledger, {
    dailyUsd: deps.config.budget.dailyUsd,
    perRunUsd: Math.min(deps.config.budget.perRunUsd, c.capUsd ?? Infinity),
  });
  try {
    let result;
    try {
      result = await (deps.runner ?? runClaude)({
        prompt: buildSelfReviewPrompt({
          owner: c.repo.owner,
          name: c.repo.name,
          baseSha: c.baseSha,
          planMd: c.planMd,
          diff: c.diff,
          files: await deps.mirrorFor(c.repo).worktreeChangedFiles(c.worktree, c.baseSha),
          checks: c.checks,
          implementInstructions: c.implementInstructions,
          instructions: c.instructions,
        }),
        cwd: c.worktree,
        model,
        schema: SelfReviewOutputSchema,
        appendSystemPrompt: SELF_REVIEW_SYSTEM_PROMPT,
        maxBudgetUsd: reservation.nextRunCapUsd,
        mode: 'analysis',
        timeoutMs: 15 * 60 * 1000,
      });
    } catch (err) {
      if (err instanceof ClaudeRunError) {
        recordEvent(db, {
          type: 'claude.run_failed',
          repoId: c.repo.id,
          itemId: c.item.id,
          costUsd: err.costUsd,
          detail: { stage: 'self-review', model, subtype: err.subtype },
        });
      }
      throw err;
    }
    recordEvent(db, {
      type: 'claude.run',
      repoId: c.repo.id,
      itemId: c.item.id,
      costUsd: result.costUsd,
      detail: { stage: 'self-review', model, turns: result.numTurns },
    });
    const output = result.data as SelfReviewOutput;
    const analysis = saveAnalysis(db, {
      itemId: c.item.id,
      stage: 'self-review',
      inputHash,
      model,
      output: c.instructions ? { ...output, instructions: c.instructions } : output,
      outputMd: renderSelfReviewMd(output),
      claudeSessionId: result.sessionId,
      costUsd: result.costUsd,
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
    });
    return { analysis, output, cached: false, costUsd: result.costUsd };
  } finally {
    reservation.release();
  }
}
