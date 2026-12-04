import { existsSync } from 'node:fs';
import { reserveBudget } from '../budget.js';
import {
  buildImplementPrompt,
  IMPLEMENT_SYSTEM_PROMPT,
  ImplementOutputSchema,
  renderImplementMd,
  type ImplementOutput,
} from '../claude/implement-prompt.js';
import { ClaudeRunError, runClaude, type ClaudeRunResult } from '../claude/runner.js';
import { latestAnalysisOf, saveAnalysis, type Analysis } from '../store/analyses.js';
import { createDraft, discardDraft, listDrafts, type Draft } from '../store/drafts.js';
import { ConflictError } from '../store/errors.js';
import { recordEvent } from '../store/events.js';
import { advanceItemStatus, getItem, type Item } from '../store/items.js';
import { listNotes } from '../store/notes.js';
import { getProfile } from '../store/profiles.js';
import { getRepo } from '../store/repos.js';
import { sha256 } from '../util/hash.js';
import { modelFor, type AnalysisDeps } from './analyze.js';

/** The implementation can't run (no plan, closed item, …); the message says what to do. */
export class ImplementError extends Error {
  override name = 'ImplementError';
}

/** What an implement analysis stores besides Claude's report. */
export interface ImplementRecord extends ImplementOutput {
  branch: string;
  baseSha: string;
  commitSha: string | null;
  worktree: string;
}

export interface ImplementResult {
  analysis: Analysis;
  output: ImplementRecord;
  diffStat: string;
  costUsd: number;
  /** PR description draft (used when opening the PR); null when nothing changed. */
  prDraft: Draft | null;
}

/** Branch for an item's implementation (AGENTS.md §6.2). */
export const implementBranch = (item: Pick<Item, 'kind' | 'number'>) =>
  `opencode/${item.kind}-${item.number}`;
const worktreeLabel = (item: Pick<Item, 'kind' | 'number'>) => `impl-${item.kind}-${item.number}`;

/** The current implementation of an item, if its worktree still exists. */
export function currentImplementation(deps: AnalysisDeps, itemId: number) {
  const analysis = latestAnalysisOf(deps.db, itemId, ['implement']);
  if (!analysis) return null;
  const record = analysis.output as ImplementRecord;
  if (!existsSync(record.worktree)) return null;
  return { analysis, record };
}

/**
 * Carry out the item's approved plan in a dedicated worktree on `opencode/<kind>-<n>`, then
 * commit the result locally for review. Runs only on an explicit user approval; nothing is
 * pushed or posted here. Claude gets edit tools and Bash in the worktree, but only the approved
 * plan as instructions: never the raw third-party issue or comment text.
 */
export async function implementItem(
  deps: AnalysisDeps,
  itemId: number,
  opts: { tier?: 'plan' | 'deep'; restart?: boolean } = {},
): Promise<ImplementResult> {
  const { db } = deps;
  const item = getItem(db, itemId);
  const repo = getRepo(db, item.repoId);
  const ref = `${repo.owner}/${repo.name}#${item.number}`;
  if (item.state !== 'open') throw new ImplementError(`${ref} is ${item.state}; nothing to implement`);
  const plan = latestAnalysisOf(db, itemId, ['plan', 'refine']);
  if (!plan?.outputMd) {
    throw new ImplementError(
      `${ref} has no plan yet. Plan it first: the implementation follows the plan you approve.`,
    );
  }
  const branch = implementBranch(item);
  const existing = currentImplementation(deps, itemId);
  if (existing && !opts.restart) {
    throw new ConflictError(
      `${ref} is already implemented on ${branch} (${existing.record.worktree}). Review it, or restart to discard it.`,
    );
  }

  const mirror = deps.mirrorFor(repo);
  const defaultBranch = await mirror.freshen();
  const baseSha =
    item.kind === 'pr' ? await mirror.fetchPullHead(item.number) : await mirror.resolve(defaultBranch);
  const model = modelFor(repo, deps.config, opts.tier ?? 'plan');
  const profile = getProfile(db, repo.id);
  const notes = listNotes(db, { repoId: repo.id, itemId: item.id }).map((n) => n.body);

  const reservation = reserveBudget(db, deps.ledger, {
    dailyUsd: deps.config.budget.dailyUsd,
    perRunUsd: deps.config.budget.implementRunUsd,
  });
  const before = item.status;
  advanceItemStatus(
    db,
    item.id,
    ['backlog', 'new', 'triaged', 'analyzed', 'approved', 'implementing'],
    'implementing',
  );
  let ok = false;
  try {
    const worktree = await mirror.branchWorktree(worktreeLabel(item), baseSha, branch);
    let result: ClaudeRunResult<ImplementOutput>;
    try {
      result = await (deps.runner ?? runClaude)({
        prompt: buildImplementPrompt({
          owner: repo.owner,
          name: repo.name,
          kind: item.kind,
          number: item.number,
          title: item.title,
          branch,
          planMd: plan.outputMd,
          profileMd: profile?.profileMd ?? null,
          notes,
        }),
        cwd: worktree,
        model,
        schema: ImplementOutputSchema,
        appendSystemPrompt: IMPLEMENT_SYSTEM_PROMPT,
        maxBudgetUsd: reservation.nextRunCapUsd,
        mode: 'implement',
        timeoutMs: 45 * 60 * 1000,
      });
    } catch (err) {
      if (err instanceof ClaudeRunError) {
        recordEvent(db, {
          type: 'claude.run_failed',
          repoId: repo.id,
          itemId: item.id,
          costUsd: err.costUsd,
          detail: { stage: 'implement', model, subtype: err.subtype },
        });
      }
      throw err;
    }
    const out = result.data as ImplementOutput;
    await mirror.commitAll(worktree, `${out.prTitle}\n\n${out.summary}\n\nRefs ${ref}`);
    // Claude may have committed itself despite instructions: compare HEAD with the base instead.
    const head = (await mirror.git(['rev-parse', 'HEAD'], worktree)).trim();
    const commitSha = head === baseSha ? null : head;
    const diffStat = commitSha ? await mirror.worktreeDiff(worktree, baseSha, true) : '';
    const record: ImplementRecord = { ...out, branch, baseSha, commitSha, worktree };
    const analysis = saveAnalysis(db, {
      itemId: item.id,
      stage: 'implement',
      inputHash: sha256(JSON.stringify({ plan: plan.id, planMd: sha256(plan.outputMd), baseSha, model })),
      model,
      output: record,
      outputMd: renderImplementMd(out, { branch, commitSha }),
      claudeSessionId: result.sessionId,
      costUsd: result.costUsd,
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
    });
    recordEvent(db, {
      type: 'claude.run',
      repoId: repo.id,
      itemId: item.id,
      costUsd: result.costUsd,
      detail: { stage: 'implement', model, analysisId: analysis.id, turns: result.numTurns },
    });
    recordEvent(db, {
      type: 'implement.done',
      repoId: repo.id,
      itemId: item.id,
      detail: { analysisId: analysis.id, branch, baseSha, commitSha },
    });
    const prDraft = commitSha ? syncPrDraft(deps, item.id, analysis.id, out) : null;
    ok = true;
    return { analysis, output: record, diffStat, costUsd: result.costUsd, prDraft };
  } finally {
    reservation.release();
    // A failed run leaves the item as it was (not stuck in "implementing").
    if (!ok)
      advanceItemStatus(db, item.id, ['implementing'], before === 'implementing' ? 'approved' : before);
  }
}

/** PR description draft: a user-edited one is kept (§6.4); an untouched one is replaced. */
function syncPrDraft(deps: AnalysisDeps, itemId: number, analysisId: number, out: ImplementOutput): Draft {
  const open = listDrafts(deps.db, { itemId, type: 'pr', status: 'draft' });
  const edited = open.find((d) => d.userEdited);
  if (edited) return edited;
  for (const d of open) discardDraft(deps.db, d.id);
  return createDraft(deps.db, { itemId, analysisId, type: 'pr', body: `${out.prTitle}\n\n${out.prBody}` });
}

/** The full diff of an item's implementation against its base. */
export async function implementationDiff(deps: AnalysisDeps, itemId: number): Promise<string> {
  const cur = currentImplementation(deps, itemId);
  if (!cur) throw new ImplementError('No implementation to show');
  const repo = getRepo(deps.db, getItem(deps.db, itemId).repoId);
  return deps.mirrorFor(repo).worktreeDiff(cur.record.worktree, cur.record.baseSha);
}

/** Throw away an implementation: its worktree and local branch. The item goes back to analyzed. */
export async function discardImplementation(deps: AnalysisDeps, itemId: number): Promise<void> {
  const item = getItem(deps.db, itemId);
  const repo = getRepo(deps.db, item.repoId);
  const mirror = deps.mirrorFor(repo);
  await mirror.removeWorktree(worktreeLabel(item));
  await mirror.git(['branch', '-D', implementBranch(item)]).catch(() => {});
  advanceItemStatus(deps.db, item.id, ['implementing', 'approved'], 'analyzed');
  recordEvent(deps.db, { type: 'implement.discarded', repoId: repo.id, itemId: item.id, detail: {} });
}
