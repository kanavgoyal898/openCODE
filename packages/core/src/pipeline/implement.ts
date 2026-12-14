import {
  closeSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { assertSandboxReady, prepareSandbox, type RunSandbox } from '../sandbox/run.js';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { z } from 'zod';
import { BudgetExceededError, MIN_RUN_BUDGET_USD, reserveBudget } from '../budget.js';
import { MemoryUsedSchema } from '../claude/analysis-prompts.js';
import { buildReviewFixPrompt } from '../claude/review-prompt.js';
import { runSelfReview, type SelfReviewResult } from './self-review.js';
import {
  buildFixPrompt,
  addedLinesByFile,
  buildImplementPrompt,
  reproductionTestKept,
  IMPLEMENT_SYSTEM_PROMPT,
  ImplementOutputSchema,
  renderImplementMd,
  renderPrVerification,
  withVerification,
  type ImplementOutput,
} from '../claude/implement-prompt.js';
import { normalizeInstructions } from '../claude/instructions.js';
import {
  ClaudeRunError,
  implementRunEnv,
  runClaude,
  STOPPED_MESSAGE,
  type ClaudeRunResult,
} from '../claude/runner.js';
import type { RepoMirror } from '../repos/mirror.js';
import { latestAnalysisOf, replaceAnalysisOutput, saveAnalysis, type Analysis } from '../store/analyses.js';
import { createDraft, discardDraft, listDrafts, type Draft } from '../store/drafts.js';
import { ConflictError } from '../store/errors.js';
import { recordEvent } from '../store/events.js';
import { advanceItemStatus, getItem, type Item } from '../store/items.js';
import { keepSuggestions, listNotes, type Note } from '../store/notes.js';
import { getProfile } from '../store/profiles.js';
import { getRepo } from '../store/repos.js';
import { sha256 } from '../util/hash.js';
import { modelFor, reportProgress, type AnalysisDeps, type RunInstructions } from './analyze.js';
import {
  assertChecksConfirmed,
  checkPassed,
  CheckResultSchema,
  resolveCheckCommands,
  dependenciesChanged,
  writesKeptOut,
  scanExcludedOf,
  changedFiles,
  resolveSetupCommand,
  runChecks,
  stoppedCheck,
  runSetup,
  type CheckCommand,
  type CheckResult,
} from './checks.js';
import { planReproductionId, ReproduceRecordSchema } from '../claude/reproduce-prompt.js';

const REVIEW_FIX_BROKE_CHECKS = 'The review fix left failing checks.';
const SETUP_BROKE =
  "The setup step changed files openCODE couldn't put back (see the setup result), so the checks and fix rounds didn't run on the change. Look at `git status` in the worktree.";

/** The implementation can't run (no plan, closed item, …); the message says what to do. */
export class ImplementError extends Error {
  override name = 'ImplementError';
}

const Sha = z.string().regex(/^[0-9a-f]{40}$/);
/** What an implement analysis stores besides Claude's report (validated when read back). */
export const ImplementRecordSchema = ImplementOutputSchema.extend({
  /** What the run was given from the repo's memory (older records have none). */
  memory: MemoryUsedSchema.nullable().default(null),
  branch: z.string(),
  baseSha: Sha,
  commitSha: Sha.nullable(),
  worktree: z.string(),
  /** The checks openCODE ran itself after the (last) commit (older records have none). */
  checks: z.array(CheckResultSchema).default([]),
  /**
   * The latest setup step (installing dependencies): before Claude started, and again whenever
   * the dependency files changed or the checks were re-run. Null when there is none.
   */
  setup: CheckResultSchema.nullable().default(null),
  /** Files Claude wrote under paths the setup step kept out of commits (older records have none). */
  uncommittedWrites: z.array(z.string()).default([]),
  /** A scan around Claude's turns gave no answer, so files it changed through commands may be missing. */
  writesUnchecked: z.boolean().default(false),
  /** Fix rounds after failing checks: what each cost and how the checks ended up. */
  fixRounds: z
    .array(
      z.object({
        round: z.number().int().positive(),
        costUsd: z.number().nonnegative(),
        /** What the round fixed: failing checks, or must-fix self-review findings. */
        reason: z.enum(['checks', 'review']).default('checks'),
        checks: z.record(z.string(), z.number().int().nullable()),
        /** The round itself failed (Claude error or commit error); its edits were dropped. */
        failed: z.boolean().default(false),
      }),
    )
    .default([]),
  /** Why fixing stopped while checks still failed (limit, budget, an error); null otherwise. */
  fixStopped: z.string().nullable().default(null),
  /** The latest self-review (its own `self-review` analysis has the findings). */
  review: z
    .object({
      analysisId: z.number().int().positive(),
      verdict: z.enum(['ready', 'needs-changes']),
      mustFix: z.number().int().nonnegative(),
      /** The fix round that addressed its must-fix findings; the review itself predates it. */
      fixedInRound: z.number().int().positive().nullable(),
      /** sha256 of the reviewed diff. */
      diffHash: z.string().default(''),
      /** The change was modified after this review (a fix round, or the user's own commits). */
      stale: z.boolean().default(false),
    })
    .nullable()
    .default(null),
  /**
   * The latest review the user asked for with instructions of their own (ADR 0017). Kept apart
   * from `review`, which the PR draft and the status rely on: a steered review ("only look at the
   * docs") must not stand in for the plain one. Absent when there is none.
   */
  askedReview: z
    .object({
      analysisId: z.number().int().positive(),
      instructions: z.string(),
      verdict: z.enum(['ready', 'needs-changes']),
      mustFix: z.number().int().nonnegative(),
      diffHash: z.string(),
    })
    .optional(),
  /** Why the self-review or its fix didn't happen or didn't finish; null otherwise. */
  reviewNote: z.string().nullable().default(null),
  /** The approved plan this implementation carried out (reviews compare against it). */
  planMd: z.string().nullable().default(null),
  /** The contributor's one-off instructions the run was given (ADR 0017; absent when none). */
  instructions: z.string().optional(),
  /** The confirmed reproduction it was given; its test runs as the `reproduction` check. */
  reproduction: z
    .object({
      analysisId: z.number().int().positive(),
      command: z.string(),
      /** openCODE's run of the command before the change, at `baseSha`. */
      exitCode: z.number().int().nullable(),
      baseSha: z.string(),
      /** Lines the reproduction's test added, per file (`addedLinesByFile`). */
      testLines: z.record(z.string(), z.array(z.string())).default({}),
      /** Whether the implementation still adds all of them unchanged (null: not checked). */
      testKept: z.boolean().nullable().default(null),
    })
    .nullable()
    .default(null),
});
export type ImplementRecord = z.infer<typeof ImplementRecordSchema>;

export interface ImplementResult {
  analysis: Analysis;
  output: ImplementRecord;
  diffStat: string;
  costUsd: number;
  /** PR description draft (used when opening the PR); null when nothing changed. */
  prDraft: Draft | null;
  /** Notes Claude suggested in this run, waiting for the user. */
  suggestions: Note[];
}

/** The marker `reproduceItem` adds to a diff it had to cut. */
const DIFF_CUT_MARKER = '\n… (cut at ';

/**
 * The reproduction an implementation of this item would be given: the latest one, if openCODE
 * confirmed it, its test diff is complete, and it was made for the current plan (after it, or the
 * plan was written from it). Otherwise none: an unconfirmed, cut or stale test isn't imposed.
 */
function usableReproduction(deps: AnalysisDeps, item: Item) {
  if (item.kind !== 'issue') return null;
  const a = latestAnalysisOf(deps.db, item.id, ['reproduce']);
  const r = a && ReproduceRecordSchema.safeParse(a.output);
  if (!a || !r?.success) return null;
  const { verdict, command, diff } = r.data;
  if (verdict !== 'confirmed' || !command?.trim() || !diff.trim() || diff.includes(DIFF_CUT_MARKER))
    return null;
  const plan = latestAnalysisOf(deps.db, item.id, ['plan', 'refine']);
  if (plan && plan.id > a.id && planReproductionId(plan.output) !== a.id) return null;
  const testLines = addedLinesByFile(diff);
  if (!Object.keys(testLines).length) return null;
  return {
    record: {
      analysisId: a.id,
      command,
      exitCode: r.data.run?.exitCode ?? null,
      baseSha: r.data.baseSha,
      testLines,
      testKept: null,
    } satisfies NonNullable<ImplementRecord['reproduction']>,
    diff,
  };
}

/**
 * What an implement run (`purpose: 'implement'`) or a re-check (`'check'`) of this item will run,
 * in order: the repo's checks, then a reproduction's test. The confirmations show exactly this, and
 * `checksHash` pins all of it.
 */
export function implementationChecks(
  deps: AnalysisDeps,
  itemId: number,
  purpose: 'implement' | 'check' | 'reproduce',
): CheckCommand[] {
  const item = getItem(deps.db, itemId);
  const repo = getRepo(deps.db, item.repoId);
  const profileCommands = getProfile(deps.db, repo.id)?.commands;
  // Setup comes first everywhere: a reproduction runs only it (the test is Claude's, found during
  // the run); an implementation runs it before Claude; a re-check installs again before checking.
  const setup = resolveSetupCommand(repo.settings, profileCommands);
  if (purpose === 'reproduce') return setup ? [setup] : [];
  const repro =
    purpose === 'implement'
      ? usableReproduction(deps, item)?.record
      : currentImplementation(deps, itemId)?.record.reproduction;
  return [
    ...(setup ? [setup] : []),
    ...resolveCheckCommands(repo.settings, profileCommands),
    ...(repro ? [reproductionCheck(repro)] : []),
  ];
}

const reproductionCheck = (r: { command: string }): CheckCommand => ({
  kind: 'reproduction',
  command: r.command,
  source: 'reproduction',
});

/** Branch for an item's implementation (AGENTS.md §6.2). */
export const implementBranch = (item: Pick<Item, 'kind' | 'number'>) =>
  `opencode/${item.kind}-${item.number}`;
const worktreeLabel = (item: Pick<Item, 'kind' | 'number'>) => `impl-${item.kind}-${item.number}`;

/**
 * The current implementation of an item: its latest valid `implement` record whose worktree
 * still exists. The path is always derived from the mirror, never taken from the stored record.
 */
export function currentImplementation(deps: AnalysisDeps, itemId: number) {
  const analysis = latestAnalysisOf(deps.db, itemId, ['implement']);
  if (!analysis) return null;
  const parsed = ImplementRecordSchema.safeParse(analysis.output);
  if (!parsed.success) return null;
  const item = getItem(deps.db, itemId);
  const worktree = deps.mirrorFor(getRepo(deps.db, item.repoId)).worktreePath(worktreeLabel(item));
  if (!existsSync(worktree)) return null;
  return { analysis, record: { ...parsed.data, worktree, branch: implementBranch(item) } };
}

/**
 * Carry out the item's approved plan in a dedicated worktree on `opencode/<kind>-<n>`, then
 * commit the result locally for review. Runs only on an explicit user approval; nothing is
 * pushed or posted here. Claude gets edit tools and Bash in the worktree, but only the approved
 * plan as instructions (never third-party issue text) and no way to authenticate to GitHub.
 */
export async function implementItem(
  deps: AnalysisDeps,
  itemId: number,
  opts: {
    tier?: 'plan' | 'deep';
    restart?: boolean;
    /** `checksHash` of the commands the user confirmed; the run is refused if they changed. */
    checksHash?: string;
  } & RunInstructions = {},
): Promise<ImplementResult> {
  const { db } = deps;
  const instructions = normalizeInstructions(opts.instructions);
  const item = getItem(db, itemId);
  const repo = getRepo(db, item.repoId);
  const ref = `${repo.owner}/${repo.name}#${item.number}`;
  if (item.state !== 'open') throw new ImplementError(`${ref} is ${item.state}; nothing to implement`);
  if (item.status === 'done' || item.status === 'ignored') {
    throw new ImplementError(`${ref} is marked ${item.status}; change its status first to implement it`);
  }
  const plan = latestAnalysisOf(db, itemId, ['plan', 'refine']);
  if (!plan?.outputMd) {
    throw new ImplementError(
      `${ref} has no plan yet. Plan it first: the implementation follows the plan you approve.`,
    );
  }
  const branch = implementBranch(item);
  const label = worktreeLabel(item);
  const mirror = deps.mirrorFor(repo);
  // Never clobber earlier work silently: a worktree or branch left from any earlier run counts.
  if (!opts.restart && (existsSync(mirror.worktreePath(label)) || (await mirror.hasBranch(branch)))) {
    throw new ConflictError(
      `${ref} is already implemented on ${branch}. Review it, or restart to discard it.`,
    );
  }
  const profile = getProfile(db, repo.id);
  const repro = usableReproduction(deps, item);
  const commands = implementationChecks(deps, itemId, 'implement');
  assertChecksConfirmed(repo, commands, opts.checksHash);
  // Before any spend: a machine that can't sandbox is refused, with the fix (ADR 0014).
  const sandboxed = await assertSandboxReady(deps);

  const defaultBranch = await mirror.freshen();
  const baseSha =
    item.kind === 'pr' ? await mirror.fetchPullHead(item.number) : await mirror.resolve(defaultBranch);
  const model = modelFor(repo, deps.config, opts.tier ?? 'plan');
  const activeNotes = listNotes(db, { repoId: repo.id, itemId: item.id });
  const notes = activeNotes.map((n) => n.body);
  const memory = { profileRevision: profile?.revision ?? null, noteIds: activeNotes.map((n) => n.id) };

  const reservation = reserveBudget(db, deps.ledger, {
    dailyUsd: deps.config.budget.dailyUsd,
    perRunUsd: deps.config.budget.implementRunUsd,
  });
  // Everything after the reservation is inside the try, so a failure anywhere (even making the
  // temp folder) releases it and restores the status.
  let before: ReturnType<typeof getItem>['status'] | undefined;
  let ghConfig: string | undefined;
  let touched = false;
  let ok = false;
  let sandbox: RunSandbox | undefined;
  try {
    before = getItem(db, itemId).status; // re-read: the user may have acted meanwhile
    advanceItemStatus(
      db,
      item.id,
      ['backlog', 'new', 'triaged', 'analyzed', 'approved', 'implementing'],
      'implementing',
    );
    ghConfig = mkdtempSync(join(tmpdir(), 'opencode-nogh-'));
    touched = true; // from here on, any earlier implementation is gone
    const worktree = await mirror.branchWorktree(label, baseSha, branch);
    sandbox = prepareSandbox(deps, sandboxed, { worktree, repoRoot: mirror.root });
    // Claude, the checks and the fix rounds share one credential-free, sandboxed environment.
    const env = { ...implementRunEnv(process.env, ghConfig), ...sandbox.env };
    const { exec, policy, setupDirs } = sandbox;
    // Setup first, in the same sandbox: Claude and the checks start with the dependencies. A
    // failed setup the user chose stops here, before any Claude spend.
    const setupCommand = commands.find((c) => c.kind === 'setup');
    if (setupCommand) reportProgress(deps, 'installing dependencies');
    let setup = setupCommand
      ? await runSetup(
          mirror,
          worktree,
          setupCommand,
          { exec, env, ...setupDirs },
          (m) => new ImplementError(m),
        )
      : null;
    const checkCommands = commands.filter((c) => c.kind !== 'setup');
    // What Claude changes under the excluded paths some other way than its file tools (Bash) is
    // found by scanning them around each of its turns, never across openCODE's own commands.
    const scan = () => scanExcludedOf(mirror, worktree);
    let writesUnchecked = false;
    const changedSince = async (before: Map<string, string> | null) => {
      const after = before && (await scan());
      if (!after) writesUnchecked = true;
      return after ? changedFiles(before, after).map((p) => join(worktree, p)) : [];
    };
    const beforeRun = await scan();
    let result: ClaudeRunResult<ImplementOutput>;
    reportProgress(deps, 'Claude is working');
    try {
      result = await (deps.runner ?? runClaude)({
        prompt: buildImplementPrompt({
          owner: repo.owner,
          name: repo.name,
          kind: item.kind,
          number: item.number,
          branch,
          planMd: plan.outputMd,
          profileMd: profile?.profileMd ?? null,
          notes,
          prTemplate: readPrTemplate(worktree),
          reproduction: repro ? { command: repro.record.command, diff: repro.diff } : null,
          instructions,
        }),
        cwd: worktree,
        model,
        schema: ImplementOutputSchema,
        appendSystemPrompt: IMPLEMENT_SYSTEM_PROMPT,
        maxBudgetUsd: reservation.nextRunCapUsd,
        mode: 'implement',
        sandbox: policy,
        env,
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
    // Spend is recorded first, so nothing below (git, DB) can make it go uncounted.
    const costEvent = recordEvent(db, {
      type: 'claude.run',
      repoId: repo.id,
      itemId: item.id,
      costUsd: result.costUsd,
      detail: { stage: 'implement', model, turns: result.numTurns },
    });
    reservation.release(); // the spend is counted; the checks below can take a while
    let out = result.data as ImplementOutput;
    // What Claude's file tools wrote, across the run and its fix rounds (for `uncommittedWrites`).
    const written = new Set([...(result.filesWritten ?? []), ...(await changedSince(beforeRun))]);
    let { sessionId } = result;
    let costUsd = result.costUsd;
    let tokens = { input: result.usage.inputTokens, output: result.usage.outputTokens };
    const commitMessage = (o: ImplementOutput) => `${o.prTitle}\n\n${o.summary}\n\nRefs ${ref}`;
    await mirror.commitAll(worktree, commitMessage(out), { base: baseSha });
    // Claude may have committed itself despite instructions: compare HEAD with the base instead.
    const headSha = async () => {
      const head = (await mirror.git(['rev-parse', 'HEAD'], worktree)).trim();
      return head === baseSha ? null : head;
    };
    let commitSha = await headSha();
    let installedAt = baseSha; // the commit whose dependency files the last install saw
    let reinstall = false; // a discarded fix round may have left its own dependencies installed
    // Verify the result ourselves: the same credential-free environment as the run, real exit codes.
    let setupBroke = false;
    const check = async () => {
      if (!commitSha) return [];
      // Claude changed what the install reads (a new dependency) since the last install: again.
      const depsChanged = Boolean(setupCommand) && (await dependenciesChanged(mirror, worktree, installedAt));
      if (setupCommand && (reinstall || depsChanged)) {
        // After a dependency change, the lockfile update belongs to the change: kept, and folded
        // into the commit. A reinstall only to undo a discarded round keeps nothing.
        reportProgress(deps, 'installing dependencies');
        const { restoreFailed, ...result } = await runSetup(
          mirror,
          worktree,
          setupCommand,
          { exec, env, ...setupDirs },
          undefined,
          depsChanged,
        );
        setup = result;
        // What the install changed couldn't be undone: committing now would put it in the change,
        // and checks on this tree wouldn't describe the commit. The last commit stays as it was,
        // with no checks claimed for it, and nothing more runs (see `SETUP_BROKE`).
        if (restoreFailed) {
          setupBroke = true;
          return [];
        }
        const message = await mirror.git(['log', '-1', '--format=%B'], worktree);
        await mirror.commitAll(worktree, message.trimEnd(), { base: baseSha });
        commitSha = await headSha();
        // A failed install is tried again next time, rather than counted as done.
        if (checkPassed(setup)) [installedAt, reinstall] = [commitSha ?? baseSha, false];
      }
      if (checkCommands.length) reportProgress(deps, 'running the checks');
      return runChecks(worktree, checkCommands, { exec, env });
    };
    let checks = await check();

    let review: ImplementRecord['review'] = null;
    let reviewNote: string | null = null;
    let reviewCost = 0; // the self-review has its own record, but shares the implementation's cap
    // Fix rounds: resume the same session, within what is left of the one cap.
    const maxRounds = deps.config.implement.fixRounds;
    let stoppedByUser = false;
    const fixRounds: ImplementRecord['fixRounds'] = [];
    let fixStopped: string | null = null;
    /**
     * One fix round: resume the session with `prompt`, re-commit as one commit, re-check. Returns
     * false, with `fixStopped` set, when fixing should stop. A failed round is undone and never
     * loses the implementation it was fixing.
     */
    const fixRound = async (
      reason: 'checks' | 'review',
      prompt: (round: number) => string,
    ): Promise<boolean> => {
      const round = fixRounds.length + 1;
      if (!commitSha) return false; // nothing to fix
      reportProgress(
        deps,
        reason === 'review' ? `fixing what the self-review found` : `fix round ${round} of ${maxRounds}`,
      );
      const previous: string = commitSha;
      // Before reserving: nothing may throw between the reservation and the try that releases it.
      const beforeRound = await scan();
      let roundBudget;
      try {
        roundBudget = reserveBudget(db, deps.ledger, {
          dailyUsd: deps.config.budget.dailyUsd,
          perRunUsd: deps.config.budget.implementRunUsd - costUsd - reviewCost,
        });
      } catch (err) {
        if (!(err instanceof BudgetExceededError)) throw err;
        fixStopped =
          deps.config.budget.dailyUsd === 'off'
            ? 'Not enough budget left for a fix round (budget.implementRunUsd).'
            : 'Not enough budget left for a fix round (budget.implementRunUsd or the daily budget).';
        return false;
      }
      /** Undo a round that went wrong: the worktree is exactly the last good commit again. */
      const restore = async () => {
        await mirror.git(['reset', '--quiet', '--hard', previous], worktree);
        await mirror.git(['clean', '--quiet', '-ffd'], worktree);
        reinstall = true;
      };
      let fix: ClaudeRunResult<ImplementOutput>;
      try {
        fix = await (deps.runner ?? runClaude)({
          prompt: prompt(round),
          resumeSessionId: sessionId,
          cwd: worktree,
          model,
          schema: ImplementOutputSchema,
          appendSystemPrompt: IMPLEMENT_SYSTEM_PROMPT,
          maxBudgetUsd: roundBudget.nextRunCapUsd,
          mode: 'implement',
          sandbox: policy,
          env,
          timeoutMs: 45 * 60 * 1000,
        });
      } catch (err) {
        const userStop = err instanceof ClaudeRunError && err.subtype === 'cancelled';
        if (userStop) stoppedByUser = true;
        // Refused before it started (the job was already stopped): no round, nothing spent.
        if (userStop && err.costUsd === 0 && err.sessionId === null) {
          roundBudget.release();
          fixStopped = `Stopped by you before fix round ${round}.`;
          return false;
        }
        // A failed fix round never loses the implementation it was fixing, nor its spend.
        const spent = err instanceof ClaudeRunError ? err.costUsd : 0;
        // Undoing the round leaves files under excluded paths (git clean keeps ignored ones).
        if (err instanceof ClaudeRunError) for (const f of err.filesWritten) written.add(f);
        try {
          if (err instanceof ClaudeRunError) {
            recordEvent(db, {
              type: 'claude.run_failed',
              repoId: repo.id,
              itemId: item.id,
              costUsd: spent,
              detail: { stage: 'implement-fix', model, round, reason, subtype: err.subtype },
            });
          }
        } finally {
          roundBudget.release();
        }
        for (const f of await changedSince(beforeRound)) written.add(f);
        costUsd += spent;
        fixRounds.push({ round, reason, costUsd: spent, checks: {}, failed: true });
        fixStopped = userStop
          ? `Fix round ${round} stopped: ${STOPPED_MESSAGE}`
          : `Fix round ${round} failed: ${err instanceof Error ? err.message : String(err)}`;
        await restore(); // drop its half-finished edits
        return false;
      }
      // Spend is recorded before anything else can fail.
      try {
        recordEvent(db, {
          type: 'claude.run',
          repoId: repo.id,
          itemId: item.id,
          costUsd: fix.costUsd,
          detail: { stage: 'implement-fix', model, round, reason, turns: fix.numTurns },
        });
      } finally {
        roundBudget.release();
      }
      costUsd += fix.costUsd;
      tokens = {
        input: tokens.input + fix.usage.inputTokens,
        output: tokens.output + fix.usage.outputTokens,
      };
      sessionId = fix.sessionId;
      for (const f of [...(fix.filesWritten ?? []), ...(await changedSince(beforeRound))]) written.add(f);
      const changed =
        (await mirror.git(['rev-parse', 'HEAD'], worktree)).trim() !== previous ||
        (await mirror.git(['status', '--porcelain'], worktree)).trim() !== '';
      if (!changed) {
        fixRounds.push({
          round,
          reason,
          costUsd: fix.costUsd,
          checks: summarizeChecks(checks),
          failed: false,
        });
        fixStopped = `Claude made no further changes in fix round ${round}.`;
        return false;
      }
      try {
        // One commit for the whole change, whatever Claude committed itself in between.
        await mirror.commitAll(worktree, commitMessage(fix.data as ImplementOutput), { base: baseSha });
        commitSha = await headSha();
      } catch (err) {
        await restore().catch(() => {});
        commitSha = previous;
        fixRounds.push({ round, reason, costUsd: fix.costUsd, checks: {}, failed: true });
        fixStopped = `Fix round ${round} couldn't be committed: ${err instanceof Error ? err.message : String(err)}`;
        return false;
      }
      out = fix.data as ImplementOutput;
      checks = await check();
      fixRounds.push({ round, reason, costUsd: fix.costUsd, checks: summarizeChecks(checks), failed: false });
      return true;
    };
    // Stopped by the user (the guard refused the checks, or a fix round): no round or review follows.
    const stopped = () => stoppedByUser || checks.some(stoppedCheck);
    while (commitSha && !stopped() && checks.some((c) => !checkPassed(c))) {
      if (fixRounds.length >= maxRounds) {
        if (maxRounds)
          fixStopped = `Checks still fail after ${maxRounds} fix round${maxRounds === 1 ? '' : 's'}.`;
        break;
      }
      const failed = checks.filter((c) => !checkPassed(c));
      if (!(await fixRound('checks', (round) => buildFixPrompt({ round, maxRounds, failed })))) break;
    }

    // Self-review: a read-only run reviews the diff; must-fix findings get one round of their own
    // (on top of implement.fixRounds, which is for failing checks).
    if (commitSha && deps.config.implement.selfReview && !setupBroke && stopped()) {
      reviewNote = `Self-review skipped: ${STOPPED_MESSAGE}`;
    } else if (commitSha && deps.config.implement.selfReview && !setupBroke) {
      const capLeft = deps.config.budget.implementRunUsd - costUsd;
      let r: SelfReviewResult | null = null;
      let reviewedDiff = '';
      if (capLeft < MIN_RUN_BUDGET_USD) {
        reviewNote = "Self-review skipped: this implementation's cap (budget.implementRunUsd) is used up.";
      } else {
        // Optional: no failure here may cost the user the implementation.
        try {
          reviewedDiff = await mirror.worktreeDiff(worktree, baseSha);
          reportProgress(deps, 'self-review');
          r = await runSelfReview(deps, {
            repo,
            item,
            worktree,
            baseSha,
            planMd: plan.outputMd,
            diff: reviewedDiff,
            checks,
            capUsd: capLeft,
            implementInstructions: instructions,
          });
        } catch (err) {
          reviewNote = `Self-review skipped: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
      if (r) {
        reviewCost = r.costUsd;
        const mustFix = r.output.findings.filter((f) => f.severity === 'must-fix');
        review = {
          analysisId: r.analysis.id,
          verdict: r.output.verdict,
          mustFix: mustFix.length,
          fixedInRound: null,
          diffHash: sha256(reviewedDiff),
          stale: false,
        };
        if (mustFix.length) {
          const checksStopped = fixStopped;
          const failingBefore = checks.some((c) => !checkPassed(c));
          fixStopped = null;
          if (await fixRound('review', (round) => buildReviewFixPrompt({ round, findings: mustFix }))) {
            review.fixedInRound = fixRounds.length;
            review.stale = true; // it describes the change before this round
            const failingAfter = checks.some((c) => !checkPassed(c));
            if (failingAfter && !failingBefore) reviewNote = REVIEW_FIX_BROKE_CHECKS;
            fixStopped = failingAfter ? checksStopped : null;
          } else {
            reviewNote = `Must-fix findings were not fixed: ${fixStopped ?? 'the fix round stopped'}`;
            fixStopped = checksStopped; // the round was undone: the checks' story is unchanged
          }
        }
      }
    }
    if (setupBroke) fixStopped = SETUP_BROKE;
    const diffStat = commitSha ? await mirror.worktreeDiff(worktree, baseSha, true) : '';
    // Did the final change keep the reproduction's test as it was? Only then does it passing count.
    const reproduction = repro
      ? {
          ...repro.record,
          testKept: commitSha
            ? reproductionTestKept(repro.record.testLines, await mirror.worktreeDiff(worktree, baseSha))
            : false,
        }
      : null;
    const record: ImplementRecord = {
      ...out,
      branch,
      baseSha,
      commitSha,
      worktree,
      checks,
      setup,
      fixRounds,
      fixStopped,
      review,
      reviewNote,
      planMd: plan.outputMd,
      reproduction,
      memory,
      uncommittedWrites: writesKeptOut(worktree, mirror.excludedPaths(worktree), written),
      writesUnchecked,
      ...(instructions ? { instructions } : {}),
    };
    const analysis = saveAnalysis(db, {
      itemId: item.id,
      stage: 'implement',
      inputHash: sha256(JSON.stringify({ plan: plan.id, planMd: sha256(plan.outputMd), baseSha, model })),
      model,
      output: record,
      outputMd: renderImplementMd(out, record),
      claudeSessionId: sessionId,
      costUsd,
      inputTokens: tokens.input,
      outputTokens: tokens.output,
    });
    recordEvent(db, {
      type: 'implement.done',
      repoId: repo.id,
      itemId: item.id,
      detail: {
        analysisId: analysis.id,
        costEventId: costEvent.id,
        branch,
        baseSha,
        commitSha,
        checks: summarizeChecks(checks),
        fixRounds: fixRounds.length,
      },
    });
    // Only issues get a PR of their own; a PR item's implementation builds on the author's branch.
    const prDraft =
      commitSha && item.kind === 'issue'
        ? syncPrDraft(deps, item.id, analysis.id, record)
        : (dropPrDrafts(deps, item.id), null);
    const suggestions = keepSuggestions(
      db,
      { repoId: repo.id, itemId: item.id, analysisId: analysis.id },
      out,
    );
    ok = true;
    return { analysis, output: record, diffStat, costUsd: costUsd + reviewCost, prDraft, suggestions };
  } finally {
    reservation.release();
    if (ghConfig) rmSync(ghConfig, { recursive: true, force: true });
    sandbox?.cleanup();
    if (!ok && before !== undefined) {
      // A failed run leaves no half-done worktree behind (an earlier implementation it replaced
      // is gone too), and the item is never left "implementing" without an implementation.
      if (touched) await removeImplementation(deps, mirror, item).catch(() => {});
      // Untouched (setup failed first): an earlier implementation, and the approval, are still
      // there, so the status goes back exactly as it was.
      const gone = touched && (before === 'implementing' || before === 'approved');
      advanceItemStatus(db, item.id, ['implementing'], gone ? 'analyzed' : before);
    }
  }
}

/**
 * Review the current implementation's committed change with a read-only run (cached on the diff,
 * so re-asking about the same change is free). Must-fix findings are reported, not fixed here.
 */
export async function reviewImplementation(
  deps: AnalysisDeps,
  itemId: number,
  opts: { force?: boolean } & RunInstructions = {},
): Promise<SelfReviewResult> {
  const instructions = normalizeInstructions(opts.instructions);
  const cur = currentImplementation(deps, itemId);
  if (!cur) throw new ImplementError('No implementation to review. Implement the item first.');
  if (!cur.record.commitSha) throw new ImplementError('The implementation made no changes to review.');
  const item = getItem(deps.db, itemId);
  const repo = getRepo(deps.db, item.repoId);
  // Review against the plan that was implemented, not one refined since (older records: latest).
  const planMd = cur.record.planMd ?? latestAnalysisOf(deps.db, itemId, ['plan', 'refine'])?.outputMd;
  if (!planMd) throw new ImplementError('The plan this implementation followed is gone.');
  const diff = await deps.mirrorFor(repo).worktreeDiff(cur.record.worktree, cur.record.baseSha);
  const r = await runSelfReview(deps, {
    repo,
    item,
    worktree: cur.record.worktree,
    baseSha: cur.record.baseSha,
    planMd,
    diff,
    checks: cur.record.checks,
    force: opts.force,
    implementInstructions: cur.record.instructions,
    instructions,
  });
  const mustFix = r.output.findings.filter((f) => f.severity === 'must-fix').length;
  const record: ImplementRecord = instructions
    ? {
        ...cur.record,
        askedReview: {
          analysisId: r.analysis.id,
          instructions,
          verdict: r.output.verdict,
          mustFix,
          diffHash: sha256(diff),
        },
      }
    : {
        ...cur.record,
        review: {
          analysisId: r.analysis.id,
          verdict: r.output.verdict,
          mustFix,
          fixedInRound: null,
          diffHash: sha256(diff),
          stale: false,
        },
        reviewNote: null,
      };
  replaceAnalysisOutput(deps.db, cur.analysis.id, record, renderImplementMd(record, record));
  await refreshPrDraft(deps, item, cur.analysis.id, record);
  recordEvent(deps.db, {
    type: 'implement.reviewed',
    repoId: repo.id,
    itemId: item.id,
    detail: {
      analysisId: r.analysis.id,
      verdict: r.output.verdict,
      mustFix,
      cached: r.cached,
      ...(instructions ? { instructed: true } : {}),
    },
  });
  return r;
}

/** `{lint: 0, test: 1}`-style summary for the audit log (null = didn't finish). */
const summarizeChecks = (checks: readonly CheckResult[]) =>
  Object.fromEntries(checks.map((c) => [c.kind, c.exitCode]));

/**
 * Run the repo's checks again on the current implementation (after the user changed something in
 * the worktree, or the commands changed). No Claude call, no cost. Replaces the stored results.
 */
export async function recheckImplementation(
  deps: AnalysisDeps,
  itemId: number,
  opts: { checksHash?: string } = {},
): Promise<{ analysis: Analysis; checks: CheckResult[] }> {
  const cur = currentImplementation(deps, itemId);
  if (!cur) throw new ImplementError('No implementation to check. Implement the item first.');
  const item = getItem(deps.db, itemId);
  const repo = getRepo(deps.db, item.repoId);
  const commands = implementationChecks(deps, itemId, 'check');
  assertChecksConfirmed(repo, commands, opts.checksHash);
  if (!commands.some((c) => c.kind !== 'setup')) {
    throw new ImplementError(
      `No test, lint or reproduction check is known for ${repo.owner}/${repo.name}. Set one with \`opencode repo set ${repo.owner}/${repo.name} --test-cmd "<command>"\`.`,
    );
  }
  // What a failed restore left would look like the user's own edits to the next setup step, which
  // keeps those: the user sorts the worktree out first.
  if (
    cur.record.fixStopped === SETUP_BROKE &&
    (await deps.mirrorFor(repo).git(['status', '--porcelain'], cur.record.worktree)).trim()
  ) {
    throw new ImplementError(
      `The last setup step left changes openCODE couldn't undo (see its result). Put back or commit what you want to keep in ${cur.record.worktree} (\`git status\`), then check again.`,
    );
  }
  const sandboxed = await assertSandboxReady(deps);
  const sandbox = prepareSandbox(deps, sandboxed, {
    worktree: cur.record.worktree,
    repoRoot: deps.mirrorFor(repo).root,
  });
  const ghConfig = mkdtempSync(join(tmpdir(), 'opencode-nogh-'));
  try {
    const env = { ...implementRunEnv(process.env, ghConfig), ...sandbox.env };
    // Install again first: the user (or Claude) may have changed the dependencies since. When
    // they did, the lockfile update is kept in the worktree for the user's commit.
    const setupCommand = commands.find((c) => c.kind === 'setup');
    const mirror = deps.mirrorFor(repo);
    let broke = false;
    if (setupCommand) reportProgress(deps, 'installing dependencies');
    const setup = setupCommand
      ? await runSetup(
          mirror,
          cur.record.worktree,
          setupCommand,
          { exec: sandbox.exec, env, ...sandbox.setupDirs },
          (m, changed) => ((broke ||= !!changed), new ImplementError(m)),
          await dependenciesChanged(mirror, cur.record.worktree, cur.record.commitSha ?? cur.record.baseSha),
        ).catch((err: unknown) => {
          // Left changes it couldn't undo: recorded, so the next re-check waits for a clean tree.
          if (broke) {
            const record: ImplementRecord = { ...cur.record, checks: [], fixStopped: SETUP_BROKE };
            replaceAnalysisOutput(deps.db, cur.analysis.id, record, renderImplementMd(record, record));
          }
          throw err;
        })
      : null; // setup is off now: an old result would describe something that no longer runs
    reportProgress(deps, 'running the checks');
    const checks = await runChecks(
      cur.record.worktree,
      commands.filter((c) => c.kind !== 'setup'),
      { exec: sandbox.exec, env },
    );
    // Stopped by the user: what ran is no full result, so the stored one stays.
    if ([setup, ...checks].some(stoppedCheck))
      throw new ClaudeRunError(STOPPED_MESSAGE, 'cancelled', 0, null);

    // Notes about failing checks are history once they all pass.
    const allPass = checks.every(checkPassed);
    // A clean worktree has nothing left of a broken setup: that note is history too.
    const fixStopped = allPass || cur.record.fixStopped === SETUP_BROKE ? null : cur.record.fixStopped;
    const reviewNote =
      allPass && cur.record.reviewNote === REVIEW_FIX_BROKE_CHECKS ? null : cur.record.reviewNote;
    // A review of a different diff (the user committed since) is out of date.
    let review = cur.record.review;
    let askedReview = cur.record.askedReview;
    if ((review && !review.stale) || askedReview) {
      const diffHash = sha256(
        await deps.mirrorFor(repo).worktreeDiff(cur.record.worktree, cur.record.baseSha),
      );
      if (review && !review.stale && diffHash !== review.diffHash) review = { ...review, stale: true };
      // A steered review answered a question about that change only: it goes with it.
      if (askedReview && diffHash !== askedReview.diffHash) askedReview = undefined;
    }
    // The user may have changed the worktree since: check the reproduction's test again too.
    const reproduction = cur.record.reproduction && {
      ...cur.record.reproduction,
      testKept: reproductionTestKept(
        cur.record.reproduction.testLines,
        await deps.mirrorFor(repo).worktreeDiff(cur.record.worktree, cur.record.baseSha),
      ),
    };
    const record: ImplementRecord = {
      ...cur.record,
      checks,
      setup,
      fixStopped,
      reviewNote,
      review,
      askedReview, // undefined drops it: the stored output is JSON
      reproduction,
    };
    const analysis = replaceAnalysisOutput(
      deps.db,
      cur.analysis.id,
      record,
      renderImplementMd(record, { ...record, checks }),
    );
    await refreshPrDraft(deps, item, analysis.id, record);
    recordEvent(deps.db, {
      type: 'implement.checked',
      repoId: repo.id,
      itemId: item.id,
      detail: { analysisId: analysis.id, checks: summarizeChecks(checks) },
    });
    // What ran now, setup first.
    return { analysis, checks: [...(setupCommand && setup ? [setup] : []), ...checks] };
  } finally {
    rmSync(ghConfig, { recursive: true, force: true });
    sandbox.cleanup();
  }
}

/** PR description draft: a user-edited one is kept (§6.4); an untouched one is replaced. */
function syncPrDraft(deps: AnalysisDeps, itemId: number, analysisId: number, record: ImplementRecord): Draft {
  const open = listDrafts(deps.db, { itemId, type: 'pr', status: 'draft' });
  const edited = open.find((d) => d.userEdited);
  if (edited) return edited;
  for (const d of open) discardDraft(deps.db, d.id);
  return createDraft(deps.db, { itemId, analysisId, type: 'pr', body: prDraftBody(record) });
}

/** Title, Claude's description, and the Verification section openCODE writes from real results. */
const prDraftBody = (r: ImplementRecord) =>
  `${r.prTitle}\n\n${withVerification(r.prBody, renderPrVerification(r))}`;

/**
 * After a re-check or a new review, bring an untouched PR description's Verification section up
 * to date, but only while the worktree is exactly the commit that gets pushed: results for other
 * code (new commits, uncommitted edits) must not be claimed for it. A user-edited description is
 * theirs (§6.4) and is left alone.
 */
async function refreshPrDraft(
  deps: AnalysisDeps,
  item: Item,
  analysisId: number,
  record: ImplementRecord,
): Promise<void> {
  if (item.kind !== 'issue' || !record.commitSha) return;
  const mirror = deps.mirrorFor(getRepo(deps.db, item.repoId));
  const head = (await mirror.git(['rev-parse', 'HEAD'], record.worktree)).trim();
  const dirty = (await mirror.git(['status', '--porcelain'], record.worktree)).trim();
  if (head !== record.commitSha || dirty) return;
  const open = listDrafts(deps.db, { itemId: item.id, type: 'pr', status: 'draft' });
  if (!open.length || open.some((d) => d.userEdited)) return;
  syncPrDraft(deps, item.id, analysisId, record);
}

/** Where repositories keep a pull request template (GitHub's documented locations). */
const PR_TEMPLATE_PATHS = [
  '.github/pull_request_template.md',
  '.github/PULL_REQUEST_TEMPLATE.md',
  'pull_request_template.md',
  'PULL_REQUEST_TEMPLATE.md',
  'docs/pull_request_template.md',
  'docs/PULL_REQUEST_TEMPLATE.md',
];
const PR_TEMPLATE_LIMIT = 8 * 1024;

/**
 * The repository's PR template, if any. Only a regular file that really is inside the worktree is
 * read: never through a symlink, the file's or a parent folder's (it could point anywhere on the
 * machine), and never more than its first `PR_TEMPLATE_LIMIT` bytes.
 */
export function readPrTemplate(worktree: string): string | null {
  let root: string;
  try {
    root = realpathSync(worktree);
  } catch {
    return null;
  }
  for (const rel of PR_TEMPLATE_PATHS) {
    const path = join(worktree, rel);
    try {
      if (!lstatSync(path).isFile()) continue;
      if (realpathSync(path) !== join(root, rel) || !realpathSync(path).startsWith(root + sep)) continue;
      const fd = openSync(path, 'r');
      try {
        const buf = Buffer.alloc(PR_TEMPLATE_LIMIT);
        const n = readSync(fd, buf, 0, PR_TEMPLATE_LIMIT, 0);
        const text = buf
          .subarray(0, n)
          .toString('utf8')
          .replace(/\uFFFD$/, '')
          .trim();
        if (text) return text;
      } finally {
        closeSync(fd);
      }
    } catch {
      // not there, or not readable
    }
  }
  return null;
}

/** No implementation, no PR description: drop untouched ones (a user-edited one is kept, §6.4). */
function dropPrDrafts(deps: AnalysisDeps, itemId: number): void {
  for (const d of listDrafts(deps.db, { itemId, type: 'pr', status: 'draft' })) {
    if (!d.userEdited) discardDraft(deps.db, d.id);
  }
}

async function removeImplementation(deps: AnalysisDeps, mirror: RepoMirror, item: Item): Promise<void> {
  await mirror.removeWorktree(worktreeLabel(item));
  await mirror.deleteBranch(implementBranch(item));
  dropPrDrafts(deps, item.id);
}

/** The full diff of an item's implementation against its base. */
export async function implementationDiff(deps: AnalysisDeps, itemId: number): Promise<string> {
  const cur = currentImplementation(deps, itemId);
  if (!cur) throw new ImplementError('No implementation to show');
  const repo = getRepo(deps.db, getItem(deps.db, itemId).repoId);
  return deps.mirrorFor(repo).worktreeDiff(cur.record.worktree, cur.record.baseSha);
}

/** Throw away an implementation: worktree, local branch and untouched PR draft. */
export async function discardImplementation(deps: AnalysisDeps, itemId: number): Promise<void> {
  const item = getItem(deps.db, itemId);
  const repo = getRepo(deps.db, item.repoId);
  await removeImplementation(deps, deps.mirrorFor(repo), item);
  advanceItemStatus(deps.db, item.id, ['implementing', 'approved'], 'analyzed');
  recordEvent(deps.db, { type: 'implement.discarded', repoId: repo.id, itemId: item.id, detail: {} });
}
