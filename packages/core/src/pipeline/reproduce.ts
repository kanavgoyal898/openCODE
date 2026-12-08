import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { reserveBudget } from '../budget.js';
import {
  buildReproducePrompt,
  renderReproduceMd,
  REPRODUCE_PROMPT_VERSION,
  REPRODUCE_SYSTEM_PROMPT,
  REPRODUCTION_VERDICTS,
  ReproduceOutputSchema,
  reproductionVerdict,
  type ReproduceOutput,
} from '../claude/reproduce-prompt.js';
import { ClaudeRunError, implementRunEnv, runClaude } from '../claude/runner.js';
import { findCachedAnalysis, latestAnalysisOf, saveAnalysis, type Analysis } from '../store/analyses.js';
import { recordEvent } from '../store/events.js';
import { getItem, type Item } from '../store/items.js';
import { listNotes } from '../store/notes.js';
import { getProfile } from '../store/profiles.js';
import { getRepo } from '../store/repos.js';
import { sha256 } from '../util/hash.js';
import { modelFor, type AnalysisDeps } from './analyze.js';
import { CHECK_TIMEOUT_MS, hostExecutor, resolveCheckCommands, tail } from './checks.js';

/** The reproduction can't run (no plan, a PR, a closed issue, …); the message says what to do. */
export class ReproduceError extends Error {
  override name = 'ReproduceError';
}

/** Characters of the reproduction's diff kept with the record. */
const DIFF_LIMIT = 30_000;

/** What a reproduce analysis stores besides Claude's report (validated when read back). */
export const ReproduceRecordSchema = ReproduceOutputSchema.extend({
  verdict: z.enum(REPRODUCTION_VERDICTS),
  baseSha: z.string(),
  /** openCODE's own run of `command`: the real result, not Claude's account of it. */
  run: z
    .object({
      exitCode: z.number().int().nullable(),
      timedOut: z.boolean(),
      outputTail: z.string(),
      durationMs: z.number().nonnegative(),
      /** Whether the output contained Claude's `failureSignal` (checked on the whole output kept). */
      signalSeen: z.boolean().default(false),
    })
    .nullable(),
  /** The test or script Claude wrote, as a diff against `baseSha` (cut at DIFF_LIMIT). */
  diff: z.string(),
});
export type ReproduceRecord = z.infer<typeof ReproduceRecordSchema>;

export interface ReproduceResult {
  analysis: Analysis;
  record: ReproduceRecord;
  /** True when the same plan was already reproduced against the same code (no Claude call). */
  cached: boolean;
  costUsd: number;
}

const worktreeLabel = (item: Pick<Item, 'kind' | 'number'>) => `repro-${item.kind}-${item.number}`;

/** The item's latest reproduction, if any. */
export function latestReproduction(deps: Pick<AnalysisDeps, 'db'>, itemId: number) {
  const analysis = latestAnalysisOf(deps.db, itemId, ['reproduce']);
  const parsed = analysis && ReproduceRecordSchema.safeParse(analysis.output);
  return analysis && parsed?.success ? { analysis, record: parsed.data } : null;
}

/**
 * Try to reproduce an issue before fixing it: Claude writes a failing test (or script) in a
 * throwaway worktree and runs it, then openCODE runs its command again to check the result.
 * Runs only on an explicit user approval (ADR 0007). Like an implementation, Claude gets edit
 * tools and Bash but only the approved plan as instructions (never third-party issue text) and
 * no way to authenticate to GitHub. Nothing is committed to a branch, pushed or posted; the
 * worktree is removed afterwards and the test is kept as a diff in the record.
 */
export async function reproduceItem(
  deps: AnalysisDeps,
  itemId: number,
  opts: { tier?: 'plan' | 'deep'; force?: boolean } = {},
): Promise<ReproduceResult> {
  const { db } = deps;
  const item = getItem(db, itemId);
  const repo = getRepo(db, item.repoId);
  const ref = `${repo.owner}/${repo.name}#${item.number}`;
  if (item.kind !== 'issue')
    throw new ReproduceError(`${ref} is a pull request; only issues can be reproduced`);
  if (item.state !== 'open') throw new ReproduceError(`${ref} is ${item.state}; nothing to reproduce`);
  if (item.status === 'done' || item.status === 'ignored') {
    throw new ReproduceError(`${ref} is marked ${item.status}; change its status first to reproduce it`);
  }
  const plan = latestAnalysisOf(db, itemId, ['plan', 'refine']);
  if (!plan?.outputMd?.trim()) {
    throw new ReproduceError(`${ref} has no plan yet. Plan it first: the reproduction follows the plan.`);
  }

  const mirror = deps.mirrorFor(repo);
  const baseSha = await mirror.resolve(await mirror.freshen());
  const model = modelFor(repo, deps.config, opts.tier ?? 'plan');
  const profile = getProfile(db, repo.id);
  const notes = listNotes(db, { repoId: repo.id, itemId: item.id }).map((n) => n.body);
  const testCommand =
    resolveCheckCommands(repo.settings, profile?.commands).find((c) => c.kind === 'test')?.command ?? null;
  const inputHash = sha256(
    JSON.stringify({
      v: REPRODUCE_PROMPT_VERSION,
      plan: sha256(plan.outputMd),
      base: baseSha,
      model,
      notes,
      profile: profile ? [profile.commitSha, profile.revision] : null,
      testCommand,
    }),
  );
  if (!opts.force) {
    const hit = findCachedAnalysis(db, item.id, 'reproduce', inputHash);
    const parsed = hit && ReproduceRecordSchema.safeParse(hit.output);
    if (hit && parsed?.success) return { analysis: hit, record: parsed.data, cached: true, costUsd: 0 };
  }

  const reservation = reserveBudget(db, deps.ledger, {
    dailyUsd: deps.config.budget.dailyUsd,
    perRunUsd: deps.config.budget.perRunUsd,
  });
  const label = worktreeLabel(item);
  const ghConfig = mkdtempSync(join(tmpdir(), 'opencode-nogh-'));
  const env = implementRunEnv(process.env, ghConfig);
  try {
    const worktree = await mirror.worktree(label, baseSha);
    let result;
    try {
      result = await (deps.runner ?? runClaude)({
        prompt: buildReproducePrompt({
          owner: repo.owner,
          name: repo.name,
          number: item.number,
          planMd: plan.outputMd,
          profileMd: profile?.profileMd ?? null,
          notes,
          testCommand,
        }),
        cwd: worktree,
        model,
        schema: ReproduceOutputSchema,
        appendSystemPrompt: REPRODUCE_SYSTEM_PROMPT,
        maxBudgetUsd: reservation.nextRunCapUsd,
        mode: 'implement', // edit tools and Bash, in the worktree, without credentials
        env,
        timeoutMs: 30 * 60 * 1000,
      });
    } catch (err) {
      if (err instanceof ClaudeRunError) {
        recordEvent(db, {
          type: 'claude.run_failed',
          repoId: repo.id,
          itemId: item.id,
          costUsd: err.costUsd,
          detail: { stage: 'reproduce', model, subtype: err.subtype },
        });
      }
      throw err;
    }
    // Spend is recorded first, so nothing below (git, the command, the DB) can make it go uncounted.
    recordEvent(db, {
      type: 'claude.run',
      repoId: repo.id,
      itemId: item.id,
      costUsd: result.costUsd,
      detail: { stage: 'reproduce', model, turns: result.numTurns },
    });
    reservation.release(); // the spend is counted; the command below can take a while
    const output = result.data as ReproduceOutput;

    // Keep the test as a diff, taken before our own run so build output and caches it may write
    // don't crowd it out. The worktree itself is removed below.
    await mirror.commitAll(worktree, `Reproduce ${ref}`);
    const fullDiff = await mirror.worktreeDiff(worktree, baseSha);
    const diff =
      fullDiff.length > DIFF_LIMIT
        ? `${fullDiff.slice(0, DIFF_LIMIT)}\n… (cut at ${DIFF_LIMIT} characters)`
        : fullDiff;

    // Check Claude's claim ourselves: the same credential-free environment, the real exit code,
    // and whether the output really shows the failure Claude named.
    let run: ReproduceRecord['run'] = null;
    let verdict = reproductionVerdict(output, null);
    if (output.command?.trim()) {
      const started = Date.now();
      const r = await Promise.resolve()
        .then(() =>
          (deps.exec ?? hostExecutor)(output.command!, { cwd: worktree, env, timeoutMs: CHECK_TIMEOUT_MS }),
        )
        .catch((err: unknown) => ({
          exitCode: null,
          timedOut: false,
          output: `Could not run the command: ${err instanceof Error ? err.message : String(err)}`,
        }));
      const signal = output.failureSignal?.trim();
      run = {
        exitCode: r.exitCode,
        timedOut: r.timedOut,
        outputTail: tail(r.output),
        durationMs: Date.now() - started,
        signalSeen: !!signal && r.output.includes(signal),
      };
      verdict = reproductionVerdict(output, r);
    }

    const record: ReproduceRecord = { ...output, verdict, baseSha, run, diff };
    const analysis = saveAnalysis(db, {
      itemId: item.id,
      stage: 'reproduce',
      inputHash,
      model,
      output: record,
      outputMd: renderReproduceMd({ verdict, output, run }),
      claudeSessionId: result.sessionId,
      costUsd: result.costUsd,
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
    });
    return { analysis, record, cached: false, costUsd: result.costUsd };
  } finally {
    reservation.release();
    rmSync(ghConfig, { recursive: true, force: true });
    // Always: a reproduction leaves nothing behind on disk but its record.
    await mirror.removeWorktree(label).catch(() => {});
  }
}
